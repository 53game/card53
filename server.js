#!/usr/bin/env node
/* ============================================================
 * 《53自走牌》联机中继
 *   只做三件事：托管静态页面、分配房间码、按角色转发 JSON 消息。
 *   不含任何游戏逻辑、不落盘、不记录对局内容；对局状态只存在房主浏览器内存。
 *   /health 带 version 字段：页面 / 中继分开更新时，用来确认线上跑的是哪一版。
 *   启动：npm install && npm start    端口：process.env.PORT || 8787
 * ============================================================ */
'use strict';
const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const PORT        = Number(process.env.PORT || 8787);
const ROOM_LEN    = 4;                       // 4 位数字房号；想更低撞房概率可改 5 或 6
const ROOM_TTL    = 30 * 60 * 1000;         // 双方都掉线后保留 30 分钟供重连
const MAX_PAYLOAD = 256 * 1024;            // 结算 fx + 前后状态可能较大，留足余量
const MAX_ROOMS   = 500;
const MSG_RATE    = 240;                    // 每连接每分钟最多转发的消息数

const rooms = new Map();                    // code -> { host, guest, tokens, last }

/* ---------- 静态页面：同源托管，客户端零配置即可连 WebSocket ---------- */
const HTML = path.join(__dirname, 'game.html');
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      ok: true, service: '53-auto-card-online', version: 2,
      roomLen: ROOM_LEN, rooms: rooms.size, uptime: Math.round(process.uptime())
    }));
  }
  /* 浏览器会自动请求 favicon；返回空图标，避免控制台出现无意义的 404 */
  if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  /* /ws 只接受 WebSocket 升级；手填地址时误贴进浏览器地址栏，给一句能看懂的话 */
  if (url.pathname === '/ws') {
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('这里是 WebSocket 通道，请回到游戏页面创建 / 加入房间');
  }
  if (url.pathname === '/' || url.pathname === '/game.html' || url.pathname === '/index.html') {
    fs.readFile(HTML, (err, buf) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('找不到 game.html，请把它和 server.js 放在同一目录');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': buf.length
      });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404');
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_PAYLOAD });

const send = (ws, obj) => {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch (_) {}
  }
};
const token = () => crypto.randomBytes(9).toString('hex');   // 18 位重连凭证
const peerOf = (room, ws) => ws.netRole === 'host' ? room.guest : room.host;

/* 只返回纯数字房号：客户端房号输入框与邀请链接都会过滤非数字字符，
   退回十六进制会让房间永远无法加入。撞满则交给 create 报错，绝不降级。 */
function newCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(crypto.randomInt(0, 10 ** ROOM_LEN)).padStart(ROOM_LEN, '0');
    if (!rooms.has(c)) return c;
  }
  return null;
}
const touch = room => { if (room) room.last = Date.now(); };

/* 同一连接再次 create / join 时先离开旧房间，否则反复建房会留下空房间占满 MAX_ROOMS。
   resume 不走这里：它要保留房间，由 attach 顶替同角色的旧连接。
   主动离开与「断线等重连」不同：给对方 gone:true，别让它停在「等他重连…」。 */
function detach(ws) {
  const old = rooms.get(ws.netRoom);
  if (!old || old[ws.netRole] !== ws) return;
  const role = ws.netRole;
  old[role] = null;
  const peer = peerOf(old, ws);       // 依赖 ws.netRole，须在下面清空之前取
  if (peer && peer.readyState === WebSocket.OPEN)
    send(peer, { t: 'peer', on: false, gone: true });
  const live = (old.host && old.host.readyState === WebSocket.OPEN) ||
               (old.guest && old.guest.readyState === WebSocket.OPEN);
  if (!live) rooms.delete(old.code);
  console.log(`[room ${old.code}] ${role} 主动离开`);
  ws.netRoom = null; ws.netRole = null; ws.netToken = null;
}

function attach(ws, room, role, tk) {
  const prev = room[role];
  if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {
    /* 同一端在别处重连 / 开了第二个标签：旧连接收到 replaced 后会自行停止重连，
       不会和新连接互相顶替；旧连接的 close 事件因 room[role] 已换人而被忽略。 */
    send(prev, { t: 'replaced' });
    try { prev.close(); } catch (_) {}
  }
  room[role] = ws;
  room.tokens[role] = tk;
  ws.netRoom = room.code;
  ws.netRole = role;
  ws.netToken = tk;
  touch(room);
}

function handle(ws, raw) {
  let m;
  try { m = JSON.parse(String(raw)); } catch (_) { return; }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;

  const now = Date.now();
  if (!ws.rateAt || now - ws.rateAt > 60000) { ws.rateAt = now; ws.rateCount = 0; }
  if (++ws.rateCount > MSG_RATE) return;

  switch (m.t) {
    case 'create': {
      /* 换房时 detach 会释放自己占着的空房间，它不该把 MAX_ROOMS 占满 */
      const own = rooms.get(ws.netRoom);
      const peerLive = own && ((own.host && own.host !== ws && own.host.readyState === WebSocket.OPEN) ||
                              (own.guest && own.guest !== ws && own.guest.readyState === WebSocket.OPEN));
      const selfOnly = own && own[ws.netRole] === ws && !peerLive;
      if (rooms.size - (selfOnly ? 1 : 0) >= MAX_ROOMS)
        return send(ws, { t: 'error', code: 'ROOM_FULL', msg: '服务器房间已满，请稍后再试' });
      const code = newCode();
      if (!code)
        return send(ws, { t: 'error', code: 'NO_CODE', msg: '房号暂时分配不出来，请稍后再试' });
      detach(ws);                       // 确认能开新房再离开旧房，失败不影响原房间
      const room = { code, host: null, guest: null, tokens: { host: null, guest: null }, last: now };
      rooms.set(code, room);
      attach(ws, room, 'host', token());
      send(ws, { t: 'created', room: code, role: 'host', token: ws.netToken });
      console.log(`[room ${code}] 创建`);
      break;
    }
    case 'join': {
      const code = String(m.room || '').trim();
      if (!/^\d+$/.test(code) || code.length !== ROOM_LEN)
        return send(ws, { t: 'error', code: 'BAD_ROOM', msg: '房号应为 ' + ROOM_LEN + ' 位数字' });
      const room = rooms.get(code);
      if (!room)
        return send(ws, { t: 'error', code: 'ROOM_NOT_FOUND', msg: '房间不存在，请核对房号' });
      /* 房主把自己的房号填进「加入房间」：旧逻辑会 detach 掉唯一的 host，
         再把这条连接挂成 guest，房间从 map 里消失，双方都玩不了。 */
      if (room.host === ws)
        return send(ws, { t: 'error', code: 'SELF_JOIN', msg: '这是你自己的房间，把房号发给朋友加入即可' });
      /* 同一客机重复点加入：直接回原有身份，不要把自己判成「房间已满」 */
      if (room.guest === ws) {
        send(ws, { t: 'joined', room: code, role: 'guest', token: ws.netToken });
        const hp = room.host && room.host.readyState === WebSocket.OPEN;
        send(ws, { t: 'peer', on: !!hp });
        if (hp) send(room.host, { t: 'peer', on: true });
        break;
      }
      if (!room.host || room.host.readyState !== WebSocket.OPEN)
        return send(ws, { t: 'error', code: 'HOST_OFFLINE', msg: '房主不在线，请让房主重新创建房间' });
      if (room.guest && room.guest.readyState === WebSocket.OPEN)
        return send(ws, { t: 'error', code: 'ROOM_TAKEN', msg: '房间里已经有两个人了' });
      detach(ws);                       // 房号确实可加入才离开旧房；输错房号不会被踢出
      attach(ws, room, 'guest', token());
      send(ws, { t: 'joined', room: code, role: 'guest', token: ws.netToken });
      send(room.host, { t: 'peer', on: true });
      send(ws, { t: 'peer', on: true });
      console.log(`[room ${code}] 客机加入`);
      break;
    }
    case 'resume': {
      const code = String(m.room || '').trim();
      if (!/^\d+$/.test(code) || code.length !== ROOM_LEN)
        return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: '重连凭证已失效，请重新建房 / 加入' });
      const room = rooms.get(code);
      const role = m.role === 'guest' ? 'guest' : 'host';
      if (!room || !room.tokens[role] || room.tokens[role] !== m.token)
        return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: '重连凭证已失效，请重新建房 / 加入' });
      attach(ws, room, role, m.token);
      send(ws, { t: 'resumed', room: room.code, role, token: m.token });
      const peer = peerOf(room, ws);
      const on = !!(peer && peer.readyState === WebSocket.OPEN);
      send(ws, { t: 'peer', on });
      if (peer) send(peer, { t: 'peer', on: true });
      console.log(`[room ${room.code}] ${role} 重连成功`);
      break;
    }
    case 'msg': {
      if (!ws.netRoom || !ws.netRole) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (!m.data || typeof m.data !== 'object') return;
      const peer = peerOf(room, ws);
      if (peer && peer.readyState === WebSocket.OPEN) {
        send(peer, { t: 'msg', from: ws.netRole, data: m.data });
        touch(room);
      }
      break;
    }
    default: break;
  }
}

wss.on('connection', ws => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => { try { handle(ws, raw); } catch (e) { console.error('[msg]', e.message); } });
  ws.on('close', () => {
    const room = rooms.get(ws.netRoom);
    if (!room || room[ws.netRole] !== ws) return;
    room[ws.netRole] = null;                 // 保留 token 与房间，等 resume
    const peer = peerOf(room, ws);
    /* 不带 gone：可能只是断网，客户端先显示「等他重连…」，20 秒未归再给出路。
       主动换房走 detach，那里发 gone:true。 */
    if (peer) send(peer, { t: 'peer', on: false });
    console.log(`[room ${room.code}] ${ws.netRole} 掉线`);
  });
  ws.on('error', () => {});
});

/* WebSocket 协议层心跳 + 过期房间清理（JSON 消息里没有 ping/pong，客户端也不发） */
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    const live = (room.host && room.host.readyState === WebSocket.OPEN) ||
                 (room.guest && room.guest.readyState === WebSocket.OPEN);
    if (live) { room.last = now; continue; }
    /* 双方都掉线后，从最后一次活动时间起算保留 ROOM_TTL 供重连，到期释放内存。
       不要在等待期间反复改写 last，否则房间永远不会过期。 */
    if (now - room.last > ROOM_TTL) { rooms.delete(code); console.log(`[room ${code}] 过期清理`); }
  }
}, 30000).unref();

server.on('error', err => {
  if (err.code === 'EADDRINUSE')
    console.error(`端口 ${PORT} 已被占用：换一个端口（PORT=8888 npm start）或先停掉占用进程。`);
  else console.error('服务启动失败：', err.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`《53自走牌》联机服务已启动 · 房号 ${ROOM_LEN} 位 · 房间上限 ${MAX_ROOMS}`);
  console.log(`  本机试玩：http://localhost:${PORT}`);
  console.log(`  WebSocket：ws://localhost:${PORT}/ws  （仅升级请求，浏览器直接打开会返回 426）`);
  console.log(`  健康检查：http://localhost:${PORT}/health`);
});

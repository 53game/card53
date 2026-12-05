#!/usr/bin/env node
/* ============================================================
 * 《53自走牌》联机中继
 *   只做三件事：托管静态页面、分配房间码、按角色转发 JSON 消息。
 *   不含任何游戏逻辑、不落盘、不记录对局内容。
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
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, uptime: process.uptime() }));
  }
  /* 浏览器会自动请求 favicon；返回空图标，避免控制台出现无意义的 404 */
  if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (url.pathname === '/' || url.pathname === '/game.html' || url.pathname === '/index.html') {
    fs.readFile(HTML, (err, buf) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('找不到 game.html，请把它和 server.js 放在同一目录');
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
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
const token = () => crypto.randomBytes(9).toString('hex');
const peerOf = (room, ws) => ws.netRole === 'host' ? room.guest : room.host;

function newCode() {
  for (let i = 0; i < 80; i++) {
    const c = String(crypto.randomInt(0, 10 ** ROOM_LEN)).padStart(ROOM_LEN, '0');
    if (!rooms.has(c)) return c;
  }
  return crypto.randomBytes(4).toString('hex').slice(0, ROOM_LEN + 2);
}
const touch = room => { if (room) room.last = Date.now(); };

function attach(ws, room, role, tk) {
  const prev = room[role];
  if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {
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
  try { m = JSON.parse(raw); } catch (_) { return; }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;

  const now = Date.now();
  if (!ws.rateAt || now - ws.rateAt > 60000) { ws.rateAt = now; ws.rateCount = 0; }
  if (++ws.rateCount > MSG_RATE) return;

  switch (m.t) {
    case 'create': {
      if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'error', msg: '服务器房间已满，请稍后再试' });
      const code = newCode();
      const room = { code, host: null, guest: null, tokens: { host: null, guest: null }, last: now };
      rooms.set(code, room);
      attach(ws, room, 'host', token());
      send(ws, { t: 'created', room: code, role: 'host', token: ws.netToken });
      console.log(`[room ${code}] 创建`);
      break;
    }
    case 'join': {
      const code = String(m.room || '').trim();
      const room = rooms.get(code);
      if (!room) return send(ws, { t: 'error', msg: '房间不存在，请核对 4 位房号' });
      if (!room.host || room.host.readyState !== WebSocket.OPEN)
        return send(ws, { t: 'error', msg: '房主不在线，请让房主重新创建房间' });
      if (room.guest && room.guest.readyState === WebSocket.OPEN)
        return send(ws, { t: 'error', msg: '房间里已经有两个人了' });
      attach(ws, room, 'guest', token());
      send(ws, { t: 'joined', room: code, role: 'guest', token: ws.netToken });
      send(room.host, { t: 'peer', on: true });
      send(ws, { t: 'peer', on: true });
      console.log(`[room ${code}] 客机加入`);
      break;
    }
    case 'resume': {
      const room = rooms.get(String(m.room || '').trim());
      const role = m.role === 'guest' ? 'guest' : 'host';
      if (!room || !room.tokens[role] || room.tokens[role] !== m.token)
        return send(ws, { t: 'error', msg: '重连凭证已失效，请重新建房 / 加入' });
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
    case 'ping': send(ws, { t: 'pong' }); break;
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
    room[ws.netRole] = null;                 // 保留 token 与房间，等重连
    const peer = peerOf(room, ws);
    if (peer) send(peer, { t: 'peer', on: false });
    console.log(`[room ${room.code}] ${ws.netRole} 掉线`);
  });
  ws.on('error', () => {});
});

/* 心跳 + 过期房间清理 */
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
  console.log(`《53自走牌》联机服务已启动`);
  console.log(`  本机试玩：http://localhost:${PORT}`);
  console.log(`  WebSocket：ws://localhost:${PORT}/ws`);
  console.log(`  健康检查：http://localhost:${PORT}/health`);
});

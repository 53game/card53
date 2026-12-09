#!/usr/bin/env node
/* 《53自走牌》联机中继：同源托管 game.html、4 位房号、四人房（2 对局席 + 2 观战席）。
 * 内存暂存权威快照用于刷新续局与超时转让；完整快照只发给房主，客机只收脱敏 view。
 * 启动：npm ci && npm start；端口 PORT（默认 8787）；/health 返回服务版本与房间数。 */
'use strict';
const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const SERVICE_VERSION = 14;                // 中继协议版本，联调时用于核对
const rawPort = Number(process.env.PORT || 8787);
const PORT = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 8787;
const ROOM_LEN    = 4;                       // 4 位数字房号；改长度须同步客户端 NET_ROOM_LEN
const ROOM_TTL    = 30 * 60 * 1000;         // 双方都掉线后保留 30 分钟供重连
const MAX_PAYLOAD = 1024 * 1024;           // 结算 fx、完整战报与前后状态可能较大，留足余量
const MAX_ROOMS   = 500;
const MSG_RATE    = 240;                    // 每连接每分钟最多转发的普通消息数
const SNAP_RATE   = 600;                   // 快照独立窗口：一局状态更新远低于此，但不再完全不限速
const rawGrace = Number(process.env.PROMOTE_GRACE_MS || 20000);
const PROMOTE_GRACE = Number.isFinite(rawGrace) && rawGrace >= 1000 ? rawGrace : 20000;

/* room: host / guest / spec1 / spec2 / tokens / sides / guestAwaiting / specAwaiting / snapshot / absenceTimer / last / code。
   sides 与角色解耦，权威转让后 P1/P2 阵营不翻转；awaiting 标记「已占座、未确认身份」。 */
const rooms = new Map();
const ROLE_LIST = ['host', 'guest', 'spec1', 'spec2'];
const SPEC_ROLES = ['spec1', 'spec2'];
const ALLOWED_EMOJI = new Set(['😀','👍','🔥','😮','👏','🤔','😭','🎉']);

/* ---------- 静态页面：同源托管，客户端零配置即可连 WebSocket ---------- */
const HTML = path.join(__dirname, 'game.html');
const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (_) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Bad Request'); }
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({
      ok: true, service: '53-auto-card-online', version: SERVICE_VERSION,
      roomLen: ROOM_LEN, rooms: rooms.size,
      promoteGraceMs: PROMOTE_GRACE, uptime: Math.round(process.uptime())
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
const token = () => crypto.randomBytes(9).toString('hex');
const isPlayerRole = role => role === 'host' || role === 'guest';
const isSpecRole = role => role === 'spec1' || role === 'spec2';
const peerOf = (room, ws) => ws.netRole === 'host' ? room.guest : ws.netRole === 'guest' ? room.host : null;
const isOpen = ws => !!(ws && ws.readyState === WebSocket.OPEN);
const roleOf = (room, ws) => ROLE_LIST.find(r => room && room[r] === ws) || null;
const connsOf = room => ROLE_LIST.map(r => room[r]).filter(isOpen);
const specSeatOf = role => role === 'spec1' ? 1 : role === 'spec2' ? 2 : 0;
function roomRoster(room){
  return {
    t:'room', room:room.code,
    players:{ host:isOpen(room.host), guest:isOpen(room.guest) },
    specs:{ spec1:isOpen(room.spec1), spec2:isOpen(room.spec2) },
    sides:{ host:room.sides.host, guest:room.sides.guest }
  };
}
function broadcastRoom(room){
  if(!room) return;
  const msg = roomRoster(room);
  for(const ws of connsOf(room)) send(ws, msg);
}

/* 只返回纯数字房号：客户端输入框与邀请链接都会过滤非数字字符。
   撞满则交给 create 报错，不降级成无法加入的房号。 */
function newCode() {
  for (let i = 0; i < 200; i++) {
    const c = String(crypto.randomInt(0, 10 ** ROOM_LEN)).padStart(ROOM_LEN, '0');
    if (!rooms.has(c)) return c;
  }
  return null;
}
const touch = room => { if (room) room.last = Date.now(); };
const clearAbsence = room => {
  if (room && room.absenceTimer) { clearTimeout(room.absenceTimer); room.absenceTimer = null; }
};
/* 非权威方（含刷新回来的客机、转让后重新加入的原房主）只拿这一份只读画面。
   完整 g 留在 room.snapshot 里，绝不经过这条路径下发。 */
const viewOf = room => {
  const s = room && room.snapshot;
  return s && s.view
    ? { view: s.view, log: s.log || [], state: s.state || 'playing', result: s.result || null }
    : null;
};

/* 房主缺席调度：宽限期内随时可能被 resume 取消（attach 会 clearAbsence）。
   到点时若已有对局，把权威转让给在线客机，角色换、阵营不换；
   若还在选牌阶段（无快照），没有可转让的局面，明确告知客机「对方已离开」，
   让他能退出重开，而不是一直停在「等他重连…」。房间仍保留，房主随时可回来。 */
function scheduleHostAbsence(room) {
  clearAbsence(room);
  const code = room.code;
  room.absenceTimer = setTimeout(() => {
    const r = rooms.get(code);
    clearAbsence(r);
    if (!r || r.host || !r.guest || r.guest.readyState !== WebSocket.OPEN) return;
    const guest = r.guest;
    if (!r.snapshot) {
      send(guest, { t: 'peer', on: false, gone: true });
      console.log(`[room ${code}] 房主未归且尚未开局 · 已提示客机可重新开房`);
      return;
    }
    const oldHostSide = r.sides.host, newHostSide = r.sides.guest, tk = r.tokens.guest;
    r.host = guest; r.guest = null;
    r.sides = { host: newHostSide, guest: oldHostSide };   // 阵营跟着人走，不跟着角色走
    r.tokens.host = tk; r.tokens.guest = null;             // 保留观战席凭证
    guest.netRole = 'host'; guest.netToken = tk; guest.netSeat = 0;
    send(guest, { t: 'promoted', room: code, role: 'host', side: newHostSide,
                  token: tk, snapshot: r.snapshot });
    broadcastRoom(r);
    console.log(`[room ${code}] 房主未归，权威已转让给 P${newHostSide}`);
  }, PROMOTE_GRACE);
  if (room.absenceTimer.unref) room.absenceTimer.unref();
}
/* 两端先后掉线、客机先回来时，原调度已因「客机不在线」提前结束，
   必须补一次，否则会一直等到 30 分钟房间过期。 */
function ensureHostAbsence(room) {
  if (room && !room.host && room.guest &&
      room.guest.readyState === WebSocket.OPEN && !room.absenceTimer)
    scheduleHostAbsence(room);
}

/* 同一连接再次 create / join 时先离开旧房间，否则反复建房会留下空房间占满 MAX_ROOMS。
   resume 不走这里：它要保留房间，由 attach 顶替同角色的旧连接。
   主动离开与「断线等重连」不同：给对方 gone:true，别让它停在「等他重连…」。 */
function detach(ws) {
  const old = rooms.get(ws.netRoom);
  if (!old || old[ws.netRole] !== ws) return;
  const role = ws.netRole;
  if (role === 'host') clearAbsence(old);
  const peer = peerOf(old, ws);       // 依赖 ws.netRole，须在下面清空之前取
  old[role] = null;
  if (role === 'guest') old.guestAwaiting = false;
  else if (isSpecRole(role) && old.specAwaiting) old.specAwaiting[role] = false;
  if (peer && peer.readyState === WebSocket.OPEN)
    send(peer, { t: 'peer', on: false, gone: true });
  broadcastRoom(old);
  const live = connsOf(old).length;
  if (!live) rooms.delete(old.code);
  console.log(`[room ${old.code}] ${role} 主动离开`);
  ws.netRoom = null; ws.netRole = null; ws.netToken = null; ws.netSeat = 0;
}

function attach(ws, room, role, tk) {
  const prev = room[role];
  if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {
    /* 同一端在别处重连 / 开了第二个标签：通知旧连接停止重连并关闭；
       close 事件会因 room[role] 已换人而被忽略。 */
    send(prev, { t: 'replaced' });
    try { prev.close(); } catch (_) {}
  }
  if (role === 'host') clearAbsence(room);   // 房主回来了，取消缺席调度
  room[role] = ws;
  room.tokens[role] = tk;
  ws.netRoom = room.code;
  ws.netRole = role;
  ws.netToken = tk;
  ws.netSeat = specSeatOf(role);
  touch(room);
}

function handle(ws, raw) {
  let m;
  try { m = JSON.parse(String(raw)); } catch (_) { return; }
  if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;

  const now = Date.now();
  if (!ws.rateAt || now - ws.rateAt > 60000) {
    ws.rateAt = now; ws.rateCount = 0; ws.snapCount = 0;
  }
  /* 快照比普通消息频繁，单独计数：既不会挤掉 intent / deck，也不会被无限刷 */
  if (m.t === 'snapshot') { if (++ws.snapCount > SNAP_RATE) return; }
  else if (++ws.rateCount > MSG_RATE) return;

  switch (m.t) {
    case 'create': {
      /* 换房时 detach 会释放自己占着的空房间，它不该把 MAX_ROOMS 占满 */
      const own = rooms.get(ws.netRoom);
      const otherLive = own && connsOf(own).some(x => x !== ws);
      const selfOnly = own && own[ws.netRole] === ws && !otherLive;
      if (rooms.size - (selfOnly ? 1 : 0) >= MAX_ROOMS)
        return send(ws, { t: 'error', code: 'ROOM_FULL', msg: '服务器房间已满，请稍后再试' });
      const code = newCode();
      if (!code)
        return send(ws, { t: 'error', code: 'NO_CODE', msg: '房号暂时分配不出来，请稍后再试' });
      detach(ws);                       // 确认能开新房再离开旧房，失败不影响原房间
      /* 房主可在建房时选蓝 / 红；加入者进房后再选对侧或观战，首回合始终由 P1 蓝方先手。 */
      const hostSide = m.side === 2 ? 2 : 1;
      const room = { code, host: null, guest: null, spec1: null, spec2: null,
                     tokens: { host: null, guest: null, spec1: null, spec2: null },
                     sides: { host: hostSide, guest: 3 - hostSide },
                     guestAwaiting: false,   // 客机已占 guest 席、尚未确认身份；房主还不能视为就绪
                     specAwaiting: { spec1: false, spec2: false },
                     snapshot: null, absenceTimer: null, last: now };
      rooms.set(code, room);
      attach(ws, room, 'host', token());
      send(ws, { t: 'created', room: code, role: 'host', side: hostSide, seat: 0, token: ws.netToken });
      broadcastRoom(room);
      console.log(`[room ${code}] 创建 · 房主 P${hostSide} · 观战席 2`);
      break;
    }
    case 'join': {
      const code = String(m.room || '').trim();
      if (!/^\d+$/.test(code) || code.length !== ROOM_LEN)
        return send(ws, { t: 'error', code: 'BAD_ROOM', msg: '房号应为 ' + ROOM_LEN + ' 位数字' });
      const room = rooms.get(code);
      if (!room)
        return send(ws, { t: 'error', code: 'ROOM_NOT_FOUND', msg: '房间不存在，请核对房号' });
      /* 房主不能加入自己的房间：否则会把自己降成 guest，房间失去权威，双方都玩不了。 */
      if (room.host === ws)
        return send(ws, { t: 'error', code: 'SELF_JOIN', msg: '这是你自己的房间，把房号发给朋友加入即可' });
      /* 同一连接重复点加入：直接回原有身份，不要把自己判成「房间已满」。 */
      const existing = roleOf(room, ws);
      if (existing) {
        const side = existing === 'guest' ? room.sides.guest : 0;
        const awaitingRole = existing === 'guest'
          ? !!room.guestAwaiting
          : (isSpecRole(existing) && !!room.specAwaiting[existing]);
        send(ws, { t: 'joined', room: code, role: existing, seat: specSeatOf(existing), side,
                  sides: { host: room.sides.host, guest: room.sides.guest },
                  inGame: !!room.snapshot, view: viewOf(room), token: ws.netToken, already: true,
                  awaitingRole });
        if (existing === 'guest') {
          const hp = isOpen(room.host);
          send(ws, { t: 'peer', on: hp });
          if (hp && !awaitingRole) send(room.host, { t: 'peer', on: true });
        }
        broadcastRoom(room);
        break;
      }
      /* 先进房占一个临时座位，再由客户端选择「对局席 / 观战席」。
         对局席只在尚未开局且空着时预分配；否则先坐观战席，避免新加入者
         误接管一局已经开始的旧客机卡组。 */
      let role = null;
      if (!m.spectate && !room.snapshot && isOpen(room.host) && !isOpen(room.guest)) role = 'guest';
      if (!role) role = SPEC_ROLES.find(r => !isOpen(room[r])) || null;
      if (!role)
        return send(ws, { t: 'error', code: 'ROOM_FULL', msg: '房间已满（2 名玩家 + 2 个观战席）' });
      detach(ws);                       // 房号确实可加入才离开旧房；输错房号不会被踢出
      attach(ws, room, role, token());
      const awaitingRole = !m.spectate && !room.snapshot;
      if (role === 'guest') room.guestAwaiting = awaitingRole;
      else if (isSpecRole(role)) room.specAwaiting[role] = awaitingRole;
      const side = role === 'guest' ? room.sides.guest : 0;
      send(ws, { t: 'joined', room: code, role, seat: specSeatOf(role), side,
                  sides: { host: room.sides.host, guest: room.sides.guest },
                  inGame: !!room.snapshot, view: viewOf(room), token: ws.netToken,
                  awaitingRole, movedToSpec: !m.spectate && role !== 'guest' });
      /* 先不通知房主「对手已就绪」：加入者可能还在选观战。等 role 选择后再通知。 */
      if (role === 'guest') send(ws, { t: 'peer', on: isOpen(room.host) });
      broadcastRoom(room);
      console.log(`[room ${code}] ${role === 'guest' ? '客机进房待选身份' : '观战席 ' + specSeatOf(role) + ' 进房待选身份'}`);
      break;
    }
    case 'role': {
      /* 加入者进房后的身份选择：对局席（guest）或任一空观战席。
         房主阵营在 create 时固定，不能通过这个接口变成房主。 */
      if (!ws.netRoom || !ws.netRole) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (ws.netRole === 'host')
        return send(ws, { t: 'error', code: 'HOST_ROLE_LOCKED', msg: '房主阵营已在创建时确定' });
      if (room.snapshot)
        return send(ws, { t: 'error', code: 'ROLE_LOCKED', msg: '对局已经开始，身份已锁定' });
      let target = null;
      if (m.role === 'guest') target = 'guest';
      else if (m.role === 'spec' || m.role === 'spectate')
        target = SPEC_ROLES.find(r => !isOpen(room[r]) || room[r] === ws) || null;
      else if (SPEC_ROLES.includes(m.role)) target = m.role;
      if (!target)
        return send(ws, { t: 'error', code: 'ROLE_TAKEN', msg: '这个位置刚被占用了，请选择其他身份' });
      if (target !== ws.netRole && isOpen(room[target]))
        return send(ws, { t: 'error', code: 'ROLE_TAKEN', msg: '这个位置刚被占用了，请选择其他身份' });
      if (target === 'guest' && !isOpen(room.host))
        return send(ws, { t: 'error', code: 'HOST_OFFLINE', msg: '房主不在线，请让房主重新创建房间' });
      const oldRole = ws.netRole, tk = ws.netToken;
      if (target !== oldRole) {
        room[oldRole] = null;
        room.tokens[oldRole] = null;
        attach(ws, room, target, tk);
        if (oldRole === 'guest' && isOpen(room.host)) send(room.host, { t: 'peer', on: false, roleChanged: true });
        console.log(`[room ${room.code}] ${oldRole} → ${target}（身份选择）`);
      }
      /* 确认身份后 guestAwaiting 才解除；预分配 guest 的加入者也必须等到这一步，
         房主才会收到「对手已就绪」并一起进入选牌。
         观战席之间换座不能清掉另一位仍在选身份的 guest 状态。 */
      if (target === 'guest' || oldRole === 'guest') room.guestAwaiting = false;
      if (isSpecRole(target)) room.specAwaiting[target] = false;
      if (isSpecRole(oldRole) && oldRole !== target) room.specAwaiting[oldRole] = false;
      if (target === 'guest' && isOpen(room.host)) send(room.host, { t: 'peer', on: true });
      const side = target === 'guest' ? room.sides.guest : 0;
      send(ws, { t: 'role', room: room.code, role: target, side, seat: specSeatOf(target),
                 sides: { host: room.sides.host, guest: room.sides.guest },
                 token: tk, view: viewOf(room) });
      broadcastRoom(room);
      break;
    }
    case 'resume': {
      const code = String(m.room || '').trim();
      if (!/^\d+$/.test(code) || code.length !== ROOM_LEN)
        return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: '重连凭证已失效，请重新建房 / 加入' });
      const room = rooms.get(code);
      if (!ROLE_LIST.includes(m.role) || !room || !room.tokens[m.role] || room.tokens[m.role] !== m.token)
        return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: '重连凭证已失效，请重新建房 / 加入' });
      const role = m.role;
      attach(ws, room, role, m.token);
      if (role === 'guest') ensureHostAbsence(room);   // 客机比房主先回来：补上缺席调度
      const side = role === 'guest' ? room.sides.guest : 0;
      const awaiting = role === 'guest'
        ? !!room.guestAwaiting
        : (isSpecRole(role) && !!room.specAwaiting[role]);
      const ack = { t: 'resumed', room: room.code, role, side, seat: specSeatOf(role), token: m.token,
                    sides: { host: room.sides.host, guest: room.sides.guest },
                    players: { host: isOpen(room.host), guest: isOpen(room.guest) },
                    specs: { spec1: isOpen(room.spec1), spec2: isOpen(room.spec2) },
                    guestAwaiting: !!room.guestAwaiting,
                    awaitingRole: awaiting };
      /* 完整对局状态只回给权威方：房主刷新后据此原地续上。
         玩家 / 观战席只收脱敏视图，哪怕权威方也还没回来，也能先看到原局面。 */
      if (role === 'host' && room.snapshot) ack.snapshot = room.snapshot;
      else ack.view = viewOf(room);
      send(ws, ack);
      const peer = peerOf(room, ws);
      /* 房主这条连接不能仅凭「客机 ws 在线」判定对手已就绪：
         客机可能还停在身份选择页，必须等它确认 guest 后才通知房主。 */
      const peerAwaiting = role === 'host' && !!room.guestAwaiting;
      const on = isOpen(peer) && !peerAwaiting;
      /* 房主恢复时只在客机已确认身份且在线的情况下收到 peer:on；
         其它情况让 room 名单表达「等待加入 / 等待选身份」，不误报掉线。 */
      if (isPlayerRole(role) && (role === 'guest' ? true : on))
        send(ws, { t: 'peer', on });
      if (on && !awaiting) send(peer, { t: 'peer', on: true });
      broadcastRoom(room);
      console.log(`[room ${room.code}] ${role} 重连成功`);
      break;
    }
    case 'snapshot': {
      if (!ws.netRoom || ws.netRole !== 'host') return;
      const room = rooms.get(ws.netRoom);
      if (!room || room.host !== ws) return;
      /* data:null = 新一局回到选牌阶段。清掉上一局快照，避免刷新被续回旧对局；
         房间仍在，房主 / 客机都能照常 resume。 */
      if (m.data === null) { room.snapshot = null; touch(room); return; }
      if (!m.data || typeof m.data !== 'object') return;
      room.snapshot = m.data;
      touch(room);
      break;
    }
    case 'msg': {
      if (!ws.netRoom || !ws.netRole) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (!m.data || typeof m.data !== 'object') return;
      if (ws.netRole === 'host') {
        /* 房主是唯一权威：state / fx / notice 同时发给玩家席和两个观战席。 */
        const targets = [room.guest, ...SPEC_ROLES.map(r => room[r])].filter(isOpen);
        for (const target of targets) send(target, { t: 'msg', from: 'host', data: m.data });
        if (targets.length) touch(room);
      } else if (ws.netRole === 'guest') {
        /* 客机的卡组 / 操作意图只给房主，观战席不能看到对方手牌。 */
        if (isOpen(room.host)) {
          send(room.host, { t: 'msg', from: 'guest', data: m.data });
          touch(room);
        }
      }
      break;
    }
    case 'emoji': {
      if (!ws.netRoom || !isSpecRole(ws.netRole)) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      const emoji = typeof m.emoji === 'string' ? m.emoji : '';
      if (!ALLOWED_EMOJI.has(emoji)) return;
      const msg = { t: 'emoji', from: ws.netRole, seat: specSeatOf(ws.netRole), emoji };
      for (const target of connsOf(room)) send(target, msg);
      touch(room);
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
    const role = ws.netRole;
    room[role] = null;                       // 保留 token / sides / snapshot，等 resume
    const peer = peerOf(room, ws);
    /* 不带 gone：可能只是刷新或断网。房主掉线时额外标记 reconnecting，
       客机显示「房主正在回来…」，而不是「可以退出重开」。 */
    if (peer) send(peer, { t: 'peer', on: false, ...(role === 'host' ? { reconnecting: true } : {}) });
    if (role === 'host' && room.guest && room.guest.readyState === WebSocket.OPEN)
      scheduleHostAbsence(room);
    broadcastRoom(room);
    console.log(`[room ${room.code}] ${role} 掉线${role === 'host' ? ' · 缺席调度 ' + (PROMOTE_GRACE / 1000) + 's' : ''}`);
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
    /* 只要还有对局席在线，房间就是活的；只有观战席在线时不能无限续命，
       从最后一次有玩家的活动时间起算 ROOM_TTL，到期通知观战并关闭。 */
    if (isOpen(room.host) || isOpen(room.guest)) { room.last = now; continue; }
    if (now - room.last > ROOM_TTL) {
      for (const ws of connsOf(room)) {
        send(ws, { t: 'error', code: 'ROOM_EXPIRED', msg: '房间已过期，请重新创建 / 加入' });
        try { ws.close(4001, 'ROOM_EXPIRED'); } catch (_) {}
      }
      clearAbsence(room); rooms.delete(code);
      console.log(`[room ${code}] 过期清理（无对局玩家）`);
    }
  }
}, 30000).unref();

server.on('error', err => {
  if (err.code === 'EADDRINUSE')
    console.error(`端口 ${PORT} 已被占用：换一个端口（PORT=8888 npm start）或先停掉占用进程。`);
  else console.error('服务启动失败：', err.message);
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`《53自走牌》联机服务已启动 · 房号 ${ROOM_LEN} 位 · 房间上限 ${MAX_ROOMS} · 房主缺席宽限 ${PROMOTE_GRACE / 1000}s`);
  console.log(`  本机试玩：http://localhost:${PORT}`);
  console.log(`  WebSocket：ws://localhost:${PORT}/ws  （仅升级请求，浏览器直接打开会返回 426）`);
  console.log(`  健康检查：http://localhost:${PORT}/health`);
});

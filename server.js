#!/usr/bin/env node

'use strict';

const http = require('http');
const fs   = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const SERVICE_VERSION = 29;
const rawPort = Number(process.env.PORT || 8787);
const PORT = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : 8787;
const ROOM_LEN    = 4;
const ROOM_TTL    = 30 * 60 * 1000;
const MAX_PAYLOAD = 1024 * 1024;
const MAX_ROOMS   = 500;
const MSG_RATE    = 240;
const SNAP_RATE   = 600;
const rawGrace = Number(process.env.PROMOTE_GRACE_MS || 20000);
const PROMOTE_GRACE = Number.isFinite(rawGrace) && rawGrace >= 1000 ? rawGrace : 20000;

const rooms = new Map();
const ROLE_LIST = ['host', 'guest', 'guest2', 'spec1', 'spec2'];
const SPEC_ROLES = ['spec1', 'spec2'];
const ALLOWED_EMOJI = new Set(['😀','👍','🔥','😮','👏','🤔','😭','🎉']);

const HTML = path.join(__dirname, 'game.html');
const AUDIO = new Map([
  ['/audio/menu.mp3',   { file: path.join(__dirname, 'audio', 'menu.mp3'),   type: 'audio/mpeg' }],
  ['/audio/battle.mp3', { file: path.join(__dirname, 'audio', 'battle.mp3'), type: 'audio/mpeg' }]
]);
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

  if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

  if (url.pathname === '/ws') {
    res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('这里是 WebSocket 通道，请回到游戏页面创建或加入房间');
  }
  const audio = AUDIO.get(url.pathname);
  if (audio) {
    fs.readFile(audio.file, (err, buf) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('404');
      }
      res.writeHead(200, {
        'Content-Type': audio.type,
        'Cache-Control': 'public, max-age=86400',
        'Accept-Ranges': 'none',
        'X-Content-Type-Options': 'nosniff',
        'Content-Length': buf.length
      });
      res.end(buf);
    });
    return;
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
const isPlayerRole = role => role === 'host' || role === 'guest' || role === 'guest2';
const isSpecRole = role => role === 'spec1' || role === 'spec2';
const peerOf = (room, ws) => ws.netRole === 'host' ? (room.guest || room.guest2) : (ws.netRole === 'guest' || ws.netRole === 'guest2') ? room.host : null;
const isOpen = ws => !!(ws && ws.readyState === WebSocket.OPEN);
const roleOf = (room, ws) => ROLE_LIST.find(r => room && room[r] === ws) || null;
const roleName = role => role === 'host' ? '房主' : role === 'guest' ? '对局席 1' : role === 'guest2' ? '对局席 2' : role === 'spec1' ? '观战 1' : role === 'spec2' ? '观战 2' : String(role);
const sideName = side => side === 1 ? '蓝方' : side === 2 ? '红方' : '观战';
const connsOf = room => ROLE_LIST.map(r => room[r]).filter(isOpen);
const specSeatOf = role => role === 'spec1' ? 1 : role === 'spec2' ? 2 : 0;
function roomRoster(room){
  return {
    t:'room', room:room.code,
    players:{ host:!room.hostSpectator && isOpen(room.host), guest:isOpen(room.guest), guest2:isOpen(room.guest2) },
    specs:{ spec1:isOpen(room.spec1), spec2:isOpen(room.spec2) },
    sides:{ host:room.sides.host || 0, guest:room.sides.guest || 0, guest2:room.sides.guest2 || 0 },
    hostSpectator:!!room.hostSpectator
  };
}
function broadcastRoom(room){
  if(!room) return;
  const msg = roomRoster(room);
  for(const ws of connsOf(room)) send(ws, msg);
}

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

function sideOfRole(room, role){
  if(!room || !role) return 0;
  if(role === 'host') return room.hostSpectator ? 0 : (room.sides.host || 0);
  if(role === 'guest') return room.sides.guest || 0;
  if(role === 'guest2') return room.sides.guest2 || 0;
  return 0;
}
function scrubSide(view, side){
  if(!view || typeof view !== 'object') return view;
  const out = Object.assign({}, view);
  if(side === 0) return out;
  for(let i = 1; i <= 2; i++){
    if(i === side) continue;
    const key = 'p' + i, v = out[key];
    if(!v || typeof v !== 'object') continue;
    out[key] = Object.assign({}, v, {
      queue: Array.isArray(v.queue) ? v.queue.map(() => null) : v.queue,
      offers: Array.isArray(v.offers) ? v.offers.map(() => []) : v.offers,
      deployPicks: null
    });
  }
  if(out.deployPicks && typeof out.deployPicks === 'object'){
    const picks = Object.assign({}, out.deployPicks);
    for(let i = 1; i <= 2; i++) if(i !== side) picks[i] = null;
    out.deployPicks = picks;
  }
  return out;
}
function snapshotFor(room, role){
  const s = room && room.snapshot;
  if(!s) return null;
  if(role === 'host') return s;
  const side = sideOfRole(room, role);
  const out = Object.assign({}, s);
  out.g = scrubSide(s.g, side);
  out.view = scrubSide(s.view, side);
  return out;
}
const viewOf = (room, role) => {
  const s = room && room.snapshot;
  if(!s) return null;
  const side = sideOfRole(room, role);
  const view = side === 0 && s.g ? s.g : s.view;
  if(!view) return null;
  return { view:scrubSide(view, side), log:s.log || [], state:s.state || 'playing', result:s.result || null };
};

function scheduleHostAbsence(room) {
  clearAbsence(room);
  const code = room.code;
  room.absenceTimer = setTimeout(() => {
    const r = rooms.get(code);
    clearAbsence(r);
    if (!r || r.host) return;
    const heirRole = isOpen(r.guest) ? 'guest' : (isOpen(r.guest2) ? 'guest2' : null);
    if (!heirRole) return;
    const heir = r[heirRole];
    if (!r.snapshot) {
      for (const role of ['guest', 'guest2']) {
        const other = r[role];
        if (isOpen(other) && other !== heir) send(other, { t: 'peer', on: false, gone: true });
      }
      send(heir, { t: 'peer', on: false, gone: true });
      console.log(`[room ${code}] 房主未返回且尚未开局 · 已提示玩家重新创建房间`);
      return;
    }
    const newHostSide = r.sides[heirRole], tk = r.tokens[heirRole];
    const remainingRole = heirRole === 'guest' ? 'guest2' : 'guest';
    const remainingSide = r.sides[remainingRole] || 0;
    r.host = heir; r[heirRole] = null;
    r.sides = { host: newHostSide,
                guest: remainingRole === 'guest' ? remainingSide : 0,
                guest2: remainingRole === 'guest2' ? remainingSide : 0 };
    r.tokens.host = tk; r.tokens[heirRole] = null;
    r.hostSpectator = false;
    heir.netRole = 'host'; heir.netToken = tk; heir.netSeat = 0;
    send(heir, { t: 'promoted', room: code, role: 'host', side: newHostSide,
                  token: tk, snapshot: r.snapshot });
    broadcastRoom(r);
    console.log(`[room ${code}] 房主未返回，房主权限已转给${sideName(newHostSide)}`);
  }, PROMOTE_GRACE);
  if (room.absenceTimer.unref) room.absenceTimer.unref();
}

function ensureHostAbsence(room) {
  if (room && !room.host && (room.guest || room.guest2) &&
      (isOpen(room.guest) || isOpen(room.guest2)) && !room.absenceTimer)
    scheduleHostAbsence(room);
}

function detach(ws) {
  const old = rooms.get(ws.netRoom);
  if (!old || old[ws.netRole] !== ws) return;
  const role = ws.netRole;
  if (role === 'host') clearAbsence(old);
  const peer = peerOf(old, ws);
  old[role] = null;
  if (role === 'guest') old.guestAwaiting = false;
  else if (role === 'guest2') old.guest2Awaiting = false;
  else if (isSpecRole(role) && old.specAwaiting) old.specAwaiting[role] = false;
  if (role === 'host') {
    for (const seat of ['guest', 'guest2']) {
      const target = old[seat];
      if (isOpen(target)) send(target, { t: 'peer', on: false, gone: true });
    }
  } else if (peer && isOpen(peer)) {
    send(peer, { t: 'peer', on: false, gone: true });
  }
  broadcastRoom(old);
  const live = connsOf(old).length;
  if (!live) rooms.delete(old.code);
  console.log(`[room ${old.code}] ${roleName(role)} 主动离开`);
  ws.netRoom = null; ws.netRole = null; ws.netToken = null; ws.netSeat = 0;
}

function attach(ws, room, role, tk) {
  const prev = room[role];
  if (prev && prev !== ws && prev.readyState === WebSocket.OPEN) {

    send(prev, { t: 'replaced' });
    try { prev.close(); } catch (_) {}
  }
  if (role === 'host') clearAbsence(room);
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

  if (m.t === 'snapshot') { if (++ws.snapCount > SNAP_RATE) return; }
  else if (++ws.rateCount > MSG_RATE) return;

  switch (m.t) {
    case 'create': {
      const own = rooms.get(ws.netRoom);
      const otherLive = own && connsOf(own).some(x => x !== ws);
      const selfOnly = own && own[ws.netRole] === ws && !otherLive;
      if (rooms.size - (selfOnly ? 1 : 0) >= MAX_ROOMS)
        return send(ws, { t: 'error', code: 'ROOM_FULL', msg: '服务器房间已满，请稍后再试' });
      const code = newCode();
      if (!code)
        return send(ws, { t: 'error', code: 'NO_CODE', msg: '房号暂时分配不出来，请稍后再试' });
      detach(ws);

      const hostSpectator = m.side === 0;
      const hostSide = hostSpectator ? 0 : (m.side === 2 ? 2 : 1);
      const sides = hostSpectator
        ? { host: 0, guest: 1, guest2: 2 }
        : { host: hostSide, guest: 3 - hostSide, guest2: 0 };
      const room = { code, host: null, guest: null, guest2: null, spec1: null, spec2: null,
                     tokens: { host: null, guest: null, guest2: null, spec1: null, spec2: null },
                     sides, hostSpectator,
                     guestAwaiting: false, guest2Awaiting: false,
                     specAwaiting: { spec1: false, spec2: false },
                     snapshot: null, absenceTimer: null, last: now };
      rooms.set(code, room);
      attach(ws, room, 'host', token());
      send(ws, { t: 'created', room: code, role: 'host', side: hostSide,
                spectator: hostSpectator, sides, token: ws.netToken });
      broadcastRoom(room);
      console.log(`[room ${code}] 创建 · ${hostSpectator ? '房主观战' : '房主 · ' + sideName(hostSide)} · ${hostSpectator ? '2 个对局席开放' : '观战席 2'}`);
      break;
    }
    case 'join': {
      const code = String(m.room || '').trim();
      if (!/^\d+$/.test(code) || code.length !== ROOM_LEN)
        return send(ws, { t: 'error', code: 'BAD_ROOM', msg: '房号应为 ' + ROOM_LEN + ' 位数字' });
      const room = rooms.get(code);
      if (!room)
        return send(ws, { t: 'error', code: 'ROOM_NOT_FOUND', msg: '房间不存在，请核对房号' });

      if (room.host === ws)
        return send(ws, { t: 'error', code: 'SELF_JOIN', msg: '这是你自己的房间，把房号发给对方加入即可' });

      const existing = roleOf(room, ws);
      if (existing) {
        const side = existing === 'guest' ? room.sides.guest
                   : existing === 'guest2' ? room.sides.guest2 : 0;
        const awaitingRole = existing === 'guest'
          ? !!room.guestAwaiting
          : existing === 'guest2'
            ? !!room.guest2Awaiting
            : (isSpecRole(existing) && !!room.specAwaiting[existing]);
        send(ws, { t: 'joined', room: code, role: existing, seat: specSeatOf(existing), side,
                  sides: { host: room.sides.host, guest: room.sides.guest, guest2: room.sides.guest2 },
                  inGame: !!room.snapshot, view: viewOf(room, existing),
                  snapshot: isPlayerRole(existing) ? snapshotFor(room, existing) : null,
                  token: ws.netToken, already: true,
                  hostSpectator: !!room.hostSpectator, awaitingRole });
        if (existing === 'guest' || existing === 'guest2') {
          const hp = isOpen(room.host);
          send(ws, { t: 'peer', on: hp });
          if (hp && !awaitingRole) send(room.host, { t: 'peer', on: true });
        }
        broadcastRoom(room);
        break;
      }

      let role = null;
      if (room.hostSpectator) {
        if (!m.spectate && !room.snapshot) {
          if (!isOpen(room.guest)) role = 'guest';
          else if (!isOpen(room.guest2)) role = 'guest2';
        }
        if (!role && !isOpen(room.spec1)) role = 'spec1';
      } else {
        if (!m.spectate && !room.snapshot && isOpen(room.host) && !isOpen(room.guest)) role = 'guest';
        if (!role) role = SPEC_ROLES.find(r => !isOpen(room[r])) || null;
      }
      if (!role)
        return send(ws, { t: 'error', code: 'ROOM_FULL', msg: room.hostSpectator
          ? '房间已满（房主观战 + 2 名玩家 + 1 个观战席）'
          : '房间已满（2 名玩家 + 2 个观战席）' });
      detach(ws);
      attach(ws, room, role, token());
      const awaitingRole = !m.spectate && !room.snapshot && !room.hostSpectator;
      if (role === 'guest') room.guestAwaiting = awaitingRole;
      else if (role === 'guest2') room.guest2Awaiting = awaitingRole;
      else if (isSpecRole(role)) room.specAwaiting[role] = awaitingRole;
      const side = role === 'host' ? (room.hostSpectator ? 0 : (room.sides.host || 1))
                 : role === 'guest' ? room.sides.guest
                 : role === 'guest2' ? room.sides.guest2 : 0;
      send(ws, { t: 'joined', room: code, role, seat: specSeatOf(role), side,
                  sides: { host: room.sides.host, guest: room.sides.guest, guest2: room.sides.guest2 },
                  inGame: !!room.snapshot, view: viewOf(room, role), token: ws.netToken,
                  hostSpectator: !!room.hostSpectator,
                  awaitingRole, movedToSpec: !m.spectate && role !== 'guest' && role !== 'guest2' });

      if (role === 'guest' || role === 'guest2') {
        const hp = isOpen(room.host);
        send(ws, { t: 'peer', on: hp });
        if (hp) send(room.host, { t: 'peer', on: true });
      }
      broadcastRoom(room);
      console.log(`[room ${code}] ${role === 'guest' || role === 'guest2'
        ? `对局席 ${role === 'guest' ? 1 : 2} 进房` : '观战席 ' + specSeatOf(role) + ' 进房'}`);
      break;
    }
    case 'role': {
      if (!ws.netRoom || !ws.netRole) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (ws.netRole === 'host')
        return send(ws, { t: 'error', code: 'HOST_ROLE_LOCKED', msg: '房主身份已在创建时确定' });
      if (room.snapshot)
        return send(ws, { t: 'error', code: 'ROLE_LOCKED', msg: '对局已经开始，身份已锁定' });
      let target = null;
      const specPool = room.hostSpectator ? ['spec1'] : SPEC_ROLES;
      if (m.role === 'guest') target = 'guest';
      else if (m.role === 'guest2' && room.hostSpectator) target = 'guest2';
      else if (m.role === 'spec' || m.role === 'spectate')
        target = specPool.find(r => !isOpen(room[r]) || room[r] === ws) || null;
      else if (specPool.includes(m.role)) target = m.role;
      if (!target)
        return send(ws, { t: 'error', code: 'ROLE_TAKEN', msg: '这个位置刚被占用了，请选择其他身份' });
      if (target !== ws.netRole && isOpen(room[target]))
        return send(ws, { t: 'error', code: 'ROLE_TAKEN', msg: '这个位置刚被占用了，请选择其他身份' });
      if ((target === 'guest' || target === 'guest2') && !isOpen(room.host))
        return send(ws, { t: 'error', code: 'HOST_OFFLINE', msg: '房主不在线，请让房主重新创建房间' });
      const oldRole = ws.netRole, tk = ws.netToken;
      if (target !== oldRole) {
        room[oldRole] = null;
        room.tokens[oldRole] = null;
        attach(ws, room, target, tk);
        if ((oldRole === 'guest' || oldRole === 'guest2') && isOpen(room.host))
          send(room.host, { t: 'peer', on: false, roleChanged: true });
        console.log(`[room ${room.code}] ${roleName(oldRole)} → ${roleName(target)}（身份选择）`);
      }

      if (target === 'guest' || oldRole === 'guest') room.guestAwaiting = false;
      if (target === 'guest2' || oldRole === 'guest2') room.guest2Awaiting = false;
      if (isSpecRole(target)) room.specAwaiting[target] = false;
      if (isSpecRole(oldRole) && oldRole !== target) room.specAwaiting[oldRole] = false;
      if ((target === 'guest' || target === 'guest2') && isOpen(room.host))
        send(room.host, { t: 'peer', on: true });
      const side = target === 'guest' ? room.sides.guest
                 : target === 'guest2' ? room.sides.guest2 : 0;
      send(ws, { t: 'role', room: room.code, role: target, side, seat: specSeatOf(target),
                 sides: { host: room.sides.host, guest: room.sides.guest, guest2: room.sides.guest2 },
                 hostSpectator: !!room.hostSpectator,
                 token: tk, view: viewOf(room, target) });
      broadcastRoom(room);
      break;
    }
    case 'resume': {
      const code = String(m.room || '').trim();
      if (!/^\d+$/.test(code) || code.length !== ROOM_LEN)
        return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: '重连凭证已失效，请重新创建或加入房间' });
      const room = rooms.get(code);
      if (!ROLE_LIST.includes(m.role) || !room || !room.tokens[m.role] || room.tokens[m.role] !== m.token)
        return send(ws, { t: 'error', code: 'TOKEN_INVALID', msg: '重连凭证已失效，请重新创建或加入房间' });
      const role = m.role;
      attach(ws, room, role, m.token);
      if (role === 'guest' || role === 'guest2') ensureHostAbsence(room);
      const side = role === 'host' ? (room.hostSpectator ? 0 : (room.sides.host || 1))
                 : role === 'guest' ? room.sides.guest
                 : role === 'guest2' ? room.sides.guest2 : 0;
      const awaiting = role === 'guest'
        ? !!room.guestAwaiting
        : role === 'guest2'
          ? !!room.guest2Awaiting
          : (isSpecRole(role) && !!room.specAwaiting[role]);
      const ack = { t: 'resumed', room: room.code, role, side, seat: specSeatOf(role), token: m.token,
                    sides: { host: room.sides.host, guest: room.sides.guest, guest2: room.sides.guest2 },
                    players: { host: !room.hostSpectator && isOpen(room.host), guest: isOpen(room.guest), guest2: isOpen(room.guest2) },
                    specs: { spec1: isOpen(room.spec1), spec2: isOpen(room.spec2) },
                    hostSpectator: !!room.hostSpectator,
                    guestAwaiting: !!room.guestAwaiting,
                    guest2Awaiting: !!room.guest2Awaiting,
                    awaitingRole: awaiting };
      if (room.snapshot) ack.snapshot = snapshotFor(room, role);
      else ack.view = viewOf(room, role);
      send(ws, ack);
      const peer = peerOf(room, ws);

      const peerAwaiting = role === 'host' && !!room.guestAwaiting;
      const on = isOpen(peer) && !peerAwaiting;

      if (isPlayerRole(role))
        send(ws, { t: 'peer', on });
      if (on && !awaiting) send(peer, { t: 'peer', on: true });
      broadcastRoom(room);
      console.log(`[room ${room.code}] ${roleName(role)} 重连成功`);
      break;
    }
    case 'snapshot': {
      if (!ws.netRoom || ws.netRole !== 'host') return;
      const room = rooms.get(ws.netRoom);
      if (!room || room.host !== ws) return;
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
        const to = m.data && typeof m.data.to === 'string' ? m.data.to : '';
        if (to && ROLE_LIST.includes(to) && to !== 'host') {
          if (isOpen(room[to])) send(room[to], { t: 'msg', from: 'host', data: m.data });
          touch(room);
        } else {
          const targets = [room.guest, room.guest2, ...SPEC_ROLES.map(r => room[r])].filter(isOpen);
          for (const target of targets) send(target, { t: 'msg', from: 'host', data: m.data });
          if (targets.length) touch(room);
        }
      } else if (ws.netRole === 'guest' || ws.netRole === 'guest2') {
        if (isOpen(room.host)) {
          send(room.host, { t: 'msg', from: ws.netRole, data: m.data });
          touch(room);
        }
      }
      break;
    }
    case 'emoji': {
      if (!ws.netRoom) return;
      const room = rooms.get(ws.netRoom);
      if (!room || room[ws.netRole] !== ws) return;
      if (!isSpecRole(ws.netRole) && !(ws.netRole === 'host' && room.hostSpectator)) return;
      const emoji = typeof m.emoji === 'string' ? m.emoji : '';
      if (!ALLOWED_EMOJI.has(emoji)) return;
      const seat = ws.netRole === 'host' ? 1 : specSeatOf(ws.netRole);
      const msg = { t: 'emoji', from: ws.netRole, seat, emoji };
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
    room[role] = null;
    const peer = peerOf(room, ws);
    if (role === 'host') {
      for (const seat of ['guest', 'guest2']) {
        const target = room[seat];
        if (isOpen(target)) send(target, { t: 'peer', on: false, reconnecting: true });
      }
    } else if (isOpen(peer)) {
      send(peer, { t: 'peer', on: false, reconnecting: true });
    }
    if (role === 'host' && (isOpen(room.guest) || isOpen(room.guest2)))
      scheduleHostAbsence(room);
    broadcastRoom(room);
    console.log(`[room ${room.code}] ${roleName(role)} 掉线${role === 'host' ? ' · 房主重连宽限 ' + (PROMOTE_GRACE / 1000) + 's' : ''}`);
  });
  ws.on('error', () => {});
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (isOpen(room.host) || isOpen(room.guest) || isOpen(room.guest2)) { room.last = now; continue; }
    if (now - room.last > ROOM_TTL) {
      for (const ws of connsOf(room)) {
        send(ws, { t: 'error', code: 'ROOM_EXPIRED', msg: '房间已过期，请重新创建或加入房间' });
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
  console.log(`《53自走牌》联机服务已启动 · 房号 ${ROOM_LEN} 位 · 房间上限 ${MAX_ROOMS} · 房主重连宽限 ${PROMOTE_GRACE / 1000}s`);
  console.log(`  本机试玩：http://localhost:${PORT}`);
  console.log(`  WebSocket：ws://localhost:${PORT}/ws  （仅升级请求，浏览器直接打开会返回 426）`);
  console.log(`  健康检查：http://localhost:${PORT}/health`);
});

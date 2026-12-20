// POP ARENA · 눈썰미 대작전 온라인 대전 서버 (두 게임이 같은 서버를 쓰고, 방은 게임별로 나뉜다)
// - public/ 폴더의 게임 파일을 그대로 서비스하고
// - /ws 웹소켓으로 방(최대 6명), 시작 신호, 점수/판 상태 중계, 공격 전달을 맡는다.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const GAME_TIME = Number(process.env.GAME_TIME) || 135; // 초 (테스트용으로 환경변수로 바꿀 수 있음)
// 눈썰미 대작전: 장수(5·10·15판)에 따라 판마다 60초→35초, 판 사이 3초 여유
// 틀린그림찾기 사진: Picsum 사진 번호(0~1084) 중 최근에 나온 것을 피해서 판마다 후보 목록을 만든다
const recentPics = [];
function pickCands(n) {
  const avoid = new Set(recentPics), used = new Set(), out = [];
  for (let i = 0; i < n; i++) {
    const per = i === 0 ? 30 : 22, list = [];
    for (let g = 0; list.length < per && g < 30000; g++) { const id = Math.floor(Math.random() * 1085); if (used.has(id) || (avoid.has(id) && g < 20000)) continue; used.add(id); list.push(id); }
    out.push(list); recentPics.push(...list.slice(0, 3));
  }
  while (recentPics.length > 700) recentPics.shift();
  return out;
}
const spotTime = (n) => Number(process.env.SPOT_TIME) || Array.from({ length: n }, (_, i) => Math.round(60 - 25 * (n === 1 ? 0 : i / (n - 1)))).reduce((a, b) => a + b, 0) + n * 3;
const gameOf = (g) => (g === 'spot' ? 'spot' : 'pop');
const MAX_PLAYERS = 6;
const TOTAL_CELLS = 14 * 12;
const ATTACKS = ['blind', 'freeze', 'scramble', 'addrow'];
const MIME = { '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp3': 'audio/mpeg', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  let urlPath = '/';
  try { urlPath = decodeURIComponent(req.url.split('?')[0]); } catch (e) { /* 잘못된 주소 */ }
  if (urlPath === '/') urlPath = '/index.html';
  if (urlPath === '/health') { res.writeHead(200); res.end('ok'); return; }
  const file = path.normalize(path.join(PUBLIC, urlPath));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
const rooms = new Map();
let nextId = 1;

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcast = (room, msg, except) => { for (const p of room.players) if (p !== except) send(p.ws, msg); };
const roomInfo = (room) => ({ type: 'room', code: room.code, state: room.state, hostId: room.hostId, teamMode: !!room.teamMode, arcade: !!room.arcade, players: room.players.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, team: p.team })) });
// 아케이드: 살아남은 사람(팀전은 살아남은 팀)이 하나만 남으면 끝
const arcadeOver = (room) => { const alive = room.players.filter((p) => !p.out); return (room.teamMode ? new Set(alive.map((p) => p.team)).size : alive.length) <= 1; };
const isOver = (room) => (room.arcade ? arcadeOver(room) : room.players.every((p) => p.done));
// 팀전: 들어오는 사람은 인원이 적은 팀으로 (0 = 블루, 1 = 레드)
const pickTeam = (room) => (room.players.filter((p) => p.team === 0).length <= room.players.filter((p) => p.team === 1).length ? 0 : 1);

function newCode() {
  let code;
  do { code = String(Math.floor(1000 + Math.random() * 9000)); } while (rooms.has(code));
  return code;
}

function join(player, room) {
  player.room = room;
  player.team = pickTeam(room);
  room.players.push(player);
  broadcast(room, roomInfo(room));
}

function leave(player) {
  const room = player.room;
  if (!room) return;
  room.players = room.players.filter((p) => p !== player);
  player.room = null;
  if (room.players.length === 0) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  if (room.hostId === player.id) room.hostId = room.players[0].id;
  if (room.state === 'play') {
    player.out = true; player.done = true;
    broadcast(room, { type: 'peerLeft', id: player.id });
    if (isOver(room)) endGame(room);
  }
  broadcast(room, roomInfo(room));
}

function endGame(room) {
  if (room.state !== 'play') return;
  clearTimeout(room.timer);
  room.state = 'lobby';
  broadcast(room, { type: 'end', teamMode: !!room.teamMode, arcade: !!room.arcade, results: room.players.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, score: p.score, left: p.left, done: p.done, team: p.team, out: !!p.out, outAt: p.outAt ? p.outAt - room.startAt : 0 })) });
  broadcast(room, roomInfo(room));
}

wss.on('connection', (ws) => {
  const me = { id: nextId++, ws, name: '플레이어', avatar: 0, room: null, score: 0, left: TOTAL_CELLS, done: false, team: 0 };
  send(ws, { type: 'welcome', id: me.id });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const room = me.room;
    switch (m.type) {
      case 'hello':
        me.name = String(m.name || '플레이어').replace(/[<>]/g, '').slice(0, 10) || '플레이어';
        me.avatar = Math.abs(m.avatar | 0) % 8;
        break;
      case 'create': {
        leave(me);
        const r = { code: newCode(), players: [], hostId: me.id, state: 'lobby', timer: null, game: gameOf(m.game) };
        rooms.set(r.code, r);
        join(me, r);
        break;
      }
      case 'join': {
        const r = rooms.get(String(m.code || '').trim());
        if (!r) { send(ws, { type: 'error', msg: '방을 찾을 수 없어요. 코드를 확인해 주세요.' }); return; }
        if (r === room) return;
        if (r.game !== gameOf(m.game)) { send(ws, { type: 'error', msg: r.game === 'spot' ? '눈썰미 대작전 방이에요. 그 게임에서 참가해 주세요.' : 'POP ARENA 방이에요. 그 게임에서 참가해 주세요.' }); return; }
        if (r.state !== 'lobby') { send(ws, { type: 'error', msg: '이미 경기 중인 방이에요.' }); return; }
        if (r.players.length >= MAX_PLAYERS) { send(ws, { type: 'error', msg: '방이 가득 찼어요 (최대 6명).' }); return; }
        leave(me);
        join(me, r);
        break;
      }
      case 'start': {
        if (!room || room.hostId !== me.id || room.state !== 'lobby') return;
        if (room.players.length < 2) { send(ws, { type: 'error', msg: '2명 이상 모여야 시작할 수 있어요.' }); return; }
        room.state = 'play';
        room.seed = Math.floor(Math.random() * 1e9);
        for (const p of room.players) { p.score = 0; p.left = TOTAL_CELLS; p.done = false; p.out = false; p.outAt = 0; }
        room.startAt = Date.now() + 3000;
        if (room.teamMode && (!room.players.some((p) => p.team === 0) || !room.players.some((p) => p.team === 1))) { send(ws, { type: 'error', msg: '팀전은 블루팀과 레드팀에 한 명 이상씩 있어야 해요.' }); room.state = 'lobby'; return; }
        const opts = { arcade: !!room.arcade, team: !!room.teamMode, pic: ['ill', 'photo', 'mix'].includes(m.opts && m.opts.pic) ? m.opts.pic : 'photo', n: [5, 10, 15].includes(m.opts && m.opts.n) ? m.opts.n : 10 };
        if (room.game === 'spot') opts.cands = pickCands(opts.n); // 모두 같은 사진 후보 (최근에 나온 사진은 피해서)
        const duration = room.game === 'spot' ? spotTime(opts.n) : room.arcade ? 1800 : GAME_TIME; // 아케이드는 시간 제한 없이 (안전용 30분)
        broadcast(room, { type: 'start', seed: room.seed, startIn: 3000, duration, opts, players: room.players.map((p) => ({ id: p.id, name: p.name, avatar: p.avatar, team: p.team })) });
        room.timer = setTimeout(() => endGame(room), 3000 + duration * 1000 + 12000);
        break;
      }
      case 'state': {
        if (!room || room.state !== 'play') return;
        me.score = Math.max(0, Math.min(10000000, m.score | 0));
        me.left = Math.max(0, Math.min(TOTAL_CELLS, m.left | 0));
        me.done = !!m.done;
        if (room.arcade && m.out && !me.out) { me.out = true; me.outAt = Date.now(); }
        const fx = m.fx && typeof m.fx === 'object' ? { blind: !!m.fx.blind, freeze: !!m.fx.freeze, shield: !!m.fx.shield } : {};
        broadcast(room, { type: 'peer', id: me.id, score: me.score, left: me.left, done: me.done, items: Math.min(3, m.items | 0), grid: typeof m.grid === 'string' ? m.grid.slice(0, TOTAL_CELLS) : '', fx, mood: String(m.mood || '').slice(0, 8) }, me);
        if (isOver(room)) endGame(room);
        break;
      }
      case 'attack': {
        if (!room || room.state !== 'play' || !ATTACKS.includes(m.item)) return;
        const target = room.players.find((p) => p.id === m.target);
        if (!target || target === me || target.done) return;
        if (room.teamMode && target.team === me.team) return; // 같은 팀은 공격할 수 없다
        send(target.ws, { type: 'attacked', from: me.id, item: m.item });
        break;
      }
      case 'hit': // 맞은 쪽이 명중을 확인해 주면 모두에게 기록을 띄운다
        if (room && ATTACKS.includes(m.item)) broadcast(room, { type: 'event', from: m.from | 0, to: me.id, item: m.item });
        break;
      case 'blocked':
        if (room) broadcast(room, { type: 'event', from: m.from | 0, to: me.id, item: 'blocked' });
        break;
      case 'teammode': // 방장이 개인전 / 팀전을 고른다
        if (!room || room.hostId !== me.id || room.state !== 'lobby') return;
        room.teamMode = !!m.on;
        broadcast(room, roomInfo(room));
        break;
      case 'arcade': // 방장이 단판 / 아케이드를 고른다 (POP ARENA)
        if (!room || room.hostId !== me.id || room.state !== 'lobby') return;
        room.arcade = !!m.on;
        broadcast(room, roomInfo(room));
        break;
      case 'team': // 대기실에서 내 팀 바꾸기
        if (!room || room.state !== 'lobby') return;
        me.team = me.team === 0 ? 1 : 0;
        broadcast(room, roomInfo(room));
        break;
      case 'leave':
        leave(me);
        break;
    }
  });

  ws.on('close', () => leave(me));
});

server.listen(PORT, () => console.log('POP ARENA 서버 실행 중: http://localhost:' + PORT));

'use strict';
/*
 * ROGUE DOME · 穹顶叛变 联机服务器
 * - 静态托管游戏文件(WWW_DIR; 生产环境由 nginx 直接托管 www/, 这里作为本地开发兜底)
 * - 账户注册/登录: 用户名 3~24 位 + 密码 6~72 位(无组合复杂度要求, 无邮箱验证), scrypt 加盐存储; 游客可直接参战
 * - 单房间联机: WebSocket /ws, 状态与快照由服务器权威模拟(见 room.js)
 * - 管理员账号由 systemd 环境变量 ADMIN_USER / ADMIN_PASS 注入, 不写进仓库
 * 仅依赖 Node 内置模块 + ws
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { Room } = require('./room.js');

const PORT = parseInt(process.env.PORT || '8300', 10);
const HOST = process.env.HOST || '127.0.0.1';
const WWW_DIR = path.resolve(process.env.WWW_DIR || path.join(__dirname, '..', 'www'));
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const ADMIN_USER = (process.env.ADMIN_USER || '').trim();
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const T = {
  rest: parseInt(process.env.REST_MS || '30000', 10),
  wave: parseInt(process.env.WAVE_MS || '180000', 10),
  prep: parseInt(process.env.PREP_MS || '12000', 10),
  wipe: parseInt(process.env.WIPE_MS || '3000', 10),
  respawn: parseInt(process.env.RESPAWN_MS || '5000', 10),
  robotRespawn: parseInt(process.env.ROBOT_RESPAWN_MS || '3000', 10),
  // 每波机器人均匀陆续刷出的时间窗(默认 120000ms = 前 2 分钟), 0 表示立刻全部刷出(仅测试/调试用)
  spawnWindow: parseInt(process.env.SPAWN_WINDOW_MS || '120000', 10)
};

// ---------------------------------------------------------------- 数据库
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = path.join(DATA_DIR, 'db.json');
let db = { users: {}, sessions: {} };
function loadDb() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const p = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (p && typeof p === 'object') { db.users = p.users || {}; db.sessions = p.sessions || {}; }
    }
  } catch (e) { console.error('[db] load failed:', e.message); }
}
let saveTimer = null, saveBusy = false, saveAgain = false;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (saveBusy) { saveAgain = true; return; }           // 上一次异步写还没落盘: 记下来, 写完再补一次
    let s; try { s = JSON.stringify(db); } catch (e) { console.error('[db] save failed:', e.message); return; }
    const tmp = DB_FILE + '.tmp';
    saveBusy = true;
    // 异步写: 战斗中每次击杀都会触发存盘, 同步 writeFileSync 会把事件循环卡住几毫秒到几十毫秒,
    // 期间收到的 ping / pos / hit 全部排队 → 表现为延迟读数尖峰与操作粘滞。
    fs.writeFile(tmp, s, err => {
      if (err) { saveBusy = false; console.error('[db] save failed:', err.message); return; }
      fs.rename(tmp, DB_FILE, err2 => {
        saveBusy = false;
        if (err2) console.error('[db] rename failed:', err2.message);
        else if (saveAgain) { saveAgain = false; saveSoon(); }
      });
    });
  }, 400);
}
function saveNow() { try { const tmp = DB_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, DB_FILE); } catch (e) { console.error('[db] save failed:', e.message); } }

function hashPw(pw, salt) { return crypto.scryptSync(String(pw), salt, 32).toString('hex'); }
function verifyPw(user, pw) {
  if (!user || !user.salt || !user.hash) return false;
  try { const h = Buffer.from(hashPw(pw, user.salt), 'hex'), g = Buffer.from(user.hash, 'hex'); return h.length === g.length && crypto.timingSafeEqual(h, g); } catch (e) { return false; }
}
function seasonAdmin() {
  if (!ADMIN_USER || !ADMIN_PASS) return;
  const u = db.users[ADMIN_USER];
  if (!u || !u.admin || !verifyPw(u, ADMIN_PASS)) {
    const salt = crypto.randomBytes(12).toString('hex');
    db.users[ADMIN_USER] = Object.assign({ created: Date.now(), kills: 0, deaths: 0, score: 0, bestWave: 0, admin: true }, u || {}, { name: ADMIN_USER, salt, hash: hashPw(ADMIN_PASS, salt), admin: true });
    saveSoon();
    console.log('[auth] admin account ensured: ' + ADMIN_USER);
  }
}
// 注册规则尽量宽松: 用户名 3~24 位(字母/数字/下划线/中文/短横线/点), 密码 6~72 位, 不要求大小写数字符号组合
const RE_USER = /^[A-Za-z0-9_\u4e00-\u9fa5.-]{3,24}$/;
function checkRegister(u, p) {
  if (typeof u !== 'string' || typeof p !== 'string') return '用户名或密码格式错误';
  if (u.length < 3 || u.length > 24) return '用户名需为 3~24 位(字母/数字/下划线/中文/短横线/点)';
  if (!RE_USER.test(u)) return '用户名只能包含字母、数字、下划线、中文、短横线或点, 3~24 位';
  if (p.length < 6 || p.length > 72) return '密码需为 6 位以上(最多 72 位)';
  return null;
}
function newSession(name) { const tok = crypto.randomBytes(20).toString('hex'); db.sessions[tok] = name; saveSoon(); return tok; }
function publicUser(u) { return { name: u.name, admin: !!u.admin, kills: u.kills || 0, deaths: u.deaths || 0, score: u.score || 0, bestWave: u.bestWave || 0 }; }

// ---------------------------------------------------------------- 地图 + 房间
const map = JSON.parse(fs.readFileSync(path.join(__dirname, 'mapdata.json'), 'utf8'));
const room = new Room(map, T, db, saveSoon);
const conns = new Set();
const byCid = new Map();
let cidSeq = 1;

function bc(obj) {
  let s; try { s = JSON.stringify(obj); } catch (e) { return; }
  for (const c of conns) { try { if (c.ws.readyState === 1) c.ws.send(s); } catch (e) { } }
}
room.setTransport(bc, (conn, m) => { try { const o = Object.assign({}, m); delete o._to; if (conn && conn.ws && conn.ws.readyState === 1) conn.ws.send(JSON.stringify(o)); } catch (e) { } });
room.onlineCount = 0;

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/api/health') {
    const r = room.roster();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: true, wave: r.w, phase: r.ph, left: r.left, humans: r.humans.length, robots: r.robots.length, bots: r.bots, online: conns.size, maxH: r.maxH, uptime: r.uptime }));
    return;
  }
  if (u.pathname === '/api/roster') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(Object.assign({ ok: true }, room.roster())));
    return;
  }
  // 静态文件(本地开发用; 生产环境 nginx 直接托管 www/)
  let p = decodeURIComponent(u.pathname);
  if (p === '/') p = '/index.html';
  const fp = path.join(WWW_DIR, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!fp.startsWith(WWW_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(fp, (err, buf) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp).toLowerCase()] || 'application/octet-stream', 'Cache-Control': path.extname(fp) === '.html' ? 'no-cache' : 'public, max-age=300' });
    res.end(buf);
  });
});

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
server.on('upgrade', (req, socket, head) => {
  let p = '/';
  try { p = new URL(req.url, 'http://x').pathname; } catch (e) { }
  if (p !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

function send(conn, obj) { try { if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(obj)); } catch (e) { } }

wss.on('connection', ws => {
  const conn = { cid: cidSeq++, ws, user: null, role: null, pid: 0, ping: -1, guestName: '', alive: true, msgT: 0, msgN: 0, ip: (ws._socket && ws._socket.remoteAddress) || '' };
  conns.add(conn); byCid.set(conn.cid, conn); room.onlineCount = conns.size;
  ws.on('message', raw => {
    // 限速: 每秒最多 150 条
    const now = Date.now();
    if (now - conn.msgT > 1000) { conn.msgT = now; conn.msgN = 0; }
    if (++conn.msgN > 150) return;
    let m; try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    const t = m.t;
    try {
      // 客户端主动 ping 只用于回 pong 给客户端测 RTT, 绝不能改写服务端测得的 conn.ping(否则 HUD 延迟会在 0 与真实值之间跳)
      if (t === 'ping') { send(conn, { t: 'pong', ts: m.ts }); return; }
      // 服务端 ping 的回执: 立刻更新服务端测得的 RTT 并同步到参与者(名单/计分板延迟列), 不必等下一个定时器
      if (t === 'pong') {
        const dt = now - (+m.ts);
        if (dt >= 0 && dt < 10000) { conn.ping = dt; const p = room.participantOf(conn); if (p) p.ping = dt; }
        return;
      }
      if (t === 'reg') {
        const err = checkRegister(m.u, m.p);
        if (err) { send(conn, { t: 'auth', ok: false, err }); return; }
        const name = m.u;
        if (db.users[name]) { send(conn, { t: 'auth', ok: false, err: '该用户名已被注册' }); return; }
        const salt = crypto.randomBytes(12).toString('hex');
        const u = { name, salt, hash: hashPw(m.p, salt), created: now, kills: 0, deaths: 0, score: 0, bestWave: 0, admin: false };
        db.users[name] = u; const tok = newSession(name); conn.user = u;
        send(conn, { t: 'auth', ok: true, name, token: tok, admin: false, stats: publicUser(u) });
        return;
      }
      if (t === 'login') {
        const u = db.users[m.u];
        if (!u || !verifyPw(u, m.p)) { send(conn, { t: 'auth', ok: false, err: '用户名或密码错误' }); return; }
        const tok = newSession(u.name); conn.user = u;
        send(conn, { t: 'auth', ok: true, name: u.name, token: tok, admin: !!u.admin, stats: publicUser(u) });
        return;
      }
      if (t === 'resume') {
        const nm = db.sessions[m.token]; const u = nm && db.users[nm];
        if (!u) { send(conn, { t: 'auth', ok: false, err: '登录已过期' }); return; }
        conn.user = u; send(conn, { t: 'auth', ok: true, name: u.name, token: m.token, admin: !!u.admin, stats: publicUser(u) });
        return;
      }
      if (t === 'logout') {
        if (m.token) delete db.sessions[m.token];
        conn.user = null; send(conn, { t: 'auth', ok: true, name: null }); saveSoon(); return;
      }
      if (t === 'join') {
        const r = room.join(conn, m.team, m.kind, m.sid);
        if (!r.ok) { send(conn, { t: 'joined', ok: false, err: r.err }); return; }
        send(conn, { t: 'joined', ok: true, you: r.you, spawn: r.spawn, phase: r.phase, wave: r.wave, brk: r.brk || [] });
        room.flushEv();
        return;
      }
      if (t === 'leave') { room.removeParticipant(conn); room.flushEv(); send(conn, { t: 'left' }); return; }
      if (t === 'pos') { room.pos(conn, m); return; }
      if (t === 'hit') { room.hit(conn, m); return; }
      if (t === 'brk') { room.brk(conn, m); room.flushEv(); return; }
      if (t === 'atk') { room.atk(conn, m); return; }
      if (t === 'sup') { room.sup(conn); room.flushEv(); return; }
      if (t === 'sig') { room.sig(conn); room.flushEv(); return; }
      if (t === 'admin') { room.admin(conn, m); room.flushEv(); return; }
    } catch (e) { console.error('[msg] ' + t + ': ' + e.message); }
  });
  ws.on('close', () => {
    try { room.removeParticipant(conn, true); room.flushEv(); } catch (e) { }
    conns.delete(conn); byCid.delete(conn.cid); room.onlineCount = conns.size;
  });
  ws.on('error', () => { });
  send(conn, { t: 'welcome', now: Date.now(), ver: 1 });
  // 补给点坐标表(人类与机器玩家共用; 客户端据此生成可见补给箱与雷达标记)
  send(conn, { t: 'supz', list: room.stations.map(s => [s.x, s.y, s.z]) });
});

// ping 测量: 服务端每 3 秒发一次 ping, 客户端回 pong 时立刻更新 conn.ping / 参与者 ping(见 on message);
// 这里再把最新值同步一次, 兜底参与者在 pong 之间才加入的情况。首次采样前 conn.ping = -1 → 名单里显示 null(客户端显示 —)
setInterval(() => {
  const now = Date.now();
  for (const c of conns) {
    if (c.ws.readyState !== 1) continue;
    send(c, { t: 'ping', ts: now });
    const p = room.participantOf(c); if (p && c.ping >= 0) p.ping = c.ping;
  }
}, 3000);

// 主循环: 10Hz 模拟 + 帧广播; 2Hz 名单
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  try { room.tick(now); } catch (e) { console.error('[tick] ' + e.message); }
  const fr = JSON.stringify(room.frame());
  for (const c of conns) {
    if (c.role === 'human' || c.role === 'robot' || c.role === 'admin') { try { if (c.ws.readyState === 1) c.ws.send(fr); } catch (e) { } }
  }
}, 100);
setInterval(() => {
  const t0 = Date.now();
  if (t0 - room.lastRoster >= 450 || room.rosterDirty) {
    room.lastRoster = t0; room.rosterDirty = false;
    const s = JSON.stringify(room.roster());
    for (const c of conns) { try { if (c.ws.readyState === 1) c.ws.send(s); } catch (e) { } }
  }
}, 200);
setInterval(() => { for (const c of conns) { const p = room.participantOf(c); if (p && c.ping >= 0) p.ping = c.ping; } }, 1000);

loadDb();
seasonAdmin();
server.listen(PORT, HOST, () => console.log('[roguedome] listening on ' + HOST + ':' + PORT + '  map: buildings=' + map.buildings.length + ' spawns=' + map.spawns.length + ' rest=' + T.rest + 'ms prep=' + T.prep + 'ms respawn=' + T.respawn + 'ms'));
process.on('SIGTERM', () => { try { saveNow(); } catch (e) { } process.exit(0); });
process.on('SIGINT', () => { try { saveNow(); } catch (e) { } process.exit(0); });

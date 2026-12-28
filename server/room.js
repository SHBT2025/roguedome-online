'use strict';
/*
 * ROGUE DOME 联机房间:单房间 / 人类抵抗军 vs 机器大军 / 无限波次
 * - 人类: 最多 maxHumans(默认 20), 在 5 栋可进入大楼的室内出生点随机出生, 无限复活(5 秒冷却)
 * - 机器 AI: 服务器模拟。数量随波次递增(数值与单机一致: 狗 150+60 甲 / 无人机 60), 全图随机巡逻(街道 + 各楼各层, 不蹲点),
 *   发现/被攻击后通知周围机器人支援与包抄; 每 3 分钟固定倒计时必来下一波(旧机器保留, 总数受 maxBots 限制), 清场只发奖励不切阶段
 * - 机器玩家(隐藏入口): 控制机器狗(背挂机枪 + 扑击, P 切第一/第三人称)或无人机, L 键呼叫周围机器人支援, 死亡后立刻从另一台机器身上复活
 * - 人类全灭(场上没有任何存活人类) → 人类失败, 从第 1 波重新开始
 * - 管理员: 上帝视角观察 / 踢人 / 改人数上限 / 调每一波机器数量 / 加减机器人 / 立即开波或重置
 */
const TAU = Math.PI * 2;
const DEG = Math.PI / 180;
const clamp = (v, a, b) => v < a ? a : (v > b ? b : v);
const r2 = v => Math.round(v * 100) / 100;
const r3 = v => Math.round(v * 1000) / 1000;

const CFG_DEF = { maxHumans: 20, baseDogs: 4, incDogs: 2, baseDrones: 2, incDrones: 1, maxBots: 80 };
const BOT_DEF = { DOG: { hp: 150, armor: 60, speedPatrol: 2.6, speedHunt: 5.4, lungeDmg: 38, mgDmg: 5, mgMax: 300 }, DRONE: { hp: 60, armor: 0, speedPatrol: 4.0, speedHunt: 9.5, boltDmg: 7 } };
// 街道固定弹药补给点(与单机 PICKUP_DEF 的弹药箱位置一致)
const STREET_STATIONS = [[3.5, 0, 48], [-12, 0, -12], [41, 0, -28], [-26, 0, 46], [32.5, 0, 24]];

class Room {
  constructor(map, timing, db, saveSoon) {
    this.map = map;
    this.timing = timing;
    this.db = db;
    this.saveSoon = saveSoon || (() => { });
    this.cfg = Object.assign({}, CFG_DEF);
    this.B = map.buildings;
    this.spawns = map.spawns;
    // 导航网格
    const nav = map.nav; this.navN = nav.n; this.navOx = nav.ox; this.navOz = nav.oz; this.navCs = nav.cs;
    const bin = Buffer.from(nav.g, 'base64').toString('latin1');
    this.g = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) this.g[i] = bin.charCodeAt(i) === 49 ? 1 : 0;
    this.streetCells = [];
    for (let iz = 0; iz < this.navN; iz++) for (let ix = 0; ix < this.navN; ix++) if (!this.g[iz * this.navN + ix]) this.streetCells.push([nav.ox + (ix + 0.5) * nav.cs, nav.oz + (iz + 0.5) * nav.cs]);
    // 碰撞盒空间哈希(用于视野 LOS)
    this.cols = map.cols;
    this.hs = 8; this.hn = 40; this.hox = -160; this.hoz = -160;
    this.hash = new Array(this.hn * this.hn); for (let i = 0; i < this.hash.length; i++) this.hash[i] = [];
    for (let i = 0; i < this.cols.length; i++) {
      const c = this.cols[i];
      const x0 = clamp(Math.floor((c[0] - this.hox) / this.hs), 0, this.hn - 1), x1 = clamp(Math.floor((c[3] - this.hox) / this.hs), 0, this.hn - 1);
      const z0 = clamp(Math.floor((c[2] - this.hoz) / this.hs), 0, this.hn - 1), z1 = clamp(Math.floor((c[5] - this.hoz) / this.hs), 0, this.hn - 1);
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) this.hash[z * this.hn + x].push(i);
    }
    this._stamp = new Int32Array(this.cols.length); this._stampId = 0;
    // A* 复用的缓冲
    const N = this.navN * this.navN;
    this._gS = new Float32Array(N); this._fS = new Float32Array(N); this._from = new Int32Array(N); this._st = new Uint8Array(N); this._heap = [];
    // 运行时状态
    this.nextPid = 1; this.nextBid = 1;
    this.conns = new Set();           // 所有 websocket 连接(由 app 维护)
    this.humans = new Map();          // pid -> H
    this.robots = new Map();          // pid -> R
    this.bots = new Map();            // bid -> B
    this.admins = new Map();          // cid -> conn (观察者)
    this.guestSeq = 1000;
    this.wave = 1; this.phase = 'waiting'; this.phaseEnd = 0;
    this.now = Date.now(); this.t0 = this.now;
    this.evQ = []; this.rosterDirty = true; this.lastRoster = 0;
    this.bc = null; this.sendTo = null;
    this.onChanged = null;
    this.lastWipeLog = 0;
    // 波次倒计时: 每 waveMs(默认 3 分钟) 无论上一波清没清完都会来下一波
    this.waveMs = timing.wave || 180000;
    this.nextWaveAt = 0;
    this.lastClearWave = 0;
    // 补给点: 每栋可进入大楼每层楼梯口一处 + 街道 5 处(人类与机器玩家通用)
    this.stations = [];
    for (const b of this.B) for (let k = 0; k < b.n; k++) { const l = b.landings[k]; this.stations.push({ id: this.stations.length, x: r2(l[0]), y: r2(l[1]), z: r2(l[2]), b: b.id, k }); }
    for (const s of STREET_STATIONS) this.stations.push({ id: this.stations.length, x: s[0], y: s[1], z: s[2], b: -1, k: 0 });
  }
  setTransport(bc, sendTo) { this.bc = bc; this.sendTo = sendTo; }
  ev(o) { this.evQ.push(Object.assign({ t: 'ev' }, o)); }
  msg(o) { this.evQ.push(o); }
  flushEv() { if (!this.evQ.length) return; const q = this.evQ; this.evQ = []; for (const m of q) { if (m._to) this.sendTo && this.sendTo(m._to, m); else this.bc && this.bc(m); } }
  setPhase(ph, end) { this.phase = ph; this.phaseEnd = end || 0; this.rosterDirty = true; }

  // ============================ 工具: 位置 / 楼宇 ============================
  floorY(bi, k) { const b = this.B[bi]; return b.Y0 + k * b.FH; }
  locate(x, y, z) {
    for (let i = 0; i < this.B.length; i++) {
      const b = this.B[i];
      if (x > b.rect[0] + 0.35 && x < b.rect[1] - 0.35 && z > b.rect[2] + 0.35 && z < b.rect[3] - 0.35 && y >= b.Y0 - 0.35 && y <= b.yR + 0.25) {
        const k = clamp(Math.round((y - b.Y0) / b.FH), 0, b.n - 1);
        return { bi: i, k };
      }
    }
    return { bi: -1, k: 0 };
  }
  // 视野: 3D 线段 vs 碰撞盒(空间哈希)
  los(ax, ay, az, bx, by, bz) {
    const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz);
    if (len < 0.2) return true;
    const inv = 1 / len, ux = dx * inv, uy = dy * inv, uz = dz * inv;
    const stamp = ++this._stampId; const st = this._stamp, h = this.hash, hn = this.hn, hs = this.hs, cols = this.cols;
    const steps = Math.max(1, Math.ceil(len / 4));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps, px = ax + dx * t, pz = az + dz * t;
      const cx = clamp(Math.floor((px - this.hox) / hs), 0, hn - 1), cz = clamp(Math.floor((pz - this.hoz) / hs), 0, hn - 1);
      const cell = h[cz * hn + cx];
      for (let k = 0; k < cell.length; k++) {
        const ci = cell[k]; if (st[ci] === stamp) continue; st[ci] = stamp;
        const c = cols[ci];
        // slab test
        let t0 = 0, t1 = 1, ok = true;
        if (Math.abs(ux) < 1e-9) { if (ax < c[0] || ax > c[3]) ok = false; }
        else { let a = (c[0] - ax) / ux, b2 = (c[3] - ax) / ux; if (a > b2) { const q = a; a = b2; b2 = q; } if (a > t0) t0 = a; if (b2 < t1) t1 = b2; if (t0 > t1) ok = false; }
        if (ok) {
          if (Math.abs(uy) < 1e-9) { if (ay < c[1] || ay > c[4]) ok = false; }
          else { let a = (c[1] - ay) / uy, b2 = (c[4] - ay) / uy; if (a > b2) { const q = a; a = b2; b2 = q; } if (a > t0) t0 = a; if (b2 < t1) t1 = b2; if (t0 > t1) ok = false; }
        }
        if (ok) {
          if (Math.abs(uz) < 1e-9) { if (az < c[2] || az > c[5]) ok = false; }
          else { let a = (c[2] - az) / uz, b2 = (c[5] - az) / uz; if (a > b2) { const q = a; a = b2; b2 = q; } if (a > t0) t0 = a; if (b2 < t1) t1 = b2; if (t0 > t1) ok = false; }
        }
        if (ok && t1 > 0.001 && t0 < 0.985) return false;
      }
    }
    return true;
  }
  // ============================ 工具: 街道 A* ============================
  cellIdx(x, z) { return clamp(Math.floor((z - this.navOz) / this.navCs), 0, this.navN - 1) * this.navN + clamp(Math.floor((x - this.navOx) / this.navCs), 0, this.navN - 1); }
  nearestFree(ix, iz) {
    const n = this.navN;
    if (!this.g[iz * n + ix]) return iz * n + ix;
    for (let r = 1; r < 8; r++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const x = ix + dx, z = iz + dz; if (x < 0 || z < 0 || x >= n || z >= n) continue; if (!this.g[z * n + x]) return z * n + x;
    }
    return -1;
  }
  gridClear(x0, z0, x1, z1) {
    const d = Math.hypot(x1 - x0, z1 - z0), n = Math.ceil(d / 0.9);
    for (let i = 1; i < n; i++) { const t = i / n; if (this.g[this.cellIdx(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t)]) return false; }
    return true;
  }
  astar(sx, sz, tx, tz) {
    const n = this.navN, cs = this.navCs;
    const s = this.nearestFree(this.cellIdx(sx, sz) % n, Math.floor(this.cellIdx(sx, sz) / n));
    const t = this.nearestFree(this.cellIdx(tx, tz) % n, Math.floor(this.cellIdx(tx, tz) / n));
    if (s < 0 || t < 0) return [[tx, tz]];
    if (s === t) return [[tx, tz]];
    const gS = this._gS, fS = this._fS, from = this._from, st = this._st, heap = this._heap;
    gS.fill(1e9); st.fill(0); heap.length = 0;
    const tix = t % n, tiz = (t / n) | 0;
    const push = i => { const h = heap; h.push(i); let k = h.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (fS[h[p]] <= fS[h[k]]) break; const q = h[p]; h[p] = h[k]; h[k] = q; k = p; } };
    const pop = () => { const h = heap, top = h[0], last = h.pop(); if (h.length) { h[0] = last; let k = 0; for (; ;) { const l = k * 2 + 1, r = l + 1; let m = k; if (l < h.length && fS[h[l]] < fS[h[m]]) m = l; if (r < h.length && fS[h[r]] < fS[h[m]]) m = r; if (m === k) break; const q = h[m]; h[m] = h[k]; h[k] = q; k = m; } } return top; };
    gS[s] = 0; fS[s] = 0; from[s] = -1; push(s);
    let found = false, it = 0;
    while (heap.length && it++ < 24000) {
      const c = pop(); if (st[c]) continue; st[c] = 1; if (c === t) { found = true; break; }
      const cx = c % n, cz = (c / n) | 0;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue; const x = cx + dx, z = cz + dz; if (x < 0 || z < 0 || x >= n || z >= n) continue;
        const ni = z * n + x; if (this.g[ni] || st[ni]) continue;
        if (dx && dz && (this.g[cz * n + x] || this.g[z * n + cx])) continue;
        const ng = gS[c] + (dx && dz ? 1.4142 : 1);
        if (ng < gS[ni]) { gS[ni] = ng; from[ni] = c; const ax = Math.abs(x - tix), az = Math.abs(z - tiz); fS[ni] = ng + ax + az - 0.5858 * Math.min(ax, az); push(ni); }
      }
    }
    if (!found) return [[tx, tz]];
    const cells = []; let c = t, guard = 0;
    while (c >= 0 && guard++ < 6000) { cells.push([this.navOx + (c % n + 0.5) * cs, this.navOz + (((c / n) | 0) + 0.5) * cs]); c = from[c]; }
    cells.reverse();
    cells.push([tx, tz]);
    // 视线拉直
    const out = []; let i = 0;
    while (i < cells.length - 1) {
      let j = Math.min(cells.length - 1, i + 30);
      while (j > i + 1 && !this.gridClear(cells[i][0], cells[i][1], cells[j][0], cells[j][1])) j--;
      out.push(cells[j]); i = j;
    }
    if (!out.length) out.push([tx, tz]);
    return out;
  }
  // 计算从 bot 当前位置到目标的路径点 [{x,y,z}]
  routeTo(bot, gx, gy, gz) {
    const rawCur = this.locate(bot.x, bot.y, bot.z), tgt = this.locate(gx, gy, gz);
    let cur = rawCur;
    const wps = [];
    // mapdata 里的 landings[k] 是 [x,y,z] 数组, 而 stepRoute 读的是 wp.x/wp.y/wp.z, 必须包成对象
    const lp = (bi, k) => { const l = this.B[bi].landings[k]; return { x: l[0], y: l[1], z: l[2] }; };
    // 门口过渡区: 狗刚出门/刚进门、位置还在门洞内(被 locate 判为街面)时, 按目标楼 0 层处理, 避免被 A* 拉回街上
    if (cur.bi < 0 && tgt.bi >= 0) {
      const tb = this.B[tgt.bi];
      const dOut = Math.hypot(bot.x - tb.doorOut[0], bot.z - tb.doorOut[1]);
      const dIn = Math.hypot(bot.x - tb.doorIn[0], bot.z - tb.doorIn[2]);
      if (Math.abs(bot.y - tb.Y0) < 1.3 && (dOut < 2.2 || dIn < 3.2)) cur = { bi: tgt.bi, k: 0 };
    }
    if (cur.bi >= 0 && cur.bi === tgt.bi) {
      const b = this.B[cur.bi];
      if (rawCur.bi < 0) wps.push({ x: b.doorIn[0], y: b.doorIn[1], z: b.doorIn[2] });   // 从门洞过渡区进楼: 先过门
      if (cur.k === tgt.k) { wps.push({ x: gx, y: this.floorY(cur.bi, tgt.k), z: gz }); return wps; }
      // 同一栋楼不同楼层: 走核心筒楼梯
      wps.push(lp(cur.bi, cur.k));
      const step = tgt.k > cur.k ? 1 : -1;
      for (let k = cur.k + step; k !== tgt.k + step; k += step) wps.push(lp(cur.bi, k));
      wps.push({ x: gx, y: this.floorY(cur.bi, tgt.k), z: gz });
      return wps;
    }
    let sx = bot.x, sz = bot.z;
    if (cur.bi >= 0) {
      const b = this.B[cur.bi];
      const di = Math.hypot(bot.x - b.doorIn[0], bot.z - b.doorIn[2]);
      if (!(cur.k === 0 && di < 3.0)) {          // 已在本层门口附近就不必再绕去楼梯口
        wps.push(lp(cur.bi, cur.k));
        for (let k = cur.k - 1; k >= 0; k--) wps.push(lp(cur.bi, k));
      }
      wps.push({ x: b.doorIn[0], y: b.doorIn[1], z: b.doorIn[2] });
      wps.push({ x: b.doorOut[0], y: 0, z: b.doorOut[1] });
      sx = b.doorOut[0]; sz = b.doorOut[1];
    }
    if (tgt.bi >= 0) {
      const b = this.B[tgt.bi];
      const sp = this.astar(sx, sz, b.doorOut[0], b.doorOut[1]);
      for (const p of sp) wps.push({ x: p[0], y: 0, z: p[1] });
      wps.push({ x: b.doorOut[0], y: 0, z: b.doorOut[1] });
      wps.push({ x: b.doorIn[0], y: b.doorIn[1], z: b.doorIn[2] });
      for (let k = 0; k <= tgt.k; k++) wps.push(lp(tgt.bi, k));
      wps.push({ x: gx, y: this.floorY(tgt.bi, tgt.k), z: gz });
    } else {
      const sp = this.astar(sx, sz, gx, gz);
      for (const p of sp) wps.push({ x: p[0], y: 0, z: p[1] });
      wps.push({ x: gx, y: 0, z: gz });
    }
    return wps;
  }
  // 是否正在楼梯中途(两楼层之间): 此时不要重算路径, 否则 locate() 取整会把狗拉回当前楼层
  stairTransit(b) {
    const cur = this.locate(b.x, b.y, b.z);
    if (cur.bi < 0) return false;
    const B = this.B[cur.bi], l0 = B.landings[0];
    if (Math.hypot(b.x - l0[0], b.z - l0[2]) > 1.6) return false;
    const rel = (b.y - B.Y0) / B.FH, fr = rel - Math.floor(rel);
    return fr > 0.12 && fr < 0.88;
  }

  // ============================ 参与者管理 ============================
  guestName() {
    for (let i = 0; i < 50; i++) {
      this.guestSeq = 1000 + ((this.guestSeq - 999) % 9000) + 1; if (this.guestSeq > 9999) this.guestSeq = 1001;
      const nm = '游客' + this.guestSeq;
      let used = false; for (const h of this.humans.values()) if (h.name === nm) used = true; for (const r of this.robots.values()) if (r.name === nm) used = true;
      if (!used) return nm;
    }
    return '游客' + (Date.now() % 10000);
  }
  displayName(conn) { return conn.user ? conn.user.name : conn.guestName; }
  humanCount() { return this.humans.size; }
  participantOf(conn) {
    if (conn.role === 'human') return this.humans.get(conn.pid) || null;
    if (conn.role === 'robot') return this.robots.get(conn.pid) || null;
    return null;
  }
  pickSpawn() {
    const arr = this.spawns; let best = null, bestD = -1;
    for (let i = 0; i < 14; i++) {
      const s = arr[(Math.random() * arr.length) | 0];
      let dmin = 1e9;
      for (const b of this.bots.values()) { if (!b.alive) continue; const d = Math.hypot(b.x - s.x, b.z - s.z) + Math.abs(b.y - s.y) * 2; if (d < dmin) dmin = d; }
      if (dmin > bestD) { bestD = dmin; best = s; }
      if (dmin > 11) break;
    }
    return best;
  }
  pickStreet(minDist, fromX, fromZ) {
    const cells = this.streetCells; let pick = null;
    for (let i = 0; i < 24; i++) {
      const c = cells[(Math.random() * cells.length) | 0];
      const x = c[0] + (Math.random() - 0.5) * 1.2, z = c[1] + (Math.random() - 0.5) * 1.2;
      pick = { x, z };
      if (fromX !== undefined) { if (Math.hypot(x - fromX, z - fromZ) >= (minDist || 25)) break; continue; }
      let ok = true; for (const h of this.humans.values()) if (h.alive && Math.hypot(h.x - x, h.z - z) < (minDist || 25)) { ok = false; break; }
      if (ok) break;
    }
    return pick;
  }
  // 随机巡逻目标: 机器军团不知道人类在哪出生, 只能全图随机游走(街道 ~55% / 室内 ~45%), 不蹲守固定点
  roamGoal(b) {
    const cur = this.locate(b.x, b.y, b.z);
    const pickIndoor = () => {
      let fallback = null, fbD = -1;
      for (let i = 0; i < 12; i++) {
        const s = this.spawns[(Math.random() * this.spawns.length) | 0];
        const sameB = cur.bi >= 0 && s.b === cur.bi;
        const dx = s.x - b.x, dz = s.z - b.z;
        // 同栋同层且就在脚边 → 跳过; 同栋楼较高概率放弃, 避免一直在同一栋楼里打转
        if (sameB && s.k === cur.k && Math.hypot(dx, dz) < 14) continue;
        if (sameB && Math.random() < 0.65) continue;
        const d = Math.hypot(dx, dz) + Math.abs(s.y - b.y) * 1.8;
        // 随机接受一个"够远"的候选(而不是永远选最远), 这样各栋楼/各层都能被巡逻到
        if (d >= 22 && Math.random() < 0.6) return { x: s.x, y: s.y, z: s.z };
        if (d > fbD) { fbD = d; fallback = { x: s.x, y: s.y, z: s.z }; }
      }
      return fallback;
    };
    if (Math.random() < 0.55 || !this.spawns.length) {
      const p = this.pickStreet(30, b.x, b.z);
      return { x: p.x, y: 0, z: p.z };
    }
    const t = pickIndoor();
    if (t) return t;
    const p = this.pickStreet(20, b.x, b.z);
    return { x: p.x, y: 0, z: p.z };
  }
  join(conn, team, kind) {
    if (conn.role) return { ok: false, err: '你已经在战场中,请先退出当前阵营' };
    const now = this.now;
    const name = conn.user ? conn.user.name : this.guestName();
    conn.guestName = name;
    if (team === 'human') {
      if (this.humans.size >= this.cfg.maxHumans) return { ok: false, err: '人类阵营已满员 (上限 ' + this.cfg.maxHumans + ' 人)' };
      const pid = this.nextPid++;
      const sp = this.pickSpawn();
      const H = { pid, conn, name, guest: !conn.user, reg: !!conn.user, kills: 0, deaths: 0, score: 0, hp: 100, shield: 50, alive: true, respawnAt: 0, lastHurt: now, x: sp.x, y: sp.y, z: sp.z, yaw: Math.random() * TAU, pitch: 0, ping: 0 };
      this.humans.set(pid, H); conn.role = 'human'; conn.pid = pid;
      if (this.phase === 'waiting') { this.wave = 1; this.setPhase('rest', now + this.timing.prep); }
      this.ev({ e: 'join', name, team: 'human', pid });
      this.ev({ e: 'spawn', pid, x: sp.x, y: sp.y, z: sp.z, yaw: H.yaw });
      if (conn.user) { const u = conn.user; if ((u.bestWave || 0) < this.wave) { u.bestWave = this.wave; this.saveSoon(); } }
      this.rosterDirty = true;
      return { ok: true, you: { pid, team: 'human', name, guest: H.guest }, spawn: { x: sp.x, y: sp.y, z: sp.z, yaw: H.yaw }, phase: this.phase, wave: this.wave };
    }
    if (team === 'robot') {
      if (kind !== 'drone') kind = 'dog';
      if (this.robots.size >= 24) return { ok: false, err: '机器阵营玩家已满 (24)' };
      const pid = this.nextPid++;
      const R = { pid, conn, name, guest: !conn.user, reg: !!conn.user, kind, kills: 0, deaths: 0, score: 0, alive: true, respawnAt: 0, botId: 0, ping: 0, ammo: kind === 'dog' ? BOT_DEF.DOG.mgMax : 0, supT: 0 };
      this.robots.set(pid, R); conn.role = 'robot'; conn.pid = pid;
      this.spawnRobotPlayerBot(R, now);
      this.ev({ e: 'join', name, team: 'robot', pid });
      this.rosterDirty = true;
      const bot = this.bots.get(R.botId);
      return { ok: true, you: { pid, team: 'robot', kind, name, guest: R.guest, ammo: R.ammo }, spawn: { x: bot.x, y: bot.y, z: bot.z, yaw: bot.yaw, bid: bot.bid } };
    }
    if (team === 'admin') {
      if (!conn.user || !conn.user.admin) return { ok: false, err: '需要管理员账号登录' };
      conn.role = 'admin'; conn.pid = 0; this.admins.set(conn.cid, conn);
      this.rosterDirty = true;
      return { ok: true, you: { pid: 0, team: 'admin', name: conn.user.name } };
    }
    return { ok: false, err: '未知阵营' };
  }
  removeParticipant(conn) {
    const now = this.now;
    if (conn.role === 'human') {
      const H = this.humans.get(conn.pid);
      if (H) { this.humans.delete(conn.pid); conn.role = null; conn.pid = 0; this.ev({ e: 'leave', name: H.name, team: 'human', pid: H.pid }); this.rosterDirty = true; this.checkHumansGone(now); }
    } else if (conn.role === 'robot') {
      const R = this.robots.get(conn.pid);
      if (R) { this.removeBot(R.botId); this.robots.delete(conn.pid); conn.role = null; conn.pid = 0; this.ev({ e: 'leave', name: R.name, team: 'robot', pid: R.pid }); this.rosterDirty = true; }
    } else if (conn.role === 'admin') {
      this.admins.delete(conn.cid); conn.role = null; this.rosterDirty = true;
    }
  }
  checkHumansGone(now) {
    if (this.humans.size === 0 && this.phase !== 'waiting') this.goWaiting(now);
  }
  goWaiting(now) {
    this.clearBots();
    // 等待期间 tick 不会执行复活, 但 resets respawnAt 让新人类加入后机器玩家能自动重新接入
    for (const r of this.robots.values()) { r.alive = false; r.botId = 0; r.respawnAt = now + this.timing.robotRespawn; }
    this.wave = 1; this.nextWaveAt = 0; this.lastClearWave = 0; this.setPhase('waiting', 0);
    this.ev({ e: 'waiting' });
  }
  // ============================ 机器人 ============================
  mkBot(kind, x, y, z, opt) {
    opt = opt || {};
    const dog = kind === 0, D = dog ? BOT_DEF.DOG : BOT_DEF.DRONE;
    const b = {
      bid: this.nextBid++, kind, ctrl: opt.ctrl || 0, waveBot: !!opt.waveBot,
      x, y, z, yaw: Math.random() * TAU, hp: D.hp, maxHp: D.hp, armor: D.armor, alive: true,
      state: 'patrol', targetPid: 0, lastSeen: null, lastSeenT: 0, alertT: 0,
      route: null, pi: 0, routeDest: null, repathT: 0, idleAt: 0, idleUntil: 0, searchUntil: 0,
      fireT: 0.8 + Math.random() * 1.6, lungeCD: 0.6 + Math.random(), lungeT: 0, lungeTarget: 0, lungeTo: null,
      alt: dog ? 0 : 5 + Math.random() * 2.5, flank: (this.nextBid % 2) ? 1 : -1, seed: Math.random() * 100,
      stuckT: 0, lastX: x, lastZ: z, lastPosT: this.now || Date.now()
    };
    this.bots.set(b.bid, b);
    return b;
  }
  spawnAI(kind, waveBot) {
    const p = this.pickStreet(24);
    const b = this.mkBot(kind, p.x, kind === 0 ? 0 : 5 + Math.random() * 2.5, p.z, { waveBot });
    this.ev({ e: 'spawn', kind, bid: b.bid, x: r2(b.x), y: r2(b.y), z: r2(b.z) });
    return b;
  }
  spawnRobotPlayerBot(R, now) {
    const p = this.pickStreet(26);
    const kind = R.kind === 'drone' ? 1 : 0;
    const b = this.mkBot(kind, p.x, kind === 0 ? 0 : 6 + Math.random() * 2, p.z, { ctrl: R.pid, waveBot: false });
    b.state = 'ctrl';
    R.botId = b.bid; R.alive = true; R.respawnAt = 0; R.supT = 0;
    if (kind === 0) R.ammo = BOT_DEF.DOG.mgMax;
    this.ev({ e: 'spawn', kind, bid: b.bid, x: r2(b.x), y: r2(b.y), z: r2(b.z), pid: R.pid, ammo: R.ammo || 0 });
    return b;
  }
  removeBot(bid) { const b = this.bots.get(bid); if (b) { b.alive = false; this.bots.delete(bid); } }
  clearBots() { this.bots.clear(); }
  waveCounts(w) {
    const c = this.cfg;
    let dogs = Math.max(0, c.baseDogs + c.incDogs * (w - 1));
    let drones = Math.max(0, c.baseDrones + c.incDrones * (w - 1));
    const cap = c.maxBots;
    if (dogs + drones > cap) { const scale = cap / (dogs + drones); dogs = Math.floor(dogs * scale); drones = cap - dogs; }
    if (cap >= 2) { if (dogs < 1 && c.baseDogs + c.incDogs >= 1) dogs = 1; if (drones < 1 && c.baseDrones + c.incDrones >= 1 && dogs + 1 <= cap) drones = 1; }
    return { dogs, drones };
  }
  startWave(now) {
    if (this.humans.size === 0) { this.goWaiting(now); return; }
    let cnt = this.waveCounts(this.wave);
    if (cnt.dogs + cnt.drones <= 0) cnt = { dogs: 1, drones: 0 }; // 管理员把数量全设为 0 时也至少来 1 只, 避免波次瞬间空转
    this.setPhase('wave', 0);
    for (let i = 0; i < cnt.dogs; i++) this.spawnAI(0, true);
    for (let i = 0; i < cnt.drones; i++) this.spawnAI(1, true);
    for (const h of this.humans.values()) { if (h.conn && h.conn.user) { const u = h.conn.user; if ((u.bestWave || 0) < this.wave) { u.bestWave = this.wave; this.saveSoon(); } } }
    this.nextWaveAt = now + this.waveMs; this.lastClearWave = 0;
    this.rosterDirty = true;
    this.ev({ e: 'wave', n: this.wave, dogs: cnt.dogs, drones: cnt.drones, nw: this.nextWaveAt });
  }
  // 倒计时到点: 无论场上还有没有旧机器, 新一波继续压上(总数不超过 maxBots)
  spawnNextWave(now) {
    if (this.humans.size === 0) { this.goWaiting(now); return; }
    this.wave++;
    const cnt = this.waveCounts(this.wave);
    const room = Math.max(0, this.cfg.maxBots - this.bots.size);
    let dogs = cnt.dogs, drones = cnt.drones;
    if (dogs + drones > room) {
      if (room <= 0) { dogs = 0; drones = 0; }
      else { dogs = Math.min(cnt.dogs, Math.max(0, Math.round(room * cnt.dogs / (dogs + drones)))); drones = Math.min(cnt.drones, room - dogs); if (dogs + drones < room) dogs = Math.min(cnt.dogs, room - drones); }
    }
    for (let i = 0; i < dogs; i++) this.spawnAI(0, true);
    for (let i = 0; i < drones; i++) this.spawnAI(1, true);
    for (const h of this.humans.values()) { if (h.conn && h.conn.user) { const u = h.conn.user; if ((u.bestWave || 0) < this.wave) { u.bestWave = this.wave; this.saveSoon(); } } }
    this.nextWaveAt = now + this.waveMs;
    this.rosterDirty = true;
    this.ev({ e: 'wave', n: this.wave, dogs, drones, nw: this.nextWaveAt });
  }
  // 当前场上的机器全部被肃清: 发奖励 + 播报, 但波次阶段继续, 倒计时到点照常来下一波
  clearWave(now) {
    if (this.lastClearWave === this.wave) return;
    this.lastClearWave = this.wave;
    const n = this.wave;
    this.ev({ e: 'clear', n, nw: this.nextWaveAt || 0 });
    // 过波奖励分：注册玩家也同步累计
    const bonus = 50 * n;
    for (const h of this.humans.values()) { h.score += bonus; if (h.conn && h.conn.user) { h.conn.user.score = (h.conn.user.score || 0) + bonus; this.saveSoon(); } }
    this.lastWipeLog = n;
    this.rosterDirty = true;
  }
  wipe(now) {
    this.ev({ e: 'wipe' });
    this.setPhase('gameover', now + this.timing.wipe);
  }
  resetGame(now) {
    this.clearBots();
    this.wave = 1; this.nextWaveAt = 0; this.lastClearWave = 0;
    for (const h of this.humans.values()) { h.kills = 0; h.deaths = 0; h.score = 0; h.hp = 100; h.shield = 50; h.alive = true; h.respawnAt = 0; const sp = this.pickSpawn(); h.x = sp.x; h.y = sp.y; h.z = sp.z; h.yaw = Math.random() * TAU; this.msg({ t: 'spawn', _to: h.conn, x: sp.x, y: sp.y, z: sp.z, yaw: h.yaw, reset: true }); }
    for (const r of this.robots.values()) { r.kills = 0; r.deaths = 0; r.score = 0; r.alive = false; r.botId = 0; r.respawnAt = now + this.timing.robotRespawn; }
    this.ev({ e: 'reset' });
    if (this.humans.size > 0) { this.setPhase('rest', now + this.timing.prep); this.ev({ e: 'rest', next: 1, left: this.timing.prep }); }
    else this.setPhase('waiting', 0);
    this.rosterDirty = true;
  }
  respawnHuman(h, now) {
    const sp = this.pickSpawn();
    h.x = sp.x; h.y = sp.y; h.z = sp.z; h.yaw = Math.random() * TAU; h.hp = 100; h.shield = 50; h.alive = true; h.lastHurt = now; h.respawnAt = 0;
    this.msg({ t: 'spawn', _to: h.conn, x: sp.x, y: sp.y, z: sp.z, yaw: h.yaw, respawn: true });
    this.rosterDirty = true;
  }
  damageHuman(h, dmg, src) {
    if (!h || !h.alive) return;
    const now = this.now;
    let d = dmg;
    if (h.shield > 0) { const a = Math.min(h.shield, d); h.shield -= a; d -= a; }
    h.hp -= d; h.lastHurt = now;
    if (h.hp <= 0) {
      h.hp = 0; h.alive = false; h.deaths++; h.respawnAt = now + this.timing.respawn;
      let by = 0, kind = '';
      if (src && src.bot) { kind = src.bot.kind === 0 ? 'dog' : 'drone'; if (src.bot.ctrl) { by = src.bot.ctrl; const R = this.robots.get(by); if (R) { R.kills++; R.score += 100; if (R.conn && R.conn.user) { R.conn.user.kills = (R.conn.user.kills || 0) + 1; R.conn.user.score = (R.conn.user.score || 0) + 100; this.saveSoon(); } } } }
      if (h.conn && h.conn.user) { h.conn.user.deaths = (h.conn.user.deaths || 0) + 1; this.saveSoon(); }
      this.ev({ e: 'killhuman', pid: h.pid, by, kind, x: r2(h.x), y: r2(h.y), z: r2(h.z) });
      this.rosterDirty = true;
    }
  }
  damageBot(bot, rawDmg, byPid, zone) {
    if (!bot || !bot.alive) return;
    const now = this.now;
    // 被人类攻击: 通知附近队友(38m)赶来支援包抄
    const byH = byPid ? this.humans.get(byPid) : null;
    if (byH && byH.alive) {
      for (const o of this.bots.values()) {
        if (o === bot || !o.alive || o.ctrl) continue;
        if (Math.hypot(o.x - bot.x, o.z - bot.z) > 38) continue;
        if (o.state === 'hunt' && o.targetPid === byH.pid && now - o.lastSeenT < 1200) continue;
        o.state = 'hunt'; o.targetPid = byH.pid; o.lastSeen = { x: byH.x, y: byH.y, z: byH.z }; o.lastSeenT = now; o.alertT = now; o.repathT = 0; o.route = null; o.idleUntil = 0;
      }
    }
    let dmg = clamp(rawDmg, 1, 110);
    if (bot.kind === 0) {
      if (bot.armor > 0) {
        bot.armor -= dmg; dmg *= 0.55;
        if (bot.armor <= 0) { bot.armor = 0; }
      } else if (zone === 'core') dmg *= 1.85;
      else if (zone === 'head') dmg *= 1.6;
    } else if (zone === 'rotor') dmg *= 1.15;
    bot.hp -= dmg;
    if (bot.hp <= 0) {
      bot.hp = 0; bot.alive = false; bot.deadAt = this.now;
      const ctrl = bot.ctrl;
      this.bots.delete(bot.bid);
      if (ctrl) {
        const R = this.robots.get(ctrl);
        if (R) { R.alive = false; R.botId = 0; R.respawnAt = this.now + this.timing.robotRespawn; R.deaths++; this.rosterDirty = true; }
      }
      const H = byPid ? this.humans.get(byPid) : null;
      if (H) { H.kills++; H.score += 100; if (H.conn && H.conn.user) { H.conn.user.kills = (H.conn.user.kills || 0) + 1; H.conn.user.score = (H.conn.user.score || 0) + 100; this.saveSoon(); } }
      this.ev({ e: 'killbot', id: bot.bid, by: byPid || 0, kind: bot.kind, ctrl, x: r2(bot.x), y: r2(bot.y), z: r2(bot.z) });
      this.rosterDirty = true;
    }
  }
  // 人类客户端上报命中(带距离/频率/数值校验)
  hit(conn, m) {
    if (conn.role !== 'human') return;
    const H = this.humans.get(conn.pid); if (!H || !H.alive) return;
    const bot = this.bots.get(m.id | 0); if (!bot || !bot.alive) return;
    const dmg = +m.dmg; if (!isFinite(dmg) || dmg <= 0 || dmg > 110) return;
    const zone = (m.zone === 'core' || m.zone === 'head' || m.zone === 'rotor' || m.zone === 'armor') ? m.zone : 'body';
    // 距离校验(单机武器最远 260m,光剑近战;留余量)
    const d = Math.hypot(bot.x - H.x, bot.z - H.z) + Math.abs(bot.y - H.y) * 0.7;
    if (d > 280) return;
    // 频率/累计伤害窗口: 每 200ms 最多 260 基础伤害
    const now = this.now; H.dmgWin = H.dmgWin || [];
    while (H.dmgWin.length && now - H.dmgWin[0][0] > 200) H.dmgWin.shift();
    let sum = 0; for (const w of H.dmgWin) sum += w[1];
    if (sum + dmg > 260) return;
    H.dmgWin.push([now, dmg]);
    H.lastSeenT = now;
    this.damageBot(bot, dmg, H.pid, zone);
  }
  // 机器玩家攻击
  atk(conn, m) {
    if (conn.role !== 'robot') return;
    const R = this.robots.get(conn.pid); if (!R || !R.alive) return;
    const bot = this.bots.get(R.botId); if (!bot || !bot.alive) return;
    const now = this.now;
    const tgt = this.humans.get((m.target | 0));
    const tx = +m.x, ty = +m.y, tz = +m.z; // 瞄准点(未命中目标时做特效)
    if (bot.kind === 0) {
      // 背挂小口径机枪: 按住连发, 弹药由服务器结算(每发回执当前余弹)
      if (m.w === 'mg') {
        if (bot.mgT > 0) return;
        if (R.ammo <= 0) { this.msg({ t: 'ammo', _to: conn, a: 0, max: BOT_DEF.DOG.mgMax, dry: 1 }); return; }
        bot.mgT = 0.09; R.ammo--;
        const from = [r2(bot.x), r2(bot.y + 1.14), r2(bot.z)];
        let hit = false, hx = bot.x, hy = bot.y + 1.0, hz = bot.z;
        if (tgt && tgt.alive) {
          const dh = Math.hypot(tgt.x - bot.x, tgt.z - bot.z), dy = Math.abs(tgt.y - bot.y);
          const aimOk = isFinite(tx) && isFinite(ty) && isFinite(tz) && Math.hypot(tx - tgt.x, ty - (tgt.y + 1.0), tz - tgt.z) <= 2.0;
          if (dh <= 32 && dy <= 10 && aimOk && this.los(bot.x, bot.y + 1.14, bot.z, tgt.x, tgt.y + 1.05, tgt.z)) { hit = true; hx = tgt.x; hy = tgt.y + 1.05; hz = tgt.z; }
        }
        if (!hit) {
          if (isFinite(tx) && isFinite(ty) && isFinite(tz)) { hx = clamp(tx, -170, 170); hy = clamp(ty, 0, 80); hz = clamp(tz, -170, 170); }
          else { hx = bot.x + Math.sin(bot.yaw) * 24; hy = bot.y + 1.0; hz = bot.z + Math.cos(bot.yaw) * 24; }
        }
        this.ev({ e: 'fx', f: 'mg', id: bot.bid, ctrl: R.pid, x: from[0], y: from[1], z: from[2], tx: r2(hx), ty: r2(hy), tz: r2(hz), hit: hit ? 1 : 0, tp: hit ? tgt.pid : 0 });
        if (hit) this.damageHuman(tgt, BOT_DEF.DOG.mgDmg, { bot });
        this.msg({ t: 'ammo', _to: conn, a: R.ammo, max: BOT_DEF.DOG.mgMax });
        return;
      }
      // 扑击(撞击): 命中附带击退标记 tp
      if (bot.lungeCD > 0) return;
      bot.lungeCD = 2.4;
      const from = [r2(bot.x), r2(bot.y + 0.8), r2(bot.z)];
      if (!tgt || !tgt.alive) { this.ev({ e: 'fx', f: 'lunge', id: bot.bid, ctrl: R.pid, x: from[0], y: from[1], z: from[2], tx: isFinite(tx) ? tx : bot.x, ty: isFinite(ty) ? ty : 0.5, tz: isFinite(tz) ? tz : bot.z, hit: 0 }); return; }
      const dh = Math.hypot(tgt.x - bot.x, tgt.z - bot.z), dy = Math.abs(tgt.y - bot.y);
      if (dh > 4.2 || dy > 2.6) { this.ev({ e: 'fx', f: 'lunge', id: bot.bid, ctrl: R.pid, x: from[0], y: from[1], z: from[2], tx: r2(tgt.x), ty: r2(tgt.y + 0.6), tz: r2(tgt.z), hit: 0 }); return; }
      this.ev({ e: 'fx', f: 'lunge', id: bot.bid, ctrl: R.pid, x: from[0], y: from[1], z: from[2], tx: r2(tgt.x), ty: r2(tgt.y + 0.6), tz: r2(tgt.z), hit: 1, tp: tgt.pid });
      this.damageHuman(tgt, BOT_DEF.DOG.lungeDmg, { bot });
    } else {
      if (bot.fireT > 0) return;
      bot.fireT = 0.95;
      const from = [r2(bot.x), r2(bot.y), r2(bot.z)];
      if (!tgt || !tgt.alive) { this.ev({ e: 'fx', f: 'bolt', id: bot.bid, ctrl: R.pid, k: 'drone', x: from[0], y: from[1], z: from[2], tx: isFinite(tx) ? tx : bot.x + Math.sin(bot.yaw) * 10, ty: isFinite(ty) ? ty : 1, tz: isFinite(tz) ? tz : bot.z + Math.cos(bot.yaw) * 10, hit: 0 }); return; }
      const d = Math.hypot(tgt.x - bot.x, tgt.z - bot.z, tgt.y + 1.1 - bot.y);
      let vis = d < 26;
      if (vis && d > 4) vis = this.los(bot.x, bot.y, bot.z, tgt.x, tgt.y + 1.2, tgt.z);
      if (!vis) { this.ev({ e: 'fx', f: 'bolt', id: bot.bid, ctrl: R.pid, k: 'drone', x: from[0], y: from[1], z: from[2], tx: r2(tgt.x), ty: r2(tgt.y + 1.2), tz: r2(tgt.z), hit: 0 }); return; }
      this.ev({ e: 'fx', f: 'bolt', id: bot.bid, ctrl: R.pid, k: 'drone', x: from[0], y: from[1], z: from[2], tx: r2(tgt.x), ty: r2(tgt.y + 1.2), tz: r2(tgt.z), hit: 1 });
      this.damageHuman(tgt, BOT_DEF.DRONE.boltDmg, { bot });
    }
  }
  // L 键: 机器玩家发信号呼叫周围机器人
  sig(conn) {
    if (conn.role !== 'robot') return;
    const R = this.robots.get(conn.pid); if (!R || !R.alive) return;
    const bot = this.bots.get(R.botId); if (!bot || !bot.alive) return;
    const now = this.now;
    this.ev({ e: 'fx', f: 'sig', id: bot.bid, ctrl: R.pid, x: r2(bot.x), y: r2(bot.y + 1.5), z: r2(bot.z) });
    let n = 0; const RAD = 46;
    // 找信号点附近最近的人类, 把位置告诉周围机器人
    let nearH = null, nd = 30;
    for (const h of this.humans.values()) if (h.alive) { const d = Math.hypot(h.x - bot.x, h.z - bot.z); if (d < nd) { nd = d; nearH = h; } }
    for (const o of this.bots.values()) {
      if (!o.alive || o.ctrl || o === bot) continue;
      const d = Math.hypot(o.x - bot.x, o.z - bot.z);
      if (d > RAD) continue;
      o.state = 'hunt'; o.targetPid = nearH ? nearH.pid : 0;
      o.lastSeen = nearH ? { x: nearH.x, y: nearH.y, z: nearH.z } : { x: bot.x, y: bot.y, z: bot.z };
      o.lastSeenT = now; o.repathT = 0; o.route = null; o.alertT = now; o.idleUntil = 0;
      n++;
    }
    this.msg({ t: 'ev', e: 'sigack', _to: conn, n });
  }
  // 补给点: 校验玩家确实在补给点旁后补弹(人类由服务器回执、客户端补满步枪; 机器玩家由服务器结算机枪弹药)
  sup(conn) {
    const now = this.now;
    let ent = null, kind = '', R = null;
    if (conn.role === 'human') { const h = this.humans.get(conn.pid); if (!h || !h.alive) return; ent = h; kind = 'human'; }
    else if (conn.role === 'robot') { R = this.robots.get(conn.pid); if (!R || !R.alive) return; const b = this.bots.get(R.botId); if (!b || !b.alive) return; ent = b; kind = 'robot'; }
    else return;
    const lastT = kind === 'human' ? ent.supT : R.supT;
    if (lastT && now - lastT < 1000) return;
    let sid = -1;
    for (const s of this.stations) { if (Math.hypot(ent.x - s.x, ent.z - s.z) <= 2.1 && Math.abs(ent.y - s.y) <= 1.8) { sid = s.id; break; } }
    if (sid < 0) { this.msg({ t: 'sup', _to: conn, ok: 0 }); return; }
    if (kind === 'human') { ent.supT = now; this.msg({ t: 'sup', _to: conn, ok: 1, team: 'human', id: sid }); }
    else { R.supT = now; R.ammo = BOT_DEF.DOG.mgMax; this.msg({ t: 'ammo', _to: conn, a: R.ammo, max: BOT_DEF.DOG.mgMax, sup: 1, id: sid }); }
  }
  // 管理员命令
  admin(conn, m) {
    if (!conn.user || !conn.user.admin || conn.role !== 'admin') return;
    const now = this.now, cmd = m.cmd;
    const num = (v, a, b, d) => { const x = +v; return isFinite(x) ? clamp(Math.round(x), a, b) : d; };
    if (cmd === 'setmax') {
      this.cfg.maxHumans = num(m.v, 1, 64, this.cfg.maxHumans);
      this.ev({ e: 'sys', msg: '管理员将人类上限设为 ' + this.cfg.maxHumans + ' 人' }); this.rosterDirty = true;
    } else if (cmd === 'setcfg') {
      const c = this.cfg;
      c.baseDogs = num(m.baseDogs, 0, 60, c.baseDogs); c.incDogs = num(m.incDogs, 0, 20, c.incDogs);
      c.baseDrones = num(m.baseDrones, 0, 40, c.baseDrones); c.incDrones = num(m.incDrones, 0, 10, c.incDrones);
      c.maxBots = num(m.maxBots, 1, 120, c.maxBots);
      this.ev({ e: 'sys', msg: '管理员调整了波次配置: 狗 ' + c.baseDogs + '+' + c.incDogs + '×(波-1), 无人机 ' + c.baseDrones + '+' + c.incDrones + '×(波-1), 总上限 ' + c.maxBots }); this.rosterDirty = true;
    } else if (cmd === 'addbot') {
      const kind = m.kind === 'drone' ? 1 : 0;
      this.spawnAI(kind, this.phase === 'wave');
      this.rosterDirty = true;
    } else if (cmd === 'delbot') {
      const kind = m.kind === 'drone' ? 1 : 0; let victim = null;
      for (const b of this.bots.values()) { if (!b.alive || b.ctrl || b.kind !== kind) continue; if (!victim || b.waveBot) victim = b; }
      if (victim) { victim.alive = false; this.bots.delete(victim.bid); this.ev({ e: 'killbot', id: victim.bid, by: 0, kind: victim.kind, ctrl: 0, x: r2(victim.x), y: r2(victim.y), z: r2(victim.z), silent: 1 }); this.rosterDirty = true; }
    } else if (cmd === 'kick') {
      const pid = m.pid | 0; let target = null, team = '';
      if (this.humans.has(pid)) { target = this.humans.get(pid); team = 'human'; } else if (this.robots.has(pid)) { target = this.robots.get(pid); team = 'robot'; }
      if (target) {
        const c2 = target.conn;
        this.msg({ t: 'ev', e: 'kicked', _to: c2, reason: '你已被管理员移出战场' });
        this.removeParticipant(c2);
        this.ev({ e: 'sys', msg: '管理员将 ' + target.name + ' 移出了战场' });
      }
    } else if (cmd === 'startwave') {
      if (this.phase === 'gameover') this.resetGame(now);
      else if (this.humans.size > 0) { if (this.phase === 'wave') this.spawnNextWave(now); else this.startWave(now); }
    } else if (cmd === 'reset') {
      if (this.humans.size > 0) this.resetGame(now); else this.goWaiting(now);
    } else if (cmd === 'rest') {
      if (this.phase === 'rest') this.phaseEnd = now + clamp((+m.sec || 5) * 1000, 0, 600000);
    }
  }
  // ============================ 每帧逻辑(10Hz) ============================
  tick(now) {
    const dt = clamp((now - (this.now || now)) / 1000, 0.001, 0.25);
    this.now = now;
    // 阶段切换
    if (this.phase === 'waiting') {
      if (this.humans.size > 0) { this.wave = 1; this.setPhase('rest', now + this.timing.prep); this.ev({ e: 'rest', next: 1, left: this.timing.prep }); }
    } else if (this.phase === 'rest') {
      if (now >= this.phaseEnd) this.startWave(now);
    } else if (this.phase === 'wave') {
      if (this.nextWaveAt && now >= this.nextWaveAt) this.spawnNextWave(now);
    } else if (this.phase === 'gameover') {
      if (now >= this.phaseEnd) this.resetGame(now);
    }
    const active = this.phase === 'wave' || this.phase === 'rest';
    const hunting = active;
    // 人类护盾回复 / 复活
    if (this.phase !== 'gameover' && this.humans.size > 0) {
      for (const h of this.humans.values()) {
        if (!h.alive) { if (now >= h.respawnAt) this.respawnHuman(h, now); continue; }
        if (now - h.lastHurt > 4500 && h.shield < 50) h.shield = Math.min(50, h.shield + 22 * dt);
      }
    }
    // 机器玩家复活: 从另一台机器身上重新出来
    if (this.phase !== 'waiting' && this.phase !== 'gameover') {
      for (const R of this.robots.values()) {
        if (!R.alive && R.respawnAt && now >= R.respawnAt) { const b = this.spawnRobotPlayerBot(R, now); }
      }
    }
    // 机器人 AI(玩家控制的机体不跑 AI, 但攻击冷却必须同样随时间递减)
    if (hunting) for (const b of this.bots.values()) {
      if (!b.alive) continue;
      if (!b.ctrl) this.botTick(b, dt, now);
      else { if (b.fireT > 0) b.fireT -= dt; if (b.lungeCD > 0) b.lungeCD -= dt; if (b.mgT > 0) b.mgT -= dt; }
    }
    // 波次清除检查
    if (this.phase === 'wave') {
      let waveAlive = 0, anyAlive = 0;
      for (const b of this.bots.values()) { if (b.alive) { anyAlive++; if (b.waveBot) waveAlive++; } }
      if (waveAlive === 0) this.clearWave(now);
    }
    // 人类全灭检查
    if ((this.phase === 'wave' || this.phase === 'rest') && this.humans.size > 0) {
      let anyAlive = false; for (const h of this.humans.values()) if (h.alive) { anyAlive = true; break; }
      if (!anyAlive) this.wipe(now);
    }
    this.flushEv();
  }
  botTick(b, dt, now) {
    // 冷却
    if (b.fireT > 0) b.fireT -= dt; if (b.lungeCD > 0) b.lungeCD -= dt;
    // 突进中: 直线扑向目标点
    if (b.lungeT > 0) {
      b.lungeT -= dt;
      const to = b.lungeTo; if (to) {
        const dx = to.x - b.x, dz = to.z - b.z, d = Math.hypot(dx, dz);
        if (d > 0.05) { const st = Math.min(10.5 * dt, d); b.x += dx / d * st; b.z += dz / d * st; b.yaw = Math.atan2(dx, dz); }
      }
      if (b.lungeT <= 0) {
        const t = this.humans.get(b.lungeTarget);
        if (t && t.alive && Math.hypot(t.x - b.x, t.z - b.z) < 2.5 && Math.abs(t.y - b.y) < 2.2) this.damageHuman(t, BOT_DEF.DOG.lungeDmg, { bot: b });
        b.lungeT = 0; b.route = null; b.repathT = 0;
      }
      return;
    }
    // 侦测
    let seen = null;
    for (const h of this.humans.values()) {
      if (!h.alive) continue;
      const dx = h.x - b.x, dz = h.z - b.z, dy = h.y - b.y, dh = Math.hypot(dx, dz);
      if (b.kind === 0) { if (dh > 14 || Math.abs(dy) > 3.2) continue; }
      else { if (dh > 21 || Math.abs(dy) > 9.5) continue; }
      if (dh > 4.5 && !this.los(b.x, b.y + 1.0, b.z, h.x, h.y + 1.3, h.z)) continue;
      seen = h; break;
    }
    if (seen) {
      if (b.state !== 'hunt' || b.targetPid !== seen.pid) { b.state = 'hunt'; b.targetPid = seen.pid; b.repathT = 0; }
      b.lastSeen = { x: seen.x, y: seen.y, z: seen.z }; b.lastSeenT = now;
      // 通知周围机器人一起包抄
      for (const o of this.bots.values()) {
        if (o === b || !o.alive || o.ctrl) continue;
        if (Math.hypot(o.x - b.x, o.z - b.z) > 27) continue;
        if (o.state === 'hunt' && o.targetPid === seen.pid && now - o.lastSeenT < 1200) continue;
        o.state = 'hunt'; o.targetPid = seen.pid; o.lastSeen = { x: seen.x, y: seen.y, z: seen.z }; o.lastSeenT = now; o.alertT = now; o.repathT = 0; o.route = null; o.idleUntil = 0;
      }
    }
    let gx, gy, gz, urgent = false;
    if (b.state === 'hunt') {
      const h = this.humans.get(b.targetPid);
      const visible = seen && (seen.pid === b.targetPid || !b.targetPid);
      if (visible) { b.targetPid = seen.pid; }
      const ls = b.lastSeen;
      if (!h && !ls) { b.state = 'patrol'; b.route = null; b.repathT = 0; }
      else if (!ls) { b.state = 'patrol'; b.route = null; }
      else if (!visible && h && now - b.lastSeenT > 5500) {
        // 跟丢: 在最后目击点附近搜索
        b.state = 'search'; b.searchUntil = now + 9000; b.targetPid = 0; b.route = null; b.repathT = 0; b.idleUntil = 0;
      } else {
        // 追击目标点: 看见时用真实位置, 增援包抄时在最后目击点周围取一个包抄偏移点
        // 包抄点每个"最后目击点"只算一次(不随狗的位置旋转), 且必须与目击点同楼同层/可走, 否则直接去真实目击点
        let tx = ls.x, ty = ls.y, tz = ls.z;
        if (!visible && h && now - b.alertT < 9000) {
          const fp = b.flankPt;
          if (!fp || Math.abs(fp.sx - ls.x) > 0.6 || Math.abs(fp.sz - ls.z) > 0.6) {
            const dx = ls.x - b.x, dz = ls.z - b.z, d = Math.hypot(dx, dz) || 1;
            const px = -dz / d, pz = dx / d, off = 2.6 * b.flank;
            const ox = ls.x + px * off, oz = ls.z + pz * off;
            const tl = this.locate(ls.x, ls.y, ls.z), ol = this.locate(ox, ls.y, oz);
            const ok = d < 20 && ol.bi === tl.bi && ol.k === tl.k && (ol.bi >= 0 || !this.g[this.cellIdx(ox, oz)]);
            b.flankPt = ok ? { x: ox, z: oz, sx: ls.x, sz: ls.z } : { x: ls.x, z: ls.z, sx: ls.x, sz: ls.z };
          }
          tx = b.flankPt.x; tz = b.flankPt.z;
        }
        gx = tx; gy = ty; gz = tz; urgent = true;
        // 攻击判定(仅直接看见)
        if (visible && seen) {
          const dh = Math.hypot(b.x - h.x, b.z - h.z), dy = Math.abs(b.y - h.y);
          if (b.kind === 0) {
            if (dh < 3.3 && dy < 1.9 && b.lungeCD <= 0) {
              b.lungeCD = 2.4; b.lungeT = 0.34; b.lungeTarget = h.pid; b.lungeTo = { x: h.x, z: h.z };
              this.ev({ e: 'fx', f: 'lunge', id: b.bid, x: r2(b.x), y: r2(b.y + 0.8), z: r2(b.z), tx: r2(h.x), ty: r2(h.y + 0.6), tz: r2(h.z), hit: 1 });
              return;
            }
          } else {
            if (dh < 24 && dy < 12 && b.fireT <= 0) {
              b.fireT = 1.4 + Math.random() * 1.0;
              this.ev({ e: 'fx', f: 'bolt', id: b.bid, k: 'drone', x: r2(b.x), y: r2(b.y), z: r2(b.z), tx: r2(h.x), ty: r2(h.y + 1.2), tz: r2(h.z), hit: 1 });
              if (Math.random() < 0.8) this.damageHuman(h, BOT_DEF.DRONE.boltDmg, { bot: b });
            }
          }
        }
      }
    } else if (b.state === 'search') {
      if (now >= b.searchUntil) { b.state = 'patrol'; b.route = null; b.repathT = 0; b.idleUntil = 0; }
      else if (!b.route) {
        // 在最后目击点附近随机搜一个室内点或街道点(不针对出生点蹲守): 室内点在 3~26m 内任意挑一个, 否则去街道
        let tgt = null;
        const ls = b.lastSeen;
        if (ls && Math.random() < 0.55) {
          for (let i = 0; i < 12; i++) {
            const s = this.spawns[(Math.random() * this.spawns.length) | 0];
            const d = Math.hypot(s.x - ls.x, s.z - ls.z) + Math.abs(s.y - ls.y) * 2;
            if (d > 3 && d < 26) { tgt = { x: s.x, y: s.y, z: s.z }; break; }
          }
        }
        if (!tgt) { const p = this.pickStreet(8, ls ? ls.x : b.x, ls ? ls.z : b.z); tgt = { x: p.x, z: p.z, y: 0 }; }
        if (tgt) { b.routeDest = { x: tgt.x, y: tgt.y || 0, z: tgt.z }; b.route = b.kind === 0 ? this.routeTo(b, tgt.x, tgt.y || 0, tgt.z) : null; b.pi = 0; b.repathT = now + 1600; if (b.kind === 1) { b.alt = clamp((tgt.y || 0) + 5.5, 5, 15); b.droneGoal = { x: tgt.x, z: tgt.z }; } }
      }
      if (b.kind === 0 && b.route) { if (this.stepRoute(b, dt, BOT_DEF.DOG.speedPatrol)) { b.route = null; } }
      else if (b.kind === 1 && b.droneGoal) { this.flyDrone(b, b.droneGoal.x, b.alt, b.droneGoal.z, BOT_DEF.DRONE.speedPatrol, dt); if (Math.hypot(b.x - b.droneGoal.x, b.z - b.droneGoal.z) < 1.2) { b.droneGoal = null; b.route = null; } }
      return;
    } else {
      // 巡逻: 机器军团不知道人类在哪出生 —— 全图随机游走(街道 + 各楼各层), 不蹲守任何固定点
      if (!b.route && !b.droneGoal && !b.idleUntil) b.idleUntil = now + 300 + Math.random() * 800;
      if (!b.route && !b.droneGoal && b.idleUntil && now >= b.idleUntil) {
        b.idleUntil = 0;
        if (b.kind === 0) {
          const tgt = this.roamGoal(b);
          b.routeDest = tgt; b.route = this.routeTo(b, tgt.x, tgt.y, tgt.z); b.pi = 0;
        } else {
          let tgt = null;
          if (Math.random() < 0.45 && this.spawns.length) { const s = this.spawns[(Math.random() * this.spawns.length) | 0]; tgt = { x: s.x, y: s.y, z: s.z }; }
          else { const p = this.pickStreet(12, b.x, b.z); tgt = { x: p.x, y: 0, z: p.z }; }
          b.routeDest = tgt; b.droneGoal = { x: tgt.x, z: tgt.z }; b.alt = clamp(Math.max(5, tgt.y + 5.5), 5, 16);
        }
        b.repathT = 0;
      }
      if (b.kind === 0) {
        if (b.route) { const arrived = this.stepRoute(b, dt, BOT_DEF.DOG.speedPatrol); if (arrived) { b.route = null; b.idleUntil = now + 300 + Math.random() * 800; } }
      } else if (b.droneGoal) {
        this.flyDrone(b, b.droneGoal.x, b.alt, b.droneGoal.z, BOT_DEF.DRONE.speedPatrol, dt);
        if (Math.hypot(b.x - b.droneGoal.x, b.z - b.droneGoal.z) < 1.5) { b.droneGoal = null; b.idleUntil = now + 500 + Math.random() * 1000; }
      }
      return;
    }
    // hunt 状态下的移动
    if (gx !== undefined) {
      if (b.kind === 0) {
        // 路径重算
        const rd = b.routeDest;
        const moved = !rd || Math.hypot(rd.x - gx, rd.z - gz) > 3.2 || Math.abs((rd.y || 0) - gy) > 1.5;
        // 只在没有路径或目标明显移动时重算; 楼梯中途不打断(否则会被拉回取整楼层来回振荡)
        if ((!b.route || moved) && !this.stairTransit(b)) {
          b.repathT = now + (urgent ? 650 : 1300);
          b.routeDest = { x: gx, y: gy, z: gz }; b.route = this.routeTo(b, gx, gy, gz); b.pi = 0;
        }
        if (b.route) { const arrived = this.stepRoute(b, dt, BOT_DEF.DOG.speedHunt); if (arrived) { b.route = null; if (b.state === 'hunt' && b.lastSeen && Math.hypot(b.x - b.lastSeen.x, b.z - b.lastSeen.z) < 2.6 && !(seen)) { /* 到了最后目击点没看到人: 等一会再转搜索 */ } } }
      } else {
        const ty = clamp(gy + 3.3, 3.4, 26);
        this.flyDrone(b, gx, ty, gz, BOT_DEF.DRONE.speedHunt, dt);
      }
    }
  }
  stepRoute(b, dt, speed) {
    const route = b.route; if (!route || b.pi >= route.length) return true;
    const wp = route[b.pi];
    const dx = wp.x - b.x, dz = wp.z - b.z, dy = wp.y - b.y, dh = Math.hypot(dx, dz);
    if (dh > 0.06) {
      const st = Math.min(speed * dt, dh);
      b.x += dx / dh * st; b.z += dz / dh * st;
      const want = Math.atan2(dx, dz); let d = want - b.yaw; while (d > Math.PI) d -= TAU; while (d < -Math.PI) d += TAU;
      b.yaw += d * clamp(9 * dt, 0, 1);
    }
    if (Math.abs(dy) > 0.05) { const vs = Math.min(2.7 * dt, Math.abs(dy)); b.y += Math.sign(dy) * vs; }
    if (dh < 0.4 && Math.abs(dy) < 0.5) { b.pi++; if (b.pi >= route.length) { b.route = null; b.pi = 0; return true; } }
    return false;
  }
  flyDrone(b, tx, ty, tz, speed, dt) {
    const dx = tx - b.x, dy = ty - b.y, dz = tz - b.z, d = Math.hypot(dx, dy, dz);
    if (d < 0.02) return;
    const st = Math.min(speed * dt, d);
    b.x += dx / d * st; b.y += dy / d * st; b.z += dz / d * st;
    const hd = Math.hypot(dx, dz);
    if (hd > 0.1) { const want = Math.atan2(dx, dz); let a = want - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU; b.yaw += a * clamp(7 * dt, 0, 1); }
    b.y = clamp(b.y, 2.2, 34);
  }
  // 客户端位置上报
  pos(conn, m) {
    const now = this.now;
    if (conn.role === 'human') {
      const h = this.humans.get(conn.pid); if (!h || !h.alive) return;
      const x = +m.x, y = +m.y, z = +m.z, yaw = +m.yaw;
      if (!(isFinite(x) && isFinite(y) && isFinite(z) && isFinite(yaw))) return;
      h.x = clamp(x, -170, 170); h.y = clamp(y, -5, 90); h.z = clamp(z, -170, 170); h.yaw = yaw;
    } else if (conn.role === 'robot') {
      const R = this.robots.get(conn.pid); if (!R || !R.alive) return;
      const b = this.bots.get(R.botId); if (!b || !b.alive) return;
      const x = +m.x, y = +m.y, z = +m.z, yaw = +m.yaw, p = +m.p;
      if (!(isFinite(x) && isFinite(y) && isFinite(z) && isFinite(yaw))) return;
      // 防止瞬移过快
      const d = Math.hypot(x - b.x, z - b.z);
      if (d > 4.5 && now - (b.lastPosT || 0) < 1500) return;
      b.x = clamp(x, -170, 170); b.y = clamp(y, 0, 34); b.z = clamp(z, -170, 170); b.yaw = yaw; b.lastPosT = now;
      if (isFinite(p)) R.pitch = p;
    }
  }
  // 输出: 帧 / 名单
  frame() {
    const now = this.now, h = [], b = [], rsp = [];
    for (const x of this.humans.values()) {
      if (x.alive) h.push([x.pid, r2(x.x), r2(x.y), r2(x.z), r2(x.yaw), Math.round(x.hp), Math.round(x.shield)]);
      else rsp.push([x.pid, Math.max(0, Math.round(x.respawnAt - now))]);
    }
    for (const x of this.bots.values()) if (x.alive) b.push([x.bid, x.kind, r2(x.x), r2(x.y), r2(x.z), r2(x.yaw), Math.round(x.hp), Math.round(x.armor), x.ctrl || 0]);
    return { t: 'f', now, w: this.wave, ph: this.phase, end: this.phaseEnd || 0, nw: this.nextWaveAt || 0, h, b, rsp };
  }
  roster() {
    const now = this.now;
    const humans = [...this.humans.values()].map(h => ({ id: h.pid, name: h.name, guest: h.guest, reg: h.reg, kills: h.kills, deaths: h.deaths, score: h.score, alive: h.alive, rs: h.alive ? 0 : Math.max(0, Math.ceil((h.respawnAt - now) / 100) / 10), ping: Math.round(h.ping || 0) }));
    const robots = [...this.robots.values()].map(r => ({ id: r.pid, name: r.name, guest: r.guest, reg: r.reg, kind: r.kind, kills: r.kills, deaths: r.deaths, score: r.score, alive: r.alive, rs: r.alive ? 0 : Math.max(0, Math.ceil((r.respawnAt - now) / 100) / 10), ping: Math.round(r.ping || 0) }));
    let d = 0, u = 0; for (const x of this.bots.values()) if (x.alive && !x.ctrl) { if (x.kind === 0) d++; else u++; }
    return { t: 'roster', now, w: this.wave, ph: this.phase, end: this.phaseEnd || 0, nw: this.nextWaveAt || 0, waveMs: this.waveMs, left: this.phaseEnd ? Math.max(0, Math.ceil((this.phaseEnd - now) / 100) / 10) : 0, maxH: this.cfg.maxHumans, cfg: this.cfg, humans, robots, bots: { d, u }, online: this.onlineCount || 0, admins: [...this.admins.values()].map(a => a.user ? a.user.name : 'admin'), uptime: Math.round((now - this.t0) / 1000) };
  }
}
module.exports = { Room, CFG_DEF, BOT_DEF };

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

// 波次配置: 第 1 波 baseDogs+baseDrones 台(默认 12 狗 + 6 无人机 = 原 4+2 的三倍), 之后每波按 growPct% 复利增长(默认 +50%)
// 每波机器人在 spawnWindowMs(默认 120000ms) 内均匀逐个从地图外缘出生并走进战区; 总数受 maxBots 限制(未清完的旧机器保留叠加)
// Boss 每 bossEvery 波(默认 3)出 2 台(特斯拉+宇树), 数量始终固定为这 2 台; 每档血量 +bossHpPct%(默认 10% 基础血量), 存活则原地升级/阵亡则补齐
// maxBots 默认 80(止血: v2.1 临时放到 400 导致 400 只机器人时服务端 tick p95 43~44ms / 客户端 8.4ms 每帧, 已调回 80; 管理员可随时调高到 1000)
const CFG_DEF = { maxHumans: 20, baseDogs: 12, baseDrones: 6, growPct: 50, maxBots: 80, bossEvery: 3, bossHpPct: 10, spawnWindowMs: 120000, musicTrack: 0 };
// Boss(特斯拉=kind2 / 宇树=kind3): 血量与攻击力都是机器狗的 10 倍; 速度极快; 体积是人的两倍(半径 0.85 高 3.2)
// 攻击双模式: 近身直接殴打(meleeR / meleeDmg) + 远程武器(gunR / gunDmg: 特斯拉=电弧, 宇树=肩载能量炮)
const BOT_DEF = {
  DOG: { hp: 150, armor: 60, speedPatrol: 2.6, speedHunt: 5.4, lungeDmg: 38, mgDmg: 5, mgMax: 300, npcAmmo: 60, gunRange: 18, gunKeep: 9 },
  DRONE: { hp: 60, armor: 0, speedPatrol: 4.0, speedHunt: 9.5, boltDmg: 7 },
  TESLA: { hp: 1500, armor: 600, speedPatrol: 3.8, speedHunt: 10.8, atkDmg: 380, lungeDmg: 380, range: 9.5, radius: 0.85, height: 3.2, meleeR: 3.2, meleeDmg: 380, gunR: 9.5, gunDmg: 380 },
  UNITREE: { hp: 1500, armor: 600, speedPatrol: 4.0, speedHunt: 11.2, atkDmg: 380, lungeDmg: 380, range: 4.6, radius: 0.85, height: 3.2, meleeR: 4.6, meleeDmg: 380, gunR: 12.5, gunDmg: 220 }
};
// ===== 真实体积碰撞参数(与客户端模型一致) =====
// 机械狗: 身体半径 0.42 / 高 1.0 / 可跨台阶 0.46(能一格格走上 0.30m 踏步的折返楼梯; 1.5m 宽梯道留出余量)
const DOG_R = 0.42, DOG_H = 1.0, DOG_STEP = 0.46;
// Boss 机甲: 实测模型高 3.25m、半径 0.85m —— 进不了 2.8m 高的楼门 / 1.3m 宽 2.3m 高的电梯门 / 1.9m 高的窗洞
const BOSS_R = 0.85, BOSS_H = 3.25, BOSS_STEP = 0.45;
const DOG_BODY = { r: DOG_R, h: DOG_H, step: DOG_STEP }, BOSS_BODY = { r: BOSS_R, h: BOSS_H, step: BOSS_STEP };
// 室内楼层寻路网格精度(米)
const FLOOR_CS = 0.3;
// 第 6 波(第五关之后)起 NPC 机械狗携带背挂机枪: 先疯狂扫射, 子弹打光后才冲过来撞击/扑击; NPC 永远不会补给
const DOG_GUN_WAVE = 6;
// 可一跃而过的矮楼上限: 2 层楼高(含女儿墙)以内
const BOSS_LEAP_MAXH = 9.6;
const BOSS_KINDS = [2, 3];
const BOSS_NAME = { 2: '特斯拉机器人', 3: '宇树机器人' };
const TRACK_NAMES = ['科幻 · 深空脉冲', '未来 · 赛博合成波', '朋克 · 街头暴走', '沙土末日 · 荒原回响', '激昂 · 破阵燃战', '暗潮工业 · 钢铁深渊'];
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
    // 所有建筑占地 [x0,x1,z0,z1,h]: 无人机永远不进建筑, 街道出生点/巡逻点也只取楼外
    this.blds = Array.isArray(map.blds) ? map.blds.slice() : [];
    if (!this.blds.length) for (const b of this.B) this.blds.push([b.rect[0], b.rect[1], b.rect[2], b.rect[3], b.H]);
    // 导航网格(1m 精度; 3m 窄巷可通行)
    const nav = map.nav; this.navN = nav.n; this.navOx = nav.ox; this.navOz = nav.oz; this.navCs = nav.cs;
    const bin = Buffer.from(nav.g, 'base64').toString('latin1');
    this.g = new Uint8Array(nav.n * nav.n);
    for (let i = 0; i < bin.length && i < this.g.length; i++) this.g[i] = bin.charCodeAt(i) === 49 ? 1 : 0;
    // 空域网格: 只标记建筑占地(含可进入大楼室内)膨胀 0.9m 为禁飞, 不含地面小障碍 —— 无人机在建筑外高空飞行/绕楼
    this.gAir = new Uint8Array(this.navN * this.navN);
    {
      const n = this.navN, cs = this.navCs;
      for (const b of this.blds) {
        const ix0 = Math.max(0, Math.floor((b[0] - 0.9 - this.navOx) / cs)), ix1 = Math.min(n - 1, Math.floor((b[1] + 0.9 - this.navOx) / cs));
        const iz0 = Math.max(0, Math.floor((b[2] - 0.9 - this.navOz) / cs)), iz1 = Math.min(n - 1, Math.floor((b[3] + 0.9 - this.navOz) / cs));
        for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) this.gAir[iz * n + ix] = 1;
      }
    }
    // 街道格:只保留建筑占地外的自由格(不把可进入大楼室内当成街道)
    this.streetCells = [];
    for (let iz = 0; iz < this.navN; iz++) for (let ix = 0; ix < this.navN; ix++) {
      if (this.g[iz * this.navN + ix]) continue;
      const x = nav.ox + (ix + 0.5) * nav.cs, z = nav.oz + (iz + 0.5) * nav.cs;
      if (this.insideBld(x, z, 1.2)) continue;
      this.streetCells.push([x, z]);
    }
    // 导航连通分量(8 邻域, 与 astar 规则一致): 用于把落在封闭死角的街道目标吸附到 Boss 能走到的最近自由格
    this.comp = new Int16Array(this.navN * this.navN);
    {
      const n = this.navN, g = this.g, comp = this.comp; let cid = 0; const q = [];
      for (let s = 0; s < g.length; s++) {
        if (g[s] || comp[s]) continue;
        cid++; comp[s] = cid; q.length = 0; q.push(s);
        for (let qi = 0; qi < q.length; qi++) {
          const c = q[qi], cx = c % n, cz = (c / n) | 0;
          for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dz) continue; const x = cx + dx, z = cz + dz; if (x < 0 || z < 0 || x >= n || z >= n) continue;
            const ni = z * n + x; if (g[ni] || comp[ni]) continue;
            if (dx && dz && (g[cz * n + x] || g[z * n + cx])) continue;
            comp[ni] = cid; q.push(ni);
          }
        }
      }
      this.compN = cid;
    }
    // 碰撞盒空间哈希(用于视野 LOS / Boss 碰撞)
    this.cols = map.cols;
    // 碎窗同步: map.glass[i] = 第 i 块玻璃的碰撞盒在 cols 里的下标(旧 mapdata 没有这个字段 → 不支持碎窗同步, brk 消息直接忽略)
    this.glass = Array.isArray(map.glass) ? map.glass : [];
    this.brkOff = new Uint8Array(this.cols.length);   // 1 = 这块玻璃已被打碎: 只在 los() 里跳过(视野放行), solidAt / groundAt / 导航网格都不动
    this.glassBroken = [];                           // 已碎的玻璃 id(joined 回执带上, resetGame 清空)
    // 东西大道尽头施工围挡后的荒地口袋(客户端有物理侧围挡 + 判定, 服务端再兜一道: 不接受落在里面的坐标)
    this.barriers = (map.barriers || []).map(r => ({ x0: r[0], z0: r[1], x1: r[2], z1: r[3] }));
    this.hs = 8; this.hn = 40; this.hox = -160; this.hoz = -160;
    this.hash = new Array(this.hn * this.hn); for (let i = 0; i < this.hash.length; i++) this.hash[i] = [];
    for (let i = 0; i < this.cols.length; i++) {
      const c = this.cols[i];
      const x0 = clamp(Math.floor((c[0] - this.hox) / this.hs), 0, this.hn - 1), x1 = clamp(Math.floor((c[3] - this.hox) / this.hs), 0, this.hn - 1);
      const z0 = clamp(Math.floor((c[2] - this.hoz) / this.hs), 0, this.hn - 1), z1 = clamp(Math.floor((c[5] - this.hoz) / this.hs), 0, this.hn - 1);
      for (let z = z0; z <= z1; z++) for (let x = x0; x <= x1; x++) this.hash[z * this.hn + x].push(i);
    }
    this._stamp = new Int32Array(this.cols.length); this._stampId = 0;
    // 真实碰撞体积专用的街道网格(原 nav 网格不吃可破坏物: 悬浮车/木箱/0.7m 花坛都不在 g 里, 机器人会穿过去):
    // 狗: 0.46~1.0m 高度带 + 0.5m 外扩; Boss: 0.45~3.25m 高度带 + 0.95m 外扩(门口的过梁 2.94m 也会把 Boss 挡在楼外)
    this.gDog = this.buildStreetGrid(DOG_STEP, DOG_H, DOG_R + 0.1);
    this.gBoss = this.buildStreetGrid(BOSS_STEP, BOSS_H, BOSS_R + 0.1);
    this.compBoss = this.buildComps(this.gBoss);
    this.compDog = this.buildComps(this.gDog);
    // Boss 街道主连通分量(格子数最多的一块): 翻越落点与街面目标只有与它连通才算"走得到", 封闭院落/围挡后的口袋都算不可达
    {
      const cb = this.compBoss, cnt = new Int32Array((cb.max || 0) + 1);
      for (let i = 0; i < cb.length; i++) cnt[cb[i]]++;
      let best = 0, bc = 0; for (let c = 1; c < cnt.length; c++) if (cnt[c] > bc) { bc = cnt[c]; best = c; }
      this.compBossMain = best;
    }
    // 断线重连席位: sid → {team,pid,name,kills,deaths,score,at}, 60s 内同一个客户端会话重新加入时沿用 pid 与战绩
    this.recentLeaves = new Map();
    // 地图外缘出生环: 沿 96 个角度从最外圈向内找可站立点(半径≥96m), 波次机器人从外缘均匀走进来, 不在战区中间凭空出现
    this.edgeDog = this.buildEdgeRing(DOG_BODY, 96);
    this.edgeBoss = this.buildEdgeRing(BOSS_BODY, 96);
    if (timing && timing.spawnWindow !== undefined) this.cfg.spawnWindowMs = Math.max(0, timing.spawnWindow | 0);
    this.waveQueue = null;            // 当前波次的陆续出生队列 { wave, list, total, startAt, dur, spawned, phase }
    this._mgFxTok = 1;                // NPC 机枪曳光 FX 令牌桶(高密度交火时限流, 保证网络/客户端不卡)
    // 室内楼层网格(首次用到时构建) + 楼层 A* 复用缓冲
    this._fg = new Map();
    let maxCells = 16;
    for (const bb of this.B) maxCells = Math.max(maxCells, Math.ceil(bb.W / FLOOR_CS) * Math.ceil(bb.D / FLOOR_CS));
    this._fgS = new Float32Array(maxCells); this._ffS = new Float32Array(maxCells); this._ffrom = new Int32Array(maxCells); this._fst = new Uint8Array(maxCells); this._fheap = [];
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
  // 点是否落在任意建筑占地内(m 为外扩边距)
  insideBld(x, z, m) {
    m = m || 0; const bs = this.blds;
    for (let i = 0; i < bs.length; i++) { const b = bs[i]; if (x > b[0] - m && x < b[1] + m && z > b[2] - m && z < b[3] + m) return true; }
    return false;
  }
  // 点是否落在东西大道尽头施工围挡后的荒地口袋里(客户端有物理侧围挡 + inBounds/behindBarrier 判定, 这里再兜一道)
  behindBarrier(x, z) {
    const bs = this.barriers; if (!bs) return false;
    for (let i = 0; i < bs.length; i++) { const b = bs[i]; if (x > b.x0 && x < b.x1 && z > b.z0 && z < b.z1) return true; }
    return false;
  }
  // 把一个点推出所有建筑占地(带边距 m), 返回最近的楼外安全点(O(建筑数), 供无人机/轰炸绕行高频调用)
  outsidePoint(x, z, m) {
    m = m === undefined ? 1.2 : m;
    let px = x, pz = z;
    for (let iter = 0; iter < 6; iter++) {
      let moved = false;
      for (let i = 0; i < this.blds.length; i++) {
        const b = this.blds[i];
        const x0 = b[0] - m, x1 = b[1] + m, z0 = b[2] - m, z1 = b[3] + m;
        if (px > x0 && px < x1 && pz > z0 && pz < z1) {
          const dl = px - x0, dr = x1 - px, dt = pz - z0, db = z1 - pz, mn = Math.min(dl, dr, dt, db);
          if (mn === dl) px = x0; else if (mn === dr) px = x1; else if (mn === dt) pz = z0; else pz = z1;
          moved = true;
        }
      }
      if (!moved) break;
    }
    return [px, pz];
  }
  // 空域直线通行检查(只避开建筑占地, 含余量 m)
  airClear(x0, z0, x1, z1, m) {
    const dx = x1 - x0, dz = z1 - z0, d = Math.hypot(dx, dz), n = Math.max(1, Math.ceil(d / 1.1));
    for (let i = 0; i <= n; i++) {
      const t = i / n, px = x0 + dx * t, pz = z0 + dz * t;
      if (this.insideBld(px, pz, m)) return false;
    }
    return true;
  }
  // 每栋可进入大楼的电梯井坐标: {x,z} 井心, {dx,dz} 电梯门前大堂点, {ex,ez} 门洞门槛点
  liftInfo(b) {
    if (b.lift) return b.lift;
    const x0 = b.rect[0], x1 = b.rect[1], z0 = b.rect[2], z1 = b.rect[3], W = b.W, D = b.D, side = b.side;
    const P = (u, v) => side === 's' ? [x0 + u, z0 + v] : side === 'n' ? [x1 - u, z1 - v] : side === 'e' ? [x0 + v, z1 - u] : [x1 - v, z0 + u];
    const c = P(W / 2 + 1.65, D / 2 + 1.47), d = P(W / 2 + 1.65, D / 2 + 3.57), th = P(W / 2 + 1.65, D / 2 + 2.77);
    b.lift = { x: c[0], z: c[1], dx: d[0], dz: d[1], ex: th[0], ez: th[1] };
    return b.lift;
  }

  // ============================ 工具: 真实体积碰撞 / 移动 / 网格寻路 ============================
  // 街道网格: 把 [ylo,yhi] 高度带内所有静态碰撞盒(含可破坏物: 悬浮车/木箱/花坛/垃圾桶)外扩 pad 后标记
  buildStreetGrid(ylo, yhi, pad) {
    const n = this.navN, cs = this.navCs, g = new Uint8Array(n * n);
    for (let i = 0; i < this.cols.length; i++) {
      const c = this.cols[i];
      if (c[4] <= ylo + 1e-3 || c[1] >= yhi - 1e-3) continue;
      // 格心落入"碰撞盒外扩 pad"内 → 该格不可通行(pad = 身体半径 + 余量; 路径线段是否可走再用真实体积 solidAt 校验)
      const xa = c[0] - pad, xb = c[3] + pad, za = c[2] - pad, zb = c[5] + pad;
      const ix0 = Math.max(0, Math.ceil((xa - this.navOx) / cs - 0.5 - 1e-9)), ix1 = Math.min(n - 1, Math.floor((xb - this.navOx) / cs - 0.5 + 1e-9));
      const iz0 = Math.max(0, Math.ceil((za - this.navOz) / cs - 0.5 - 1e-9)), iz1 = Math.min(n - 1, Math.floor((zb - this.navOz) / cs - 0.5 + 1e-9));
      for (let iz = iz0; iz <= iz1; iz++) { const row = iz * n; for (let ix = ix0; ix <= ix1; ix++) g[row + ix] = 1; }
    }
    return g;
  }
  buildComps(g) {
    const n = this.navN, comp = new Int16Array(n * n); let cid = 0; const q = [];
    for (let s = 0; s < g.length; s++) {
      if (g[s] || comp[s]) continue;
      cid++; comp[s] = cid; q.length = 0; q.push(s);
      for (let qi = 0; qi < q.length; qi++) {
        const c = q[qi], cx = c % n, cz = (c / n) | 0;
        for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dz) continue; const x = cx + dx, z = cz + dz; if (x < 0 || z < 0 || x >= n || z >= n) continue;
          const ni = z * n + x; if (g[ni] || comp[ni]) continue;
          if (dx && dz && (g[cz * n + x] || g[z * n + cx])) continue;
          comp[ni] = cid; q.push(ni);
        }
      }
    }
    comp.max = cid;
    return comp;
  }
  // 建筑局部坐标(u,v) <-> 世界坐标(与 28_vert.js hollowBuilding / export-map 一致)
  bUV(b, u, v) { const r = b.rect, s = b.side; return s === 's' ? [r[0] + u, r[2] + v] : s === 'n' ? [r[1] - u, r[3] - v] : s === 'e' ? [r[0] + v, r[3] - u] : [r[1] - v, r[2] + u]; }
  bVU(b, x, z) { const r = b.rect, s = b.side; return s === 's' ? [x - r[0], z - r[2]] : s === 'n' ? [r[1] - x, r[3] - z] : s === 'e' ? [r[3] - z, x - r[0]] : [z - r[2], r[1] - x]; }
  // 身体 AABB(半边长 r) 从 y+step 到 y+h 是否与任何碰撞盒重叠:
  // 顶面不高于 y+step 的盒子视为可跨越的台阶/路沿; 底面不低于 y+h 的视为头顶上方(可走过雨棚/过梁下方)
  solidAt(x, y, z, r, h, step) {
    const y0 = y + step, y1 = y + h, xa = x - r, xb = x + r, za = z - r, zb = z + r;
    const hn = this.hn, hs = this.hs, hash = this.hash, cols = this.cols;
    const ix0 = clamp(Math.floor((xa - this.hox) / hs), 0, hn - 1), ix1 = clamp(Math.floor((xb - this.hox) / hs), 0, hn - 1);
    const iz0 = clamp(Math.floor((za - this.hoz) / hs), 0, hn - 1), iz1 = clamp(Math.floor((zb - this.hoz) / hs), 0, hn - 1);
    const stamp = ++this._stampId, st = this._stamp;
    for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) {
      const cell = hash[iz * hn + ix];
      for (let k = 0; k < cell.length; k++) {
        const ci = cell[k]; if (st[ci] === stamp) continue; st[ci] = stamp;
        const c = cols[ci];
        if (c[3] <= xa || c[0] >= xb || c[5] <= za || c[2] >= zb) continue;
        if (c[4] <= y0 + 1e-3 || c[1] >= y1 - 1e-3) continue;
        return true;
      }
    }
    return false;
  }
  // 脚底下方最高的可站立面(顶面不高于 y+step): 街道默认 0
  groundAt(x, y, z, r, step) {
    let g = 0; const lim = y + step + 1e-3, xa = x - r, xb = x + r, za = z - r, zb = z + r;
    const hn = this.hn, hs = this.hs, hash = this.hash, cols = this.cols;
    const ix0 = clamp(Math.floor((xa - this.hox) / hs), 0, hn - 1), ix1 = clamp(Math.floor((xb - this.hox) / hs), 0, hn - 1);
    const iz0 = clamp(Math.floor((za - this.hoz) / hs), 0, hn - 1), iz1 = clamp(Math.floor((zb - this.hoz) / hs), 0, hn - 1);
    const stamp = ++this._stampId, st = this._stamp;
    for (let iz = iz0; iz <= iz1; iz++) for (let ix = ix0; ix <= ix1; ix++) {
      const cell = hash[iz * hn + ix];
      for (let k = 0; k < cell.length; k++) {
        const ci = cell[k]; if (st[ci] === stamp) continue; st[ci] = stamp;
        const c = cols[ci];
        if (c[3] <= xa || c[0] >= xb || c[5] <= za || c[2] >= zb) continue;
        const top = c[4];
        if (top > g && top <= lim) g = top;
      }
    }
    return g;
  }
  // 一步移动: 允许上/下 ≤ step 的台阶; 抬升后必须确保新高度处没有碰撞(头顶/墙体)
  tryStep(b, dx, dz, r, h, step) {
    const nx = b.x + dx, nz = b.z + dz;
    const embedded = this.solidAt(b.x, b.y, b.z, r, h, step);
    const g = this.groundAt(nx, b.y, nz, r, step);
    if (g > b.y + 1e-3) {
      if (!embedded && this.solidAt(nx, g, nz, r, h, 0.02)) return false;
      b.x = nx; b.z = nz; b.y = g; b.vy = 0; return true;
    }
    if (!embedded && this.solidAt(nx, b.y, nz, r, h, step)) return false;
    b.x = nx; b.z = nz;
    if (g < b.y - 1e-3 && b.y - g <= step + 0.02) { b.y = g; b.vy = 0; }
    return true;
  }
  // 真实体积移动: 沿目标方向最多移动 maxDist, 子步长≤0.22m; 正面被挡先按轴滑动, tangent 选项再沿切向绕行
  moveBody(b, tx, tz, maxDist, r, h, step, opt) {
    let remain = maxDist, moved = 0, guard = 0, blocked = false;
    const sub = Math.max(0.08, Math.min(0.22, r * 0.55));
    const tang = opt && opt.tangent, MC = opt && opt.maxStep ? opt.maxStep : 0;
    while (remain > 1e-4 && guard++ < 32) {
      const dx = tx - b.x, dz = tz - b.z, d = Math.hypot(dx, dz);
      if (d < 1e-4) break;
      const s = Math.min(sub, remain, d), ux = dx / d, uz = dz / d;
      if (this.tryStep(b, ux * s, uz * s, r, h, step)) { moved += s; remain -= s; continue; }
      let adv = 0;
      if (Math.abs(ux) > 1e-3 && this.tryStep(b, ux * s, 0, r, h, step)) adv = s * Math.abs(ux);
      else if (Math.abs(uz) > 1e-3 && this.tryStep(b, 0, uz * s, r, h, step)) adv = s * Math.abs(uz);
      else if (tang) {
        const sg = b.orbitDir || 1, tvx = -uz * sg, tvz = ux * sg;
        if (this.tryStep(b, tvx * s, tvz * s, r, h, step)) adv = s * 0.35;
        else if (this.tryStep(b, -tvx * s, -tvz * s, r, h, step)) adv = s * 0.35;
      }
      if (adv <= 0) { blocked = true; break; }
      moved += adv; remain -= s;
    }
    b.hitWall = blocked;
    return moved;
  }
  // 重力/落地: 台阶以内直接贴地, 更高则按重力下落
  settleBody(b, r, h, step, dt) {
    const g = this.groundAt(b.x, b.y, b.z, r, step);
    if (g >= b.y - 1e-3) { if (g > b.y + 1e-3) { b.y = g; } b.vy = 0; return; }
    if (b.y - g <= step + 0.02) { b.y = g; b.vy = 0; return; }
    b.vy = Math.min(16, (b.vy || 0) + 30 * dt);
    b.y = Math.max(g, b.y - b.vy * dt);
    if (b.y <= g + 1e-4) { b.y = g; b.vy = 0; }
  }
  // 校验任意机器人出生/落点不与碰撞盒/网格重叠: 不合法时在附近找一个空位
  safeSpot(x, z, r, h, step, grid, y) {
    y = y || 0;
    if (!this.solidAt(x, y, z, r, h, step) && (!grid || !grid[this.cellIdx(x, z)])) return [x, z];
    for (let rad = 1; rad <= 9; rad++) {
      let best = null, bd = 1e9;
      const ix = clamp(Math.floor((x - this.navOx) / this.navCs), 0, this.navN - 1), iz = clamp(Math.floor((z - this.navOz) / this.navCs), 0, this.navN - 1);
      for (let dz = -rad; dz <= rad; dz++) for (let dx = -rad; dx <= rad; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== rad) continue;
        const cx = ix + dx, cz = iz + dz; if (cx < 0 || cz < 0 || cx >= this.navN || cz >= this.navN) continue;
        if (grid && grid[cz * this.navN + cx]) continue;
        const px = this.navOx + (cx + 0.5) * this.navCs, pz = this.navOz + (cz + 0.5) * this.navCs;
        if (this.solidAt(px, y, pz, r, h, step) || this.insideBld(px, pz, 0.4)) continue;
        const dd = dx * dx + dz * dz; if (dd < bd) { bd = dd; best = [px, pz]; }
      }
      if (best) return best;
    }
    return [x, z];
  }
  // 某栋可进入楼某层的室内寻路网格(0.3m): 核心筒(楼梯间/电梯井)整块封闭, 其余按狗真实体积判定(含可破坏家具/桌椅)
  getFloorGrid(bi, k) {
    const key = bi * 8 + k;
    let fg = this._fg.get(key);
    if (fg) return fg;
    const b = this.B[bi], cs = FLOOR_CS, fy = this.floorY(bi, k);
    const x0 = b.rect[0], z0 = b.rect[2];
    const nx = Math.ceil((b.rect[1] - x0) / cs), nz = Math.ceil((b.rect[3] - z0) / cs);
    const g = new Uint8Array(nx * nz);
    const cu = b.W / 2, cv = b.D / 2;
    for (let iz = 0; iz < nz; iz++) for (let ix = 0; ix < nx; ix++) {
      const x = x0 + (ix + 0.5) * cs, z = z0 + (iz + 0.5) * cs;
      const uv = this.bVU(b, x, z);
      // 核心筒 5.8 × 5.44(2026-12-30 加宽楼梯后;原来是 4.9 × 4.6 → ±2.55 / ±2.4),四周各留 0.1m
      let blocked = uv[0] > cu - 3.0 && uv[0] < cu + 3.0 && uv[1] > cv - 2.82 && uv[1] < cv + 2.82;
      if (!blocked) blocked = this.solidAt(x, fy, z, DOG_R, DOG_H, DOG_STEP);
      g[iz * nx + ix] = blocked ? 1 : 0;
    }
    fg = { x0, z0, nx, nz, cs, g, bi, k };
    this._fg.set(key, fg);
    return fg;
  }
  floorClear(bi, k, ax, az, bx, bz) {
    const fy = this.floorY(bi, k), d = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.ceil(d / 0.3));
    for (let i = 1; i < n; i++) { const t = i / n; if (this.solidAt(ax + (bx - ax) * t, fy, az + (bz - az) * t, DOG_R, DOG_H, DOG_STEP)) return false; }
    return true;
  }
  // 同层室内 A*: 返回世界坐标路径点 [[x,z],...], 终点按可站立格吸附; 视线拉直用真实碰撞校验
  floorPath(bi, k, sx, sz, tx, tz) {
    const fg = this.getFloorGrid(bi, k), nx = fg.nx, nz = fg.nz, cs = fg.cs, x0 = fg.x0, z0 = fg.z0, g = fg.g, fy = this.floorY(bi, k);
    const ci = (x, z) => clamp(Math.floor((z - z0) / cs), 0, nz - 1) * nx + clamp(Math.floor((x - x0) / cs), 0, nx - 1);
    const cx = idx => x0 + ((idx % nx) + 0.5) * cs, cz = idx => z0 + (((idx / nx) | 0) + 0.5) * cs;
    const nearFree = (idx, maxR) => {
      if (!g[idx]) return idx;
      const ix = idx % nx, iz = (idx / nx) | 0;
      for (let r = 1; r <= maxR; r++) {
        let best = -1, bd = 1e9;
        for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
          const x = ix + dx, z = iz + dz; if (x < 0 || z < 0 || x >= nx || z >= nz) continue;
          if (!g[z * nx + x]) { const dd = dx * dx + dz * dz; if (dd < bd) { bd = dd; best = z * nx + x; } }
        }
        if (best >= 0) return best;
      }
      return -1;
    };
    const tci = ci(tx, tz), sc = ci(sx, sz), s = nearFree(sc, 6), t = nearFree(tci, 12);
    if (s < 0 || t < 0) return [[tx, tz]];
    const tFree = !g[tci] && !this.solidAt(tx, fy, tz, DOG_R, DOG_H, DOG_STEP);
    if (s === t) return tFree ? [[tx, tz]] : [[cx(t), cz(t)]];
    const N = nx * nz, gS = this._fgS, fS = this._ffS, from = this._ffrom, st = this._fst, heap = this._fheap;
    for (let i = 0; i < N; i++) { gS[i] = 1e9; st[i] = 0; }
    heap.length = 0;
    const tix = t % nx, tiz = (t / nx) | 0;
    const push = i => { const h = heap; h.push(i); let kk = h.length - 1; while (kk > 0) { const p = (kk - 1) >> 1; if (fS[h[p]] <= fS[h[kk]]) break; const q = h[p]; h[p] = h[kk]; h[kk] = q; kk = p; } };
    const pop = () => { const h = heap, top = h[0], last = h.pop(); if (h.length) { h[0] = last; let kk = 0; for (; ;) { const l = kk * 2 + 1, r = l + 1; let m = kk; if (l < h.length && fS[h[l]] < fS[h[m]]) m = l; if (r < h.length && fS[h[r]] < fS[h[m]]) m = r; if (m === kk) break; const q = h[m]; h[m] = h[kk]; h[kk] = q; kk = m; } } return top; };
    gS[s] = 0; fS[s] = 0; from[s] = -1; push(s);
    let found = false, it = 0;
    while (heap.length && it++ < 24000) {
      const c = pop(); if (st[c]) continue; st[c] = 1; if (c === t) { found = true; break; }
      const x = c % nx, z = (c / nx) | 0;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue; const x2 = x + dx, z2 = z + dz; if (x2 < 0 || z2 < 0 || x2 >= nx || z2 >= nz) continue;
        const ni = z2 * nx + x2; if (g[ni] || st[ni]) continue;
        if (dx && dz && (g[z * nx + x2] || g[z2 * nx + x])) continue;
        const ng = gS[c] + (dx && dz ? 1.4142 : 1);
        if (ng < gS[ni]) { gS[ni] = ng; from[ni] = c; const ax = Math.abs(x2 - tix), az = Math.abs(z2 - tiz); fS[ni] = ng + ax + az - 0.5858 * Math.min(ax, az); push(ni); }
      }
    }
    if (!found) return tFree ? [[tx, tz]] : [[cx(t), cz(t)]];
    const cells = []; let c = t, guard = 0;
    while (c >= 0 && guard++ < 8000) { cells.push(c); c = from[c]; }
    cells.reverse();
    const pts = cells.map(i => [cx(i), cz(i)]);
    if (tFree) pts.push([tx, tz]);
    const out = []; let i = 0;
    while (i < pts.length - 1) {
      let j = Math.min(pts.length - 1, i + 24);
      while (j > i + 1 && !this.floorClear(bi, k, pts[i][0], pts[i][1], pts[j][0], pts[j][1])) j--;
      out.push(pts[j]); i = j;
    }
    if (!out.length) out.push(pts[pts.length - 1]);
    return out;
  }
  // 折返楼梯路径点(建筑局部 u,v → 世界 x,z): 楼梯门 → 南平台 → 西梯道(向北上行 6 级) → 北平台横移 → 东梯道(向南上行 6 级) → 上层南平台 → 门
  // 上/下行互为镜像; 一格格走靠移动器的台阶抬升完成, 不直接改 y
  // 坐标与 28_vert.js hollowBuilding 的核心筒一致(2026-12-30 加宽楼梯:核心筒 5.8 × 5.44,每跑 1.5m,平台 1.5m,楼梯门洞 1.9m):
  //   门洞中心 u = cu0+1.55, 西梯道中线 u = cu0+0.95, 东梯道中线 u = cu0+2.55, 北平台中线 v = cv0+0.95, 南平台中线 v = cv1-0.95, 门前大堂 v = cv1+0.95
  //   (cu0 = W/2-2.9, cv0 = D/2-2.72, cv1 = D/2+2.72)
  stairWps(bi, kFrom, kTo) {
    const b = this.B[bi], W = b.W, D = b.D;
    const ud = W / 2 - 1.35, uw = W / 2 - 1.95, ue = W / 2 - 0.35;
    const vn = D / 2 - 1.77, vs = D / 2 + 1.77, vl = D / 2 + 3.67;
    const P = (u, v, sw) => { const q = this.bUV(b, u, v); return { x: r2(q[0]), y: this.floorY(bi, kTo), z: r2(q[1]), st: 1, sw: sw === undefined ? 1 : sw }; };
    if (kTo > kFrom) return [P(ud, vs), P(uw, vs), P(uw, vn), P(ue, vn), P(ue, vs), P(ud, vs), P(ud, vl, 0)];
    return [P(ud, vs), P(ue, vs), P(ue, vn), P(uw, vn), P(uw, vs), P(ud, vs), P(ud, vl, 0)];
  }
  // 让一台机器进入追击: 目标为人类 h, 并在 holdMs 内不因短暂丢失视野而放弃(足够跨楼/上下楼赶到)
  // 返回 true 表示状态被这次信号刷新(已在追击同一目标且 1s 内刚更新过的返回 false)
  alertBot(o, h, now, holdMs, opt) {
    if (!o || !o.alive || o.ctrl) return false;
    opt = opt || {};
    const hp = h ? h.pid : 0;
    if (h && !opt.force && o.state === 'hunt' && o.targetPid === hp && now - o.lastSeenT < 1000) { o.alertUntil = Math.max(o.alertUntil || 0, now + (holdMs || 15000) * 0.5); return false; }
    o.state = 'hunt'; o.targetPid = hp;
    if (h) { o.lastSeen = { x: h.x, y: h.y, z: h.z }; o.lastSeenT = now; }
    if (o.kind === 1) { o.droneGoal = null; o.routeDest = null; if (h) o.alt = clamp(h.y + 5, 4, 18); }
    if (o.kind >= 2) { o.bsub = null; o.patrolTgt = null; o.searchTgt = null; o.route = null; }
    if (!this.stairTransit(o)) o.route = null;
    o.alertT = now; o.alertUntil = Math.max(o.alertUntil || 0, now + (holdMs || 15000));
    o.repathT = 0; o.idleUntil = 0;
    return true;
  }
  // 信号扩散: 通知点位(bx,bz)附近 rad 内的同伴赶往人类 h 的当前位置, 被叫到的同伴再向外中继(maxHop 级, 每级半径 relay 倍)
  // 受击时由被打的机器发信号, 目击时由目击者发信号: 周围同伴先聚集, 更远的听到中继后陆续赶来
  alertPack(bx, bz, h, rad, exceptBid, opt) {
    opt = opt || {};
    const now = this.now, hold = opt.hold || 15000, relay = opt.relay === undefined ? 0.42 : opt.relay, maxHop = opt.maxHop === undefined ? 2 : opt.maxHop;
    const visited = new Set(); if (exceptBid) visited.add(exceptBid);
    let frontier = [[bx, bz]], n = 0, r = rad;
    for (let hop = 0; hop <= maxHop && frontier.length; hop++) {
      const reached = [];
      for (const o of this.bots.values()) {
        if (!o.alive || o.ctrl || visited.has(o.bid)) continue;
        let near = false;
        for (let i = 0; i < frontier.length; i++) { const f = frontier[i]; if (Math.hypot(o.x - f[0], o.z - f[1]) <= r) { near = true; break; } }
        if (!near) continue;
        visited.add(o.bid);
        if (this.alertBot(o, h, now, hold)) n++;
        if (o.state === 'hunt') reached.push(o);   // 刚被叫到或已在追同一目标的同伴都可以继续向外传
      }
      frontier = reached.map(o => [o.x, o.z]);
      r *= relay;
    }
    return n;
  }
  // NPC 机枪曳光 FX 令牌桶(按时间补充, 同一 tick 内多个机器人同时调用也只补一次): 单只枪狗 10 发/s 全量通过(测试与正常交火不受影响)
  // 大量枪狗同时开火时把广播特效限到 ~50 条/s(伤害判定照常逐发结算, 只是远端曳光变稀疏)
  mgFxAllow(now) {
    if (this._mgFxT === undefined || this._mgFxT === null) { this._mgFxT = now; if (this._mgFxTok === undefined) this._mgFxTok = 1; }
    else { const dt = clamp((now - this._mgFxT) / 1000, 0, 1); this._mgFxT = now; this._mgFxTok = Math.min(50, (this._mgFxTok || 0) + dt * 50); }
    if (this._mgFxTok >= 1) { this._mgFxTok -= 1; return true; }
    return false;
  }
  // 追击时是否该放弃并转搜索: 直接看见时不放弃; 被信号召集/受击的机器在 alertUntil 保护期内继续赶到最后目击点(走楼梯途中绝不打断), 到期仍没看到才转搜索
  // 普通目击者丢失视野 5.5s 后搜索; 目标已离开房间 1.2s 后搜索
  lostTarget(b, h, ls, visible, now) {
    if (visible || !ls) return false;
    const hold = (b.alertUntil || 0) > now, lost = now - b.lastSeenT;
    if (hold) {
      if (b.kind === 1) return lost > 17000;   // 无人机在楼外盘旋包围, 保护期内不放弃
      const nearLs = Math.hypot(ls.x - b.x, ls.z - b.z) < 4.2 && Math.abs((ls.y || 0) - b.y) < 3.2;
      if (nearLs && lost > 1500 && !this.stairTransit(b)) return true;   // 已赶到最后目击点附近仍没看到人 → 提前转入搜索
      return lost > 20000;
    }
    return lost > 5500 || (!h && lost > 1200);
  }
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
  // 视野: 3D 线段 vs 碰撞盒(空间哈希)。沿 XZ 投影逐格遍历(DDA): 每个被线段穿过的哈希格都做一次 slab 测试,
  // 不会像"每 4m 采样一个点"那样漏掉落在两个采样点之间的薄墙(0.3m 厚的墙在 3~4m 距离上会被整个跳过)。
  // slab 用未归一化的方向(dx,dy,dz)求交, 参数 t∈[0,1] 覆盖整条线段 —— 旧实现把单位方向当参数用, 实际只检查了线段前 1 米。
  los(ax, ay, az, bx, by, bz) {
    const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz);
    if (len < 0.2) return true;
    const stamp = ++this._stampId; const st = this._stamp, h = this.hash, hn = this.hn, hs = this.hs, cols = this.cols, brkOff = this.brkOff;
    let gx = (ax - this.hox) / hs, gz = (az - this.hoz) / hs;
    const stepX = dx > 0 ? 1 : -1, stepZ = dz > 0 ? 1 : -1, adx = Math.abs(dx), adz = Math.abs(dz);
    const tDX = adx > 1e-9 ? hs / adx : Infinity, tDZ = adz > 1e-9 ? hs / adz : Infinity;
    let tMX = adx > 1e-9 ? (dx > 0 ? (Math.floor(gx) + 1 - gx) : (gx - Math.floor(gx))) * tDX : Infinity;
    let tMZ = adz > 1e-9 ? (dz > 0 ? (Math.floor(gz) + 1 - gz) : (gz - Math.floor(gz))) * tDZ : Infinity;
    for (let guard = 0; guard < 128; guard++) {
      const cx = clamp(Math.floor(gx), 0, hn - 1), cz = clamp(Math.floor(gz), 0, hn - 1);
      const cell = h[cz * hn + cx];
      for (let k = 0; k < cell.length; k++) {
        const ci = cell[k]; if (st[ci] === stamp) continue; st[ci] = stamp;
        if (brkOff[ci]) continue;                  // 已打碎的玻璃: 视野直接放行
        const c = cols[ci];
        // slab test(线段参数 t∈[0,1] 与盒子求交)
        let t0 = 0, t1 = 1, ok = true;
        if (adx < 1e-9) { if (ax < c[0] || ax > c[3]) ok = false; }
        else { let a = (c[0] - ax) / dx, b2 = (c[3] - ax) / dx; if (a > b2) { const q = a; a = b2; b2 = q; } if (a > t0) t0 = a; if (b2 < t1) t1 = b2; if (t0 > t1) ok = false; }
        if (ok) {
          if (Math.abs(dy) < 1e-9) { if (ay < c[1] || ay > c[4]) ok = false; }
          else { let a = (c[1] - ay) / dy, b2 = (c[4] - ay) / dy; if (a > b2) { const q = a; a = b2; b2 = q; } if (a > t0) t0 = a; if (b2 < t1) t1 = b2; if (t0 > t1) ok = false; }
        }
        if (ok) {
          if (adz < 1e-9) { if (az < c[2] || az > c[5]) ok = false; }
          else { let a = (c[2] - az) / dz, b2 = (c[5] - az) / dz; if (a > b2) { const q = a; a = b2; b2 = q; } if (a > t0) t0 = a; if (b2 < t1) t1 = b2; if (t0 > t1) ok = false; }
        }
        if (ok && t1 > 0.001 && t0 < 0.985) return false;
      }
      const tn = tMX < tMZ ? tMX : tMZ;
      if (tn > 1) break;
      if (tMX <= tMZ) { gx += stepX; tMX += tDX; } else { gz += stepZ; tMZ += tDZ; }
    }
    return true;
  }
  // ============================ 工具: 街道 A* ============================
  cellIdx(x, z) { return clamp(Math.floor((z - this.navOz) / this.navCs), 0, this.navN - 1) * this.navN + clamp(Math.floor((x - this.navOx) / this.navCs), 0, this.navN - 1); }
  nearestFree(ix, iz, grid) {
    const n = this.navN, g = grid || this.g;
    if (!g[iz * n + ix]) return iz * n + ix;
    for (let r = 1; r < 14; r++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const x = ix + dx, z = iz + dz; if (x < 0 || z < 0 || x >= n || z >= n) continue; if (!g[z * n + x]) return z * n + x;
    }
    return -1;
  }
  gridClear(x0, z0, x1, z1, grid) {
    const g = grid || this.g;
    const d = Math.hypot(x1 - x0, z1 - z0), n = Math.ceil(d / 0.9);
    for (let i = 1; i < n; i++) { const t = i / n; if (g[this.cellIdx(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t)]) return false; }
    return true;
  }
  // 用真实体积(solidAt)校验一条街道线段, 供 A* 拉直: 身体 AABB 沿线段每 0.5m 采样, 不会切墙角/贴边穿物
  segClear(ax, az, bx, bz, body) {
    const d = Math.hypot(bx - ax, bz - az), n = Math.max(1, Math.ceil(d / 0.5));
    for (let i = 0; i <= n; i++) { const t = i / n; if (this.solidAt(ax + (bx - ax) * t, 0, az + (bz - az) * t, body.r, body.h, body.step)) return false; }
    return true;
  }
  astar(sx, sz, tx, tz, grid, body) {
    const g = grid || this.g;
    const n = this.navN, cs = this.navCs;
    const s = this.nearestFree(this.cellIdx(sx, sz) % n, Math.floor(this.cellIdx(sx, sz) / n), g);
    const t = this.nearestFree(this.cellIdx(tx, tz) % n, Math.floor(this.cellIdx(tx, tz) / n), g);
    if (s < 0 || t < 0) return [[tx, tz]];
    // 目标格被挡(落在道具/墙角里), 或目标点本身放不下这个身体时: 终点吸附到最近的可通行格中心
    const tFree = !g[this.cellIdx(tx, tz)] && !(body && this.solidAt(tx, 0, tz, body.r, body.h, body.step));
    const cellCtr = i => [this.navOx + (i % n + 0.5) * cs, this.navOz + (((i / n) | 0) + 0.5) * cs];
    if (s === t) return tFree ? [[tx, tz]] : [cellCtr(t)];
    const gS = this._gS, fS = this._fS, from = this._from, st = this._st, heap = this._heap;
    gS.fill(1e9); st.fill(0); heap.length = 0;
    const tix = t % n, tiz = (t / n) | 0;
    const push = i => { const h = heap; h.push(i); let k = h.length - 1; while (k > 0) { const p = (k - 1) >> 1; if (fS[h[p]] <= fS[h[k]]) break; const q = h[p]; h[p] = h[k]; h[k] = q; k = p; } };
    const pop = () => { const h = heap, top = h[0], last = h.pop(); if (h.length) { h[0] = last; let k = 0; for (; ;) { const l = k * 2 + 1, r = l + 1; let m = k; if (l < h.length && fS[h[l]] < fS[h[m]]) m = l; if (r < h.length && fS[h[r]] < fS[h[m]]) m = r; if (m === k) break; const q = h[m]; h[m] = h[k]; h[k] = q; k = m; } } return top; };
    gS[s] = 0; fS[s] = 0; from[s] = -1; push(s);
    let found = false, it = 0;
    while (heap.length && it++ < 70000) {
      const c = pop(); if (st[c]) continue; st[c] = 1; if (c === t) { found = true; break; }
      const cx = c % n, cz = (c / n) | 0;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dz) continue; const x = cx + dx, z = cz + dz; if (x < 0 || z < 0 || x >= n || z >= n) continue;
        const ni = z * n + x; if (g[ni] || st[ni]) continue;
        if (dx && dz && (g[cz * n + x] || g[z * n + cx])) continue;
        const ng = gS[c] + (dx && dz ? 1.4142 : 1);
        if (ng < gS[ni]) { gS[ni] = ng; from[ni] = c; const ax = Math.abs(x - tix), az = Math.abs(z - tiz); fS[ni] = ng + ax + az - 0.5858 * Math.min(ax, az); push(ni); }
      }
    }
    if (!found) return tFree ? [[tx, tz]] : [cellCtr(t)];
    const cells = []; let c = t, guard = 0;
    while (c >= 0 && guard++ < 12000) { cells.push([this.navOx + (c % n + 0.5) * cs, this.navOz + (((c / n) | 0) + 0.5) * cs]); c = from[c]; }
    cells.reverse();
    if (tFree) cells.push([tx, tz]);
    // 视线拉直(带 body: 用真实体积 solidAt 校验, 采样步长 0.5m; 不带 body: 旧网格采样)
    const out = []; let i = 0;
    while (i < cells.length - 1) {
      let j = Math.min(cells.length - 1, i + (body ? 18 : 30));
      while (j > i + 1 && !(body ? this.segClear(cells[i][0], cells[i][1], cells[j][0], cells[j][1], body) : this.gridClear(cells[i][0], cells[i][1], cells[j][0], cells[j][1], g))) j--;
      out.push(cells[j]); i = j;
    }
    if (!out.length) out.push(cells[cells.length - 1]);
    return out;
  }
  // 计算从 bot 当前位置到目标的路径点 [{x,y,z,st,sw}]:
  //   室外 = gDog 街道网格 A*; 室内 = 逐层 0.3m 网格 A*; 上下楼 = stairWps 真实折返楼梯路点(逐级踏步, 不直接改 y)
  //   st=1 室内/门口路点; sw=1 楼梯段路点(到达阈值更小, 限速一格格走)
  routeTo(bot, gx, gy, gz) {
    const rawCur = this.locate(bot.x, bot.y, bot.z), tgt = this.locate(gx, gy, gz);
    let cur = rawCur;
    const wps = [];
    const addFloor = (bi, k, sx, sz, tx, tz) => {
      const pp = this.floorPath(bi, k, sx, sz, tx, tz), fy = this.floorY(bi, k);
      for (const p of pp) wps.push({ x: p[0], y: fy, z: p[1], st: 1 });
    };
    const addStairs = (bi, k0, k1) => {
      const st = k1 > k0 ? 1 : -1;
      for (let k = k0; k !== k1; k += st) { const leg = this.stairWps(bi, k, k + st); for (const p of leg) wps.push(p); }
    };
    // 门口过渡区: 狗刚出门/刚进门、位置还在门洞内(被 locate 判为街面)时, 按目标楼 0 层处理, 避免被 A* 拉回街上
    if (cur.bi < 0 && tgt.bi >= 0) {
      const tb = this.B[tgt.bi];
      const dOut = Math.hypot(bot.x - tb.doorOut[0], bot.z - tb.doorOut[1]);
      const dIn = Math.hypot(bot.x - tb.doorIn[0], bot.z - tb.doorIn[2]);
      if (Math.abs(bot.y - tb.Y0) < 1.3 && (dOut < 2.2 || dIn < 3.2)) cur = { bi: tgt.bi, k: 0 };
    }
    if (cur.bi >= 0 && cur.bi === tgt.bi) {
      const b = this.B[cur.bi];
      const inDoor = rawCur.bi < 0;
      if (inDoor) wps.push({ x: b.doorIn[0], y: b.doorIn[1], z: b.doorIn[2], st: 1, door: 1 });
      const sx = inDoor ? b.doorIn[0] : bot.x, sz = inDoor ? b.doorIn[2] : bot.z;
      if (cur.k === tgt.k) { addFloor(cur.bi, cur.k, sx, sz, gx, gz); return wps; }
      // 同一栋楼不同楼层: 当前层走到楼梯口 → 逐层走真实楼梯 → 目标层走到目标点
      addFloor(cur.bi, cur.k, sx, sz, b.landings[cur.k][0], b.landings[cur.k][2]);
      addStairs(cur.bi, cur.k, tgt.k);
      addFloor(cur.bi, tgt.k, b.landings[tgt.k][0], b.landings[tgt.k][2], gx, gz);
      return wps;
    }
    let sx = bot.x, sz = bot.z;
    if (cur.bi >= 0) {
      const b = this.B[cur.bi];
      const di = Math.hypot(bot.x - b.doorIn[0], bot.z - b.doorIn[2]);
      if (!(cur.k === 0 && di < 3.0)) {          // 已在本层门口附近就不必再绕去楼梯口
        addFloor(cur.bi, cur.k, bot.x, bot.z, b.landings[cur.k][0], b.landings[cur.k][2]);
        addStairs(cur.bi, cur.k, 0);
        addFloor(cur.bi, 0, b.landings[0][0], b.landings[0][2], b.doorIn[0], b.doorIn[2]);
      }
      wps.push({ x: b.doorOut[0], y: 0, z: b.doorOut[1], st: 1, door: 1 });
      sx = b.doorOut[0]; sz = b.doorOut[1];
    }
    if (tgt.bi >= 0) {
      const b = this.B[tgt.bi];
      const sp = this.astar(sx, sz, b.doorOut[0], b.doorOut[1], this.gDog, DOG_BODY);
      for (const p of sp) wps.push({ x: p[0], y: 0, z: p[1] });
      wps.push({ x: b.doorOut[0], y: 0, z: b.doorOut[1], st: 1, door: 1 });
      wps.push({ x: b.doorIn[0], y: b.doorIn[1], z: b.doorIn[2], st: 1, door: 1 });
      if (tgt.k === 0) addFloor(tgt.bi, 0, b.doorIn[0], b.doorIn[2], gx, gz);
      else {
        addFloor(tgt.bi, 0, b.doorIn[0], b.doorIn[2], b.landings[0][0], b.landings[0][2]);
        addStairs(tgt.bi, 0, tgt.k);
        addFloor(tgt.bi, tgt.k, b.landings[tgt.k][0], b.landings[tgt.k][2], gx, gz);
      }
    } else {
      const sp = this.astar(sx, sz, gx, gz, this.gDog, DOG_BODY);
      for (const p of sp) wps.push({ x: p[0], y: 0, z: p[1] });
    }
    return wps;
  }
  // 是否"正在走楼梯段": 走楼梯途中不重算路径(否则目标一移动就被拉回取整楼层来回振荡)
  // 只有"下一段就是楼梯段、且脚已经不在楼层平面上"才算楼梯途中。
  // 旧实现只要路线里还剩楼梯路点就为真: 狗在街上/楼层里带着一条上楼路线时永远不重算路径,
  // 于是"看见人 / 收到同伴信号 / 挨打"都只改状态不改路线 —— 表现为狗照旧走进大楼上楼, 玩家贴脸开枪都没反应。
  stairTransit(b) {
    const r = b.route; if (!r || b.pi >= r.length) return false;
    if (!r[b.pi].sw) return false;
    const L = this.locate(b.x, b.y, b.z);
    if (L.bi < 0) return false;                 // 门口过渡区(还在楼外): 可以重算
    return Math.abs(b.y - this.floorY(L.bi, L.k)) > 0.12;   // 脚不在楼层平面上 = 确实在梯道 / 中间平台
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
  pickStreet(minDist, fromX, fromZ, grid) {
    const cells = this.streetCells; let pick = null;
    if (!cells.length) return { x: 0, z: 0 };
    for (let i = 0; i < 32; i++) {
      const c = cells[(Math.random() * cells.length) | 0];
      const x = c[0] + (Math.random() - 0.5) * 1.2, z = c[1] + (Math.random() - 0.5) * 1.2;
      if (grid && grid[this.cellIdx(x, z)]) continue;
      pick = { x, z };
      if (fromX !== undefined) { if (Math.hypot(x - fromX, z - fromZ) >= (minDist || 25)) break; continue; }
      let ok = true; for (const h of this.humans.values()) if (h.alive && Math.hypot(h.x - x, h.z - z) < (minDist || 25)) { ok = false; break; }
      if (ok) break;
    }
    if (!pick) { const c = cells[(Math.random() * cells.length) | 0]; pick = { x: c[0], z: c[1] }; }
    return pick;
  }
  // 地图外缘出生环: 沿 96 个角度从最外圈向内找真实体积可站立点(半径≥96m, 且在 A* 网格内自由), 供波次机器人从地图边缘走进来
  buildEdgeRing(body, minR) {
    const pts = [], K = 96, cx = this.navOx + this.navN * this.navCs / 2, cz = this.navOz + this.navN * this.navCs / 2;
    const grid = body === BOSS_BODY ? this.gBoss : this.gDog;
    const comp = body === BOSS_BODY ? this.compBoss : this.compDog;
    // 只保留与主战区(0,20 附近街道)连通的点: 避免刷在被围栏/楼群隔断的外缘死角里原地打转
    const main = comp[this.cellIdx(0, 20)];
    for (let k = 0; k < K; k++) {
      const a = (k / K) * TAU; let found = null;
      for (let r = 123; r >= minR; r -= 1) {
        const x = cx + Math.cos(a) * r, z = cz + Math.sin(a) * r, ci = this.cellIdx(x, z);
        if (this.insideBld(x, z, 1.2)) continue;
        if (this.solidAt(x, 0, z, body.r, body.h, body.step)) continue;
        if (grid[ci]) continue;
        if (main && comp[ci] !== main) continue;
        found = { x: r2(x), z: r2(z) }; break;
      }
      if (found) pts.push(found);
    }
    return pts;
  }
  // 从出生环取点: 按槽位均匀铺满一圈(phase 为每波随机相位), 并避开已有机器人
  pickEdgePoint(ring, slot, total, phase, clearR) {
    const L = ring ? ring.length : 0; if (!L) return null;
    let idx0;
    if (slot === undefined || slot === null || !total) idx0 = (Math.random() * L) | 0;
    else idx0 = Math.floor(((slot + 0.5) / total + (phase || 0)) * L) % L;
    const cr = clearR || 1.4;
    for (let d = 0; d < L; d++) {
      const p = ring[(idx0 + d) % L];
      let clash = false;
      for (const o of this.bots.values()) if (o.alive && Math.hypot(o.x - p.x, o.z - p.z) < cr) { clash = true; break; }
      if (!clash) return p;
    }
    return ring[idx0];
  }
  // 战区中心附近街道点(Boss 从边缘刷出后先往内圈走)
  pickCenterStreet(grid) {
    const cells = this.streetCells; let pick = null;
    if (!cells.length) return { x: 0, z: 0 };
    for (let i = 0; i < 48; i++) {
      const c = cells[(Math.random() * cells.length) | 0];
      const x = c[0] + (Math.random() - 0.5) * 1.2, z = c[1] + (Math.random() - 0.5) * 1.2;
      if (Math.abs(x) > 62 || Math.abs(z) > 62) continue;
      if (grid && grid[this.cellIdx(x, z)]) continue;
      pick = { x, z }; break;
    }
    if (!pick) { const p = this.pickStreet(10, 0, 0, grid); pick = { x: p.x, z: p.z }; }
    return pick;
  }
  // 随机巡逻目标: 机器军团不知道人类在哪出生, 只能全图游走(街道 ~55% / 室内 ~45%), 不蹲守固定点
  // 分散策略: 每只狗选目标时按"离其它机器人当前位置/目的地尽量远 + 楼栋/楼层占用越少越优先"打分, 避免几只狗扎堆钻同一栋楼/同一条街
  roamGoal(b) {
    const cur = this.locate(b.x, b.y, b.z);
    const others = [];
    const bldOcc = new Array(this.B.length).fill(0), floorOcc = new Map();
    for (const o of this.bots.values()) {
      if (o === b || !o.alive || o.ctrl) continue;
      others.push([o.x, o.z]);
      if (o.routeDest) others.push([o.routeDest.x, o.routeDest.z]);
      if (o.droneGoal) others.push([o.droneGoal.x, o.droneGoal.z]);
      const load = this.locate(o.x, o.y, o.z), rd = o.routeDest;
      const pairs = [[load.bi, load.k]];
      if (rd && rd.bi !== undefined) pairs.push([rd.bi, rd.k || 0]);
      for (const pr of pairs) {
        if (pr[0] < 0) continue;
        bldOcc[pr[0]]++; const fk = pr[0] + ':' + pr[1]; floorOcc.set(fk, (floorOcc.get(fk) || 0) + 1);
      }
    }
    const minDist = (x, z) => { let m = 1e9; for (let i = 0; i < others.length; i++) { const d = Math.hypot(others[i][0] - x, others[i][1] - z); if (d < m) m = d; } return m === 1e9 ? 60 : m; };
    const rnd = () => (Math.random() - 0.5) * 8;
    const entering = !!b.entering;   // 刚从地图外缘刷出: 第一站必须往战区里面走, 不沿边缘打转
    let bestIn = null, bestInScore = -1e9, bestSt = null, bestStScore = -1e9;
    if (this.spawns.length) {
      for (let i = 0; i < 20; i++) {
        const s = this.spawns[(Math.random() * this.spawns.length) | 0];
        if (cur.bi === s.b && cur.k === s.k && Math.hypot(s.x - b.x, s.z - b.z) < 14) continue;
        if (cur.bi === s.b && Math.random() < 0.55) continue;
        let sc = Math.min(34, minDist(s.x, s.z)) + rnd() - bldOcc[s.b] * 7 - (floorOcc.get(s.b + ':' + s.k) || 0) * 5;
        if (cur.bi === s.b) sc -= 5;
        if (entering && Math.hypot(s.x, s.z) > 85) sc -= 15;
        if (sc > bestInScore) { bestInScore = sc; bestIn = { x: s.x, y: s.y, z: s.z, bi: s.b, k: s.k }; }
      }
    }
    if (this.streetCells.length) {
      for (let i = 0; i < 18; i++) {
        const c = this.streetCells[(Math.random() * this.streetCells.length) | 0];
        const x = c[0] + (Math.random() - 0.5) * 1.2, z = c[1] + (Math.random() - 0.5) * 1.2;
        if (this.gDog[this.cellIdx(x, z)]) continue;
        const d0 = Math.hypot(x - b.x, z - b.z);
        if (d0 < 18) continue;
        if (cur.bi < 0 && d0 < 22) continue;
        if (entering && Math.max(Math.abs(x), Math.abs(z)) > 70) continue;
        let sc = Math.min(34, minDist(x, z)) + rnd() - (d0 < 26 ? 6 : 0);
        if (sc > bestStScore) { bestStScore = sc; bestSt = { x, y: 0, z }; }
      }
    }
    let tgt = null;
    if (bestIn && bestSt) tgt = Math.random() < 0.55 ? bestSt : bestIn;
    else tgt = bestIn || bestSt;
    if (!tgt) { const p = this.pickStreet(20, b.x, b.z, this.gDog); tgt = { x: p.x, y: 0, z: p.z }; }
    b.entering = false;
    return tgt;
  }
  join(conn, team, kind, sid) {
    if (conn.role) return { ok: false, err: '你已经在战场中,请先退出当前阵营' };
    const now = this.now;
    const name = conn.user ? conn.user.name : this.guestName();
    conn.guestName = name;
    // 断线重连: 同一个客户端会话(sid)在 60s 内重新加入时沿用原来的 pid / 名称 / 战绩
    conn.sid = typeof sid === 'string' ? sid.slice(0, 48) : '';
    let reuse = null;
    if (conn.sid) {
      const keep = this.recentLeaves.get(conn.sid);
      if (keep && keep.team === team && now - keep.at <= 60000 && !this.humans.has(keep.pid) && !this.robots.has(keep.pid)) { reuse = keep; this.recentLeaves.delete(conn.sid); }
    }
    if (team === 'human') {
      if (this.humans.size >= this.cfg.maxHumans) return { ok: false, err: '人类阵营已满员 (上限 ' + this.cfg.maxHumans + ' 人)' };
      const pid = reuse ? reuse.pid : this.nextPid++;
      const nm = reuse ? reuse.name : name;
      const sp = this.pickSpawn();
      const H = { pid, conn, name: nm, guest: !conn.user, reg: !!conn.user, kills: reuse ? reuse.kills : 0, deaths: reuse ? reuse.deaths : 0, score: reuse ? reuse.score : 0, hp: 100, shield: 50, alive: true, respawnAt: 0, lastHurt: now, x: sp.x, y: sp.y, z: sp.z, yaw: Math.random() * TAU, pitch: 0, ping: -1 };
      this.humans.set(pid, H); conn.role = 'human'; conn.pid = pid;
      if (this.phase === 'waiting') { this.wave = 1; this.setPhase('rest', now + this.timing.prep); }
      this.ev({ e: 'join', name: nm, team: 'human', pid, rejoin: reuse ? 1 : 0 });
      this.ev({ e: 'spawn', pid, x: sp.x, y: sp.y, z: sp.z, yaw: H.yaw });
      if (conn.user) { const u = conn.user; if ((u.bestWave || 0) < this.wave) { u.bestWave = this.wave; this.saveSoon(); } }
      this.rosterDirty = true;
      return { ok: true, you: { pid, team: 'human', name: nm, guest: H.guest, rejoin: reuse ? 1 : 0 }, spawn: { x: sp.x, y: sp.y, z: sp.z, yaw: H.yaw }, phase: this.phase, wave: this.wave, brk: this.glassBroken.slice() };
    }
    if (team === 'robot') {
      if (kind !== 'drone') kind = 'dog';
      if (this.robots.size >= 24) return { ok: false, err: '机器阵营玩家已满 (24)' };
      const pid = reuse ? reuse.pid : this.nextPid++;
      const nm = reuse ? reuse.name : name;
      const R = { pid, conn, name: nm, guest: !conn.user, reg: !!conn.user, kind, kills: reuse ? reuse.kills : 0, deaths: reuse ? reuse.deaths : 0, score: reuse ? reuse.score : 0, alive: true, respawnAt: 0, botId: 0, ping: -1, ammo: kind === 'dog' ? BOT_DEF.DOG.mgMax : 0, supT: 0 };
      this.robots.set(pid, R); conn.role = 'robot'; conn.pid = pid;
      this.spawnRobotPlayerBot(R, now);
      this.ev({ e: 'join', name: nm, team: 'robot', pid, rejoin: reuse ? 1 : 0 });
      this.rosterDirty = true;
      const bot = this.bots.get(R.botId);
      return { ok: true, you: { pid, team: 'robot', kind, name: nm, guest: R.guest, ammo: R.ammo, rejoin: reuse ? 1 : 0 }, spawn: { x: bot.x, y: bot.y, z: bot.z, yaw: bot.yaw, bid: bot.bid }, brk: this.glassBroken.slice() };
    }
    if (team === 'admin') {
      if (!conn.user || !conn.user.admin) return { ok: false, err: '需要管理员账号登录' };
      conn.role = 'admin'; conn.pid = 0; this.admins.set(conn.cid, conn);
      this.rosterDirty = true;
      return { ok: true, you: { pid: 0, team: 'admin', name: conn.user.name }, brk: this.glassBroken.slice() };
    }
    return { ok: false, err: '未知阵营' };
  }
  // disconnected=true 表示连接断开(不是玩家主动退出): 为该客户端会话(sid)保留 60 秒席位, 重连时沿用 pid 与战绩
  removeParticipant(conn, disconnected) {
    const now = this.now;
    if (conn.role === 'human') {
      const H = this.humans.get(conn.pid);
      if (H) {
        this.humans.delete(conn.pid); conn.role = null; conn.pid = 0;
        if (disconnected && conn.sid) this.recentLeaves.set(conn.sid, { team: 'human', pid: H.pid, name: H.name, kills: H.kills, deaths: H.deaths, score: H.score, at: now });
        this.ev({ e: 'leave', name: H.name, team: 'human', pid: H.pid }); this.rosterDirty = true; this.checkHumansGone(now);
      }
    } else if (conn.role === 'robot') {
      const R = this.robots.get(conn.pid);
      if (R) {
        this.removeBot(R.botId); this.robots.delete(conn.pid); conn.role = null; conn.pid = 0;
        if (disconnected && conn.sid) this.recentLeaves.set(conn.sid, { team: 'robot', pid: R.pid, name: R.name, kills: R.kills, deaths: R.deaths, score: R.score, at: now });
        this.ev({ e: 'leave', name: R.name, team: 'robot', pid: R.pid }); this.rosterDirty = true;
      }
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
    const D = kind === 0 ? BOT_DEF.DOG : kind === 1 ? BOT_DEF.DRONE : kind === 2 ? BOT_DEF.TESLA : BOT_DEF.UNITREE;
    const boss = kind >= 2;
    // Boss 血量随波次档位提升(每 3 关 +10% 基础血量); 其它机器人用基础值
    const hp0 = boss ? Math.round(D.hp * (opt.hpScale !== undefined ? opt.hpScale : this.bossHpScale(this.wave))) : D.hp;
    const b = {
      bid: this.nextBid++, kind, ctrl: opt.ctrl || 0, waveBot: !!opt.waveBot,
      x, y, z, yaw: Math.random() * TAU, hp: hp0, maxHp: hp0, armor: D.armor, alive: true,
      state: 'patrol', targetPid: 0, lastSeen: null, lastSeenT: 0, alertT: 0, alertUntil: 0, signalT: 0,
      route: null, pi: 0, routeDest: null, repathT: 0, idleAt: 0, idleUntil: 0, searchUntil: 0,
      fireT: 0.8 + Math.random() * 1.6, lungeCD: 0.6 + Math.random(), lungeT: 0, lungeTarget: 0, lungeTo: null,
      alt: kind === 1 ? 5 + Math.random() * 2.5 : 0, flank: (this.nextBid % 2) ? 1 : -1, seed: Math.random() * 100,
      stuckT: 0, lastX: x, lastZ: z, lastPosT: this.now || Date.now(),
      orbit: Math.random() * TAU, orbitDir: Math.random() < 0.5 ? -1 : 1, droneGoal: null,
      gun: false, ammo: 0, mgT: 0, vy: 0, hitWall: false, entering: false, bossTier: boss ? Math.max(1, Math.floor((this.wave || 1) / Math.max(1, this.cfg.bossEvery | 0))) : 0
    };
    // 第 6 波起 NPC 机械狗自带背挂机枪; 玩家控制的机器狗(opt.ctrl)不带, 弹药由玩家自己补给
    if (kind === 0 && !opt.ctrl && this.wave >= DOG_GUN_WAVE) { b.gun = true; b.ammo = BOT_DEF.DOG.npcAmmo; }
    if (boss) {
      b.atkT = 0.8 + Math.random() * 0.8; b.atkWind = 0; b.atkPid = 0;
      b.jumpT = 0; b.jumpDur = 0; b.jumpA = null; b.jumpB = null; b.jumpCd = 2.5; b.jumpArc = 3.0;
      b.liftT = 0; b.liftDur = 0; b.liftFrom = 0; b.liftTo = 0; b.liftX = x; b.liftZ = z; b.liftBi = -1; b.liftCd = 0;
      b.summonT = 2.5; b.alertT2 = 0; b.siegeA = Math.random() * TAU; b.bsub = null; b.patrolTgt = null; b.searchTgt = null;
    }
    this.bots.set(b.bid, b);
    return b;
  }
  // 波次刷怪: opt.edge=true 时从地图外缘出生环刷出(按槽位均匀铺满一圈); 不带 opt 时保留旧的随机街道点(供测试/调试直接调用)
  spawnAI(kind, waveBot, opt) {
    if (kind >= 2) return this.spawnBoss(kind, waveBot, opt);
    opt = opt || {};
    let p = null;
    if (opt.edge || opt.slot !== undefined) {
      const q = this.pickEdgePoint(this.edgeDog, opt.slot, opt.total, opt.phase, kind === 0 ? 1.3 : 2.0);
      if (q) {
        if (kind === 0) { const sf = this.safeSpot(q.x, q.z, DOG_R, DOG_H, DOG_STEP, this.gDog); p = { x: sf[0], z: sf[1] }; }
        else p = { x: q.x, z: q.z };
      }
    }
    if (!p) {
      if (kind === 0) { const p0 = this.pickStreet(24, undefined, undefined, this.gDog); const q = this.safeSpot(p0.x, p0.z, DOG_R, DOG_H, DOG_STEP, this.gDog); p = { x: q[0], z: q[1] }; }
      else p = this.pickStreet(24);
    }
    const b = this.mkBot(kind, p.x, kind === 1 ? 5 + Math.random() * 2.5 : 0, p.z, { waveBot });
    if (opt.edge || opt.slot !== undefined) b.entering = true;
    this.ev({ e: 'spawn', kind, bid: b.bid, x: r2(b.x), y: r2(b.y), z: r2(b.z) });
    return b;
  }
  // Boss 血量倍率: 每 bossEvery 波升 1 档, 每档 +bossHpPct% 基础血量(第 3 波 100%, 第 6 波 110%, 第 9 波 120% …)
  bossHpScale(w) {
    const n = this.cfg.bossEvery | 0; if (n <= 0) return 1;
    const tier = Math.floor((w || 0) / n);
    if (tier < 1) return 1;
    return 1 + (tier - 1) * clamp(+this.cfg.bossHpPct || 0, 0, 100) / 100;
  }
  // Boss(特斯拉=2 / 宇树=3): 从地图外缘 Boss 环刷出(真实体积安全点), 波次 Boss 走进内圈巡逻
  spawnBoss(kind, waveBot, opt) {
    opt = opt || {};
    let p = null;
    const ring = this.edgeBoss || [];
    if (ring.length) {
      const q = this.pickEdgePoint(ring, opt.slot, opt.total, opt.phase, 2.2);
      if (q) { const sf = this.safeSpot(q.x, q.z, BOSS_R, BOSS_H, BOSS_STEP, this.gBoss); p = { x: sf[0], z: sf[1] }; }
    }
    if (!p) { const p0 = this.pickStreet(30, undefined, undefined, this.gBoss); const sf = this.safeSpot(p0.x, p0.z, BOSS_R, BOSS_H, BOSS_STEP, this.gBoss); p = { x: sf[0], z: sf[1] }; }
    const scale = opt.hpScale !== undefined ? opt.hpScale : this.bossHpScale(this.wave);
    const b = this.mkBot(kind, p.x, 0, p.z, { waveBot: !!waveBot, hpScale: scale });
    if (waveBot) { const c = this.pickCenterStreet(this.gBoss); b.patrolTgt = { x: c.x, z: c.z }; b.idleUntil = (this.now || 0) + 300 + Math.random() * 400; }
    this.ev({ e: 'spawn', kind, bid: b.bid, x: r2(b.x), y: 0, z: r2(b.z) });
    this.ev({ e: 'boss', id: b.bid, kind, name: BOSS_NAME[kind], x: r2(b.x), y: 0, z: r2(b.z), maxHp: b.maxHp });
    return b;
  }
  bossesForWave(w) { const n = this.cfg.bossEvery | 0; return n > 0 && w > 0 && w % n === 0; }
  // Boss 波同步: 始终保持 2 台波次 Boss(特斯拉+宇树); 存活的原地升到新档血量, 阵亡/缺失的按新档补齐
  spawnBossWave(phase) {
    const n = this.cfg.bossEvery | 0;
    if (!this.bossesForWave(this.wave)) return 0;
    const tier = Math.max(1, Math.floor(this.wave / n));
    const scale = this.bossHpScale(this.wave);
    let count = 0;
    for (let ki = 0; ki < BOSS_KINDS.length; ki++) {
      const kind = BOSS_KINDS[ki], D = kind === 2 ? BOT_DEF.TESLA : BOT_DEF.UNITREE;
      const want = Math.round(D.hp * scale);
      let ex = null;
      for (const o of this.bots.values()) if (o.alive && !o.ctrl && o.waveBot && o.kind === kind) { ex = o; break; }
      if (ex) {
        const oldMax = ex.maxHp || D.hp;
        if (want !== oldMax) { ex.maxHp = want; ex.hp = Math.min(want, ex.hp + Math.max(0, want - oldMax)); }
        ex.bossTier = tier;
        this.ev({ e: 'boss', id: ex.bid, kind, name: BOSS_NAME[kind], x: r2(ex.x), y: r2(ex.y), z: r2(ex.z), maxHp: want, up: 1 });
      } else {
        const b = this.spawnBoss(kind, true, { slot: ki, total: BOSS_KINDS.length, phase: phase || 0, hpScale: scale });
        b.bossTier = tier;
      }
      count++;
    }
    return count;
  }
  // 构建本波的陆续出生队列: 狗/无人机按比例交错排列(保持比例且均匀), 出生时间在前 spawnWindowMs 内均匀铺开
  beginWaveSpawns(now, cnt) {
    const total = (cnt.dogs | 0) + (cnt.drones | 0), list = [];
    for (let i = 0; i < total; i++) {
      const isDrone = Math.floor((i + 1) * cnt.drones / total) > Math.floor(i * cnt.drones / total);
      list.push(isDrone ? 1 : 0);
    }
    const win = Math.max(0, +this.cfg.spawnWindowMs || 0);
    const dur = win <= 0 ? 0 : Math.min(win, Math.max(0, this.waveMs - 2000));
    this.waveQueue = { wave: this.wave, total, list, dogs: cnt.dogs | 0, drones: cnt.drones | 0, startAt: now, dur, spawned: 0, phase: Math.random() };
    return this.waveQueue;
  }
  // 每 0.1s 推进出生队列: 到点的才刷出; 场上达到 maxBots 时暂缓(等有空位继续补上, 实现旧怪未清完新波叠加)
  tickWaveSpawns(now) {
    const q = this.waveQueue; if (!q || q.wave !== this.wave) return;
    const cap = Math.max(1, this.cfg.maxBots | 0);
    let budget = q.dur <= 0 ? 99999 : 8;   // 每 tick 最多 8 只, 避免大波次单帧卡顿
    while (q.spawned < q.total && budget-- > 0) {
      const i = q.spawned;
      const due = q.dur <= 0 ? q.startAt : q.startAt + q.dur * (i / q.total);
      if (now + 0.5 < due) break;
      if (this.bots.size >= cap) break;
      const kind = q.list[i];
      this.spawnAI(kind, true, { edge: true, slot: i, total: q.total, phase: q.phase });
      q.spawned++;
    }
  }
  spawnRobotPlayerBot(R, now) {
    const kind = R.kind === 'drone' ? 1 : 0;
    let p = this.pickStreet(26, undefined, undefined, this.gDog);
    if (kind === 0) { const q = this.safeSpot(p.x, p.z, DOG_R, DOG_H, DOG_STEP, this.gDog); p = { x: q[0], z: q[1] }; }
    const b = this.mkBot(kind, p.x, kind === 0 ? 0 : 6 + Math.random() * 2, p.z, { ctrl: R.pid, waveBot: false });
    b.state = 'ctrl';
    R.botId = b.bid; R.alive = true; R.respawnAt = 0; R.supT = 0;
    if (kind === 0) R.ammo = BOT_DEF.DOG.mgMax;
    this.ev({ e: 'spawn', kind, bid: b.bid, x: r2(b.x), y: r2(b.y), z: r2(b.z), pid: R.pid, ammo: R.ammo || 0 });
    return b;
  }
  removeBot(bid) { const b = this.bots.get(bid); if (b) { b.alive = false; this.bots.delete(bid); } }
  clearBots() { this.bots.clear(); this.waveQueue = null; if (this._packT) this._packT.clear(); }
  waveCounts(w) {
    const c = this.cfg;
    const baseD = Math.max(0, c.baseDogs | 0), baseU = Math.max(0, c.baseDrones | 0), base = baseD + baseU;
    if (!base) return { dogs: 0, drones: 0 };
    const gp = clamp((+c.growPct || 0) / 100, 0, 3);
    const cap = Math.max(0, c.maxBots | 0);
    let total = Math.round(base * Math.pow(1 + gp, Math.max(0, (w | 0) - 1)));
    if (total > cap) total = cap;
    if (total <= 0) return { dogs: 0, drones: 0 };
    let dogs = Math.round(total * baseD / base);
    if (cap >= 2 && baseD > 0 && baseU > 0 && total >= 2) { if (dogs < 1) dogs = 1; if (total - dogs < 1) dogs = total - 1; }
    return { dogs, drones: total - dogs };
  }
  startWave(now) {
    if (this.humans.size === 0) { this.goWaiting(now); return; }
    this.waveQueue = null;
    let cnt = this.waveCounts(this.wave);
    if (cnt.dogs + cnt.drones <= 0) cnt = { dogs: 1, drones: 0 }; // 管理员把数量全设为 0 时也至少来 1 只, 避免波次瞬间空转
    this.setPhase('wave', 0);
    const q = this.beginWaveSpawns(now, cnt);
    const nb = this.spawnBossWave(q.phase);
    for (const h of this.humans.values()) { if (h.conn && h.conn.user) { const u = h.conn.user; if ((u.bestWave || 0) < this.wave) { u.bestWave = this.wave; this.saveSoon(); } } }
    this.nextWaveAt = now + this.waveMs; this.lastClearWave = 0;
    this.rosterDirty = true;
    this.ev({ e: 'wave', n: this.wave, dogs: cnt.dogs, drones: cnt.drones, bosses: nb, nw: this.nextWaveAt });
    this.tickWaveSpawns(now);
  }
  // 倒计时到点: 无论场上还有没有旧机器, 新一波继续压上(旧机器保留, 新波在 2 分钟内均匀刷出, 总数受 maxBots 限制)
  spawnNextWave(now) {
    if (this.humans.size === 0) { this.goWaiting(now); return; }
    this.wave++;
    // 进入第 6 波(第五关之后): 场上幸存的 NPC 机械狗也立刻换上背挂机枪(玩家机器狗 ctrl 不受影响)
    if (this.wave >= DOG_GUN_WAVE) for (const o of this.bots.values()) if (o.alive && !o.ctrl && o.kind === 0 && !o.gun) { o.gun = true; o.ammo = BOT_DEF.DOG.npcAmmo; }
    this.waveQueue = null;
    const cnt = this.waveCounts(this.wave);
    const q = this.beginWaveSpawns(now, cnt);
    const nb = this.spawnBossWave(q.phase);
    for (const h of this.humans.values()) { if (h.conn && h.conn.user) { const u = h.conn.user; if ((u.bestWave || 0) < this.wave) { u.bestWave = this.wave; this.saveSoon(); } } }
    this.nextWaveAt = now + this.waveMs;
    this.rosterDirty = true;
    this.ev({ e: 'wave', n: this.wave, dogs: cnt.dogs, drones: cnt.drones, bosses: nb, nw: this.nextWaveAt });
    this.tickWaveSpawns(now);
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
    // 战场重置: 玻璃全部复原(之后 ev reset 让客户端把玻璃与道具也恢复原状)
    this.brkOff.fill(0); this.glassBroken.length = 0;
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
      if (src && src.bot) { const bk = src.bot.kind; kind = bk === 0 ? 'dog' : bk === 1 ? 'drone' : bk === 2 ? 'tesla' : 'unitree'; if (src.bot.ctrl) { by = src.bot.ctrl; const R = this.robots.get(by); if (R) { R.kills++; R.score += 100; if (R.conn && R.conn.user) { R.conn.user.kills = (R.conn.user.kills || 0) + 1; R.conn.user.score = (R.conn.user.score || 0) + 100; this.saveSoon(); } } } }
      if (h.conn && h.conn.user) { h.conn.user.deaths = (h.conn.user.deaths || 0) + 1; this.saveSoon(); }
      this.ev({ e: 'killhuman', pid: h.pid, by, kind, x: r2(h.x), y: r2(h.y), z: r2(h.z) });
      this.rosterDirty = true;
    }
  }
  damageBot(bot, rawDmg, byPid, zone) {
    if (!bot || !bot.alive) return;
    const now = this.now;
    // 被人类攻击: 被打的机器自己立刻记下攻击者并转入追击(不再出现"挨打还继续巡逻钻楼道"的傻狗), 同时向周围同伴发信号
    const byH = byPid ? this.humans.get(byPid) : null;
    if (byH && byH.alive) {
      this.alertBot(bot, byH, now, 15000, { force: true });
      // 受击信号: 48m 内同伴赶来支援(Boss 60m), 更远的通过最多 2 级中继陆续聚集
      this.alertPack(bot.x, bot.z, byH, bot.kind >= 2 ? 60 : 48, bot.bid, { relay: 0.42, maxHop: 2, hold: 15000 });
    }
    let dmg = clamp(rawDmg, 1, 110);
    if (bot.kind === 0 || bot.kind >= 2) {
      if (bot.armor > 0) {
        bot.armor -= dmg; dmg *= 0.55;
        if (bot.armor <= 0) { bot.armor = 0; }
      } else if (zone === 'core') dmg *= 1.85;
      else if (zone === 'head') dmg *= 1.6;
    } else if (zone === 'rotor') dmg *= 1.15;
    bot.hp -= dmg;
    if (bot.hp <= 0) {
      bot.hp = 0; bot.alive = false; bot.deadAt = this.now;
      const ctrl = bot.ctrl, pts = bot.kind >= 2 ? 1000 : 100;
      this.bots.delete(bot.bid);
      if (ctrl) {
        const R = this.robots.get(ctrl);
        if (R) { R.alive = false; R.botId = 0; R.respawnAt = this.now + this.timing.robotRespawn; R.deaths++; this.rosterDirty = true; }
      }
      const H = byPid ? this.humans.get(byPid) : null;
      if (bot.kind >= 2) this.ev({ e: 'sys', msg: BOSS_NAME[bot.kind] + ' 被击毁' + (H ? '（' + H.name + '）' : '') });
      if (H) { H.kills++; H.score += pts; if (H.conn && H.conn.user) { H.conn.user.kills = (H.conn.user.kills || 0) + 1; H.conn.user.score = (H.conn.user.score || 0) + pts; this.saveSoon(); } }
      this.ev({ e: 'killbot', id: bot.bid, by: byPid || 0, kind: bot.kind, ctrl, x: r2(bot.x), y: r2(bot.y), z: r2(bot.z) });
      this.rosterDirty = true;
    }
  }
  // 客户端上报碎窗: 把对应碰撞盒标记为"视野放行"(los 跳过), 不动 solidAt / groundAt / 导航网格 —— 机器人仍按原碰撞盒绕路, 只是不再被玻璃挡住视线
  brk(conn, m) {
    const role = conn.role;
    if (role !== 'human' && role !== 'robot') return;         // 管理员/未参战的连接不能改战场
    const g = m.g;
    if (!Number.isInteger(g) || g < 0 || g >= this.glass.length) return;   // 只收整数 id(字符串 / 小数 / null / 缺字段一律忽略)
    const ci = this.glass[g]; if (!(ci >= 0 && ci < this.cols.length)) return;
    if (this.brkOff[ci]) return;                              // 已经碎了: 幂等, 不重复广播
    const P = this.participantOf(conn); if (!P || !P.alive) return;
    let ex = P.x, ey = P.y, ez = P.z;
    if (role === 'robot') { const b = this.bots.get(P.botId); if (!b || !b.alive) return; ex = b.x; ey = b.y; ez = b.z; }
    // 距离校验: 人类子弹最远 260m(与 hit 一致留余量); 机器玩家只能靠扑击/冲刺撞碎玻璃
    const c = this.cols[ci], d = Math.hypot((c[0] + c[3]) / 2 - ex, (c[2] + c[5]) / 2 - ez) + Math.abs((c[1] + c[4]) / 2 - ey) * 0.7;
    if (d > (role === 'robot' ? 8 : 300)) return;
    // 频率校验: 每秒最多 16 块(自动武器扫一排玻璃也够用)
    const now = this.now; P.brkWin = P.brkWin || [];
    while (P.brkWin.length && now - P.brkWin[0] > 1000) P.brkWin.shift();
    if (P.brkWin.length >= 16) return;
    P.brkWin.push(now);
    this.brkOff[ci] = 1; this.glassBroken.push(g);
    this.ev({ e: 'brk', g });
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
      if (vis) vis = this.los(bot.x, bot.y, bot.z, tgt.x, tgt.y + 1.2, tgt.z);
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
    // 找信号点附近最近的人类, 把位置告诉周围机器人(保持 16s 追击保护期, 不会刚聚集就跟丢解散)
    let nearH = null, nd = 30;
    for (const h of this.humans.values()) if (h.alive) { const d = Math.hypot(h.x - bot.x, h.z - bot.z); if (d < nd) { nd = d; nearH = h; } }
    for (const o of this.bots.values()) {
      if (!o.alive || o.ctrl || o === bot) continue;
      const d = Math.hypot(o.x - bot.x, o.z - bot.z);
      if (d > RAD) continue;
      if (nearH) this.alertBot(o, nearH, now, 16000, { force: true });
      else {
        o.state = 'hunt'; o.targetPid = 0; o.lastSeen = { x: bot.x, y: bot.y, z: bot.z }; o.lastSeenT = now;
        o.repathT = 0; if (!this.stairTransit(o)) o.route = null; o.alertT = now; o.idleUntil = 0;
        o.alertUntil = Math.max(o.alertUntil || 0, now + 16000);
        if (o.kind === 1) o.droneGoal = null;
        if (o.kind >= 2) { o.bsub = null; o.patrolTgt = null; o.searchTgt = null; }
      }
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
      // 新波次模型: 第 1 波 baseDogs 狗 + baseDrones 无人机, 之后每波总数复利 +growPct%; Boss 每 bossEvery 波固定 2 只
      c.baseDogs = num(m.baseDogs, 0, 120, c.baseDogs);
      c.baseDrones = num(m.baseDrones, 0, 120, c.baseDrones);
      c.growPct = num(m.growPct, 0, 300, c.growPct);
      c.maxBots = num(m.maxBots, 1, 1000, c.maxBots);
      c.bossEvery = num(m.bossEvery, 0, 50, c.bossEvery);
      if (m.bossHpPct !== undefined) c.bossHpPct = num(m.bossHpPct, 0, 100, c.bossHpPct);
      if (m.spawnWindowMs !== undefined) c.spawnWindowMs = num(m.spawnWindowMs, 0, Math.max(0, this.waveMs), c.spawnWindowMs);
      this.ev({ e: 'sys', msg: '管理员调整了波次配置: 第 1 波 狗 ' + c.baseDogs + ' + 无人机 ' + c.baseDrones + '，每波 +' + c.growPct + '%，总上限 ' + c.maxBots + '，Boss 每 ' + (c.bossEvery > 0 ? c.bossEvery + ' 波 2 只' : '关不生成') }); this.rosterDirty = true;
    } else if (cmd === 'setmusic') {
      const tr = num(m.track, 0, 5, this.cfg.musicTrack);
      const changed = tr !== this.cfg.musicTrack;
      // 重复设置同一曲目也要广播并强制同步(force=1 + 版本号): 管理员"再点一次"应把自选个人曲目的玩家拉回房间曲目
      this.cfg.musicTrack = tr;
      this.musicVer = (this.musicVer || 0) + 1;
      this.ev({ e: 'sys', msg: (changed ? '管理员切换了房间背景音乐：' : '管理员重新同步了房间背景音乐：') + TRACK_NAMES[tr] });
      this.ev({ e: 'music', track: tr, force: 1, v: this.musicVer });
      this.rosterDirty = true;
      this.msg({ t: 'ev', e: 'admack', _to: conn, cmd: 'setmusic', ok: 1, track: tr });
    } else if (cmd === 'addbot') {
      const kind = m.kind === 'drone' ? 1 : m.kind === 'tesla' ? 2 : m.kind === 'unitree' ? 3 : 0;
      // 管理员手动投放同样从地图外缘进入, 且不算波次怪(不影响清场)
      this.spawnAI(kind, false, { edge: true });
      this.rosterDirty = true;
    } else if (cmd === 'delbot') {
      const kind = m.kind === 'drone' ? 1 : m.kind === 'tesla' ? 2 : m.kind === 'unitree' ? 3 : 0; let victim = null;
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
    // 断线重连席位只保留 60 秒
    if (this.recentLeaves.size) for (const [k, v] of this.recentLeaves) if (now - v.at > 60000) this.recentLeaves.delete(k);
    // 阶段切换
    if (this.phase === 'waiting') {
      if (this.humans.size > 0) { this.wave = 1; this.setPhase('rest', now + this.timing.prep); this.ev({ e: 'rest', next: 1, left: this.timing.prep }); }
    } else if (this.phase === 'rest') {
      if (now >= this.phaseEnd) this.startWave(now);
    } else if (this.phase === 'wave') {
      if (this.nextWaveAt && now >= this.nextWaveAt) this.spawnNextWave(now);
      // 本波机器人在前 spawnWindowMs(默认 2 分钟)内按时间表从地图外缘逐个刷出
      this.tickWaveSpawns(now);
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
    // 无人机实际位置成对分离: 防止飞行中互相穿插/堆叠(受楼外约束)
    if (hunting) this.droneSeparate();
    // 波次清除检查: 必须"本波出生队列已全部刷完"且"场上没有存活的波次机器"才算清场(队列没刷完不算)
    if (this.phase === 'wave') {
      let waveAlive = 0;
      for (const b of this.bots.values()) { if (b.alive && b.waveBot) waveAlive++; }
      const q = this.waveQueue && this.waveQueue.wave === this.wave ? this.waveQueue : null;
      const pending = q ? Math.max(0, q.total - q.spawned) : 0;
      if (waveAlive === 0 && pending === 0) this.clearWave(now);
    }
    // 人类全灭检查
    if ((this.phase === 'wave' || this.phase === 'rest') && this.humans.size > 0) {
      let anyAlive = false; for (const h of this.humans.values()) if (h.alive) { anyAlive = true; break; }
      if (!anyAlive) this.wipe(now);
    }
    this.flushEv();
  }
  botTick(b, dt, now) {
    // 分派: Boss(特斯拉=2 / 宇树=3) / 无人机(1) 各走自己的 AI; 其余为机械狗(0)
    if (b.kind >= 2) return this.bossTick(b, dt, now);
    if (b.kind === 1) return this.droneTick(b, dt, now);
    // 冷却
    const GD = BOT_DEF.DOG;
    if (b.fireT > 0) b.fireT -= dt; if (b.lungeCD > 0) b.lungeCD -= dt; if (b.mgT > 0) b.mgT -= dt;
    // 突进中: 按真实体积前进(撞墙/撞道具会被挡下, 不会穿过去), 结束时贴地结算
    if (b.lungeT > 0) {
      b.lungeT -= dt;
      const to = b.lungeTo;
      if (to) {
        const want = Math.atan2(to.x - b.x, to.z - b.z); let a = want - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU;
        b.yaw += a * clamp(14 * dt, 0, 1);
        this.moveBody(b, to.x, to.z, 10.5 * dt, DOG_R, DOG_H, DOG_STEP);
      }
      this.settleBody(b, DOG_R, DOG_H, DOG_STEP, dt);
      if (b.lungeT <= 0) {
        const t = this.humans.get(b.lungeTarget);
        if (t && t.alive && Math.hypot(t.x - b.x, t.z - b.z) < 2.5 && Math.abs(t.y - b.y) < 2.2 && this.los(b.x, b.y + 0.8, b.z, t.x, t.y + 1.0, t.z)) this.damageHuman(t, GD.lungeDmg, { bot: b });
        b.lungeT = 0; b.route = null; b.repathT = 0; b.stuckT = 0;
      }
      return;
    }
    // 侦测: 普通狗 14m; 第 6 波起带背挂机枪的狗 18m(先远程扫射)
    const sight = b.gun ? GD.gunRange : 14;
    let seen = null;
    for (const h of this.humans.values()) {
      if (!h.alive) continue;
      const dx = h.x - b.x, dz = h.z - b.z, dy = h.y - b.y, dh = Math.hypot(dx, dz);
      if (dh > sight || Math.abs(dy) > 3.2) continue;
      if (!this.los(b.x, b.y + 1.0, b.z, h.x, h.y + 1.3, h.z)) continue;   // 近距离不再跳过遮挡检查(隔墙看不见人)
      seen = h; break;
    }
    if (seen) {
      if (b.state !== 'hunt' || b.targetPid !== seen.pid) { b.state = 'hunt'; b.targetPid = seen.pid; b.repathT = 0; }
      b.lastSeen = { x: seen.x, y: seen.y, z: seen.z }; b.lastSeenT = now; b.alertT = now;
      // 遇到人类: 给同伴发信号 —— 36m 内同伴立刻聚集过来包抄, 更远的通过最多 2 级中继陆续赶来
      // 目击者 1.5s 节流, 同一人类全局 0.5s 节流(避免大群机器同时广播/刷屏)
      if (now - (b.signalT || 0) > 1500) {
        b.signalT = now;
        const pt = this._packT || (this._packT = new Map());
        const lastP = pt.get(seen.pid) || -1e9;
        if (now - lastP > 500) {
          pt.set(seen.pid, now);
          const n = this.alertPack(b.x, b.z, seen, 36, b.bid, { relay: 0.45, maxHop: 2, hold: 16000 });
          if (n > 0 && now - lastP > 1600) this.ev({ e: 'fx', f: 'sig', id: b.bid, x: r2(b.x), y: r2(b.y + 1.4), z: r2(b.z), n });
        }
      }
    }
    let gx, gy, gz, urgent = false, shootHold = false, shootMode = 0; // shootMode: 0 原地扫射 / 1 沿路线靠近 / 2 太近后撤
    if (b.state === 'hunt') {
      let h = this.humans.get(b.targetPid);
      const visible = !!(seen && (seen.pid === b.targetPid || !b.targetPid));
      if (visible) { b.targetPid = seen.pid; h = seen; }
      const ls = b.lastSeen;
      if (!ls) { b.state = 'patrol'; b.route = null; b.repathT = 0; }
      else if (this.lostTarget(b, h, ls, visible, now)) {
        // 跟丢/赶到最后目击点仍没看到人: 在最后目击点附近搜索(楼梯中途不打断); 被召集来的狗搜索更久
        b.state = 'search'; b.searchUntil = now + ((b.alertUntil || 0) > now ? 12000 : 9000); b.targetPid = 0; b.alertUntil = 0; if (!this.stairTransit(b)) { b.route = null; b.repathT = 0; } b.idleUntil = 0;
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
            // 第 6 波起带背挂机枪的 NPC 狗: 有子弹且看得见 → 先疯狂扫射(不扑击), 打光后才冲撞
            if (b.gun && b.ammo > 0 && dh <= GD.gunRange + 2 && dy < 3.4 && this.los(b.x, b.y + 1.14, b.z, seen.x, seen.y + 1.05, seen.z)) {
              shootHold = true;
              const want = Math.atan2(seen.x - b.x, seen.z - b.z); let a = want - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU;
              b.yaw += a * clamp(12 * dt, 0, 1);
              if (b.mgT <= 0) {
                b.mgT = 0.09; b.ammo--;
                const hit = Math.random() < clamp(0.34 - dh * 0.011, 0.10, 0.30);
                let ax = seen.x, ay = seen.y + 1.05, az = seen.z;
                if (!hit) { ax += (Math.random() - 0.5) * 1.8; ay = seen.y + 0.5 + Math.random() * 1.1; az += (Math.random() - 0.5) * 1.8; }
                // 曳光特效走令牌桶限流(大量枪狗同时扫射时不刷爆网络/客户端), 命中伤害仍逐发结算
                if (this.mgFxAllow(now)) this.ev({ e: 'fx', f: 'mg', id: b.bid, ctrl: 0, x: r2(b.x), y: r2(b.y + 1.14), z: r2(b.z), tx: r2(ax), ty: r2(ay), tz: r2(az), hit: hit ? 1 : 0, tp: hit ? seen.pid : 0 });
                if (hit) this.damageHuman(seen, GD.mgDmg, { bot: b });
              }
              shootMode = dh > GD.gunKeep + 3.2 ? 1 : (dh < 3.4 ? 2 : 0);
            }
            if (!shootHold && dh < 3.3 && dy < 1.9 && b.lungeCD <= 0 && this.los(b.x, b.y + 0.8, b.z, h.x, h.y + 1.0, h.z)) {
              b.lungeCD = 2.4; b.lungeT = 0.34; b.lungeTarget = h.pid;
              const ux = (h.x - b.x) / (dh || 1), uz = (h.z - b.z) / (dh || 1);
              b.lungeTo = { x: b.x + ux * Math.max(0.3, dh - 0.85), z: b.z + uz * Math.max(0.3, dh - 0.85) };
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
        if (!tgt) { const p = this.pickStreet(8, ls ? ls.x : b.x, ls ? ls.z : b.z, this.gDog); tgt = { x: p.x, z: p.z, y: 0 }; }
        if (tgt) { b.routeDest = { x: tgt.x, y: tgt.y || 0, z: tgt.z }; b.route = b.kind === 0 ? this.routeTo(b, tgt.x, tgt.y || 0, tgt.z) : null; b.pi = 0; b.repathT = now + 1600; b.stuckT = 0; if (b.kind === 1) { b.alt = clamp((tgt.y || 0) + 5.5, 5, 15); b.droneGoal = { x: tgt.x, z: tgt.z }; } }
      }
      if (b.kind === 0 && b.route) { if (this.stepRoute(b, dt, GD.speedPatrol)) { b.route = null; } }
      else if (b.kind === 1 && b.droneGoal) { this.flyDrone(b, b.droneGoal.x, b.alt, b.droneGoal.z, BOT_DEF.DRONE.speedPatrol, dt); if (Math.hypot(b.x - b.droneGoal.x, b.z - b.droneGoal.z) < 1.2) { b.droneGoal = null; b.route = null; } }
      return;
    } else {
      // 巡逻: 机器军团不知道人类在哪出生 —— 全图随机游走(街道 + 各楼各层), 不蹲守任何固定点
      if (!b.route && !b.droneGoal && !b.idleUntil) b.idleUntil = now + 300 + Math.random() * 800;
      if (!b.route && !b.droneGoal && b.idleUntil && now >= b.idleUntil) {
        b.idleUntil = 0;
        if (b.kind === 0) {
          const tgt = this.roamGoal(b);
          b.routeDest = tgt; b.route = this.routeTo(b, tgt.x, tgt.y, tgt.z); b.pi = 0; b.stuckT = 0;
        } else {
          let tgt = null;
          if (Math.random() < 0.45 && this.spawns.length) { const s = this.spawns[(Math.random() * this.spawns.length) | 0]; tgt = { x: s.x, y: s.y, z: s.z }; }
          else { const p = this.pickStreet(12, b.x, b.z); tgt = { x: p.x, y: 0, z: p.z }; }
          b.routeDest = tgt; b.droneGoal = { x: tgt.x, z: tgt.z }; b.alt = clamp(Math.max(5, tgt.y + 5.5), 5, 16);
        }
        b.repathT = 0;
      }
      if (b.kind === 0) {
        if (b.route) { const arrived = this.stepRoute(b, dt, GD.speedPatrol); if (arrived) { b.route = null; b.idleUntil = now + 300 + Math.random() * 800; } }
      } else if (b.droneGoal) {
        this.flyDrone(b, b.droneGoal.x, b.alt, b.droneGoal.z, BOT_DEF.DRONE.speedPatrol, dt);
        if (Math.hypot(b.x - b.droneGoal.x, b.z - b.droneGoal.z) < 1.5) { b.droneGoal = null; b.idleUntil = now + 500 + Math.random() * 1000; }
      }
      return;
    }
    // hunt 状态下的移动
    if (gx !== undefined) {
      if (b.kind === 0) {
        // 到位扫射 / 距离过近后撤: 不沿路线走(原地面向目标扫射, 或真实碰撞后撤)
        if (shootHold && shootMode !== 1) {
          if (shootMode === 2 && seen) {
            const ux = b.x - seen.x, uz = b.z - seen.z, l = Math.hypot(ux, uz) || 1;
            this.moveBody(b, b.x + ux / l * 2.0, b.z + uz / l * 2.0, 2.4 * dt, DOG_R, DOG_H, DOG_STEP, { tangent: true });
            this.settleBody(b, DOG_R, DOG_H, DOG_STEP, dt);
          }
          return;
        }
        // 路径重算(节流; 楼梯中途不打断, 否则会被拉回取整楼层来回振荡)
        const rd = b.routeDest;
        const moved = !rd || Math.hypot(rd.x - gx, rd.z - gz) > 3.2 || Math.abs((rd.y || 0) - gy) > 1.5;
        if ((!b.route || moved) && !this.stairTransit(b) && now >= (b.repathT || 0)) {
          b.repathT = now + (shootHold ? 420 : (urgent ? 520 : 900)) + (b.bid % 5) * 30;
          b.routeDest = { x: gx, y: gy, z: gz }; b.route = this.routeTo(b, gx, gy, gz); b.pi = 0; b.stuckT = 0;
        }
        if (b.route) { const arrived = this.stepRoute(b, dt, GD.speedHunt); if (arrived) b.route = null; }
      } else {
        const ty = clamp(gy + 3.3, 3.4, 26);
        this.flyDrone(b, gx, ty, gz, BOT_DEF.DRONE.speedHunt, dt);
      }
    }
  }
  // 沿路径点移动(机械狗): 真实体积碰撞 + 台阶抬升; 楼梯段限速 2.6m/s(每 tick ≤0.26m < 踏步进深 0.34m)保证一格格上/下
  stepRoute(b, dt, speed) {
    const route = b.route; if (!route || b.pi >= route.length) return true;
    const wp = route[b.pi];
    const isSw = !!wp.sw;
    const dx = wp.x - b.x, dz = wp.z - b.z, dh = Math.hypot(dx, dz);
    const reach = isSw ? 0.07 : 0.24;
    const sp = isSw ? Math.min(speed, 2.6) : speed;
    if (dh > reach) {
      const moved = this.moveBody(b, wp.x, wp.z, sp * dt, DOG_R, DOG_H, DOG_STEP, { tangent: !isSw });
      if (dh > 0.05) {
        const want = Math.atan2(dx, dz); let d = want - b.yaw; while (d > Math.PI) d -= TAU; while (d < -Math.PI) d += TAU;
        b.yaw += d * clamp(9 * dt, 0, 1);
      }
      if (moved < 0.01) {
        b.stuckT = (b.stuckT || 0) + dt;
        if (b.stuckT > (isSw ? 2.0 : 0.9)) { b.stuckT = 0; b.pi++; if (b.pi >= route.length) { b.route = null; b.pi = 0; return true; } }
      } else b.stuckT = 0;
    }
    this.settleBody(b, DOG_R, DOG_H, DOG_STEP, dt);
    if (dh <= reach) { b.pi++; if (b.pi >= route.length) { b.route = null; b.pi = 0; return true; } }
    return false;
  }
  // ============================ 无人机 AI(只在建筑外盘旋/多角度追击, 绝不进楼) ============================
  droneTick(b, dt, now) {
    if (b.fireT > 0) b.fireT -= dt;
    const D = BOT_DEF.DRONE;
    // 侦测: 22m 内 / 高度差 10m 内且无遮挡
    let seen = null, seenD = 1e9;
    for (const h of this.humans.values()) {
      if (!h.alive) continue;
      const dx = h.x - b.x, dz = h.z - b.z, dy = h.y - b.y, dh = Math.hypot(dx, dz);
      if (dh > 22 || Math.abs(dy) > 10) continue;
      if (!this.los(b.x, b.y, b.z, h.x, h.y + 1.3, h.z)) continue;
      if (dh < seenD) { seenD = dh; seen = h; }
    }
    if (seen) {
      if (b.state !== 'hunt' || b.targetPid !== seen.pid) { b.state = 'hunt'; b.targetPid = seen.pid; b.droneGoal = null; b.idleUntil = 0; b.orbit = Math.random() * TAU; }
      b.lastSeen = { x: seen.x, y: seen.y, z: seen.z }; b.lastSeenT = now; b.alertT = now;
      // 发现人类: 立即进入追击; 给同伴发信号(36m 内聚集 + 最多 2 级中继, 1.5s 节流)
      b.droneGoal = null; b.idleUntil = 0;
      if (now - (b.signalT || 0) > 1500) {
        b.signalT = now;
        const pt = this._packT || (this._packT = new Map());
        const lastP = pt.get(seen.pid) || -1e9;
        if (now - lastP > 500) {
          pt.set(seen.pid, now);
          const n = this.alertPack(b.x, b.z, seen, 36, b.bid, { relay: 0.45, maxHop: 2, hold: 16000 });
          if (n > 0 && now - lastP > 1600) this.ev({ e: 'fx', f: 'sig', id: b.bid, x: r2(b.x), y: r2(b.y + 0.4), z: r2(b.z), n });
        }
      }
    }
    if (b.state === 'hunt') {
      const h = this.humans.get(b.targetPid);
      const visible = !!(seen && (seen.pid === b.targetPid || !b.targetPid));
      if (visible) b.targetPid = seen.pid;
      const ls = b.lastSeen;
      if (!ls) { b.state = 'patrol'; b.droneGoal = null; b.idleUntil = 0; return; }
      if (this.lostTarget(b, h, ls, visible, now)) {
        // 跟丢: 在最后目击点附近搜索(被召集来的无人机搜索更久)
        b.state = 'search'; b.searchUntil = now + ((b.alertUntil || 0) > now ? 12000 : 9000); b.targetPid = 0; b.alertUntil = 0; b.droneGoal = null; b.idleUntil = 0;
        return;
      }
      // 盘旋在目标所在建筑外: 轨道中心取目标在楼外的最近安全点, 每架无人机朝不同角度绕圈逼近
      const cc = this.outsidePoint(ls.x, ls.z, 1.25);
      b.orbit += (b.orbitDir || 1) * 0.55 * dt;
      const R0 = 11 + 3 * Math.sin((b.seed || 0) * 7 + (now / 1000) * 0.4);
      const ox = cc[0] + Math.cos(b.orbit) * R0, oz = cc[1] + Math.sin(b.orbit) * R0;
      let g = this.outsidePoint(ox, oz, 1.2);
      g = this.outsidePoint(g[0], g[1], 1.05);
      // 与其他无人机保持间距, 避免堆叠
      for (const o of this.bots.values()) {
        if (o === b || !o.alive || o.kind !== 1 || o.ctrl) continue;
        const dx = g[0] - o.x, dz = g[1] - o.z, d = Math.hypot(dx, dz);
        if (d > 0.01 && d < 3.2) { const push = (3.2 - d) * 0.85; g = this.outsidePoint(g[0] + dx / d * push, g[1] + dz / d * push, 1.05); }
      }
      const ty = clamp(ls.y + 4.4 + Math.sin((now / 1000) * 0.7 + (b.seed || 0) * 5), 2.6, 24);
      this.flyDrone(b, g[0], ty, g[1], D.speedHunt, dt);
      // 开火: 只朝真正看得见的目标(有视野 + 高度差合适)
      if (visible && h && b.fireT <= 0) {
        const dh = Math.hypot(h.x - b.x, h.z - b.z), dy = Math.abs(b.y - h.y);
        if (dh < 32 && dy < 14 && this.los(b.x, b.y, b.z, h.x, h.y + 1.2, h.z)) {
          b.fireT = 1.4 + Math.random() * 1.0;
          this.ev({ e: 'fx', f: 'bolt', id: b.bid, k: 'drone', x: r2(b.x), y: r2(b.y), z: r2(b.z), tx: r2(h.x), ty: r2(h.y + 1.2), tz: r2(h.z), hit: 1 });
          if (Math.random() < 0.8) this.damageHuman(h, D.boltDmg, { bot: b });
        }
      }
      return;
    }
    if (b.state === 'search') {
      if (now >= b.searchUntil) { b.state = 'patrol'; b.droneGoal = null; b.idleUntil = 0; return; }
      if (!b.droneGoal) {
        const ls = b.lastSeen;
        const p = this.pickStreet(8, ls ? ls.x : b.x, ls ? ls.z : b.z);
        const g = this.outsidePoint(p.x, p.z, 1.2);
        b.droneGoal = { x: g[0], z: g[1] };
        b.alt = clamp(((ls ? ls.y : 0) + 5 + Math.random() * 3), 3, 16);
      }
      this.flyDrone(b, b.droneGoal.x, b.alt, b.droneGoal.z, D.speedPatrol, dt);
      if (Math.hypot(b.x - b.droneGoal.x, b.z - b.droneGoal.z) < 1.4) { b.droneGoal = null; b.idleUntil = now + 300 + Math.random() * 500; }
      return;
    }
    // 巡逻: 建筑外高空随机游走; 到点悬停一会(计入到达统计)再换下一个楼外点
    if (!b.droneGoal) {
      if (!b.idleUntil) b.idleUntil = now + 300 + Math.random() * 700;
      if (now >= b.idleUntil) {
        // 刚从地图外缘刷出的无人机: 第一站先往战区中心飞, 不在边缘打转
        let p;
        if (b.entering) { p = this.pickCenterStreet(); b.entering = false; }
        else p = this.pickStreet(18, b.x, b.z);
        const g = this.outsidePoint(p.x, p.z, 1.2);
        b.droneGoal = { x: g[0], z: g[1] };
        b.alt = clamp(5 + Math.random() * 6, 3, 16);
        b.idleUntil = 0;
      }
      return;
    }
    this.flyDrone(b, b.droneGoal.x, b.alt, b.droneGoal.z, D.speedPatrol, dt);
    if (Math.hypot(b.x - b.droneGoal.x, b.z - b.droneGoal.z) < 1.6) { b.droneGoal = null; b.idleUntil = now + 400 + Math.random() * 800; }
  }
  // 无人机水平移动: 不寻路, 直线被楼挡住时按 orbitDir 偏转绕行, 逐轴防进楼
  flyDrone(b, tx, ty, tz, speed, dt) {
    // 若因外部原因(管理员投放/被挤入等)落在建筑占地区域内: 直接朝最近楼外安全点脱离, 下一帧再恢复常规绕行
    if (this.insideBld(b.x, b.z, 0.85)) {
      const op = this.outsidePoint(b.x, b.z, 1.8);
      const ex = op[0] - b.x, ez = op[1] - b.z, ed = Math.hypot(ex, ez);
      if (ed > 0.001) { const st = Math.min(speed * dt, ed); b.x += ex / ed * st; b.z += ez / ed * st; }
      const dy0 = ty - b.y; if (Math.abs(dy0) > 0.02) b.y += clamp(dy0, -speed * dt, speed * dt);
      b.y = clamp(b.y, 2.4, 26);
      return;
    }
    // 目标点必须在楼外: 落在楼内则推到最近楼外安全点
    const gp = this.outsidePoint(tx, tz, 1.2); tx = gp[0]; tz = gp[1];
    let dx = tx - b.x, dz = tz - b.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 0.05 && !this.airClear(b.x, b.z, tx, tz, 1.0)) {
      // 直线被建筑挡住: 按 orbitDir 优先尝试偏转角, 选第一个"线段可通行且落点在楼外"的引导点
      const base = Math.atan2(dz, dx), dir = b.orbitDir || 1;
      const probe = Math.min(5.2, Math.max(2.4, dist * 0.45));
      let best = null;
      for (const s of [1, -1]) {
        for (const a of [0.4, 0.8, 1.2, 1.6, 2.0, 2.4]) {
          const ang = base + dir * s * a;
          const px = b.x + Math.cos(ang) * probe, pz = b.z + Math.sin(ang) * probe;
          if (this.insideBld(px, pz, 0.95)) continue;
          if (!this.airClear(b.x, b.z, px, pz, 1.0)) continue;
          best = [px, pz]; break;
        }
        if (best) break;
      }
      if (best) { dx = best[0] - b.x; dz = best[1] - b.z; }
      else {
        // 四面被楼围住(极端卡位): 沿 outsidePoint 推出方向脱离
        const op = this.outsidePoint(b.x, b.z, 1.5);
        dx = op[0] - b.x; dz = op[1] - b.z;
        if (Math.hypot(dx, dz) < 0.05) { dx = Math.cos(b.orbit || 0); dz = Math.sin(b.orbit || 0); }
      }
    }
    const hd = Math.hypot(dx, dz);
    if (hd > 0.001) {
      const step = Math.min(speed * dt, Math.max(hd, 0.05));
      const ux = dx / hd, uz = dz / hd;
      const nx = b.x + ux * step, nz = b.z + uz * step;
      // 逐轴移动: 任何情况下都不进入建筑占地(留 0.85m 余量)
      if (!this.insideBld(nx, nz, 0.85)) { b.x = nx; b.z = nz; }
      else if (!this.insideBld(nx, b.z, 0.85)) { b.x = nx; }
      else if (!this.insideBld(b.x, nz, 0.85)) { b.z = nz; }
      const want = Math.atan2(dx, dz); let a = want - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU; b.yaw += a * clamp(7 * dt, 0, 1);
    }
    const dy = ty - b.y;
    if (Math.abs(dy) > 0.02) b.y += clamp(dy, -speed * dt, speed * dt);
    b.y = clamp(b.y, 2.4, 26);
  }
  // 无人机成对分离: 实际位置距离小于 2.4m 且高度相近时互相推开(不堆叠, 不进入建筑)
  droneSeparate() {
    const ds = [];
    for (const b of this.bots.values()) if (b.alive && b.kind === 1 && !b.ctrl) ds.push(b);
    if (ds.length < 2) return;
    const MIN = 2.4;
    for (let i = 0; i < ds.length; i++) for (let j = i + 1; j < ds.length; j++) {
      const a = ds[i], c = ds[j];
      if (Math.abs(a.y - c.y) > 2.4) continue;
      let dx = c.x - a.x, dz = c.z - a.z, d = Math.hypot(dx, dz);
      if (d >= MIN) continue;
      if (d < 0.05) { const ang = ((a.seed || 0) + 0.37) * 5.3; dx = Math.cos(ang); dz = Math.sin(ang); d = 1; }
      const push = (MIN - d) * 0.5, ux = dx / d, uz = dz / d;
      const ax = a.x - ux * push, az = a.z - uz * push, cx = c.x + ux * push, cz = c.z + uz * push;
      const okA = !this.insideBld(ax, az, 0.9), okC = !this.insideBld(cx, cz, 0.9);
      if (okA) { a.x = ax; a.z = az; }
      if (okC) { c.x = cx; c.z = cz; }
      if (okA && !okC) { const bx = c.x + ux * push * 2, bz = c.z + uz * push * 2; if (!this.insideBld(bx, bz, 0.9)) { c.x = bx; c.z = bz; } }
      else if (!okA && okC) { const bx = a.x - ux * push * 2, bz = a.z - uz * push * 2; if (!this.insideBld(bx, bz, 0.9)) { a.x = bx; a.z = bz; } }
    }
  }

  // ============================ Boss(特斯拉=kind2 / 宇树=kind3) ============================
  // Boss 碰撞: 真实体积 AABB(半边长 r 默认 BOSS_R=0.85, 高 BOSS_H=3.25, 可跨 0.45m 台阶) vs 全部静态碰撞盒
  bossBlocked(x, y, z, r) { return this.solidAt(x, y || 0, z, r || BOSS_R, BOSS_H, BOSS_STEP); }
  // Boss 移动: 真实体积按小步前进(撞墙/撞道具会被挡下, 沿轴滑动/切向绕行), 不会与任何碰撞体重叠
  bossMove(b, gx, gz, speed, dt) {
    const dx = gx - b.x, dz = gz - b.z, total = Math.hypot(dx, dz);
    if (total < 0.02) return true;
    const moved = this.moveBody(b, gx, gz, Math.min(speed * dt, total), BOSS_R, BOSS_H, BOSS_STEP, { tangent: true });
    this.settleBody(b, BOSS_R, BOSS_H, BOSS_STEP, dt);
    if (moved > 0.002) {
      const yawWant = Math.atan2(dx, dz);
      let a = yawWant - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU;
      b.yaw += a * clamp(11 * dt, 0, 1);
      return true;
    }
    return false;
  }
  // Boss 目标可达性: Boss 真实体积(高 3.25m / 宽 1.7m)进不了 2.8m 楼门、1.3m 电梯门和 1.9m 窗洞 →
  // 室内/屋顶/高台都算不可达, 由 bossSiege 在楼外远程压制 + 召唤机械狗/无人机围攻;
  // 街面(≤1.7m 高台)还要求与 Boss 主街道网络连通: 封闭院落/围挡后的口袋走不到, 同样按"不可达"围攻, 不在墙外原地死等
  bossTargetInfo(x, y, z) {
    const l = this.locate(x, y, z);
    if (l.bi < 0) return { bi: -1, k: 0, y, reachable: y <= 1.7 && this.bossStreetReach(x, z) };
    return { bi: l.bi, k: l.k, y, reachable: false };
  }
  // 街面点 (x,z) 周围 2 格内有没有与主连通分量相同的 Boss 可走格(人贴着车/花坛站立时自身那格可能被标成阻挡)
  bossStreetReach(x, z) {
    const main = this.compBossMain; if (!main) return true;
    const n = this.navN, cb = this.compBoss;
    const ix = clamp(Math.floor((x - this.navOx) / this.navCs), 0, n - 1), iz = clamp(Math.floor((z - this.navOz) / this.navCs), 0, n - 1);
    for (let r = 0; r <= 2; r++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
      const cx = ix + dx, cz = iz + dz; if (cx < 0 || cz < 0 || cx >= n || cz >= n) continue;
      if (cb[cz * n + cx] === main) return true;
    }
    return false;
  }
  // 翻越矮楼的落点: 必须在导航网格内且属于 Boss 主连通分量(拒绝封闭院落/围挡后的口袋)
  bossLandingOk(x, z) {
    const main = this.compBossMain; if (!main) return true;
    const n = this.navN, ix = Math.floor((x - this.navOx) / this.navCs), iz = Math.floor((z - this.navOz) / this.navCs);
    if (ix < 0 || iz < 0 || ix >= n || iz >= n) return false;
    return this.compBoss[iz * n + ix] === main;
  }
  // 翻越矮楼(2 层以内, h ≤ BOSS_LEAP_MAXH): 目标在矮楼另一侧时, 沿"Boss→目标"直线找挡路的矮楼群,
  // 助跑 6m 后在楼前起跳、越过高点落在楼后 4.6m 处; 起跳/落点/空中走廊都必须合法, 且落点明显更接近目标。
  // 返回以当前 Boss 位置为参考的射线参数(sa/sb/c0/c1 为沿 Boss→目标 方向的距离), 触发时再按实际起跳点换算。
  bossLeapPlan(b, tx, tz) {
    const dx = tx - b.x, dz = tz - b.z, dist = Math.hypot(dx, dz);
    if (dist < 7 || dist > 48) return null;
    const ux = dx / dist, uz = dz / dist, bs = this.blds;
    // 射线(从 Boss 出发, 长 dist)与建筑占地外扩 m 的相交区间
    const seg = (q, m) => {
      const x0 = q[0] - m, x1 = q[1] + m, z0 = q[2] - m, z1 = q[3] + m;
      let t0 = 0, t1 = dist;
      if (Math.abs(ux) < 1e-6) { if (b.x < x0 || b.x > x1) return null; }
      else { let a = (x0 - b.x) / ux, c = (x1 - b.x) / ux; if (a > c) { const w = a; a = c; c = w; } if (a > t0) t0 = a; if (c < t1) t1 = c; }
      if (Math.abs(uz) < 1e-6) { if (b.z < z0 || b.z > z1) return null; }
      else { let a = (z0 - b.z) / uz, c = (z1 - b.z) / uz; if (a > c) { const w = a; a = c; c = w; } if (a > t0) t0 = a; if (c < t1) t1 = c; }
      return t0 < t1 ? [t0, t1] : null;
    };
    let iv = null;
    for (let i = 0; i < bs.length; i++) {
      const q = bs[i]; if (q[4] > BOSS_LEAP_MAXH) continue;
      const s = seg(q, 0.35); if (!s) continue;
      (iv || (iv = [])).push([s[0], s[1], q[4]]);
    }
    if (!iv) return null;
    iv.sort((a, c) => a[0] - c[0]);
    const groups = [];
    for (const s of iv) {
      const g = groups[groups.length - 1];
      if (g && s[0] <= g.t1 + 2.2) { if (s[1] > g.t1) g.t1 = s[1]; if (s[2] > g.top) g.top = s[2]; }
      else groups.push({ t0: s[0], t1: s[1], top: s[2] });
    }
    const RUN = 6.0, LANDS = [4.6, 5.2, 5.8, 6.4, 7.0, 7.6];
    for (const g of groups) {
      if (g.t0 < 0.3 || g.t1 > dist - 0.8) continue;
      const sa = g.t0 >= RUN + 0.6 ? g.t0 - RUN : 0;
      const sx = b.x + ux * sa, sz = b.z + uz * sa;
      if (Math.abs(sx) > 130 || Math.abs(sz) > 130) continue;
      if (sa > 0 && (this.insideBld(sx, sz, 0.55) || this.bossBlocked(sx, 0, sz, BOSS_R))) continue;
      // 落点必须在楼后 Boss 真实体积可站立处(街边车辆/花坛/灯柱等道具会占住理想落点 → 依次往后再找)
      let land = null;
      for (const LAND of LANDS) {
        const sb = g.t1 + LAND;
        if (sb > dist + 4.0) continue;
        const lx = b.x + ux * sb, lz = b.z + uz * sb;
        if (Math.abs(lx) > 130 || Math.abs(lz) > 130) continue;
        if (this.insideBld(lx, lz, 0.9) || this.bossBlocked(lx, 0, lz, BOSS_R)) continue;
        if (!this.bossLandingOk(lx, lz)) continue;   // 落点必须与 Boss 主街道网络连通, 绝不翻进封闭院落/口袋
        if (Math.hypot(tx - lx, tz - lz) > Math.hypot(tx - sx, tz - sz) - 1.5) continue;
        land = { lx, lz, sb }; break;
      }
      if (!land) continue;
      const { lx, lz, sb } = land;
      // 空中走廊 [sa, sb]: 不能穿过更高的楼; 沿途矮楼取最大高度作为翻越高点
      let top = g.top, clear = true;
      for (let j = 0; j < bs.length; j++) {
        const r = bs[j], s = seg(r, 0.3); if (!s) continue;
        if (s[1] < sa + 0.3 || s[0] > sb - 0.3) continue;
        if (r[4] > BOSS_LEAP_MAXH) { clear = false; break; }
        if (r[4] > top) top = r[4];
      }
      if (!clear) continue;
      return { sx, sz, lx, lz, top, sa, sb, c0: g.t0, c1: g.t1, ux, uz, refX: b.x, refZ: b.z };
    }
    return null;
  }
  // 起跳(翻越矮楼): 以实际起跳点为 A、规划落点为 B, 用三段式时间曲线驱动(升空/越顶平飞/下落)
  bossLeapStart(b, lp, ax, ahead) {
    const jl = Math.max(1.5, lp.sb - ax);                                   // 起跳点到落点的水平距离
    const riseDist = Math.max(0.28, ahead - 0.12), H = Math.max(3.2, lp.top + 1.9);
    const Tr = clamp(riseDist / 9.5, 0.26, 0.52), Tf = 0.42;
    const d1 = Math.max(0.25, riseDist), d3 = Math.min(4.4, jl * 0.35), d2 = Math.max(0.3, jl - d1 - d3);
    const Tc = Math.max(0.32, d2 / 16.5), dur = Tr + Tc + Tf;
    b.jumpA = { x: b.x, y: b.y, z: b.z };
    b.jumpB = { x: lp.refX + lp.ux * lp.sb, y: 0, z: lp.refZ + lp.uz * lp.sb };
    b.jumpT = dur; b.jumpDur = dur; b.jumpArc = H; b.jumpLow = 1;
    b.jumpTr = Tr; b.jumpTc = Tc; b.jumpTf = Tf; b.jumpD1 = d1; b.jumpD2 = d2; b.jumpD3 = d3;
    b.route = null; b.repathT = 0; b.bsub = null; b.stuckT = 0;
    b.yaw = Math.atan2(b.jumpB.x - b.x, b.jumpB.z - b.z);
    this.ev({ e: 'fx', f: 'bossjump', id: b.bid, kind: b.kind === 2 ? 'tesla' : 'unitree', low: 1, du: r2(dur), h: r2(lp.top), x: r2(b.x), y: r2(b.y), z: r2(b.z), tx: r2(b.jumpB.x), ty: 0, tz: r2(b.jumpB.z), hit: 1 });
  }
  // 把目标点 (x,z) 吸附到与 compId 连通的最近自由格; 已连通则原样返回
  navSnapToComp(x, z, compId, maxR, compArr) {
    const n = this.navN, cs = this.navCs, comp = compArr || this.comp;
    const ix = clamp(Math.floor((x - this.navOx) / cs), 0, n - 1), iz = clamp(Math.floor((z - this.navOz) / cs), 0, n - 1);
    if (!compId || comp[iz * n + ix] === compId) return [x, z];
    maxR = maxR || 44;
    for (let r = 1; r <= maxR; r++) {
      let best = null, bd = 1e9;
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const cx = ix + dx, cz = iz + dz; if (cx < 0 || cz < 0 || cx >= n || cz >= n) continue;
        if (comp[cz * n + cx] === compId) { const d = dx * dx + dz * dz; if (d < bd) { bd = d; best = [this.navOx + (cx + 0.5) * cs, this.navOz + (cz + 0.5) * cs]; } }
      }
      if (best) return best;
    }
    return null;
  }
  // Boss 街道寻路(用 gBoss 网格 A*: 只走 Boss 真实体积能通过的格子): 走到目标 arriveR 内返回 true
  bossStreetTo(b, gx, gz, dt, now, speed, arriveR, snapR) {
    arriveR = arriveR === undefined ? 0.9 : arriveR;
    // 目标若落在封闭死角/非连通区域(例如楼间夹缝/道具后面), 吸附到自己能走到的最近自由格, 避免 A* 失败后直撞墙;
    // 给出 snapR 时只在小范围内吸附(围攻/搜索时用), 找不到就视为"已到位"原地保持, 不会为了一个走不到的点满城乱跑
    const cc = this.compBoss[this.cellIdx(b.x, b.z)] || 0;
    if (cc > 0) {
      const sn = this.navSnapToComp(gx, gz, cc, snapR === undefined ? 30 : snapR, this.compBoss);
      if (sn) { gx = sn[0]; gz = sn[1]; } else if (snapR !== undefined) { b.route = null; return true; }
    }
    if (Math.hypot(gx - b.x, gz - b.z) <= arriveR) { b.route = null; return true; }
    const rd = b.routeDest;
    if (!b.route || !rd || Math.hypot(rd.x - gx, rd.z - gz) > 2.4 || now >= (b.repathT || 0)) {
      const pts = this.astar(b.x, b.z, gx, gz, this.gBoss, BOSS_BODY);
      b.route = pts.map(p => ({ x: p[0], y: 0, z: p[1] }));
      b.routeDest = { x: gx, z: gz };
      b.pi = 0;
      b.repathT = now + 450 + Math.random() * 300;
    }
    let guard = 0;
    while (b.route && b.pi < b.route.length && guard++ < 4) {
      const wp = b.route[b.pi];
      if (Math.hypot(wp.x - b.x, wp.z - b.z) < 0.55) { b.pi++; continue; }
      const ok = this.bossMove(b, wp.x, wp.z, speed, dt);
      if (!ok) {
        // 被挡住: 立刻重算路径并换一个绕行方向
        b.repathT = 0; b.orbitDir = -(b.orbitDir || 1);
        b.stuckT = (b.stuckT || 0) + dt;
        if (b.stuckT > 2.6) { b.stuckT = 0; b.route = null; return true; }
        return false;
      }
      break;
    }
    if (b.route && b.pi >= b.route.length) b.route = null;
    return Math.hypot(gx - b.x, gz - b.z) <= arriveR;
  }
  // Boss 行走/翻越矮楼总入口: Boss 体积过大(高 3.25m) 进不了任何楼门/电梯/窗洞 → 永远只在街道(和矮楼顶翻越弧线)活动
  // 返回是否到达目标点附近; noLeap=1: 禁止翻越矮楼(屋顶/室内围攻绕圈时用, 避免在楼两侧来回跳)
  bossNavigate(b, px, py, pz, ti, tk, D, dt, now, speed, noLeap, snapR) {
    // 目标在 2 层矮楼另一侧: 冲过去翻越楼顶比绕路快(仅 h ≤ 9.6m 的矮楼可翻越, 落点必须是 Boss 真实体积可站立处)
    if (b.jumpCd <= 0 && !noLeap) {
      const lp = this.bossLeapPlan(b, px, pz);
      if (lp) {
        const ax = (b.x - lp.refX) * lp.ux + (b.z - lp.refZ) * lp.uz;      // 相对规划参考点沿射线的前进量
        const ahead = lp.c0 - ax;                                         // 距矮楼入楼边缘的剩余距离
        if (lp.sa <= 0.01 || Math.hypot(lp.sx - b.x, lp.sz - b.z) <= 1.05) {
          this.bossLeapStart(b, lp, ax, ahead);
          return false;
        }
        return this.bossStreetTo(b, lp.sx, lp.sz, dt, now, speed, 0.7, snapR);
      }
    }
    return this.bossStreetTo(b, px, pz, dt, now, speed, 0.9, snapR);
  }
  // Boss 出手: 两种模式 —— 近身直接殴打(melee: 重拳/臂击, 伤害 380) + 远程武器(gun: 特斯拉电弧 9.5m / 宇树肩载能量炮 12.5m)
  bossStrike(b, now) {
    const D = b.kind === 2 ? BOT_DEF.TESLA : BOT_DEF.UNITREE;
    const kind = b.kind === 2 ? 'tesla' : 'unitree';
    const mode = b.atkMode === 'gun' ? 'gun' : (b.atkMode === 'melee' ? 'melee' : (b.kind === 2 ? 'gun' : 'melee'));
    const pid = b.atkPid; b.atkPid = 0;
    const h = pid ? this.humans.get(pid) : null;
    const fx = b.x + Math.sin(b.yaw) * (mode === 'melee' ? 1.35 : 1.1), fz = b.z + Math.cos(b.yaw) * (mode === 'melee' ? 1.35 : 1.1), fromY = b.y + (mode === 'melee' ? 1.85 : 2.15);
    let tx, ty, tz, hit = 0;
    if (h && h.alive) {
      tx = h.x; ty = h.y + 1.05; tz = h.z;
      const dh = Math.hypot(h.x - b.x, h.z - b.z), dy = Math.abs(h.y - b.y);
      if (mode === 'melee') {
        // 殴打: 近身范围, 高度差 3m 内(同一层/半层台阶); 隔着墙/楼板打不到人(统一走可靠的 LOS)
        const rr = D.meleeR + (b.kind === 3 ? 1.0 : 1.2);
        if (dh <= rr && dy <= 3.0 && this.los(b.x, fromY, b.z, h.x, h.y + 1.05, h.z)) hit = 1;
      } else {
        const rr = D.gunR + (b.kind === 3 ? 1.6 : 1.8), vr = 6.5;
        if (dh <= rr && dy <= vr && this.los(b.x, fromY, b.z, h.x, h.y + 1.05, h.z)) hit = 1;
      }
    } else {
      tx = fx + Math.sin(b.yaw) * 4; ty = b.y + (mode === 'melee' ? 1.2 : 0.8); tz = fz + Math.cos(b.yaw) * 4;
    }
    this.ev({ e: 'fx', f: 'bossatk', id: b.bid, kind, m: mode, x: r2(fx), y: r2(fromY), z: r2(fz), tx: r2(tx), ty: r2(ty), tz: r2(tz), hit, tp: hit && pid ? pid : 0 });
    if (hit) { b.lastAtkHitT = now; this.damageHuman(h, mode === 'melee' ? D.meleeDmg : D.gunDmg, { bot: b }); }
  }
  // 封闭院落/口袋里的街面目标: 取主连通分量里离目标最近的 Boss 可走格作为围攻锚点(同一目标每 4 秒重算一次)
  bossPocketAnchor(b, h) {
    if (b.pocketAnc && b.pocketAnc.pid === (h.pid || 0) && this.now - b.pocketAnc.at < 4000) return b.pocketAnc;
    const main = this.compBossMain, n = this.navN, cb = this.compBoss;
    const ix = clamp(Math.floor((h.x - this.navOx) / this.navCs), 0, n - 1), iz = clamp(Math.floor((h.z - this.navOz) / this.navCs), 0, n - 1);
    let best = null, bd = 1e9;
    for (let r = 1; r <= 60 && !best; r++) {
      for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue;
        const cx = ix + dx, cz = iz + dz; if (cx < 0 || cz < 0 || cx >= n || cz >= n) continue;
        if (cb[cz * n + cx] !== main) continue;
        const x = this.navOx + (cx + 0.5) * this.navCs, z = this.navOz + (cz + 0.5) * this.navCs, d = (x - h.x) * (x - h.x) + (z - h.z) * (z - h.z);
        if (d < bd) { bd = d; best = { x, z, pid: h.pid || 0, at: this.now, d: Math.sqrt(d) }; }
      }
    }
    b.pocketAnc = best; return best;
  }
  // 人类躲到 Boss 去不了的地方(屋顶/高台/夹层): 绕外圈找突破口, 呼叫周围机械 + 定期召集机器狗/无人机, 不死等
  // pocket=true: 目标在街面但与主街道网络不连通(封闭院落/围挡后的口袋), 改为在最近可走锚点小幅绕圈
  bossSiege(b, h, D, dt, now, pocket) {
    b.siegeA = (b.siegeA || 0) + (b.orbitDir || 1) * (pocket ? 0.5 : 0.35) * dt;
    let g;
    if (pocket) {
      // 封闭院落/围挡后口袋里的街面目标: 以"主街道网络里离目标最近的 Boss 可走格"为锚点小幅绕圈, 不跑远也不翻进去
      const a = this.bossPocketAnchor(b, h);
      if (a) {
        const R0 = 2.2 + 0.9 * Math.sin((b.seed || 0) + (now / 1000) * 0.5);
        g = [a.x + Math.cos(b.siegeA) * R0, a.z + Math.sin(b.siegeA) * R0];
      }
    }
    if (!g) {
      const cxz = this.outsidePoint(h.x, h.z, 4.0);
      const R0 = 6.5 + 2.5 * Math.sin((b.seed || 0) + (now / 1000) * 0.3);
      const px = cxz[0] + Math.cos(b.siegeA) * R0, pz = cxz[1] + Math.sin(b.siegeA) * R0;
      g = this.outsidePoint(px, pz, 1.3);
    }
    this.bossNavigate(b, g[0], 0, g[1], -1, 0, D, dt, now, pocket ? D.speedPatrol : D.speedHunt, 1, pocket ? 6 : 12);
    // 每隔 3.5s 把人类真实位置发给 55m 内的狗 / 无人机, 让它们一起围攻
    if (now - (b.alertT2 || 0) > 3500) {
      b.alertT2 = now;
      // 把人类真实位置广播给 55m 内的机械(可再向外中继 1 级)
      this.alertPack(b.x, b.z, h, 55, b.bid, { relay: 0.5, maxHop: 1, hold: 16000 });
    }
    // 召集: 每 ~11~14 秒在 Boss 附近放出 1 只机器狗 + 1 架无人机(非波次追加, 额外数 ≤10 且总数受 maxBots+10 保护)
    if (b.summonT <= 0) {
      b.summonT = 11 + Math.random() * 3;
      let extra = 0, total = 0;
      for (const o of this.bots.values()) if (o.alive) { total++; if (!o.waveBot && !o.ctrl) extra++; }
      if (extra < 10 && total < Math.max(8, this.cfg.maxBots + 10)) {
        let n = 0; const hp = h.pid || b.targetPid;
        for (const k of [0, 1]) {
          let p = null;
          for (let t = 0; t < 5; t++) {
            const ang = Math.random() * TAU, rr = 1.2 + Math.random() * (t < 3 ? 1.6 : 4.0);
            const q = this.outsidePoint(b.x + Math.cos(ang) * rr, b.z + Math.sin(ang) * rr, 1.2);
            let clash = false;
            for (const o of this.bots.values()) if (o.alive && Math.hypot(o.x - q[0], o.z - q[1]) < 1.5) { clash = true; break; }
            if (!clash) { p = q; break; }
            if (!p) p = q;
          }
          if (!p) continue;
          if (k === 0) { const sf = this.safeSpot(p[0], p[1], DOG_R, DOG_H, DOG_STEP, this.gDog); p = [sf[0], sf[1]]; }
          const nb = this.mkBot(k, p[0], k === 1 ? clamp(h.y + 4, 4, 12) : 0, p[1], { waveBot: false });
          nb.state = 'hunt'; nb.targetPid = hp; nb.lastSeen = { x: h.x, y: h.y, z: h.z }; nb.lastSeenT = now; nb.alertT = now; nb.alertUntil = now + 16000; nb.repathT = 0;
          if (k === 1) nb.alt = clamp(h.y + 5, 4, 18);
          this.ev({ e: 'spawn', kind: k, bid: nb.bid, x: r2(nb.x), y: r2(nb.y), z: r2(nb.z) });
          n++;
        }
        if (n) { this.ev({ e: 'fx', f: 'summon', id: b.bid, kind: b.kind === 2 ? 'tesla' : 'unitree', x: r2(b.x), y: r2(b.y + 1.6), z: r2(b.z), n }); this.rosterDirty = true; }
      }
    }
  }
  bossTick(b, dt, now) {
    const D = b.kind === 2 ? BOT_DEF.TESLA : BOT_DEF.UNITREE;
    if (b.atkT > 0) b.atkT -= dt;
    if (b.jumpCd > 0) b.jumpCd -= dt;
    if (b.summonT > 0) b.summonT -= dt;
    // 跳跃中(翻越矮楼): 期间不攻击
    if (b.jumpT > 0) {
      b.jumpT -= dt;
      const k = clamp(1 - b.jumpT / b.jumpDur, 0, 1);
      const A = b.jumpA, B = b.jumpB;
      if (A && B) {
        if (b.jumpLow && b.jumpTr > 0 && b.jumpD3 > 0) {
          // 翻越矮楼: 三段式轨迹 —— 快速升空(先快后慢) → 越顶平飞(略悬浮) → 下落(越来越快)
          const t = k * b.jumpDur, Tr = b.jumpTr, Tc = b.jumpTc, Tf = b.jumpTf, H = b.jumpArc, T2 = b.jumpD1 + b.jumpD2, T3 = T2 + b.jumpD3;
          let tl, yk;
          if (t < Tr) { const u = t / Tr; yk = 1 - (1 - u) * (1 - u); tl = b.jumpD1 * u / T3; }
          else if (t < Tr + Tc) { const u = (t - Tr) / Tc; yk = 1 + 0.07 * Math.sin(Math.PI * u); tl = (b.jumpD1 + b.jumpD2 * u) / T3; }
          else { const u = clamp((t - Tr - Tc) / Tf, 0, 1); yk = 1 - u * u; tl = (T2 + b.jumpD3 * u) / T3; }
          b.x = A.x + (B.x - A.x) * tl; b.z = A.z + (B.z - A.z) * tl;
          b.y = A.y + (B.y - A.y) * tl + H * yk;
        } else {
          b.x = A.x + (B.x - A.x) * k;
          b.z = A.z + (B.z - A.z) * k;
          b.y = A.y + (B.y - A.y) * k + 4 * (b.jumpArc || 2.2) * k * (1 - k);
        }
      }
      if (b.jumpT <= 0) {
        if (B) { b.x = B.x; b.z = B.z; b.y = B.y; }
        b.jumpT = 0; b.jumpCd = b.jumpLow ? 2.4 : 4.5; b.jumpLow = 0; b.route = null; b.repathT = 0; b.bsub = null; b.stuckT = 0;
      }
      return;
    }
    // 出手前摇(蓄力): 转向目标, 到点结算
    if (b.atkWind > 0) {
      b.atkWind -= dt;
      const th = this.humans.get(b.atkPid);
      if (th) {
        const want = Math.atan2(th.x - b.x, th.z - b.z); let a = want - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU;
        b.yaw += a * clamp(12 * dt, 0, 1);
      }
      if (b.atkWind <= 0) this.bossStrike(b, now);
      return;
    }
    // 侦测: 34m 内 / 高度差 13m 内, 必须有可靠视线(隔墙看不见), 取最近的人类
    let seen = null, seenD = 1e9;
    for (const h of this.humans.values()) {
      if (!h.alive) continue;
      const dx = h.x - b.x, dz = h.z - b.z, dy = h.y - b.y, dh = Math.hypot(dx, dz);
      if (dh > 34 || Math.abs(dy) > 13) continue;
      if (!this.los(b.x, b.y + 2.05, b.z, h.x, h.y + 1.15, h.z)) continue;
      if (dh < seenD) { seenD = dh; seen = h; }
    }
    if (seen) {
      if (b.state !== 'hunt' || b.targetPid !== seen.pid) { b.state = 'hunt'; b.targetPid = seen.pid; b.bsub = null; b.route = null; b.repathT = 0; b.patrolTgt = null; b.searchTgt = null; }
      b.lastSeen = { x: seen.x, y: seen.y, z: seen.z }; b.lastSeenT = now; b.alertT = now;
      if (now - (b.alertT2 || 0) > 3000) { b.alertT2 = now; this.alertPack(b.x, b.z, seen, 48, b.bid, { relay: 0.45, maxHop: 2, hold: 16000 }); }
    }
    // 攻击判定: 贴身优先直接殴打(melee); 不在近身但在武器射程且看得见 → 用武器(gun)
    if (seen && b.atkT <= 0) {
      const dh = Math.hypot(seen.x - b.x, seen.z - b.z), dy = Math.abs(seen.y - b.y);
      let mode = null;
      if (dh <= D.meleeR && dy <= 3.0 && this.los(b.x, b.y + 2.15, b.z, seen.x, seen.y + 1.1, seen.z)) mode = 'melee';
      else if (dh <= D.gunR && dy <= 6.5 && this.los(b.x, b.y + 2.15, b.z, seen.x, seen.y + 1.1, seen.z)) mode = 'gun';
      if (mode) {
        b.atkT = (mode === 'gun' ? (b.kind === 2 ? 1.7 : 1.35) : (b.kind === 2 ? 1.35 : 1.15)) + Math.random() * 0.4;
        b.atkWind = mode === 'gun' ? 0.42 : 0.28;
        b.atkMode = mode;
        b.atkPid = seen.pid;
        const want = Math.atan2(seen.x - b.x, seen.z - b.z); let a = want - b.yaw; while (a > Math.PI) a -= TAU; while (a < -Math.PI) a += TAU;
        b.yaw += a * 0.6;
        b.route = null; b.stuckT = 0;
        return;
      }
    }
    // 追击状态
    if (b.state === 'hunt') {
      const h = this.humans.get(b.targetPid);
      const visible = !!(seen && (seen.pid === b.targetPid || !b.targetPid));
      if (visible) b.targetPid = seen.pid;
      const ls = b.lastSeen;
      if (!ls) { b.state = 'patrol'; b.bsub = null; b.route = null; return; }
      // 跟丢时先从其他机械(狗/无人机)那里刷新最后目击点: 它们可能正跟着人类
      if (!visible && now - b.lastSeenT > 1500) {
        let bestT = b.lastSeenT, bl = null;
        for (const o of this.bots.values()) {
          if (o === b || !o.alive || o.ctrl || o.kind >= 2 || !o.lastSeen) continue;
          if (o.targetPid !== b.targetPid) continue;
          if (o.lastSeenT > bestT) { bestT = o.lastSeenT; bl = o.lastSeen; }
        }
        if (bl) { ls.x = bl.x; ls.y = bl.y; ls.z = bl.z; b.lastSeen = { x: bl.x, y: bl.y, z: bl.z }; b.lastSeenT = bestT; }
      }
      // 目标点: 看见时用真实位置, 丢失时用最后目击点
      const tgt = visible ? seen : ls;
      const ti = this.bossTargetInfo(tgt.x, tgt.y, tgt.z);
      if (!ti.reachable) {
        // 目标在 Boss 真实体积去不了的地方(楼内/屋顶/高台) → 不原地死等: 绕外圈找突破口 + 远程压制 + 召集机械
        const hRef = (h && h.alive) ? h : { x: ls.x, y: ls.y, z: ls.z, pid: b.targetPid || 0 };
        this.bossSiege(b, hRef, D, dt, now, ti.bi < 0);
        if (ti.bi < 0) {
          // 街面但与 Boss 主街道网络不连通(封闭院落/围挡后的口袋): 围攻 6 秒仍然打不到人就换目标
          // (有别的 Boss 走得到的人类就改追他, 没有就转搜索 8 秒), 绝不在墙外原地 hunt
          const atkOk = b.lastAtkHitT && now - b.lastAtkHitT < 3000;
          b.pocketT = atkOk ? 0 : (b.pocketT || 0) + dt;   // dt 单位是秒
          if (b.pocketT > 6) {
            b.pocketT = 0;
            let alt = null, ad = 1e9;
            for (const o of this.humans.values()) {
              if (!o.alive || o.pid === b.targetPid) continue;
              if (!this.bossTargetInfo(o.x, o.y, o.z).reachable) continue;
              const d = Math.hypot(o.x - b.x, o.z - b.z); if (d < ad) { ad = d; alt = o; }
            }
            if (alt) { b.targetPid = alt.pid; b.lastSeen = { x: alt.x, y: alt.y, z: alt.z }; b.lastSeenT = now; b.route = null; b.repathT = 0; b.bsub = null; }
            else { b.state = 'search'; b.searchUntil = now + 8000; b.targetPid = 0; b.route = null; b.repathT = 0; b.patrolTgt = null; b.searchTgt = null; b.bsub = null; }
          }
        } else b.pocketT = 0;
        return;
      }
      b.pocketT = 0;
      if (!visible && h && now - b.lastSeenT > 6500) {
        const dl = Math.hypot(b.x - ls.x, b.z - ls.z);
        // 跟丢: 在最后目击点附近/长时间找不到 → 搜索 8 秒; 否则继续冲向最后目击点
        if ((dl < 7 && Math.abs(b.y - ls.y) < 4) || now - b.lastSeenT > 18000) {
          b.state = 'search'; b.searchUntil = now + 8000; b.targetPid = 0; b.route = null; b.repathT = 0; b.patrolTgt = null; b.searchTgt = null; b.bsub = null;
          return;
        }
      }
      const tx = tgt.x, ty = tgt.y, tz = tgt.z;
      const before = Math.hypot(tx - b.x, tz - b.z) + Math.abs(ty - b.y) * 0.5;
      this.bossNavigate(b, tx, ty, tz, ti.bi, ti.k, D, dt, now, D.speedHunt);
      // 卡住检测: 位置/高度差几乎没有缩短累计超 2.4s → 清空路径重试并反转绕行方向
      const after = Math.hypot(tx - b.x, tz - b.z) + Math.abs(ty - b.y) * 0.5;
      const busy = b.jumpT > 0;
      if (!busy && after > before - 0.03) {
        b.stuckT = (b.stuckT || 0) + dt;
        if (b.stuckT > 2.4) { b.stuckT = 0; b.route = null; b.repathT = 0; b.orbitDir = -(b.orbitDir || 1); }
      } else if (!busy) b.stuckT = 0;
      return;
    }
    // 搜索状态(跟丢后): 去最后目击点附近/随机街道点看一圈, 超时回巡逻
    if (b.state === 'search') {
      if (now >= b.searchUntil) { b.state = 'patrol'; b.route = null; b.repathT = 0; b.patrolTgt = null; b.searchTgt = null; b.bsub = null; b.idleUntil = 0; return; }
      const ls = b.lastSeen;
      if (!b.searchTgt) {
        if (!b.idleUntil) b.idleUntil = now + 300 + Math.random() * 700;
        if (now >= b.idleUntil) {
          b.idleUntil = 0;
          let p = null;
          if (ls && Math.hypot(ls.x - b.x, ls.z - b.z) < 32) {
            const q = this.outsidePoint(ls.x + (Math.random() - 0.5) * 10, ls.z + (Math.random() - 0.5) * 10, 1.6);
            if (!this.insideBld(q[0], q[1], 1.0) && !this.solidAt(q[0], 0, q[1], BOSS_R, BOSS_H, BOSS_STEP)) p = { x: q[0], z: q[1] };
          }
          if (!p) { const q = this.pickStreet(10, b.x, b.z, this.gBoss); p = { x: q.x, z: q.z }; }
          b.searchTgt = p; b.route = null; b.stuckT = 0;
        }
        return;
      }
      const tg = b.searchTgt;
      if (Math.hypot(tg.x - b.x, tg.z - b.z) < 2.0) { b.searchTgt = null; b.idleUntil = now + 300 + Math.random() * 600; return; }
      const done = this.bossNavigate(b, tg.x, 0, tg.z, -1, 0, D, dt, now, D.speedPatrol, 0, 12);
      if (done) { b.searchTgt = null; b.idleUntil = now + 300 + Math.random() * 600; }
      return;
    }
    // 巡逻: 街道随机游走, 到点歇一会再换点
    if (!b.patrolTgt) {
      if (!b.idleUntil) b.idleUntil = now + 300 + Math.random() * 600;
      if (now >= b.idleUntil) {
        b.idleUntil = 0;
        const p = this.pickStreet(22, b.x, b.z, this.gBoss);
        b.patrolTgt = { x: p.x, z: p.z }; b.route = null; b.stuckT = 0;
      }
      return;
    }
    const tg = b.patrolTgt;
    if (Math.hypot(tg.x - b.x, tg.z - b.z) < 2.2) { b.patrolTgt = null; b.idleUntil = now + 400 + Math.random() * 700; b.route = null; return; }
    const done = this.bossNavigate(b, tg.x, 0, tg.z, -1, 0, D, dt, now, D.speedPatrol);
    if (done) { b.patrolTgt = null; b.idleUntil = now + 400 + Math.random() * 700; b.route = null; }
  }
  // 客户端位置上报
  pos(conn, m) {
    const now = this.now;
    if (conn.role === 'human') {
      const h = this.humans.get(conn.pid); if (!h || !h.alive) return;
      const x = +m.x, y = +m.y, z = +m.z, yaw = +m.yaw;
      if (!(isFinite(x) && isFinite(y) && isFinite(z) && isFinite(yaw))) return;
      if (this.behindBarrier(x, z)) return;   // 围挡后的荒地口袋: 越界坐标一律不收
      h.x = clamp(x, -170, 170); h.y = clamp(y, -5, 90); h.z = clamp(z, -170, 170); h.yaw = yaw;
    } else if (conn.role === 'robot') {
      const R = this.robots.get(conn.pid); if (!R || !R.alive) return;
      const b = this.bots.get(R.botId); if (!b || !b.alive) return;
      const x = +m.x, y = +m.y, z = +m.z, yaw = +m.yaw, p = +m.p;
      if (!(isFinite(x) && isFinite(y) && isFinite(z) && isFinite(yaw))) return;
      if (this.behindBarrier(x, z)) return;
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
    // 帧内机器人: [bid, kind, x, y, z, yaw, hp, armor, ctrl, maxHp]  (maxHp 让客户端 Boss 血条随波次档位正确显示)
    for (const x of this.bots.values()) if (x.alive) b.push([x.bid, x.kind, r2(x.x), r2(x.y), r2(x.z), r2(x.yaw), Math.round(x.hp), Math.round(x.armor), x.ctrl || 0, Math.round(x.maxHp || 0)]);
    return { t: 'f', now, w: this.wave, ph: this.phase, end: this.phaseEnd || 0, nw: this.nextWaveAt || 0, h, b, rsp };
  }
  roster() {
    const now = this.now;
    const humans = [...this.humans.values()].map(h => ({ id: h.pid, name: h.name, guest: h.guest, reg: h.reg, kills: h.kills, deaths: h.deaths, score: h.score, alive: h.alive, rs: h.alive ? 0 : Math.max(0, Math.ceil((h.respawnAt - now) / 100) / 10), ping: h.ping >= 0 ? Math.round(h.ping) : null }));
    const robots = [...this.robots.values()].map(r => ({ id: r.pid, name: r.name, guest: r.guest, reg: r.reg, kind: r.kind, kills: r.kills, deaths: r.deaths, score: r.score, alive: r.alive, rs: r.alive ? 0 : Math.max(0, Math.ceil((r.respawnAt - now) / 100) / 10), ping: r.ping >= 0 ? Math.round(r.ping) : null }));
    let d = 0, u = 0, tesla = 0, unitree = 0;
    for (const x of this.bots.values()) if (x.alive && !x.ctrl) { if (x.kind === 0) d++; else if (x.kind === 1) u++; else if (x.kind === 2) tesla++; else if (x.kind === 3) unitree++; }
    return { t: 'roster', now, w: this.wave, ph: this.phase, end: this.phaseEnd || 0, nw: this.nextWaveAt || 0, waveMs: this.waveMs, left: this.phaseEnd ? Math.max(0, Math.ceil((this.phaseEnd - now) / 100) / 10) : 0, maxH: this.cfg.maxHumans, cfg: this.cfg, humans, robots, bots: { d, u, tesla, unitree }, online: this.onlineCount || 0, admins: [...this.admins.values()].map(a => a.user ? a.user.name : 'admin'), uptime: Math.round((now - this.t0) / 1000) };
  }
}
module.exports = { Room, CFG_DEF, BOT_DEF };

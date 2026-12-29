# ROGUE DOME · 穹顶叛变 — 联机版服务器

《ROGUE DOME · 穹顶叛变》的联机服务端 + 联机版游戏页面（单房间，最多 20 名人类抵抗军 + 机器大军）。
单机版与完整源码仓库：[SHBT2025/weilaifpsm4](https://github.com/SHBT2025/weilaifpsm4)（GitHub Pages：<https://shbt2025.github.io/weilaifpsm4/>）。
本仓库只包含联机服务器（`server/`）与部署到联机域名的同一份单文件客户端（`www/index.html`）。

## 玩法与规则

- 打开页面点「联机版」→ 以游客身份或注册账号加入**人类抵抗军**：随机在 5 栋大楼的室内出生点出生，最多 20 人（管理员可调）。
- 人类生命无限：阵亡后 5 秒冷却，在任意室内出生点重新部署；守住一波又一波机器大军，所有人类同时阵亡则退回第 1 波重来。
- 固定倒计时波次：每 **3 分钟**（`WAVE_MS`，默认 180000ms）必来下一波——无论场上旧机器是否清完，旧机器保留并与新一波一起作战，场上 AI 总数不超过 `maxBots`（默认 80）。阶段顶部显示「下波 m:ss」倒计时；清空当波场上机器只发一次清场奖励（50×波次分）并播报，不会切回休息阶段；每波机器数量递增（机械犬与无人机都变多），单台数值不变。
- 机器狗全图随机巡逻（约 55% 街道 / 45% 各栋楼各层，不蹲守固定点，也不知道人类出生点）；被人类攻击时通知 38m 内队友支援，发现目标（27m）会通知周围机器包抄（包抄点必须与目击点同楼同层且可走，否则直接前往真实目击点）。
- 真实体积碰撞与逐级楼梯：AI 机器狗（r=0.42 / 高 1.0 / 跨阶 0.46）与 Boss（r=0.85 / 高 3.25 / 跨阶 0.45）都按真实体积与地图墙体、道具、楼板、台阶做碰撞，永不叠进墙里或卡进物体；上下楼老老实实沿折返楼梯一阶一阶走（每 0.1s 子步 ≤0.22m < 踏步 0.34m，楼梯上限速 2.6m/s，不穿模、不瞬移）。第 6 波起（含之后波次升波时仍在场的老狗）NPC 机器狗先架起背挂机枪狂射（60 发、0.09s/发、5 伤害/发，命中率随距离 10%~30%），子弹打光才冲过来扑咬；NPC 狗不会去补给点补弹。
- Boss 同样按真实体积行动：3.25m 高进不了楼门/电梯/窗洞，所以不会进楼，只在街道追击，被矮楼挡住时会翻越 2 层矮楼；人类躲进室内或屋顶时，Boss 在楼外围攻并定时召集机器狗/无人机封门。
- 补给点共 28 处（5 栋楼每层楼梯口 23 处 + 街道 5 处，服务器通过 `supz` 下发，客户端渲染黄色补给箱/光柱/地面环并标在雷达上）：人类站在 2m 内自动补满步枪弹匣与备弹；玩家控制的机器狗站在 2m 内自动补满背挂机枪弹药（服务器校验距离与 1 秒冷却；NPC 机器狗不补给）。
- 隐藏入口：标题画面背景大楼屋顶的广告牌「AxxxT.com」，点击它进入**机器大军**，可选机械狗或无人机：
  - 机械狗：背挂小口径机枪（**左键**连发，弹药 300 发，服务器逐发结算并回执余弹，5 伤害/发），**右键或 F** 扑击（13.6m/s 冲撞，命中人类 38 伤害并附带击退/震屏/闷响；扑击和空中高速冲撞会撞碎玻璃并撞飞/引爆道具，光剑箱除外；冷却 2.4s），**P** 切换第一/第三人称视角（Q 仍保持原切枪功能）。
  - 无人机：空中压制、远程射击（固定第一人称）。
  - 按 `L` 发信号呼叫 46m 内周围机器支援；被击毁后直接从另一台机器身上复活，机枪弹药恢复满 300 发。
- `Tab` 按住查看战况统计：每人击杀/死亡/积分/状态/延迟，机器方单位数，人类存活数，当前波次与阶段/下一波时间。
- 游客可直接参战；需要记录分数时免费注册（仅用户名 + 密码：用户名为 3~24 位的字母/数字/下划线/中文/短横线/点；密码为 6~72 位，不要求大小写符号组合；无邮箱验证）。
- 管理员账号（`ADMIN_USER`/`ADMIN_PASS` 只在服务器 systemd 环境变量中配置，不写进仓库）：上帝视角自由飞行观察整个战区，查看在线人数与各自阵营，踢人、修改人类上限、修改每波机器配置、即时加减机器狗/无人机、立即开下一波/重置/调整准备阶段休息时长。

## 目录

```
server/
  app.js           HTTP(静态兜底 + /api/health + /api/roster) + WebSocket(/ws) 入口，注册/登录/会话
  room.js          单房间权威模拟：波次、人类/机器玩家、AI 机器狗与无人机(寻路/包抄/进建筑)、伤害与计分
  mapdata.json     从游戏地图导出的服务端数据：街道导航网格、碰撞盒、5 栋可进入大楼、276 个室内出生点
  package.json     node >= 18，仅依赖 ws
www/
  index.html       联机版游戏客户端（单文件 HTML，构建自本地 _build/：`node build.mjs` 同时产出单机版 neon-breach.html 与联机版 neon-breach-online.html；联机版只把统计脚本 data-site 换成联机专用 ID，其余字节与单机版完全一致）
deploy/
  sync.sh                      服务器定时拉取脚本（systemd timer 每 60 秒）
  app-roguedome.service.example systemd 服务模板（真实密码在服务器的 unit 文件里）
  roguedome-sync.service / .timer
  9.axxxt.com.conf.example     nginx 配置模板（HTTP→HTTPS，/api/ 与 /ws 反代 127.0.0.1:8300）
  setup-server.sh              服务器一次性初始化脚本（目录/用户/克隆/npm ci/unit/nginx 占位）
```

## 流量统计（与单机版分开）

- 页面内嵌站长自用统计脚本 `https://a.axxxt.com/tracker.js`（`data-site` 区分站点）：
  - 联机版（9.axxxt.com，本仓库 `www/index.html`）→ 站点 ID **`aZzH_My_pHsOkH91`**，只统计从 9.axxxt.com 进入的访问；
  - 单机版（GitHub Pages `shbt2025.github.io/weilaifpsm4/` 与 `m4.tw80.com`，均自动部署自 `weilaifpsm4` 仓库）→ 沿用原站点 ID **`iywmZ0WOaZ5X_G10`**，不受联机版影响。
- 构建（游戏工程 `_build/` 下）：`node build.mjs` 同时生成 `neon-breach.html`（单机版，旧 ID）和 `neon-breach-online.html`（联机版，新 ID），两者只差 `data-site` 一个属性。v2.0 起本地单机构建也会带上本次画面/碰撞修复，但只发布联机版；`weilaifpsm4` 仓库与单机线上（Pages / m4.tw80.com）保持原字节不变。
- 发布联机版：把 `neon-breach-online.html` 复制为 `_deploy/roguedome-online/www/index.html` 后 commit + push 本仓库；**不要**把联机版构建推到 `weilaifpsm4` 仓库（那会同步影响 Pages 与 m4.tw80.com）。

## 运行（本地开发）

```bash
cd server
npm ci --omit=dev
PORT=8300 HOST=127.0.0.1 ADMIN_USER=admin_demo ADMIN_PASS=change-me-please node app.js
# 浏览器打开 http://127.0.0.1:8300/?srv=ws://127.0.0.1:8300/ws
```

环境变量：`PORT`(8300) `HOST`(127.0.0.1) `WWW_DIR` `DATA_DIR` `ADMIN_USER` `ADMIN_PASS`
`REST_MS`(30000 准备/休息阶段时长) `PREP_MS`(12000 首波准备) `WAVE_MS`(180000 每波固定倒计时) `WIPE_MS`(3000 全灭后重置延迟) `RESPAWN_MS`(5000 人类复活) `ROBOT_RESPAWN_MS`(3000 机器玩家换机复活)。

数据保存在 `DATA_DIR/db.json`（账号 scrypt 加盐、会话、累计战绩），不在 git 里。

## 接口

- `GET /api/health` → `{ok, wave, phase, left, humans, robots, bots, online, maxH, uptime}`
- `GET /api/roster` → 房间完整名单（人类/机器玩家/AI 数量/配置/波次与下一波时间）
- `WS /ws` → 见 `server/room.js` 与 `server/app.js` 顶部协议说明：客户端发送 `join / pos / hit / atk(w:'mg' 机枪或无 w 扑击) / sig / sup / admin / ping`；服务器下发 `joined / roster / f / ev / spawn / supz(28 处补给点) / sup(人类补给回执) / ammo(机枪余弹/补给/打空回执)`。

## 生产部署（香港服务器 189.105.71.95）

- 目录 `/opt/apps/roguedome/app`（本仓库 clone），数据 `/opt/apps/roguedome/data`，端口 `127.0.0.1:8300`
- 服务 `app-roguedome.service`；定时拉取 `roguedome-sync.timer`（60s，执行 `/opt/apps/roguedome/sync.sh`）
- nginx `/etc/nginx/conf.d/9.axxxt.com.conf`（Let's Encrypt 证书，`/api/` 与 `/ws` 反代 8300，静态目录 `www/`）
- 发布流程：本地改代码 → 同步 `www/index.html` → commit + push 到 `main` → 最多 60 秒服务器自动拉取并重启
- 手动更新：`/opt/apps/roguedome/sync.sh`；日志：`journalctl -u app-roguedome -n 100 --no-pager`
- 已上线地址：<https://9.axxxt.com/>（Cloudflare DNS-only A 记录 → 189.105.71.95，Let's Encrypt 证书由 certbot 自动续期；HTTP 301 跳转 HTTPS；nginx 托管 `www/` 并反代 `/api/` 与 `/ws` 到 127.0.0.1:8300）

## 验证测试（在游戏仓库 `_build/`）

- `node online-room-test.mjs`（312 项：倒计时波次（到点必来/旧机器保留/maxBots 上限/清场奖励仅一次）、补给点与人类/机器补给、机器狗机枪与弹药/干响/冷却、扑击伤害与范围、受伤呼叫队友、巡逻随机分布、真实体积碰撞 solidAt、机器狗逐级走楼梯上 3 楼、第 6 波起 NPC 狗先机枪扫射打光再扑击且不补弹（玩家狗保留补给）、Boss 真实体积不进楼/室内目标触发围攻+召唤/街面追击/翻越矮楼、寻路/复活/管理员命令等）
- `node online-proto.mjs`（67 项：新注册规则（3~24 位用户名/6~72 位密码/中文/点/短横线）、supz 补给点列表、sup 距离校验、登录会话/加入/帧同步/命中/atk/sig/admin/kick 协议）
- `node online-ui.mjs`（浏览器端到端：广告牌隐藏入口、新注册规则提示与拦截、人类参战、下一波倒计时、28 处补给点渲染与人类自动补弹、联机光剑掉落与拾取、Tab 统计、阵亡重生、机器狗 HUD 机枪行/左键连发扣弹/F 扑击/P 切换第一第三人称/换机复活补满弹药、无人机、L 信号、管理员面板与踢人）
- `node diag-dog.mjs`（30 项：机器狗寻路——真实体积逐级走楼梯，同楼到顶 ≤30s、跨楼 ≤55s，不再卡住）

# ROGUE DOME · 穹顶叛变 — 联机版服务器

《ROGUE DOME · 穹顶叛变》的联机服务端 + 联机版游戏页面（单房间，最多 20 名人类抵抗军 + 机器大军）。
单机版与完整源码仓库：[SHBT2025/weilaifpsm4](https://github.com/SHBT2025/weilaifpsm4)（GitHub Pages：<https://shbt2025.github.io/weilaifpsm4/>）。
本仓库只包含联机服务器（`server/`）与部署到联机域名的同一份单文件客户端（`www/index.html`）。

## 玩法与规则

- 打开页面点「联机版」→ 以游客身份或注册账号加入**人类抵抗军**：随机在 5 栋大楼的室内出生点出生，最多 20 人（管理员可调）。
- 人类生命无限：阵亡后 5 秒冷却，在任意室内出生点重新部署；守住一波又一波机器大军，所有人类同时阵亡则退回第 1 波重来。
- 无限波次：每波结束休息 30 秒；每波机器数量递增（机械犬与无人机都变多），单台数值不变。
- 机器狗会探路冲进建筑室内搜寻人类，发现目标会通知周围机器包抄。
- 隐藏入口：标题画面背景大楼屋顶的广告牌「AxxxT.com」，点击它进入**机器大军**，可选机械狗（近战扑击）或无人机（远程射击）；按 `L` 发信号呼叫周围机器；被击毁后直接从另一台机器身上复活。
- `Tab` 按住查看战况统计：每人击杀/死亡/积分/状态/延迟，机器方单位数，人类存活数，当前波次与阶段。
- 游客可直接参战；需要记录分数时免费注册（仅用户名 + 密码，均 8 位以上，无邮箱验证）。
- 管理员账号（`ADMIN_USER`/`ADMIN_PASS` 只在服务器 systemd 环境变量中配置，不写进仓库）：上帝视角自由飞行观察整个战区，查看在线人数与各自阵营，踢人、修改人类上限、修改每波机器配置、即时加减机器狗/无人机、立即开波/重置。

## 目录

```
server/
  app.js           HTTP(静态兜底 + /api/health + /api/roster) + WebSocket(/ws) 入口，注册/登录/会话
  room.js          单房间权威模拟：波次、人类/机器玩家、AI 机器狗与无人机(寻路/包抄/进建筑)、伤害与计分
  mapdata.json     从游戏地图导出的服务端数据：街道导航网格、碰撞盒、5 栋可进入大楼、276 个室内出生点
  package.json     node >= 18，仅依赖 ws
www/
  index.html       联机版游戏客户端（与单机版同一个单文件 HTML，构建自 weilaifpsm4 仓库的 _build/）
deploy/
  sync.sh                      服务器定时拉取脚本（systemd timer 每 60 秒）
  app-roguedome.service.example systemd 服务模板（真实密码在服务器的 unit 文件里）
  roguedome-sync.service / .timer
  9.axxxt.com.conf.example     nginx 配置模板（HTTP→HTTPS，/api/ 与 /ws 反代 127.0.0.1:8300）
  setup-server.sh              服务器一次性初始化脚本（目录/用户/克隆/npm ci/unit/nginx 占位）
```

## 运行（本地开发）

```bash
cd server
npm ci --omit=dev
PORT=8300 HOST=127.0.0.1 ADMIN_USER=admin_demo ADMIN_PASS=change-me-please node app.js
# 浏览器打开 http://127.0.0.1:8300/?srv=ws://127.0.0.1:8300/ws
```

环境变量：`PORT`(8300) `HOST`(127.0.0.1) `WWW_DIR` `DATA_DIR` `ADMIN_USER` `ADMIN_PASS`
`REST_MS`(30000 每波后休息) `PREP_MS`(12000 首波准备) `WIPE_MS`(3000 全灭后重置延迟) `RESPAWN_MS`(5000 人类复活) `ROBOT_RESPAWN_MS`(3000 机器玩家换机复活)。

数据保存在 `DATA_DIR/db.json`（账号 scrypt 加盐、会话、累计战绩），不在 git 里。

## 接口

- `GET /api/health` → `{ok, wave, phase, left, humans, robots, bots, online, maxH, uptime}`
- `GET /api/roster` → 房间完整名单（人类/机器玩家/AI 数量/配置）
- `WS /ws` → 见 `server/room.js` 与 `server/app.js` 顶部协议说明：`join / pos / hit / atk / sig / admin / ping`，服务器广播 `joined / roster / f / ev / spawn`。

## 生产部署（香港服务器 189.105.71.95）

- 目录 `/opt/apps/roguedome/app`（本仓库 clone），数据 `/opt/apps/roguedome/data`，端口 `127.0.0.1:8300`
- 服务 `app-roguedome.service`；定时拉取 `roguedome-sync.timer`（60s，执行 `/opt/apps/roguedome/sync.sh`）
- nginx `/etc/nginx/conf.d/9.axxxt.com.conf`（Let's Encrypt 证书，`/api/` 与 `/ws` 反代 8300，静态目录 `www/`）
- 发布流程：本地改代码 → 同步 `www/index.html` → commit + push 到 `main` → 最多 60 秒服务器自动拉取并重启
- 手动更新：`/opt/apps/roguedome/sync.sh`；日志：`journalctl -u app-roguedome -n 100 --no-pager`
- 已上线地址：<https://9.axxxt.com/>（Cloudflare DNS-only A 记录 → 189.105.71.95，Let's Encrypt 证书由 certbot 自动续期；HTTP 301 跳转 HTTPS；nginx 托管 `www/` 并反代 `/api/` 与 `/ws` 到 127.0.0.1:8300）

## 验证测试（在游戏仓库 `_build/`）

- `node online-room-test.mjs`（153 项：波次/伤害/复活/寻路/管理员命令等）
- `node online-proto.mjs`（61 项：注册登录/加入/帧同步/命中/atk/sig/admin/kick 协议）
- `node online-ui.mjs`（89 项：浏览器端到端：广告牌隐藏入口、注册登录、人类参战、Tab 统计、阵亡重生、机器狗/无人机、L 信号、管理员面板与踢人）

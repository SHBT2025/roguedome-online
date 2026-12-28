#!/usr/bin/env bash
# ROGUE DOME 联机版: 从 GitHub 拉取最新代码并重启联机服务
# 由 roguedome-sync.timer 每 60 秒调用一次; 也可以 root 手动执行立即更新
# 运行数据(账号、战绩)在 /opt/apps/roguedome/data/db.json, 不在 git 里, 拉取不会动它
set -euo pipefail
APP=/opt/apps/roguedome/app
BRANCH=main
cd "$APP"
git fetch --quiet origin "$BRANCH"
LOCAL=$(git rev-parse HEAD)
REMOTE=$(git rev-parse "origin/$BRANCH")
if [ "$LOCAL" = "$REMOTE" ]; then
  exit 0
fi
echo "[roguedome-sync] $(date '+%F %T') ${LOCAL:0:7} -> ${REMOTE:0:7}"
OLD_PKG=$(git rev-parse "HEAD:server/package-lock.json" 2>/dev/null || true)
git reset --hard --quiet "origin/$BRANCH"
NEW_PKG=$(git rev-parse "HEAD:server/package-lock.json" 2>/dev/null || true)
if [ "$OLD_PKG" != "$NEW_PKG" ] && [ -f server/package-lock.json ]; then
  echo "[roguedome-sync] package-lock changed, npm ci"
  (cd server && npm ci --omit=dev --no-audit --no-fund >/dev/null 2>&1)
fi
systemctl restart app-roguedome.service
echo "[roguedome-sync] done, now at $(git rev-parse --short HEAD)"

#!/usr/bin/env bash
# ROGUE DOME 联机版：服务器一次性初始化（Debian 12，以 root 运行）
# 前置：本脚本与 app-roguedome.service 在同一目录（管理员凭据用占位符，或放在服务器 /etc/roguedome/admin.env），且 9.axxxt.com.conf 已准备好
# 幂等：已存在的目录/用户/文件会跳过或覆盖为最新模板
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/SHBT2025/roguedome-online.git}"
APP_ROOT=/opt/apps/roguedome
SERVICE_USER=roguedome
HERE="$(cd "$(dirname "$0")" && pwd)"

echo "[1/7] 创建运行用户 ${SERVICE_USER}"
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --home-dir "$APP_ROOT" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

echo "[2/7] 创建目录 ${APP_ROOT}/{app,data}"
mkdir -p "$APP_ROOT/app" "$APP_ROOT/data"
chown root:root "$APP_ROOT" "$APP_ROOT/app"
chown "${SERVICE_USER}:${SERVICE_USER}" "$APP_ROOT/data"
chmod 750 "$APP_ROOT/data"

echo "[3/7] 克隆仓库 ${REPO_URL}"
if [ ! -d "$APP_ROOT/app/.git" ]; then
  git clone --branch main "$REPO_URL" "$APP_ROOT/app"
else
  git -C "$APP_ROOT/app" fetch --quiet origin main
  git -C "$APP_ROOT/app" reset --hard --quiet origin/main
fi
chown -R root:root "$APP_ROOT/app"

echo "[4/7] 安装服务端依赖 (npm ci --omit=dev)"
(cd "$APP_ROOT/app/server" && npm ci --omit=dev --no-audit --no-fund)

echo "[5/7] 安装 sync.sh 与 systemd 单元"
install -m 755 -o root -g root "$HERE/sync.sh" "$APP_ROOT/sync.sh"
install -m 644 -o root -g root "$HERE/roguedome-sync.service" /etc/systemd/system/roguedome-sync.service
install -m 644 -o root -g root "$HERE/roguedome-sync.timer" /etc/systemd/system/roguedome-sync.timer
if [ -f "$HERE/app-roguedome.service" ]; then
  install -m 600 -o root -g root "$HERE/app-roguedome.service" /etc/systemd/system/app-roguedome.service
else
  echo "  !! 缺少 app-roguedome.service（含 ADMIN_PASS），跳过；请手动放置后再 systemctl enable --now" >&2
fi

echo "[6/7] 安装 nginx 配置 (阶段1 HTTP)"
if [ -f "$HERE/9.axxxt.com.conf" ]; then
  install -m 644 -o root -g root "$HERE/9.axxxt.com.conf" /etc/nginx/conf.d/9.axxxt.com.conf
else
  echo "  !! 缺少 9.axxxt.com.conf，跳过" >&2
fi

echo "[7/7] 启动服务并重载 nginx"
if [ ! -f /etc/roguedome/admin.env ] && grep -q 'change_me_to_a_long_random_password' /etc/systemd/system/app-roguedome.service 2>/dev/null; then
  echo "提示: 管理员凭据仍是占位值 —— 请在 unit 里填入真实值, 或创建 /etc/roguedome/admin.env (root:root, mode 600)" >&2
fi
systemctl daemon-reload
systemctl enable --now app-roguedome.service
if [ -f /etc/systemd/system/roguedome-sync.timer ]; then
  systemctl enable --now roguedome-sync.timer
fi
nginx -t
systemctl reload nginx

sleep 1
echo "--- 自检 ---"
curl -fsS -H 'Host: 9.axxxt.com' http://127.0.0.1/api/health || true
echo
systemctl --no-pager --lines=0 status app-roguedome.service || true

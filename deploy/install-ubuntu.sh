#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# 舒氧任务总控（财务部）—— 其他电商渠道月度财务核算系统 Ubuntu 原生部署脚本
# 严格遵守《shuyang_control_finance_web_integration_spec.md》红线：
#   - 绝不修改 /opt/shuyang-control/、不触碰其他 shuyang-*.service
#   - 显式使用 /opt/shuyang-control/node/bin/node (v24.13.0)
#   - 仅监听 127.0.0.1:19810
# ==============================================================================

APP_SLUG="shuyang-ecommerce-reconcile"
APP_DIR="/opt/${APP_SLUG}"
DATA_DIR="/var/lib/${APP_SLUG}"
ENV_DIR="/etc/${APP_SLUG}"
ENV_FILE="${ENV_DIR}/service.env"
SERVICE_FILE="/etc/systemd/system/${APP_SLUG}.service"
NODE_BIN_DIR="/opt/shuyang-control/node/bin"
SRC_DIR="$(cd "$(dirname "$0")/.." && pwd)"

export PATH="${NODE_BIN_DIR}:${PATH}"

echo "[1/7] 检查 Node.js 版本（要求 /opt/shuyang-control/node/bin/node）..."
"${NODE_BIN_DIR}/node" -v

echo "[2/7] 创建独立程序目录与数据目录..."
sudo mkdir -p "${APP_DIR}" "${DATA_DIR}/browser-profile" "${DATA_DIR}/downloads" "${DATA_DIR}/logs" "${ENV_DIR}"

echo "[3/7] 同步程序代码到 ${APP_DIR}..."
sudo rsync -a --delete \
  --exclude 'node_modules' \
  --exclude '.git' \
  --exclude '.env' \
  --exclude '.rpa-profile' \
  --exclude '.rpa-downloads' \
  --exclude '.rpa-debug' \
  --exclude 'exports' \
  "${SRC_DIR}/" "${APP_DIR}/"

if [ ! -f "${ENV_FILE}" ]; then
  echo "[4/7] 首次部署：生成 ${ENV_FILE} 模板（请部署后立即填入真实 DATABASE_URL 与 INTERNAL_TOKEN）..."
  sudo cp "${APP_DIR}/deploy/service.env.example" "${ENV_FILE}"
  sudo chmod 600 "${ENV_FILE}"
else
  echo "[4/7] 保留已有 ${ENV_FILE}（不覆盖线上密钥配置）"
fi

echo "[5/7] 安装后端与前端依赖并构建..."
cd "${APP_DIR}/backend"
npm ci --no-audit --no-fund || npm install --no-audit --no-fund
npx prisma generate
npm run build

cd "${APP_DIR}/frontend"
npm ci --no-audit --no-fund || npm install --no-audit --no-fund
npm run build

echo "[6/7] 如数据库已就绪则同步 Prisma 表结构..."
if grep -q "REPLACE_WITH_DB_PASSWORD" "${ENV_FILE}"; then
  echo "  -> 检测到 ${ENV_FILE} 仍为占位密码，跳过 prisma db push；请填好真实连接串后手动执行："
  echo "     set -a && source ${ENV_FILE} && set +a && cd ${APP_DIR}/backend && npx prisma db push"
else
  set -a && source "${ENV_FILE}" && set +a
  cd "${APP_DIR}/backend"
  npx prisma db push
fi

echo "[7/7] 注册并启动 systemd 服务 ${APP_SLUG}.service..."
sudo cp "${APP_DIR}/deploy/${APP_SLUG}.service" "${SERVICE_FILE}"
sudo systemctl daemon-reload
sudo systemctl enable "${APP_SLUG}.service"
sudo systemctl restart "${APP_SLUG}.service"
sleep 2

echo "=== 自检结果 ==="
sudo systemctl status "${APP_SLUG}.service" --no-pager -l || true
echo ""
echo "监听端口检查（应仅显示 127.0.0.1:19810）："
ss -tlnp | grep 19810 || true
echo ""
echo "健康检查："
curl -s http://127.0.0.1:19810/api/health && echo ""

#!/bin/bash
# 多地域节点快速部署：同一份代码 + REGION 环境变量即可拉起海外节点
# 用法: REGION=ap-singapore PORT=8701 ./scripts/deploy-region.sh
set -e
cd "$(dirname "$0")/.."
export REGION="${REGION:-ap-singapore}"
export PORT="${PORT:-8701}"
echo "==> 部署地域节点 ${REGION}（:${PORT}）—— 与主节点同镜像、零改造"
exec node server/src/index.js

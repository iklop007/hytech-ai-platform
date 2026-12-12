#!/bin/bash
# 启动存量老通信系统（默认 :8900），环境变量 PORT / AI_PLATFORM_URL / PUMP_INTERVAL_SEC 可覆盖
set -e
cd "$(dirname "$0")"
[ -f build/com/hytech/legacy/LegacySystem.class ] || ./build.sh
exec java -cp build com.hytech.legacy.LegacySystem

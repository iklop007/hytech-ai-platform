#!/bin/bash
# 一键启动全套：Node 平台 + 2 个 Python 推理 Worker + Java 存量老系统
set -e
cd "$(dirname "$0")/.."

echo "==> 启动 Node AI Platform (:8700)"
node server/src/index.js &
PID_NODE=$!

echo "==> 启动 Python 异构算力 Worker (:8800 L40S / :8801 A100)"
python3 inference-workers/python/worker.py --compute gpu-l40s --port 8800 &
PID_PY1=$!
python3 inference-workers/python/worker.py --compute gpu-a100 --port 8801 &
PID_PY2=$!

echo "==> 启动 Java 存量老通信系统 (:8900)"
bash legacy-system/run.sh &
PID_JAVA=$!

echo ""
echo "全部就绪：控制台 http://localhost:8700 （admin/admin123）"
echo "Ctrl+C 停止全部进程"
trap "kill $PID_NODE $PID_PY1 $PID_PY2 $PID_JAVA 2>/dev/null" INT TERM
wait

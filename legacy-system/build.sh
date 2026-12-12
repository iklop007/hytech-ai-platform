#!/bin/bash
# 存量老通信系统（Java）编译脚本 —— 纯 JDK，无需 Maven/Gradle
set -e
cd "$(dirname "$0")"
mkdir -p build
javac -encoding UTF-8 -d build src/com/hytech/legacy/LegacySystem.java
echo "[legacy-java] 编译完成 → build/com/hytech/legacy/LegacySystem.class"

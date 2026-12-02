#!/usr/bin/env bash
# 听潮 · B 站音乐播放器（Linux 桌面入口）。
# 跨平台启动逻辑（环境变量、平台参数、Electron 路径）都在 scripts/start.js；
# 本脚本只保留 bash 入口，供 .desktop 与旧习惯使用。Windows/macOS 直接 npm start。
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

echo "正在启动 听潮 · B 站音乐播放器..."
exec node "$DIR/scripts/start.js" "$@"

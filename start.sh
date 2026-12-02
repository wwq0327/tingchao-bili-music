#!/usr/bin/env bash
# 听潮 · B 站音乐播放器（桌面版）
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR"

# WorkBuddy 等 Electron 宿主会注入 ELECTRON_RUN_AS_NODE=1，须清除
unset ELECTRON_RUN_AS_NODE

# 应用只访问 127.0.0.1（内嵌服务）和 B 站（Node 直连），不需要系统代理。
# 宿主终端可能注入代理变量，Chromium 对回环地址的代理豁免各版本不一，这里统一清掉以免页面空白
unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy
export NO_PROXY="127.0.0.1,localhost" no_proxy="127.0.0.1,localhost"

echo "正在启动 听潮 · B 站音乐播放器..."
exec "$DIR/node_modules/electron/dist/electron" "$DIR/electron-main.js" \
  --ozone-platform-hint=x11 \
  --no-sandbox --disable-gpu --disable-software-rasterizer "$@"

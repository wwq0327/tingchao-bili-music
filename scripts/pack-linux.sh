#!/usr/bin/env bash
# 打包听潮的 Linux 产物。
#
# 存在的意义：electron-builder 默认会去 GitHub 下载 Electron 预编译包，
# 这里的网络经常卡在 "downloaded label=electron progress=100%" 之后不动。
# 本脚本改用本地已解压的 Electron 目录（node_modules/electron/dist，
# 或缓存 zip 解压出来的副本），用 -c.electronDist 指过去，跳过下载。
#
# 用法：
#   scripts/pack-linux.sh             # AppImage + deb（默认）
#   scripts/pack-linux.sh dir         # 只出未压缩目录，最快，用来验证能不能跑
#
# 产物落在 release/（已在 .gitignore 里，不会污染仓库）。

set -euo pipefail
cd "$(dirname "$0")/.."

MODE="${1:-installers}"
VER="$(node -p "require('./node_modules/electron/package.json').version")"
DIST="node_modules/electron/dist"

if [ ! -x "$DIST/electron" ]; then
  CACHE="$HOME/.cache/tingchao/electron-dist/v$VER-linux-x64"
  ZIP="$HOME/.cache/electron/electron-v$VER-linux-x64.zip"
  if [ ! -d "$CACHE" ]; then
    if [ ! -f "$ZIP" ]; then
      echo "找不到 Electron $VER 的本地副本：" >&2
      echo "  期望 $DIST，或缓存 $ZIP" >&2
      echo "先跑一次 npm install，或设置 ELECTRON_MIRROR 再装。" >&2
      exit 1
    fi
    echo "解压 $ZIP → $CACHE"
    mkdir -p "$CACHE"
    unzip -q "$ZIP" -d "$CACHE"
  fi
  DIST="$CACHE"
fi

echo "Electron $VER，本地目录：$DIST"
node scripts/build.js --force

case "$MODE" in
  dir)
    npx electron-builder --dir --linux -c.electronDist="$DIST"
    ;;
  installers)
    npx electron-builder --linux AppImage deb -c.electronDist="$DIST"
    ;;
  *)
    echo "用法：scripts/pack-linux.sh [dir|installers]" >&2
    exit 2
    ;;
esac

echo
echo "产物："
ls -lh release/*.AppImage release/*.deb release/linux-unpacked/tingchao-bili-music 2>/dev/null || true

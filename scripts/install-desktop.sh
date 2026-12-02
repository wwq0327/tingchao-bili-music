#!/usr/bin/env bash
# 安装桌面入口（Linux / Freedesktop 桌面环境）。
# .desktop 文件要求 Exec 为绝对路径，仓库里的模板用 @PROJECT_DIR@ 占位，
# 这里替换成脚本所在项目的实际根目录后再写入用户 applications 目录。
#
# 图标同时装进 hicolor 主题目录，Icon= 用主题名而不是绝对路径：
# Unity / GNOME 的 dock 对主题图标的查找与缓存比绝对路径可靠，改图后
# 执行 gtk-update-icon-cache 即可刷新。
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TEMPLATE="$PROJECT_DIR/听潮.desktop"
SOURCE_ICON="$PROJECT_DIR/public/icons/app-256.png"

DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
TARGET_DIR="$DATA_HOME/applications"
TARGET="$TARGET_DIR/tingchao-bili-music.desktop"
ICON_DIR="$DATA_HOME/icons/hicolor/512x512/apps"
ICON_TARGET="$ICON_DIR/tingchao-bili-music.png"
ICON_NAME="tingchao-bili-music"

if [ ! -f "$TEMPLATE" ]; then
  echo "找不到模板：$TEMPLATE" >&2
  exit 1
fi
if [ ! -f "$SOURCE_ICON" ]; then
  echo "找不到图标：$SOURCE_ICON" >&2
  exit 1
fi

mkdir -p "$TARGET_DIR" "$ICON_DIR"
install -m 644 "$SOURCE_ICON" "$ICON_TARGET"
sed -e "s|@PROJECT_DIR@|$PROJECT_DIR|g" -e "s|@ICON_PATH@|$ICON_NAME|g" "$TEMPLATE" > "$TARGET"
chmod 644 "$TARGET"

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$TARGET_DIR" >/dev/null 2>&1 || true
fi
if command -v gtk-update-icon-cache >/dev/null 2>&1; then
  gtk-update-icon-cache -f -t "$DATA_HOME/icons/hicolor" >/dev/null 2>&1 || true
fi
# GNOME 需要显式标记信任，否则双击入口会提示「不受信任的应用程序启动器」
gio set "$TARGET" metadata::trusted true >/dev/null 2>&1 || true

echo "已安装桌面入口：$TARGET"
echo "已安装图标：$ICON_TARGET"
echo "若 dock 仍显示旧图标，注销重新登录，或执行："
echo "  gtk-update-icon-cache -f -t \"$DATA_HOME/icons/hicolor\""

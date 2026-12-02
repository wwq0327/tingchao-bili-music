#!/usr/bin/env bash
# 安装桌面入口（Linux / Freedesktop 桌面环境）。
# .desktop 文件要求 Exec / Icon 为绝对路径，仓库里的模板用 @PROJECT_DIR@ 占位，
# 这里替换成脚本所在项目的实际根目录后再写入用户 applications 目录。
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
TEMPLATE="$PROJECT_DIR/听潮.desktop"
TARGET_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
TARGET="$TARGET_DIR/tingchao-bili-music.desktop"

if [ ! -f "$TEMPLATE" ]; then
  echo "找不到模板：$TEMPLATE" >&2
  exit 1
fi

mkdir -p "$TARGET_DIR"
sed "s|@PROJECT_DIR@|$PROJECT_DIR|g" "$TEMPLATE" > "$TARGET"
chmod 644 "$TARGET"

echo "已安装桌面入口：$TARGET"
echo "若桌面环境提示「未信任 / Untrusted」，可执行："
echo "  gio set \"$TARGET\" metadata::trusted true"

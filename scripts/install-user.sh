#!/usr/bin/env bash
# 把 deb 装到当前用户目录（不需要 root）。
#
# 用途：这台机器上 sudo 不可用（no_new_privs），deb 装不进 /opt 与 /usr/share。
# 本脚本把 deb 内容解到 ~/.local/opt/tingchao-<版本>/，再注册命令软链、
# 图标与桌面启动器，达到"装好、能从开始菜单打开"的效果。
#
# 用法：
#   scripts/install-user.sh                       # 装 release/ 里最新的 linux-amd64 deb
#   scripts/install-user.sh path/to/x.deb         # 装指定包
#
# 装完可执行：tingchao（需 ~/.local/bin 在 PATH），或从开始菜单找「听潮 · B站音乐」。

set -euo pipefail
cd "$(dirname "$0")/.."

DEB="${1:-}"
if [ -z "$DEB" ]; then
  DEB="$(ls -t release/*linux-amd64.deb 2>/dev/null | head -1 || true)"
fi
if [ -z "$DEB" ] || [ ! -f "$DEB" ]; then
  echo "找不到 deb 包。先跑 scripts/pack-linux.sh 打包，或把包路径作为第一个参数传入。" >&2
  exit 1
fi

PKG_VER="$(dpkg-deb -f "$DEB" Version)"
PKG_NAME="$(dpkg-deb -f "$DEB" Package)"
DEST="$HOME/.local/opt/tingchao-$PKG_VER"

echo "安装 $DEB（$PKG_NAME $PKG_VER）→ $DEST"

if pgrep -f "$HOME/.local/opt/tingchao-.*/$PKG_NAME" >/dev/null 2>&1; then
  echo "提示：检测到听潮正在运行，建议先退出再启动新版本（正在跑的进程仍指向旧目录）。"
fi

rm -rf "$DEST"
mkdir -p "$DEST"
dpkg-deb -x "$DEB" "$DEST"

BIN="$(find "$DEST" -maxdepth 4 -type f -name "$PKG_NAME" -perm -u+x | head -1)"
if [ -z "$BIN" ]; then
  echo "解包后没找到可执行文件 $PKG_NAME，安装中止。" >&2
  exit 1
fi
chmod +x "$BIN"
APPDIR="$(dirname "$BIN")"

mkdir -p "$HOME/.local/bin" "$HOME/.local/share/applications" \
         "$HOME/.local/share/icons/hicolor/512x512/apps"
ln -sfn "$BIN" "$HOME/.local/bin/tingchao"

ICON_SRC="$(find "$DEST/usr/share/icons" -type f -name "$PKG_NAME.png" 2>/dev/null | sort -V | tail -1 || true)"
ICON_DEST="$HOME/.local/share/icons/hicolor/512x512/apps/$PKG_NAME.png"
if [ -n "$ICON_SRC" ]; then
  cp "$ICON_SRC" "$ICON_DEST"
fi

cat > "$HOME/.local/share/applications/$PKG_NAME.desktop" <<EOF
[Desktop Entry]
Name=听潮 · B站音乐
Exec="$HOME/.local/bin/tingchao" %U
Terminal=false
Type=Application
Icon=$ICON_DEST
StartupWMClass=$PKG_NAME
Comment=听潮 · B 站音乐桌面播放器（用户目录安装，$PKG_VER）
Categories=AudioVideo;Audio;Player;
EOF

if command -v update-desktop-database >/dev/null 2>&1; then
  update-desktop-database "$HOME/.local/share/applications" >/dev/null 2>&1 || true
fi

# 清掉旧版本目录，只留当前这个（都是本脚本装的副本，删掉不影响用户数据）
for old in "$HOME/.local/opt"/tingchao-*; do
  [ -d "$old" ] || continue
  [ "$old" = "$DEST" ] && continue
  case "$(basename "$old")" in
    tingchao-[0-9]*)
      rm -rf "$old"
      echo "已清理旧版本：$old"
      ;;
  esac
done

echo
echo "完成："
echo "  程序   $APPDIR"
echo "  命令   $HOME/.local/bin/tingchao"
echo "  启动器 $HOME/.local/share/applications/$PKG_NAME.desktop"
case ":$PATH:" in
  *":$HOME/.local/bin:"*) echo "  PATH   已包含 ~/.local/bin，直接敲 tingchao 即可" ;;
  *) echo "  注意   ~/.local/bin 不在 PATH，用完整路径启动或从开始菜单打开" ;;
esac

#!/usr/bin/env bash
# tauri-dev / cargo run：把 Mo 二进制放进 .app 再启动，
# 这样 Dock tooltip 会走 CFBundleDisplayName（中文「墨」/ 英文 Mo），
# 而不是裸二进制文件名。
set -euo pipefail

BIN="${1:?missing binary}"
shift || true

base="$(basename "$BIN")"
case "$base" in
  Mo|mo) ;;
  *) exec "$BIN" "$@" ;;
esac

ROOT="$(cd "$(dirname "$BIN")" && pwd)"
APP="$ROOT/Mo.app"
MACOS="$APP/Contents/MacOS"
RES="$APP/Contents/Resources"
ICON_SRC="$(cd "$(dirname "$0")/.." && pwd)/icons/icon.icns"

mkdir -p "$MACOS" "$RES/zh-Hans.lproj" "$RES/zh-Hant.lproj" "$RES/zh_CN.lproj" "$RES/zh_TW.lproj"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>Mo</string>
  <key>CFBundleIdentifier</key>
  <string>com.markeditor.desktop</string>
  <key>CFBundleName</key>
  <string>Mo</string>
  <key>CFBundleDisplayName</key>
  <string>Mo</string>
  <key>CFBundleIconFile</key>
  <string>icon.icns</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.2.3</string>
  <key>CFBundleVersion</key>
  <string>0.2.3</string>
  <key>LSMinimumSystemVersion</key>
  <string>10.13</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

for loc in zh-Hans zh-Hant zh_CN zh_TW; do
  printf '%s\n' 'CFBundleDisplayName = "墨";' 'CFBundleName = "墨";' > "$RES/${loc}.lproj/InfoPlist.strings"
done

if [[ -f "$ICON_SRC" ]]; then
  cp -f "$ICON_SRC" "$RES/icon.icns"
fi

# 用硬链/复制保证路径落在 .app 内；cargo 每次重链后刷新
rm -f "$MACOS/Mo"
if ln "$BIN" "$MACOS/Mo" 2>/dev/null; then
  :
else
  cp -f "$BIN" "$MACOS/Mo"
fi
chmod +x "$MACOS/Mo"

exec "$MACOS/Mo" "$@"

#!/bin/bash
# 安装/卸载 macOS LaunchAgent：工作日 19:05 自动执行本机收盘追补（N0-2）。
# 用法：bash scripts/dev/install-launchd.sh [--uninstall]
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
LABEL="com.clair.local.catchup"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
DB_NAME="${CLAIR_DB:-clair}"

if [ "${1:-}" = "--uninstall" ]; then
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || launchctl bootout "$DOMAIN" "$PLIST" 2>/dev/null || true
  rm -f "$PLIST"
  echo "已卸载 $LABEL（移除 $PLIST）"
  exit 0
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "未找到 node/npm，请先在能正常运行 npm 的终端里执行" >&2
  exit 1
fi
NODE_BIN_DIR=$(dirname "$(command -v node)")

mkdir -p "$HOME/Library/LaunchAgents" "$HOME/Library/Logs/Clair"
xml_escape() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }

cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml_escape "$ROOT")/scripts/dev/launchd-catchup.sh</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml_escape "$ROOT")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml_escape "$NODE_BIN_DIR"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>CLAIR_NODE_BIN_DIR</key><string>$(xml_escape "$NODE_BIN_DIR")</string>
    <key>CLAIR_DB</key><string>$(xml_escape "$DB_NAME")</string>
  </dict>
  <key>RunAtLoad</key><false/>
  <key>StartCalendarInterval</key>
  <array>
    <dict><key>Weekday</key><integer>1</integer><key>Hour</key><integer>19</integer><key>Minute</key><integer>5</integer></dict>
    <dict><key>Weekday</key><integer>2</integer><key>Hour</key><integer>19</integer><key>Minute</key><integer>5</integer></dict>
    <dict><key>Weekday</key><integer>3</integer><key>Hour</key><integer>19</integer><key>Minute</key><integer>5</integer></dict>
    <dict><key>Weekday</key><integer>4</integer><key>Hour</key><integer>19</integer><key>Minute</key><integer>5</integer></dict>
    <dict><key>Weekday</key><integer>5</integer><key>Hour</key><integer>19</integer><key>Minute</key><integer>5</integer></dict>
  </array>
  <key>StandardOutPath</key><string>$(xml_escape "$HOME")/Library/Logs/Clair/launchd-catchup.log</string>
  <key>StandardErrorPath</key><string>$(xml_escape "$HOME")/Library/Logs/Clair/launchd-catchup.log</string>
</dict>
</plist>
PLIST_EOF

chmod +x "$ROOT/scripts/dev/launchd-catchup.sh"
plutil -lint "$PLIST"

# 重复安装时先卸载旧服务，再加载新 plist；只影响用户会话内的这个 Label。
launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
for _ in 1 2 3 4 5; do
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break
  sleep 1
done
launchctl bootstrap "$DOMAIN" "$PLIST"
launchctl enable "$DOMAIN/$LABEL" 2>/dev/null || true
echo "已安装并加载 $LABEL（工作日 19:05 → data:catchup --database $DB_NAME）"
launchctl print "$DOMAIN/$LABEL" | grep -E "state =|program =|path =|runs =|last exit code" | head -8 || true

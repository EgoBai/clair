#!/bin/bash
# 由 LaunchAgent（com.clair.local.catchup）在工作日 19:05 调用：
# 只做本机收盘核验与缺口追补（data:catchup），不启动常驻服务、不抓实时行情。
set -u

ROOT="${CLAIR_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
DB_NAME="${CLAIR_DB:-clair}"
LOG_DIR="${CLAIR_LAUNCHD_LOG_DIR:-$HOME/Library/Logs/Clair}"
mkdir -p "$LOG_DIR"
LOG_FILE="$LOG_DIR/clair-catchup-$(date +%Y%m%d).log"

# launchd 的 PATH 很精简：优先用安装时写入的 Node 目录，再回退常见位置。
for dir in "${CLAIR_NODE_BIN_DIR:-}" /opt/homebrew/bin /usr/local/bin \
  /Users/ego_bai/.workbuddy/binaries/node/platforms/darwin-arm64/versions/*/bin; do
  [ -n "$dir" ] && [ -x "$dir/node" ] || continue
  export PATH="$dir:$PATH"
  break
done

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "[$(date '+%Y-%m-%d %H:%M:%S %z')] 找不到 node/npm，PATH=$PATH" >> "$LOG_FILE"
  exit 127
fi

cd "$ROOT" || exit 1
{
  echo "[$(date '+%Y-%m-%d %H:%M:%S %z')] 开始 data:catchup --database ${DB_NAME}（root=$ROOT node=$(command -v node)）"
  npm run data:catchup -- --database "$DB_NAME"
  code=$?
  echo "[$(date '+%Y-%m-%d %H:%M:%S %z')] 结束 exit=$code"
} >> "$LOG_FILE" 2>&1
exit "$code"

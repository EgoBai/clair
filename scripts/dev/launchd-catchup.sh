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

# 19:05 前后上游可能整体不可用（12-22、12-23 实测实时与收盘同为 stale/failed）。
# 只在同一次任务内做有界延迟重试：不新增调度、不并发（收盘核验自带会话锁），失败仍如实留回执。
RETRIES="${CLAIR_CATCHUP_RETRIES:-1}"
DELAY="${CLAIR_CATCHUP_RETRY_DELAY:-600}"
case "$RETRIES" in ''|*[!0-9]*) RETRIES=1 ;; esac
case "$DELAY" in ''|*[!0-9]*) DELAY=600 ;; esac

cd "$ROOT" || exit 1
{
  attempt=1
  while :; do
    echo "[$(date '+%Y-%m-%d %H:%M:%S %z')] 开始 data:catchup --database ${DB_NAME}（第 ${attempt} 次，root=$ROOT node=$(command -v node)）"
    npm run data:catchup -- --database "$DB_NAME"
    code=$?
    echo "[$(date '+%Y-%m-%d %H:%M:%S %z')] 结束 exit=${code}（第 ${attempt} 次）"
    [ "${code}" -eq 0 ] && break
    [ "${attempt}" -gt "${RETRIES}" ] && break
    echo "[$(date '+%Y-%m-%d %H:%M:%S %z')] 未核验成功，${DELAY}s 后在同一任务内重试"
    sleep "${DELAY}"
    attempt=$((attempt + 1))
  done
} >> "$LOG_FILE" 2>&1
exit "${code}"

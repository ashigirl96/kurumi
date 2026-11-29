#!/bin/sh
# Usage: sh .claude/skills/verify/scripts/hold.sh <run dir> <instance> [hang]
# ホストの起動の前半（host.lock → DB → 設定 → 台帳 → Slack app のロック → 鍵束）を、
# keys.json の偽の鍵束で通して待つ子プロセスを起こす。ready を出したら PID を表示する。
# 通らなければ子プロセスの終了コードで終わる。hang を付けると鍵束の get が返らない。
set -u
cd "$(git rev-parse --show-toplevel)"
RUN=$1 INSTANCE=$2 MODE=${3:-}
OUT=$RUN/evidence/hold-$INSTANCE-$(date +%H%M%S).log
bun apps/host/src/fixtures/start-host.ts "$RUN/home" "$INSTANCE" "$RUN/keys.json" 1000 $MODE > "$OUT" 2>&1 &
PID=$!
echo "$PID" >> "$RUN/pids"
i=0
while [ $i -lt 100 ]; do
  if grep -q '^ready$' "$OUT"; then echo "$PID"; exit 0; fi
  if ! kill -0 "$PID" 2>/dev/null; then
    wait "$PID"; CODE=$?
    cat "$OUT" >&2
    exit "$CODE"
  fi
  sleep 0.1
  i=$((i + 1))
done
echo "no ready line in 10 s; see $OUT" >&2
exit 1

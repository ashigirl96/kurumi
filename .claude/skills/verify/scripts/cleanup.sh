#!/bin/sh
# Usage: sh .claude/skills/verify/scripts/cleanup.sh <run dir>
# この run が起こしたプロセス・コンテナ・鍵束の項目・置き場所を消す。<run dir>/evidence は残す。
set -u
cd "$(git rev-parse --show-toplevel)"
RUN=$1
[ -f "$RUN/env" ] || { echo "$RUN is not a run dir (no env)" >&2; exit 1; }
if [ -f "$RUN/pids" ]; then
  for pid in $(cat "$RUN/pids"); do kill -9 "$pid" 2>/dev/null; done
  rm -f "$RUN/pids"
fi
if docker version >/dev/null 2>&1; then
  for i in $(cat "$RUN/instances"); do
    for label in "kurumi.agent=$i" "kurumi.relay=$i"; do
      ids=$(docker ps -aq --filter "label=$label")
      [ -n "$ids" ] && docker rm -f $ids >/dev/null
    done
    docker network ls -q --filter "label=kurumi.agent=$i" | xargs docker network rm >/dev/null 2>&1
  done
fi
[ -f "$RUN/keychain-seeded" ] && bun .claude/skills/verify/scripts/keychain.ts delete "$RUN" >/dev/null && rm -f "$RUN/keychain-seeded"
rm -rf "$RUN/home"
echo "cleaned $RUN; evidence kept in $RUN/evidence"

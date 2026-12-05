#!/bin/sh
# usage: sh down.sh <run-dir>
# この run が起こしたものだけを片付ける。<run-dir>/evidence は残す。何度流しても同じ状態になる。
set -u
run="${1:?usage: sh down.sh <run-dir>}"
case "$run" in */kurumi-verify/kv-*) ;; *) echo "refusing: $run is not a verify run dir" >&2; exit 2 ;; esac
# lsof は symlink を解いた path で示すので、/var と /private/var のような違いで Host を見落とさない。
run=$(cd "$run" 2>/dev/null && pwd -P || echo "$run")
removed=""
note() { removed="$removed
  $1"; }

# up.sh が home/ の外に控えた識別子を読むので、home/ が先に消えても中継とコンテナを探せる。
home_id=$(cat "$run/home.id" 2>/dev/null || sed -E 's/.*"id":"([^"]+)".*/\1/' "$run/home/home.json" 2>/dev/null || true)

alive() { for p in "$@"; do kill -0 "$p" 2>/dev/null && echo "$p"; done; }
# PATH に /usr/sbin が無くても、lsof が見つからないことを「鍵を持つ Host がいない」と取り違えない。
# 消された host.lock は find に見えないが、開いたままの Host の fd は lsof +L1 が元の path で示す。
hosts() {
  {
    [ -d "$run/home" ] && find "$run/home" -name host.lock -exec /usr/sbin/lsof -t {} + 2>/dev/null
    /usr/sbin/lsof +L1 -Fpn 2>/dev/null |
      awk -v home="n$run/home/" '/^p/ { pid = substr($0, 2) } /^n/ && index($0, home) == 1 && /\/host\.lock$/ { print pid }'
  } | sort -u
}
wait_gone() {
  i=0
  while [ -n "$(alive "$@")" ] && [ $i -lt 120 ]; do sleep 0.25; i=$((i + 1)); done
}

pids=$(hosts)
if [ -n "$pids" ]; then
  kill -TERM $pids 2>/dev/null
  wait_gone $pids
  left=$(alive $pids)
  [ -n "$left" ] && kill -KILL $left 2>/dev/null && wait_gone $left
  note "host pid $(echo $pids)"
fi
left=$(hosts)
if [ -n "$left" ]; then
  echo "refusing: host pid $(echo $left) still holds $run/home, kept it" >&2
  exit 1
fi

db="$run/home/kurumi.db"
[ -f "$db" ] && sqlite3 "$db" ".backup '$run/evidence/kurumi.db'" && note "copied DB to evidence/kurumi.db"

if [ -f "$run/slack.pid" ] && kill -0 "$(cat "$run/slack.pid")" 2>/dev/null; then
  kill -TERM "$(cat "$run/slack.pid")" && note "fake Slack pid $(cat "$run/slack.pid")"
fi

if [ -n "$home_id" ]; then
  relay=$(docker ps -aq --filter "name=^kurumi-relay-$home_id\$")
  [ -n "$relay" ] && docker rm -f "$relay" >/dev/null && note "relay kurumi-relay-$home_id"
  for label in "kurumi.agent=$home_id" "kurumi.relay=$home_id"; do
    ids=$(docker ps -aq --filter "label=$label")
    [ -n "$ids" ] && docker rm -f $ids >/dev/null && note "containers $label"
    nets=$(docker network ls -q --filter "label=$label")
    [ -n "$nets" ] && docker network rm $nets >/dev/null && note "networks $label"
  done
fi

rm -rf "$run/home" "$run/home.id" "$run/user" "$run/slack.api" "$run/slack.control" "$run/slack.pid" "$run/slack.mode" "$run/host.pid"
note "scratch home under $run"
echo "removed:$removed"
echo "evidence kept: $run/evidence"
ls "$run/evidence"

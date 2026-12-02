#!/bin/sh
# usage: sh down.sh <run-dir>
# この run が起こしたものだけを片付ける。<run-dir>/evidence は残す。何度流しても同じ状態になる。
set -u
run="${1:?usage: sh down.sh <run-dir>}"
case "$run" in */kurumi-verify/kv-*) ;; *) echo "refusing: $run is not a verify run dir" >&2; exit 2 ;; esac
removed=""
note() { removed="$removed
  $1"; }

home_id=$(sed -E 's/.*"id":"([^"]+)".*/\1/' "$run/home/home.json" 2>/dev/null || true)

if [ -f "$run/host.pid" ] && kill -0 "$(cat "$run/host.pid")" 2>/dev/null; then
  pid=$(cat "$run/host.pid")
  kill -TERM "$pid"
  i=0
  while kill -0 "$pid" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.25; i=$((i + 1)); done
  kill -0 "$pid" 2>/dev/null && kill -KILL "$pid"
  note "host pid $pid"
fi

db="$run/home/instances/dev/kurumi.db"
[ -f "$db" ] && sqlite3 "$db" ".backup '$run/evidence/kurumi.db'" && note "copied DB to evidence/kurumi.db"

# credential remove は Instance に割り当てた Credential を拒むので、台帳の id で鍵束から直接消す。
if [ -f "$run/home/credentials.json" ]; then
  for id in $(grep -oE '"id": *"[^"]+"' "$run/home/credentials.json" | cut -d'"' -f4); do
    security delete-generic-password -s kurumi -a "$id" >/dev/null 2>&1 && note "keychain $id"
  done
fi

if [ -f "$run/slack.pid" ] && kill -0 "$(cat "$run/slack.pid")" 2>/dev/null; then
  kill -TERM "$(cat "$run/slack.pid")" && note "fake Slack pid $(cat "$run/slack.pid")"
fi

if [ -n "$home_id" ]; then
  relay=$(docker ps -aq --filter "name=^kurumi-relay-$home_id-dev\$")
  [ -n "$relay" ] && docker rm -f "$relay" >/dev/null && note "relay kurumi-relay-$home_id-dev"
  for label in "kurumi.agent=$home_id.dev" "kurumi.relay=$home_id.dev"; do
    ids=$(docker ps -aq --filter "label=$label")
    [ -n "$ids" ] && docker rm -f $ids >/dev/null && note "containers $label"
    nets=$(docker network ls -q --filter "label=$label")
    [ -n "$nets" ] && docker network rm $nets >/dev/null && note "networks $label"
  done
fi

rm -rf "$run/home" "$run/user" "$run/slack.api" "$run/slack.control" "$run/slack.pid" "$run/slack.mode" "$run/host.pid"
note "scratch home under $run"
echo "removed:$removed"
echo "evidence kept: $run/evidence"
ls "$run/evidence"

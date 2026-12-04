#!/bin/sh
# usage: sh start-host.sh <run-dir>
# その run の Kurumi Home で Host を裏に起こし、Slack に繋がるまで待つ。up.sh の最初の起動と、kill -9 の後の起こし直しの両方で使う。
set -eu
run="${1:?usage: sh start-host.sh <run-dir>}"
repo=$(cd "$(dirname "$0")/../../../.." && pwd)
log="$run/evidence/host.log"
before=$(cat "$log" 2>/dev/null | wc -l | tr -d ' ')

# 偽の Slack の宛先を渡し忘れた Host は、本物の slack.com に繋ぎにいく。
if [ "$(cat "$run/slack.mode")" = fake ]; then
  KURUMI_SLACK_API_BASE="$(cat "$run/slack.api")"
  export KURUMI_SLACK_API_BASE
else
  unset KURUMI_SLACK_API_BASE
fi

(
  cd "$repo"
  KURUMI_HOME="$run/home" KURUMI_USER_HOME="$run/user" \
    nohup bun --no-env-file apps/host/src/main.ts >>"$log" 2>&1 &
  echo $! >"$run/host.pid"
)

i=0
until tail -n "+$((before + 1))" "$log" 2>/dev/null | grep -q '"event":"connected"'; do
  if ! kill -0 "$(cat "$run/host.pid")" 2>/dev/null; then
    echo "host exited before connecting:" >&2
    tail -20 "$log" >&2
    exit 1
  fi
  i=$((i + 1)); [ $i -gt 240 ] && { echo "host did not connect in 60s" >&2; exit 1; }
  sleep 0.25
done

shared_slack_locks="$(dirname "$run")/slack-locks"
if [ "$(cat "$run/slack.mode")" = real ] &&
  ! /usr/sbin/lsof -t "$shared_slack_locks"/slack-*.lock 2>/dev/null | grep -qx "$(cat "$run/host.pid")"; then
  echo "host holds no Slack app lock in $shared_slack_locks: the Host's lock dir moved, update start-host.sh" >&2
  exit 1
fi

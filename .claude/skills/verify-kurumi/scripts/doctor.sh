#!/bin/sh
# usage: sh doctor.sh <run-dir>
# 読むだけ。この run の Host を操作してよい状態かを 1 行ずつ出し、どれかが落ちれば 1 で終わる。
set -u
run="${1:?usage: sh doctor.sh <run-dir>}"
repo=$(cd "$(dirname "$0")/../../../.." && pwd)
bad=0
check() {
  if eval "$2" >/dev/null 2>&1; then echo "ok    $1"; else echo "FAIL  $1"; bad=1; fi
}

check "run dir exists" "[ -d '$run/home' ]"
# 本物の Slack の run には偽の Slack の process も接続の数の記録も無いので、その 2 つを飛ばす。
fake_slack=$([ "$(cat "$run/slack.mode" 2>/dev/null)" = real ] && echo no || echo yes)
[ "$fake_slack" = yes ] && check "fake Slack process alive" "kill -0 \$(cat '$run/slack.pid')"
check "host process alive" "kill -0 \$(cat '$run/host.pid')"
check "host log says connected" "grep -q '\"event\":\"connected\"' '$run/evidence/host.log'"
check "no startup check failed" "! grep -q 'startup check failed' '$run/evidence/host.log'"
[ "$fake_slack" = yes ] && check "one open Socket Mode connection" \
  "bun --no-env-file '$repo/.claude/skills/verify-kurumi/scripts/slack.ts' '$run' status | grep -q '\"open\":1'"
check "instance list shows dev running" \
  "KURUMI_HOME='$run/home' KURUMI_USER_HOME='$run/user' bun --no-env-file '$repo/apps/host/src/cli.ts' instance list | grep -q '^dev	running'"
home_id=$(sed -E 's/.*"id":"([^"]+)".*/\1/' "$run/home/home.json" 2>/dev/null)
check "this run's relay container is running" \
  "docker ps --filter name=kurumi-relay-$home_id-dev --format '{{.Names}}' | grep -q ."
check "host code is this worktree" "[ \"\$(cat '$run/home/instances/dev/host.lock')\" = worktree ]"
exit $bad

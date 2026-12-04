#!/bin/sh
# usage: CLAUDE_REAL_TOKEN=... [GITHUB_REAL_PAT=...] [SLACK_REAL_APP_TOKEN=... SLACK_REAL_BOT_TOKEN=... SLACK_REAL_USER=...] \
#   sh up.sh [--github real] [--slack real] [--model haiku]
# 隔てた Kurumi Home・偽の Slack（--slack real なら本物の Slack の app）・本物の Docker と Claude で開発の Host を 1 つ起こす。
# 最後の行に RUN=<run-dir> を出す。以降のコマンドはその値を使う。
set -eu

github=fake
slack=fake
model=haiku
while [ $# -gt 0 ]; do
  case "$1" in
    --github) github="$2"; shift 2 ;;
    --slack) slack="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    *) echo "unknown flag $1" >&2; exit 2 ;;
  esac
done

: "${CLAUDE_REAL_TOKEN:?set CLAUDE_REAL_TOKEN to a Claude Code OAuth token}"
if [ "$github" = real ]; then
  : "${GITHUB_REAL_PAT:?set GITHUB_REAL_PAT for --github real}"
fi
if [ "$slack" = real ]; then
  : "${SLACK_REAL_APP_TOKEN:?set SLACK_REAL_APP_TOKEN (xapp-) for --slack real}"
  : "${SLACK_REAL_BOT_TOKEN:?set SLACK_REAL_BOT_TOKEN (xoxb-) for --slack real}"
  : "${SLACK_REAL_USER:?set SLACK_REAL_USER to your Slack user id for --slack real}"
fi
# 本物の Slack では、外から引き継いだ偽の Slack の宛先を使わない。
unset KURUMI_SLACK_API_BASE

repo=$(cd "$(dirname "$0")/../../../.." && pwd)
root=$(realpath "${TMPDIR:-/tmp}")/kurumi-verify
run="$root/kv-$(openssl rand -hex 3)"
mkdir -p "$run/evidence" "$run/user"
echo "RUN=$run (creating)"

echo "$slack" >"$run/slack.mode"

shared_slack_locks="$root/slack-locks"
if [ "$slack" = real ]; then
  mkdir -p "$shared_slack_locks" "$run/user/.local/share/kurumi"
  ln -s "$shared_slack_locks" "$run/user/.local/share/kurumi/locks"
fi

cli() {
  KURUMI_HOME="$run/home" KURUMI_USER_HOME="$run/user" \
    bun --no-env-file "$repo/apps/host/src/cli.ts" "$@"
}

docker info --format '{{.ServerVersion}}' >/dev/null || { echo "Docker is not running" >&2; exit 12; }
(cd "$repo" && bun --no-env-file apps/host/src/cli.ts image prepare) | tee "$run/evidence/image.txt"

if [ "$slack" = fake ]; then
  nohup bun --no-env-file "$repo/.claude/skills/verify-kurumi/scripts/slack.ts" "$run" serve \
    >"$run/evidence/fake-slack.log" 2>&1 &
  echo $! >"$run/slack.pid"
  i=0
  until [ -s "$run/slack.control" ]; do
    i=$((i + 1)); [ $i -gt 50 ] && { echo "fake Slack did not start" >&2; exit 1; }
    sleep 0.2
  done
  KURUMI_SLACK_API_BASE="$(cat "$run/slack.api")"
  export KURUMI_SLACK_API_BASE
fi

printf '%s\n' "$CLAUDE_REAL_TOKEN" | cli connection add verify-model --from anthropic --yes
# 偽の値は GitHub に確かめられないので、GitHub を使わない確認では Connection を作らない。
if [ "$github" = real ]; then
  printf '%s\n' "$GITHUB_REAL_PAT" | cli connection add verify-github --from github --yes
fi
if [ "$slack" = real ]; then
  printf '%s\n%s\n' "$SLACK_REAL_APP_TOKEN" "$SLACK_REAL_BOT_TOKEN" | cli connection add verify-slack --from slack-app --yes
  slack_user=$SLACK_REAL_USER
else
  printf 'xapp-verify\nxoxb-verify\n' | cli connection add verify-slack --from slack-app --yes
  slack_user=U1
fi
# Host は保管から読むので、生の値を Host に引き継がない。
unset CLAUDE_REAL_TOKEN GITHUB_REAL_PAT SLACK_REAL_APP_TOKEN SLACK_REAL_BOT_TOKEN

cli migrate
cli agent set --model "$model" \
  --git-name Kurumi --git-email 29683674+ashigirl96@users.noreply.github.com \
  --slack-app verify-slack
cli assignment add verify-model --cli --allow
if [ "$github" = real ]; then cli assignment add verify-github --cli --allow; fi
cli set --slack-user "$slack_user"

(
  cd "$repo"
  KURUMI_HOME="$run/home" KURUMI_USER_HOME="$run/user" \
    nohup bun --no-env-file apps/host/src/main.ts >"$run/evidence/host.log" 2>&1 &
  echo $! >"$run/host.pid"
)

i=0
until grep -q '"event":"connected"' "$run/evidence/host.log" 2>/dev/null; do
  if ! kill -0 "$(cat "$run/host.pid")" 2>/dev/null; then
    echo "host exited before connecting:" >&2
    tail -20 "$run/evidence/host.log" >&2
    exit 1
  fi
  i=$((i + 1)); [ $i -gt 240 ] && { echo "host did not connect in 60s" >&2; exit 1; }
  sleep 0.25
done
if [ "$slack" = real ] &&
  ! /usr/sbin/lsof -t "$shared_slack_locks"/slack-*.lock 2>/dev/null | grep -qx "$(cat "$run/host.pid")"; then
  echo "host holds no Slack app lock in $shared_slack_locks: the Host's lock dir moved, update up.sh" >&2
  exit 1
fi
echo "ready: host pid $(cat "$run/host.pid"), github=$github, slack=$slack, model=$model"
echo "RUN=$run"

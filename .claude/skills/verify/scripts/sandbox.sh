#!/bin/sh
# Usage: sh .claude/skills/verify/scripts/sandbox.sh [<run dir>]
# 一時の KURUMI_HOME に、台帳・偽の値・設定済みの Instance を 2 つ作り、env を表示する。
set -eu
cd "$(git rev-parse --show-toplevel)"

RUN=${1:-${TMPDIR:-/tmp}/kurumi-verify/$(date +%Y%m%d-%H%M%S)}
RUN=$(mkdir -p "$RUN" && cd "$RUN" && pwd)
HOME_DIR=$RUN/home
[ -e "$HOME_DIR" ] && { echo "$HOME_DIR already exists; run cleanup.sh first" >&2; exit 1; }
mkdir -p "$HOME_DIR" "$RUN/evidence"

# 名札と中継の名前は Docker 全体で共有されるので、本番の Instance と同じ名前を使わない。
TAG=v$(od -An -N3 -tx1 /dev/urandom | tr -d ' \n')
A=${TAG}-a
B=${TAG}-b
id() { uuidgen | tr 'A-Z' 'a-z'; }
MODEL=$(id) GH=$(id) SA=$(id) SB=$(id)
NOW=2026-01-01T00:00:00.000Z

cat > "$HOME_DIR/credentials.json" <<JSON
{"credentials":[
 {"id":"$MODEL","name":"claude","kind":"model","createdAt":"$NOW","updatedAt":"$NOW"},
 {"id":"$GH","name":"gh","kind":"github","createdAt":"$NOW","updatedAt":"$NOW"},
 {"id":"$SA","name":"slack-a","kind":"slack","teamId":"T0VERIFY","botId":"B0VERIFYA","createdAt":"$NOW","updatedAt":"$NOW"},
 {"id":"$SB","name":"slack-b","kind":"slack","teamId":"T0VERIFY","botId":"B0VERIFYB","createdAt":"$NOW","updatedAt":"$NOW"}
]}
JSON
cat > "$RUN/keys.json" <<JSON
{"$MODEL":"sk-ant-oat-verify","$GH":"github_pat_verify",
 "$SA":"{\"appToken\":\"xapp-verify-a\",\"botToken\":\"xoxb-verify-a\"}",
 "$SB":"{\"appToken\":\"xapp-verify-b\",\"botToken\":\"xoxb-verify-b\"}"}
JSON
printf '%s\n%s\n' "$A" "$B" > "$RUN/instances"

export KURUMI_HOME=$HOME_DIR
{
  bun kurumi instance create "$A"
  bun kurumi agent set "$A" --git-name Kurumi --git-email verify@example.com \
    --model-credential claude --github-credential gh
  bun kurumi slack connect "$A" --app slack-a --user U0VERIFY
  bun kurumi instance create "$B" --from "$A"
  bun kurumi slack connect "$B" --app slack-b --user U0VERIFY
} > "$RUN/evidence/sandbox.log" 2>&1 || { cat "$RUN/evidence/sandbox.log" >&2; exit 1; }

cat > "$RUN/env" <<ENV
export KURUMI_HOME='$HOME_DIR'
RUN='$RUN'
A='$A'
B='$B'
ENV
cat "$RUN/env"

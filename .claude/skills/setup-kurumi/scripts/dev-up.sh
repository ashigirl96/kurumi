#!/bin/sh
# usage: dev-up.sh <your Slack user id in the dev workspace>
# Starts a development Host with verify-kurumi's up.sh on the real dev Slack app and GitHub, reading every value
# from the vault Kurumi (items dev-claude-code, dev-slack-app-kurumi, dev-github-pat). Prints up.sh's RUN= line.
set -eu
[ $# -eq 1 ] || { echo "usage: dev-up.sh <slack user id>" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
CLAUDE_REAL_TOKEN=$(kurumi-op read op://Kurumi/dev-claude-code/token)
GITHUB_REAL_PAT=$(kurumi-op read op://Kurumi/dev-github-pat/token)
SLACK_REAL_APP_TOKEN=$(kurumi-op read op://Kurumi/dev-slack-app-kurumi/app-token)
SLACK_REAL_BOT_TOKEN=$(kurumi-op read op://Kurumi/dev-slack-app-kurumi/bot-token)
SLACK_REAL_USER=$1
export CLAUDE_REAL_TOKEN GITHUB_REAL_PAT SLACK_REAL_APP_TOKEN SLACK_REAL_BOT_TOKEN SLACK_REAL_USER
exec sh "$here/../../verify-kurumi/scripts/up.sh" --slack real --github real

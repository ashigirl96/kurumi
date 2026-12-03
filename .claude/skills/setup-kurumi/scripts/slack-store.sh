#!/bin/sh
# usage: slack-store.sh <item> <tag> <app id> <dir with files bot and app>
# Checks the bot token (auth.test) and the app-level token (apps.connections.open) with Slack, stores both in the
# vault Kurumi with the app, team and bot user ids, then deletes the files. Prints ids only.
set -eu
[ $# -eq 4 ] || { echo "usage: slack-store.sh <item> <tag> <app id> <dir>" >&2; exit 2; }
item=$1 tag=$2 app=$3 dir=$4
here=$(cd "$(dirname "$0")" && pwd)
bot=$(cat "$dir/bot"); xapp=$(cat "$dir/app")

auth=$(curl -s https://slack.com/api/auth.test -H "Authorization: Bearer $bot")
[ "$(printf %s "$auth" | jq -r .ok)" = true ] || { echo "bot token refused: $(printf %s "$auth" | jq -r .error)" >&2; exit 1; }
open=$(curl -s -X POST https://slack.com/api/apps.connections.open -H "Authorization: Bearer $xapp")
[ "$(printf %s "$open" | jq -r .ok)" = true ] || { echo "app-level token refused: $(printf %s "$open" | jq -r .error)" >&2; exit 1; }
team=$(printf %s "$auth" | jq -r .team_id); user=$(printf %s "$auth" | jq -r .user_id)
echo "slack ok: team $team ($(printf %s "$auth" | jq -r .team)), bot user $user"

printf '%s\n' "$bot" "$xapp" "$app" "$team" "$user" |
  sh "$here/vault-put.sh" "$item" "$tag" bot-token app-token app-id:text team-id:text bot-user-id:text
rm -f "$dir/bot" "$dir/app"

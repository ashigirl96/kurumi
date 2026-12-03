#!/bin/sh
# usage: slack-mcp-store.sh <item> <tag> <app id> <dir with client-id and client-secret>
# Stores the OAuth client of a Slack MCP app (from apps.manifest.create) in the vault Kurumi and deletes the files.
# Slack has no call that checks a client secret on its own; the first `kurumi connection connect --mcp` proves it.
set -eu
[ $# -eq 4 ] || { echo "usage: slack-mcp-store.sh <item> <tag> <app id> <dir>" >&2; exit 2; }
item=$1 tag=$2 app=$3 dir=$4
here=$(cd "$(dirname "$0")" && pwd)
redirect=$(jq -r '.oauth_config.redirect_urls[0]' "$here/../assets/slack-mcp-manifest.json")
{ cat "$dir/client-id" "$dir/client-secret"; printf '%s\n' "$app" "$redirect"; } |
  sh "$here/vault-put.sh" "$item" "$tag" client-id:text client-secret app-id:text redirect-uri:text
rm -f "$dir/client-id" "$dir/client-secret"

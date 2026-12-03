#!/bin/sh
# usage: slack-manifest.sh <config item> validate|create <app name>
#        slack-manifest.sh <config item> delete|export|update <app id>
# Calls Slack's App Manifest API with the App Configuration Token stored in the vault Kurumi.
# The token lives 12 hours; when Slack says it expired, it is rotated with the refresh token and written back.
set -eu
[ $# -eq 3 ] || { echo "usage: slack-manifest.sh <config item> validate|create|delete|export|update <app name|app id>" >&2; exit 2; }
item=$1 action=$2 arg=$3
here=$(cd "$(dirname "$0")" && pwd)

rotate() {
  refresh=$(kurumi-op read "op://Kurumi/$item/refresh-token")
  out=$(curl -s https://slack.com/api/tooling.tokens.rotate --data-urlencode "refresh_token=$refresh")
  [ "$(printf %s "$out" | jq -r .ok)" = true ] || { echo "rotate failed: $(printf %s "$out" | jq -r .error)" >&2; exit 1; }
  printf '%s\n' "$out" | jq -r '.token, .refresh_token' | sh "$here/vault-set.sh" "$item" access-token refresh-token >&2
}

call() { # method, then curl data args
  method=$1; shift
  token=$(kurumi-op read "op://Kurumi/$item/access-token")
  curl -s "https://slack.com/api/$method" -H "Authorization: Bearer $token" "$@"
}

api() {
  out=$(call "$@")
  case $(printf %s "$out" | jq -r '.error // ""') in
    token_expired|invalid_auth) rotate; out=$(call "$@") ;;
  esac
  printf '%s\n' "$out"
}

case $action in
  validate|create)
    manifest=$(bun "$here/slack-manifest.ts" "$arg")
    api "apps.manifest.$action" --data-urlencode "manifest=$manifest" | jq '{ok, error, errors, app_id, oauth_authorize_url}' ;;
  update)
    name=$(api apps.manifest.export --data-urlencode "app_id=$arg" | jq -er '.manifest.display_information.name') ||
      { echo "export failed for $arg" >&2; exit 1; }
    manifest=$(bun "$here/slack-manifest.ts" "$name")
    api apps.manifest.update --data-urlencode "app_id=$arg" --data-urlencode "manifest=$manifest" |
      jq '{ok, error, errors, permissions_updated}' ;;
  delete) api apps.manifest.delete --data-urlencode "app_id=$arg" | jq '{ok, error}' ;;
  export) api apps.manifest.export --data-urlencode "app_id=$arg" | jq '{ok, error, manifest}' ;;
  *) echo "unknown action $action" >&2; exit 2 ;;
esac

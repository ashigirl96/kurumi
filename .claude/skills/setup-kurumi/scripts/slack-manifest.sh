#!/bin/sh
# usage: slack-manifest.sh <config item> validate|create <app name>
#        slack-manifest.sh <config item> delete|export|update <app id>
#        slack-manifest.sh <config item> install <app id> <dir>   writes <dir>/bot and <dir>/app (0600), prints ids only
#        slack-manifest.sh <config item> icon <app id> <png>      512x512 image
# delete refuses an app whose Client id (the client-id of the vault item with that app-id) is an OAuth Client of
# the Kurumi Home that KURUMI_CLI reaches (as in oauth-connect.sh).
# Calls Slack's App Manifest API with the App Configuration Token stored in the vault Kurumi.
# The token lives 12 hours; when Slack says it expired, it is rotated with the refresh token and written back.
# Rotation runs under one lock per config item: tooling.tokens.rotate kills the old refresh token, so a second
# run that rotated too would write back a dead pair. Inside the lock, a token another run already rotated is reused.
set -eu
[ $# -ge 3 ] || { echo "usage: slack-manifest.sh <config item> validate|create|delete|export|update|install|icon <app name|app id> [dir|png]" >&2; exit 2; }
item=$1 action=$2 arg=$3 extra=${4:-}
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

stale() { case $(printf %s "$1" | jq -r '.error // ""') in token_expired|invalid_auth) return 0 ;; esac; return 1; }

api() {
  out=$(call "$@")
  if stale "$out"; then
    lockf -k "/tmp/slack-manifest-$item.lock" sh "$0" "$item" refresh-if-stale -
    out=$(call "$@")
  fi
  printf '%s\n' "$out"
}

case $action in
  refresh-if-stale)
    ! stale "$(call apps.manifest.validate --data-urlencode 'manifest={}')" || rotate ;;
  validate|create)
    manifest=$(bun "$here/slack-manifest.ts" "$arg")
    api "apps.manifest.$action" --data-urlencode "manifest=$manifest" | jq '{ok, error, errors, app_id, oauth_authorize_url}' ;;
  update)
    name=$(api apps.manifest.export --data-urlencode "app_id=$arg" | jq -er '.manifest.display_information.name') ||
      { echo "export failed for $arg" >&2; exit 1; }
    manifest=$(bun "$here/slack-manifest.ts" "$name")
    api apps.manifest.update --data-urlencode "app_id=$arg" --data-urlencode "manifest=$manifest" |
      jq '{ok, error, errors, permissions_updated}' ;;
  install)
    [ -n "$extra" ] || { echo "install needs <dir>" >&2; exit 2; }
    exported=$(api apps.manifest.export --data-urlencode "app_id=$arg")
    scopes=$(printf %s "$exported" | jq -ce '.manifest.oauth_config.scopes.bot | select(length > 0)') ||
      { echo "export failed for $arg: $(printf %s "$exported" | jq -r '.error // "no bot scopes in manifest"')" >&2; exit 1; }
    out=$(api apps.developerInstall -H 'Content-Type: application/json; charset=utf-8' \
      --data "$(jq -cn --arg app "$arg" --argjson scopes "$scopes" '{app_id: $app, bot_scopes: $scopes}')")
    printf %s "$out" | jq -e '.ok == true and .api_access_tokens.bot != null and .api_access_tokens.app_level != null' >/dev/null ||
      { echo "install failed: $(printf %s "$out" | jq -r '.error // "no tokens in response"')" >&2; exit 1; }
    (umask 077; mkdir -p "$extra"; printf %s "$out" | jq -r .api_access_tokens.bot >"$extra/bot"; printf %s "$out" | jq -r .api_access_tokens.app_level >"$extra/app")
    echo "installed $arg: bot and app-level tokens written to $extra" ;;
  icon)
    [ -f "$extra" ] || { echo "icon needs <png>" >&2; exit 2; }
    api apps.icon.set --form-string "app_id=$arg" -F "file=@$extra;type=image/png" | jq '{ok, error}' ;;
  delete)
    # Deleting the app revokes the user tokens of every Connection made with its Client, for every Agent.
    clients=$(${KURUMI_CLI:-kurumi} oauth-client list) ||
      { echo "could not read the OAuth Clients of the Kurumi Home; not deleting $arg" >&2; exit 1; }
    items=$(kurumi-op item list --vault Kurumi --format json) &&
      items=$(printf '%s\n' "$items" | kurumi-op item get - --vault Kurumi --format json) ||
      { echo "could not read the vault Kurumi; not deleting $arg" >&2; exit 1; }
    ids=$(printf '%s\n' "$items" | jq -r --arg app "$arg" 'if type == "array" then .[] else . end
        | select(any(.fields[]?; .label == "app-id" and .value == $app))
        | .fields[] | select(.label == "client-id") | .value')
    for id in $ids; do
      used=$(printf '%s\n' "$clients" | awk -F '\t' -v id="$id" '$2 == id { print $1 }')
      [ -z "$used" ] || { echo "not deleting $arg: its Client id $id is the OAuth Client $used of the Kurumi Home" >&2; exit 1; }
    done
    api apps.manifest.delete --data-urlencode "app_id=$arg" | jq '{ok, error}' ;;
  export) api apps.manifest.export --data-urlencode "app_id=$arg" | jq '{ok, error, manifest}' ;;
  *) echo "unknown action $action" >&2; exit 2 ;;
esac

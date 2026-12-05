#!/bin/sh
# usage: oauth-connect.sh start google|slack-mcp <vault item> <client name> <connection> <scope> <port> <work dir> [<destination>]
#        oauth-connect.sh wait <work dir>
# Registers the OAuth client from the vault Kurumi with Kurumi (once), then starts `connection connect` in the
# background and writes the consent URL to <work dir>/url. Approve it in the browser, then run `wait`.
# google needs <destination> (e.g. gmail.googleapis.com); slack-mcp connects https://mcp.slack.com/mcp.
# KURUMI_CLI names the CLI (default `kurumi`; for a development Host, the bun command plus KURUMI_HOME and
# KURUMI_USER_HOME in the environment).
set -eu
cli=${KURUMI_CLI:-kurumi}
case ${1:-} in
start)
  [ $# -ge 8 ] || { echo "usage: oauth-connect.sh start <provider> <item> <client> <connection> <scope> <port> <dir> [<destination>]" >&2; exit 2; }
  provider=$2 item=$3 client=$4 conn=$5 scope=$6 port=$7 dir=$8 dest=${9:-}
  case $provider in
    google)
      authz=https://accounts.google.com/o/oauth2/v2/auth token=https://oauth2.googleapis.com/token
      [ -n "$dest" ] || { echo "google needs a destination" >&2; exit 2; } ;;
    slack-mcp)
      authz=https://slack.com/oauth/v2_user/authorize token=https://slack.com/api/oauth.v2.user.access ;;
    *) echo "unknown provider $provider" >&2; exit 2 ;;
  esac
  mkdir -p "$dir"; chmod 700 "$dir"
  if ! $cli oauth-client list | cut -f1 | grep -qx "$client"; then
    id=$(kurumi-op read "op://Kurumi/$item/client-id")
    if [ "$provider" = google ]; then
      # Without these, Google returns no refresh token and the connection dies when the access token expires.
      kurumi-op read "op://Kurumi/$item/client-secret" | $cli oauth-client add "$client" --client-id "$id" \
        --authorization-endpoint "$authz" --token-endpoint "$token" \
        --authorize-param access_type=offline --authorize-param prompt=consent
    else
      kurumi-op read "op://Kurumi/$item/client-secret" | $cli oauth-client add "$client" --client-id "$id" \
        --authorization-endpoint "$authz" --token-endpoint "$token"
    fi
  fi
  # The CLI also runs `open <url>`, which would pick whatever browser profile is frontmost; a no-op `open`
  # first on PATH leaves the URL to the caller, who opens it in the right profile.
  mkdir -p "$dir/bin"; printf '#!/bin/sh\nexit 0\n' >"$dir/bin/open"; chmod 755 "$dir/bin/open"
  if [ "$provider" = google ]; then
    PATH="$dir/bin:$PATH" nohup $cli connection connect "$conn" --client "$client" --destination "$dest" \
      --scope "$scope" --port "$port" >"$dir/log" 2>&1 </dev/null &
  else
    # With --client, connect pins the tool definitions it lists without asking (--yes only confirms a dynamic
    # registration); Rules decide what each Agent may call.
    PATH="$dir/bin:$PATH" nohup $cli connection connect "$conn" --mcp https://mcp.slack.com/mcp --client "$client" \
      --scope "$scope" --port "$port" >"$dir/log" 2>&1 </dev/null &
  fi
  echo $! >"$dir/pid"
  for _ in $(seq 30); do grep -q '^https://' "$dir/log" && break; sleep 1; done
  grep '^https://' "$dir/log" | head -1 >"$dir/url"
  [ -s "$dir/url" ] || { cat "$dir/log" >&2; exit 1; }
  echo "consent URL in $dir/url; connect is waiting as pid $(cat "$dir/pid")"
  ;;
wait)
  dir=$2
  while kill -0 "$(cat "$dir/pid")" 2>/dev/null; do sleep 1; done
  grep -v '^https://' "$dir/log"
  ;;
*) echo "usage: oauth-connect.sh start|wait ..." >&2; exit 2 ;;
esac

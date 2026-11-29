#!/bin/sh
# PROTOTYPE launchd job (P2b): 1Password Service Account token from the login keychain, then op non-interactively.
# Logs only exit codes, lengths, counts and the account type. Never the token or item contents.
tok=$(/usr/bin/security find-generic-password -s kurumi -a op-service-account -w 2>/dev/null)
rc=$?
echo "P2B security rc=$rc len=${#tok}"
# Without a service-account token op falls back to the personal account; a 128-char value is the truncated tty paste.
if [ "${#tok}" -le 128 ]; then
  echo "P2B abort: token length ${#tok} is not > 128, op not called"
  exit 3
fi
OP_SERVICE_ACCOUNT_TOKEN=$tok
export OP_SERVICE_ACCOUNT_TOKEN
unset tok
OP=/opt/homebrew/bin/op
who=$("$OP" whoami --format json 2>/dev/null)
rc=$?
type=$(printf '%s' "$who" | /usr/bin/python3 -c 'import json,sys; print(json.load(sys.stdin).get("user_type"))' 2>/dev/null)
echo "P2B op whoami rc=$rc user_type=${type:-unknown}"
list=$("$OP" item list --vault "${KURUMI_VAULT:?set KURUMI_VAULT to the Kurumi vault id}" --format json 2>/dev/null)
rc=$?
count=$(printf '%s' "$list" | /usr/bin/python3 -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null || echo NA)
unset list
echo "P2B op item list rc=$rc count=$count"

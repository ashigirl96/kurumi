#!/bin/sh
# usage: github-store.sh <item> <tag> <owner/repo> <token file>
# Checks the PAT with GitHub (login, push access to the repo, expiry), stores it in the vault Kurumi, deletes the file.
set -eu
[ $# -eq 4 ] || { echo "usage: github-store.sh <item> <tag> <owner/repo> <token file>" >&2; exit 2; }
item=$1 tag=$2 repo=$3 file=$4
here=$(cd "$(dirname "$0")" && pwd)
token=$(cat "$file")
hdr=$(mktemp); trap 'rm -f "$hdr"' EXIT
login=$(curl -s -D "$hdr" -H "Authorization: Bearer $token" https://api.github.com/user | jq -r '.login // empty')
[ -n "$login" ] || { echo "token refused by GitHub" >&2; exit 1; }
expires=$(grep -i '^github-authentication-token-expiration:' "$hdr" | cut -d' ' -f2- | tr -d '\r')
push=$(curl -s -H "Authorization: Bearer $token" "https://api.github.com/repos/$repo" | jq -r '.permissions.push // false')
[ "$push" = true ] || { echo "token cannot push to $repo" >&2; exit 1; }
echo "github ok: $login, push to $repo, expires ${expires:-never}"
printf '%s\n' "$token" "$login" "$repo" "${expires:-never}" |
  sh "$here/vault-put.sh" "$item" "$tag" token login:text repo:text expires:text
rm -f "$file"

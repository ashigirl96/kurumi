#!/bin/sh
# usage: google-store.sh <item> <tag> <client id> <project id> <account> <secret file>
# Stores a Google OAuth client in the vault Kurumi and deletes the secret file.
# Google has no call that checks a client secret on its own; the first `kurumi connection connect` proves it.
set -eu
[ $# -eq 6 ] || { echo "usage: google-store.sh <item> <tag> <client id> <project id> <account> <secret file>" >&2; exit 2; }
item=$1 tag=$2 client=$3 project=$4 account=$5 file=$6
here=$(cd "$(dirname "$0")" && pwd)
case $client in "$(gcloud projects describe "$project" --format='value(projectNumber)')"-*) ;; *)
  echo "client $client does not belong to project $project" >&2; exit 1 ;; esac
{ printf '%s\n' "$client"; cat "$file"; printf '%s\n' "$project" "$account"; } |
  sh "$here/vault-put.sh" "$item" "$tag" client-id:text client-secret project:text account:text
rm -f "$file"

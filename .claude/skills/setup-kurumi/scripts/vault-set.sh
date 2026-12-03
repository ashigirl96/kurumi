#!/bin/sh
# usage: vault-set.sh <title> <field> ...
# Reads one value per field from stdin and overwrites those fields of an existing item in the vault Kurumi.
set -eu
[ $# -ge 2 ] || { echo "usage: vault-set.sh <title> <field> ..." >&2; exit 2; }
title=$1; shift
dir=$(mktemp -d); chmod 700 "$dir"
trap 'rm -rf "$dir"' EXIT
umask 077
kurumi-op item get "$title" --vault Kurumi --format json </dev/null >"$dir/item.json"
for name in "$@"; do
  IFS= read -r value || { echo "missing value for $name" >&2; exit 1; }
  [ -n "$value" ] || { echo "empty value for $name" >&2; exit 1; }
  jq --arg n "$name" --arg v "$value" '
    if any(.fields[]; .label == $n) then .fields |= map(if .label == $n then .value = $v else . end)
    else error("no field \($n)") end' "$dir/item.json" >"$dir/next.json"
  mv "$dir/next.json" "$dir/item.json"
done
# op refuses a template while stdin is a pipe.
kurumi-op item edit "$title" --vault Kurumi --template "$dir/item.json" --format json </dev/null >/dev/null
echo "updated $title: $*"

#!/bin/sh
# usage: vault-set.sh <title> <field>[:text] ...
# Reads one value per field from stdin and writes those fields of an existing item in the vault Kurumi:
# a field that exists is overwritten, one that does not is added (concealed unless suffixed with :text).
set -eu
[ $# -ge 2 ] || { echo "usage: vault-set.sh <title> <field>[:text] ..." >&2; exit 2; }
title=$1; shift
dir=$(mktemp -d); chmod 700 "$dir"
trap 'rm -rf "$dir"' EXIT
umask 077
kurumi-op item get "$title" --vault Kurumi --format json </dev/null >"$dir/item.json"
for spec in "$@"; do
  name=${spec%:text}
  type=CONCEALED; [ "$name" != "$spec" ] && type=STRING
  IFS= read -r value || { echo "missing value for $name" >&2; exit 1; }
  [ -n "$value" ] || { echo "empty value for $name" >&2; exit 1; }
  jq --arg n "$name" --arg t "$type" --arg v "$value" '
    if any(.fields[]; .label == $n) then .fields |= map(if .label == $n then .value = $v else . end)
    else .fields += [{id: $n, label: $n, type: $t, value: $v}] end' "$dir/item.json" >"$dir/next.json"
  mv "$dir/next.json" "$dir/item.json"
done
# op refuses a template while stdin is a pipe.
kurumi-op item edit "$title" --vault Kurumi --template "$dir/item.json" --format json </dev/null >/dev/null
echo "updated $title: $*"

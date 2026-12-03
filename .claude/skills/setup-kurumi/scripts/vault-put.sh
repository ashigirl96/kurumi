#!/bin/sh
# usage: vault-put.sh <title> <tag> <field>[:text] ...
# Reads one value per field from stdin (hidden prompts on a terminal) and creates one item in the 1Password vault Kurumi.
# Fields are concealed unless suffixed with :text. Refuses an existing title so op:// references stay unambiguous.
set -eu
[ $# -ge 3 ] || { echo "usage: vault-put.sh <title> <tag> <field>[:text] ..." >&2; exit 2; }
title=$1 tag=$2; shift 2

if kurumi-op item get "$title" --vault Kurumi >/dev/null 2>&1; then
  echo "item $title already exists in Kurumi; delete it first" >&2; exit 1
fi

dir=$(mktemp -d); chmod 700 "$dir"
trap 'rm -rf "$dir"' EXIT
fields="$dir/fields.jsonl"; : >"$fields"
for spec in "$@"; do
  name=${spec%:text}
  type=CONCEALED; [ "$name" != "$spec" ] && type=STRING
  if [ -t 0 ]; then
    printf '%s: ' "$name" >&2; stty -echo; IFS= read -r value; stty echo; echo >&2
  else
    IFS= read -r value || { echo "missing value for $name" >&2; exit 1; }
  fi
  [ -n "$value" ] || { echo "empty value for $name" >&2; exit 1; }
  jq -cn --arg n "$name" --arg t "$type" --arg v "$value" '{id: $n, label: $n, type: $t, value: $v}' >>"$fields"
done

umask 077
jq -s --arg title "$title" --arg tag "$tag" '{title: $title, category: "SECURE_NOTE", tags: [$tag], fields: .}' "$fields" >"$dir/item.json"
# op refuses a template while stdin is a pipe.
kurumi-op item create --vault Kurumi --template "$dir/item.json" --format json </dev/null >"$dir/created.json"
jq -r '"created \(.title) (\(.id))"' "$dir/created.json"

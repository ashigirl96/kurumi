#!/bin/sh
# usage: wait-codex.sh <PR> <head の SHA>
# Codex がその head を見終えるまで待つ。exit 0: 指摘なし、1: 指摘あり（指摘を出す）、8: 30 分で返らなかった
set -eu
pr=$1
head=$2
bot='chatgpt-codex-connector[bot]'
short=$(printf %.10s "$head")
i=0
while [ "$i" -lt 30 ]; do
  review=$(gh api "repos/{owner}/{repo}/pulls/$pr/reviews" --paginate \
    -q ".[] | select(.user.login == \"$bot\" and .commit_id == \"$head\") | .id" | tail -n 1)
  if [ -n "$review" ]; then
    gh api "repos/{owner}/{repo}/pulls/$pr/reviews/$review/comments" --paginate \
      -q '.[] | "--- comment \(.id) \(.path):\(.line // .original_line // "file")\n\(.body)\n"'
    exit 1
  fi
  # 指摘が無いときは、レビューではなく「見た commit」を書いたコメントだけが返る
  if gh api "repos/{owner}/{repo}/issues/$pr/comments" --paginate \
    -q ".[] | select(.user.login == \"$bot\") | .body" |
    grep -F "Reviewed commit:** \`$short\`" >/dev/null; then
    echo "clean: Codex found no major issues on $short"
    exit 0
  fi
  sleep 60
  i=$((i + 1))
done
echo "Codex did not review $short within 30 minutes" >&2
exit 8

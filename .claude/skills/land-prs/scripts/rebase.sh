#!/bin/sh
# usage: sh rebase.sh <pr> <branch>
set -eu
pr=$1; branch=$2
cd "$(git rev-parse --show-toplevel)"
git fetch -q origin
if [ "$(gh pr view "$pr" --json autoMergeRequest -q '.autoMergeRequest != null' 2>/dev/null)" = true ]; then
  gh pr merge "$pr" --disable-auto
fi
old=$(git ls-remote --exit-code origin "refs/heads/$branch" | cut -f1)
main=$(git rev-parse origin/main)
before=$(git diff "$(git merge-base "$main" "$old")" "$old" | git patch-id --stable | cut -d' ' -f1)
wt=$(mktemp -d "${TMPDIR:-/tmp}/land-prs-$pr.XXXXXX")
git worktree add -q --detach "$wt" "$old"
cd "$wt"
if ! git rebase -q "$main" >/dev/null 2>&1; then
  echo "$pr: CONFLICT in $(git diff --name-only --diff-filter=U | tr '\n' ' ')"
  echo "$pr: resolve in $wt, then: git push --force-with-lease=refs/heads/$branch:$old origin HEAD:refs/heads/$branch"
  exit 2
fi
new=$(git rev-parse HEAD)
after=$(git diff "$main" "$new" | git patch-id --stable | cut -d' ' -f1)
if ! git push -q --force-with-lease="refs/heads/$branch:$old" origin "HEAD:refs/heads/$branch"; then
  echo "$pr: push refused, $branch moved after $old; rebased tree left in $wt"; exit 1
fi
[ "$(git ls-remote origin "refs/heads/$branch" | cut -f1)" = "$new" ] || { echo "$pr: push did not land"; exit 1; }
same=differs; [ "$before" = "$after" ] && same=same
cd - >/dev/null
git worktree remove --force "$wt"
echo "$pr $branch old=$old new=$new main=$main patch-id $same"

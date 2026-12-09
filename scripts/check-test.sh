#!/bin/sh
# bun run check の試験を、ファイルを並べて、この実行だけの空の一時ディレクトリで流し、終わったら消す。
set -u
cd "$(dirname "$0")/.."
# 試験が起こす子の bun は作業場所の祖先のディレクトリの項目を読むので、項目が溜まった $TMPDIR の下に作らない。
tmp=$(mktemp -d /tmp/kurumi-test.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
# 時間に頼る試験が CPU を取り合わないよう、CPU の半分までにする。28 コアの macOS では 12 が最も速かった。
parallel=
if [ "${KURUMI_TEST_SERIAL:-}" != 1 ]; then
  workers=$(($(getconf _NPROCESSORS_ONLN) / 2))
  [ "$workers" -lt 1 ] && workers=1
  [ "$workers" -gt 12 ] && workers=12
  parallel=--parallel=$workers
fi
TMPDIR="$tmp/" bun run test $parallel "$@"
rc=$?
# 試験が消し忘れたものは開発者の $TMPDIR に溜まり、子の bun の起動を遅くするので、残したら落とす。
left=$(ls -A "$tmp")
if [ -n "$left" ]; then
  echo "試験が一時ディレクトリに残したもの ($(echo "$left" | wc -l | tr -d ' ') 件):" >&2
  echo "$left" >&2
  [ "$rc" -eq 0 ] && rc=1
fi
exit "$rc"

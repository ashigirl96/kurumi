#!/bin/sh
# bun run check の試験を、ファイルを並べて、この実行だけの空の一時ディレクトリで流し、終わったら消す。
set -u
cd "$(dirname "$0")/.."
# 試験が起こす子の bun は作業場所の祖先のディレクトリの項目を読むので、項目が溜まった $TMPDIR の下に作らない。
tmp=$(mktemp -d /tmp/kurumi-test.XXXXXX)
trap 'rm -rf "$tmp"' EXIT
# 時間に頼る試験が CPU を取り合わないよう、CPU の半分までにする。28 コアの macOS では 12 が最も速かった。
workers=$(($(getconf _NPROCESSORS_ONLN) / 2))
[ "$workers" -lt 1 ] && workers=1
[ "$workers" -gt 12 ] && workers=12
TMPDIR="$tmp/" bun test --parallel="$workers" --timings=test-timings.json ./apps ./packages "$@"

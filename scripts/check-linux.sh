#!/bin/sh
# CI（ubuntu-latest）と同じ版の Bun を Linux のコンテナで動かし、作業ツリーの写しで bun run check を流す。
set -eu
cd "$(dirname "$0")/.."

version=$(sed -n 's/.*"packageManager": "bun@\([^"]*\)".*/\1/p' package.json)
image="kurumi-check:bun-$version"

# ubuntu-latest にあって slim に無い道具を足す。git は check-image-sdk.sh が、curl は gateway の試験が使う。
docker build -q -t "$image" - >/dev/null <<EOF
FROM oven/bun:$version-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git && rm -rf /var/lib/apt/lists/*
EOF

# 写すのは git が見るファイルだけにする。.git/info/exclude の手元の無視は、.git を写さないコンテナの中では効かない。
git ls-files -z --cached --others --exclude-standard |
	docker run -i --rm --init -v "$PWD:/src:ro" "$image" sh -c '
set -eu
mkdir /work
tar -C /src --null -T - --ignore-failed-read -cf - | tar -C /work -xf -
cd /work
git init -q && git add -A
bun install --frozen-lockfile
exec bun run check
'

FROM oven/bun:1.4.5-debian
WORKDIR /opt/claude
# CLI はプロセスの木を ps -A でたどって止めるので procps が要る
# codemode は bun で動かす。apt の node 20 の fetch は HTTPS_PROXY を読まず、Credential Gateway を通らない
RUN apt-get update && apt-get install -y --no-install-recommends procps git gh curl ca-certificates python3 python3-pip build-essential nodejs npm \
 && rm -rf /var/lib/apt/lists/* \
 && echo '{"dependencies":{"@anthropic-ai/claude-agent-sdk":"0.3.337","@shiftlabs/codemode":"0.48.0"}}' > package.json \
 && bun install \
 && ln -s "$(find /opt/claude/node_modules/@anthropic-ai -path '*claude-agent-sdk-linux-*' ! -path '*musl*' -name claude -type f)" /usr/local/bin/claude \
 && printf '#!/bin/sh\nexec bun /opt/claude/node_modules/@shiftlabs/codemode/dist/main.js "$@"\n' > /usr/local/bin/codemode \
 && chmod +x /usr/local/bin/codemode \
 && claude --version && git --version && gh --version && python3 --version && pip --version && node --version && npm --version
# Run の HOME と同じ HOME で一覧を作り、ビルドの時と実行の時の Plugin の発見を揃える
COPY codemode-plugins /home/kurumi/.codemode/plugins
RUN mkdir -p /opt/kurumi && HOME=/home/kurumi codemode actions --json > /opt/kurumi/actions.json
COPY --chmod=755 kurumi-entry /usr/local/bin/kurumi-entry

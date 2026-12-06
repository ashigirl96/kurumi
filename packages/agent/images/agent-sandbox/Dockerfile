FROM oven/bun:1.4.4-debian
WORKDIR /opt/claude
# CLI はプロセスの木を ps -A でたどって止めるので procps が要る
RUN apt-get update && apt-get install -y --no-install-recommends procps git gh curl ca-certificates python3 python3-pip build-essential nodejs npm \
 && rm -rf /var/lib/apt/lists/* \
 && echo '{"dependencies":{"@anthropic-ai/claude-agent-sdk":"0.3.332"}}' > package.json \
 && bun install \
 && ln -s "$(find /opt/claude/node_modules/@anthropic-ai -path '*claude-agent-sdk-linux-*' ! -path '*musl*' -name claude -type f)" /usr/local/bin/claude \
 && claude --version && git --version && gh --version && python3 --version && pip --version && node --version && npm --version

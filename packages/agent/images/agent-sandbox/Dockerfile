FROM oven/bun:1.4.5-debian
WORKDIR /opt/claude
# CLI はプロセスの木を ps -A でたどって止めるので procps が要る
# codemode は bun で動かす。apt の node 20 の fetch は HTTPS_PROXY を読まず、Credential Gateway を通らない
# npm は apt でなく npm の配布物を使う。Debian の npm は proxy の URL の利用者名とパスワードを捨て、Credential Gateway に 407 で断られる
RUN apt-get update && apt-get install -y --no-install-recommends procps git gh curl ca-certificates python3 python3-pip build-essential nodejs \
 && rm -rf /var/lib/apt/lists/* \
 && echo '{"dependencies":{"@anthropic-ai/claude-agent-sdk":"0.3.337","@shiftlabs/codemode":"0.48.0","npm":"11.21.3"}}' > package.json \
 && bun install \
 && ln -s /opt/claude/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -s /opt/claude/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -s "$(find /opt/claude/node_modules/@anthropic-ai -path '*claude-agent-sdk-linux-*' ! -path '*musl*' -name claude -type f)" /usr/local/bin/claude \
 && printf '#!/bin/sh\nexec bun /opt/claude/node_modules/@shiftlabs/codemode/dist/main.js "$@"\n' > /usr/local/bin/codemode \
 && chmod +x /usr/local/bin/codemode \
 && claude --version && git --version && gh --version && python3 --version && pip --version && node --version && npm --version
# Run の HOME と同じ HOME で一覧を作り、ビルドの時と実行の時の Plugin の発見を揃える
COPY codemode-plugins /home/kurumi/.codemode/plugins
RUN mkdir -p /opt/kurumi && HOME=/home/kurumi codemode actions --json > /opt/kurumi/actions.json
# ルートは読み取り専用なので、npm -g と pip install --user は Agent Home の ~/.local に入れる。Debian の pip は最後の変数が無いと --user を断る
# ~/.local/bin を後ろに置き、Agent が入れた claude や bun が Kurumi の固定した版を隠さないようにする
ENV PATH=$PATH:/home/kurumi/.local/bin NPM_CONFIG_PREFIX=/home/kurumi/.local PIP_BREAK_SYSTEM_PACKAGES=1
COPY --chmod=755 kurumi-entry /usr/local/bin/kurumi-entry

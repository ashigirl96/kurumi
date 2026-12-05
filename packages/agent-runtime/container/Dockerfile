FROM oven/bun:1.4.4-debian
WORKDIR /opt/claude
# Debian の npm 9.2 はプロキシの URL の利用者情報を送らず、Credential Gateway に 407 で断られる。10 系はそれを送る
# procps は interrupt() で CLI がプロセスの木ごと止めるのに要る
RUN apt-get update && apt-get install -y --no-install-recommends procps git gh curl ca-certificates python3 python3-pip build-essential nodejs npm \
 && rm -rf /var/lib/apt/lists/* \
 && echo '{"dependencies":{"@anthropic-ai/claude-agent-sdk":"0.3.332"}}' > package.json \
 && bun install \
 && ln -s "$(find /opt/claude/node_modules/@anthropic-ai -path '*claude-agent-sdk-linux-*' ! -path '*musl*' -name claude -type f)" /usr/local/bin/claude \
 && npm install -g npm@10.9.2 \
 && claude --version && git --version && gh --version && python3 --version && pip --version && node --version && npm --version
# 土台のイメージが BUN_INSTALL_BIN を /usr/local/bin に設定しているので、BUN_INSTALL と一緒に上書きする
ENV NPM_CONFIG_PREFIX=/home/kurumi/.npm-global PIP_USER=1 PIP_BREAK_SYSTEM_PACKAGES=1 \
    BUN_INSTALL=/home/kurumi/.bun BUN_INSTALL_BIN=/home/kurumi/.bun/bin \
    PATH=/home/kurumi/.npm-global/bin:/home/kurumi/.local/bin:/home/kurumi/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# resume でも目次を出すと、目次が変わるたびに全文が履歴に積もるので、Session の始まりと圧縮の後にだけ出す。
# COPY は手元のファイルの権限を写すので、取り出した環境の umask に関わらず Agent の利用者が読める権限にする
COPY --chmod=u=rwX,go=rX opt/kurumi/memory-plugin /opt/kurumi/memory-plugin
COPY --chmod=755 opt/kurumi/actions.mjs /opt/kurumi/actions.mjs
RUN ln -s /opt/kurumi/actions.mjs /usr/local/bin/kurumi-action
COPY --chmod=u=rwX,go=rX opt/kurumi/actions-plugin /opt/kurumi/actions-plugin

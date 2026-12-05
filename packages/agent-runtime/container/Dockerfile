FROM oven/bun:1.4.4-debian
LABEL kurumi.dev/role=agent-image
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
ENV HOME=/home/kurumi NPM_CONFIG_PREFIX=/home/kurumi/.npm-global PIP_USER=1 PIP_BREAK_SYSTEM_PACKAGES=1 \
    BUN_INSTALL=/home/kurumi/.bun BUN_INSTALL_BIN=/home/kurumi/.bun/bin \
    PATH=/home/kurumi/.npm-global/bin:/home/kurumi/.local/bin:/home/kurumi/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# resume でも目次を出すと、目次が変わるたびに全文が履歴に積もるので、Session の始まりと圧縮の後にだけ出す。
# フックの標準出力が要約の指示になる。exit 2 は自動の圧縮を毎ターン止め続けるので返さない。時間切れは圧縮を止めずに進む
COPY opt/kurumi/memory-plugin /opt/kurumi/memory-plugin
# Agent が Connector の Action を発見し、呼ぶ入口。依存の無い 1 ファイルで、import すれば関数、bun で走らせれば CLI になる
COPY --chmod=755 opt/kurumi/actions.mjs /opt/kurumi/actions.mjs
RUN ln -s /opt/kurumi/actions.mjs /usr/local/bin/kurumi-action
# Skill の本文は、承認を待つ時間と Bash の timeout の関係を書く。Bash の timeout の上限は環境変数 BASH_MAX_TIMEOUT_MS（20 分）で上げてあり、裏の仕事は止めてあるので、timeout を明示させる
COPY opt/kurumi/actions-plugin /opt/kurumi/actions-plugin

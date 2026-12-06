#!/bin/sh
# 今の checkout のコードで dev の Host と Web を起こす。Kurumi Home は checkout の .kurumi に置く
set -eu

root=$(git rev-parse --show-toplevel)
home="$root/.kurumi"
state="$home/dev"

if [ -f "$state/host.pid" ] && kill -0 "$(cat "$state/host.pid")" 2>/dev/null; then
  echo "dev is already up"
  cat "$state/urls"
  exit 0
fi
# down.sh は dev/ のある .kurumi だけを消すので、ほかの理由で作られた .kurumi は使わない
if [ -e "$home" ] && [ ! -d "$state" ]; then
  echo "dev: $home exists but was not made by up.sh; move it away first" >&2
  exit 1
fi

free_port() {
  p=$1
  while lsof -nP -iTCP:"$p" -sTCP:LISTEN >/dev/null 2>&1; do p=$((p + 1)); done
  echo "$p"
}
host_port=$(free_port 7430)
web_port=$(free_port 5180)

mkdir -p "$state"
chmod 700 "$home"
cd "$root"

KURUMI_HOME="$home" KURUMI_HOST_PORT="$host_port" KURUMI_WEB_ORIGIN="http://localhost:$web_port" \
  nohup bun apps/host/src/main.ts >"$state/host.log" 2>&1 &
echo $! >"$state/host.pid"
KURUMI_HOME="$home" KURUMI_WEB_PORT="$web_port" KURUMI_HOST_URL="http://127.0.0.1:$host_port" \
  nohup bun --hot apps/web/src/server.ts >"$state/web.log" 2>&1 &
echo $! >"$state/web.pid"

wait_listen() {
  i=0
  until [ "$(lsof -nP -t -iTCP:"$2" -sTCP:LISTEN 2>/dev/null)" = "$(cat "$state/$1.pid")" ]; do
    i=$((i + 1))
    if [ "$i" -gt 60 ] || ! kill -0 "$(cat "$state/$1.pid")" 2>/dev/null; then
      echo "dev: the $1 did not start; its log:" >&2
      tail -20 "$state/$1.log" >&2
      exit 1
    fi
    sleep 0.5
  done
}
wait_listen host "$host_port"
wait_listen web "$web_port"

quote() { printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\\\''/g")"; }
printf 'export KURUMI_HOME=%s KURUMI_HOST_URL=%s\n' "$(quote "$home")" "http://127.0.0.1:$host_port" >"$state/env"
cat >"$state/urls" <<EOF
Host: http://127.0.0.1:$host_port
Web:  http://localhost:$web_port (open $(quote "$home/web.webloc") to sign in)
CLI:  . $(quote "$state/env") && bun run kurumi <command>
EOF
cat "$state/urls"

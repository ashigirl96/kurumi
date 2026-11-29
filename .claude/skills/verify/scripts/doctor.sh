#!/bin/sh
# Usage: sh .claude/skills/verify/scripts/doctor.sh [<run dir>]
# 読むだけの確認。落ちた項目を FAIL で出し、1 つでもあれば exit 1。
cd "$(git rev-parse --show-toplevel)"
status=0
ok() { echo "ok    $1"; }
ng() { echo "FAIL  $1"; status=1; }

[ "$(uname)" = Darwin ] && ok "macOS (host.lock needs O_EXLOCK)" || ng "not macOS: the host and lock journeys cannot run"
want=$(sed -n 's/.*"packageManager": "bun@\([^"]*\)".*/\1/p' package.json)
[ "$(bun --version)" = "$want" ] && ok "bun $want" || ng "bun $(bun --version), package.json wants $want"
[ -d node_modules ] && ok "node_modules" || ng "node_modules missing: bun install --frozen-lockfile"
bun kurumi >/dev/null 2>&1; [ $? -eq 2 ] && ok "bun kurumi prints usage (exit 2)" || ng "bun kurumi does not answer"
image=$(sed -n "s/^export const agentImage = '\(.*\)'$/\1/p" packages/agent-runtime/src/sandbox.ts)
if docker version >/dev/null 2>&1; then
  ok "docker"
  docker image inspect "$image" >/dev/null 2>&1 && ok "image $image" || ng "image $image missing (full-start journey only)"
else
  ng "docker not running (full-start journey only)"
fi
if [ -n "${1:-}" ]; then
  . "$1/env"
  case "$KURUMI_HOME" in "$HOME/.kurumi"|"$HOME/.kurumi/"*) ng "KURUMI_HOME points at the real ~/.kurumi";; *) ok "KURUMI_HOME=$KURUMI_HOME";; esac
  for i in $(cat "$1/instances"); do
    [ -d "$KURUMI_HOME/instances/$i" ] && ok "instance $i" || ng "instance $i missing"
  done
fi
exit $status

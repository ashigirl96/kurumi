#!/bin/sh
# up.sh が起こした Host と Web を PID で止め、Run の跡が無いことを確かめてから Kurumi Home を消す
set -eu

root=$(git rev-parse --show-toplevel)
home="$root/.kurumi"
state="$home/dev"

if [ ! -d "$state" ]; then
  echo "dev: no dev environment in $root"
  exit 0
fi

for name in web host; do
  [ -f "$state/$name.pid" ] || continue
  pid=$(cat "$state/$name.pid")
  kill -0 "$pid" 2>/dev/null || continue
  # Host は SIGTERM で走っている Run を中断し、コンテナと中継を片付けてから終わる
  kill -TERM "$pid"
  i=0
  while kill -0 "$pid" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -gt 60 ]; then
      echo "dev: the $name ($pid) did not stop; $home is kept" >&2
      exit 1
    fi
    sleep 0.5
  done
done

label="dev.kurumi.home=$home"
left="$(docker ps -aq --filter "label=$label")$(docker network ls -q --filter "label=$label")"
if [ -n "$left" ]; then
  echo "dev: containers or networks labeled $label are left; $home is kept" >&2
  exit 1
fi

rm -rf "$home"
echo "removed $home"

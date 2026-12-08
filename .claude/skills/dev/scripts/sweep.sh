#!/bin/sh
# 持ち主のいなくなった Kurumi の跡（Host・Web・テストのプロセス、コンテナ・ネットワーク、古い Agent Sandbox のイメージ）を挙げ、--yes で消す
set -eu

act=false
[ "${1:-}" = "--yes" ] && act=true
git_dir=$(git rev-parse --path-format=absolute --git-common-dir)
repo=${git_dir%/.git}

say() { if $act; then echo "remove: $*"; else echo "would remove: $*"; fi; }

# 1. Host と Web: launchd のものと、今ある checkout の up.sh が PID を残したものは残す
launchd_pids=$(launchctl list | awk '$3 ~ /^dev\.kurumi\./ { print $1 }')
ps -axo pid=,ppid=,command= | while read -r pid ppid cmd; do
  case "$cmd" in
    *apps/host/src/main.ts* | *apps/web/src/server.ts*) ;;
    *kurumi-fake-docker-*)
      # 親が生きているものは走っているテストの一部
      [ "$ppid" = 1 ] || continue
      say "process $pid (test helper) $cmd"
      if $act; then pkill -TERM -P "$pid" 2>/dev/null || true; kill -TERM "$pid" 2>/dev/null || true; fi
      continue ;;
    *) continue ;;
  esac
  [ "$ppid" = 1 ] || continue
  echo "$launchd_pids" | grep -qx "$pid" && continue
  cwd=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')
  if [ -d "$cwd/.kurumi/dev" ] && grep -qx "$pid" "$cwd/.kurumi/dev/host.pid" "$cwd/.kurumi/dev/web.pid" 2>/dev/null; then
    continue
  fi
  say "process $pid (cwd ${cwd:-?}) $cmd"
  if $act; then
    # Host は SIGTERM で走っている Run を中断し、コンテナと中継を片付けてから終わる
    kill -TERM "$pid" 2>/dev/null || true
    i=0
    while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 60 ]; do i=$((i + 1)); sleep 0.5; done
    if kill -0 "$pid" 2>/dev/null; then echo "sweep: $pid did not stop; kill it by hand" >&2; fi
  fi
done

if ! docker info >/dev/null 2>&1; then
  echo "sweep: docker is not running; containers, networks and images were not checked" >&2
  exit 0
fi

# 2. コンテナとネットワーク: label の Kurumi Home が無いもの
docker ps -a --filter label=dev.kurumi.home --format '{{.ID}} {{.Label "dev.kurumi.home"}}' | while read -r id home; do
  [ -e "$home" ] && continue
  say "container $id (home $home)"
  if $act; then docker rm -f "$id" >/dev/null; fi
done
docker network ls --filter label=dev.kurumi.home --format '{{.ID}} {{.Label "dev.kurumi.home"}}' | while read -r id home; do
  [ -e "$home" ] && continue
  say "network $id (home $home)"
  if $act; then docker network rm "$id" >/dev/null; fi
done

# 3. イメージ: 今あるどの checkout のタグでもない kurumi-agent
# パイプと heredoc は git の失敗を隠すので、一覧は先に変数へ取る
worktrees=$(git -C "$repo" worktree list --porcelain)
keep=""
while IFS= read -r wt; do
  [ -d "$wt" ] || continue
  if ! tag=$(WT="$wt" bun -e "console.log((await import(process.env.WT + '/packages/agent/src/image.ts')).agentImageTag())" 2>/dev/null); then
    echo "sweep: could not read the image tag of $wt; images were not checked" >&2
    exit 0
  fi
  keep="$keep $tag"
done <<EOF
$(printf "%s\n" "$worktrees" | sed -n "s/^worktree //p")
EOF
if [ -z "$keep" ]; then
  echo "sweep: found no checkout to keep images for; images were not checked" >&2
  exit 0
fi
docker images --format '{{.Repository}}:{{.Tag}}' kurumi-agent | while read -r image; do
  case " $keep " in *" $image "*) continue ;; esac
  say "image $image"
  # 使っているコンテナがあれば docker が断る
  if $act; then docker rmi "$image" >/dev/null || true; fi
done

if ! $act; then echo "dry run; pass --yes to remove"; fi

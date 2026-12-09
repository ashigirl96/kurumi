#!/bin/sh
# 隔離の不変条件（I1・I10〜I14 と Agent Sandbox の契約）を、わざと入れた不具合で壊し、
# 持ち場の試験（apps/host/src/isolation.test.ts）が落ちることを確かめる。本物の Docker が要る。
# 1 つでも MISSED（落ちなかった）か、置換が当たらなかった変異があれば exit 1。
# 使い方: sh scripts/check-isolation-mutations.sh
set -u
cd "$(dirname "$0")/.."

tests=apps/host/src/isolation.test.ts
sandbox=packages/agent/src/sandbox.ts
entry=packages/agent/images/agent-sandbox/kurumi-entry
gateway=packages/credential-gateway/src/gateway.ts
runs=apps/host/src/execution/session-runs.ts
net=kurumi-mutation-net

work=$(mktemp -d "${TMPDIR:-/tmp}/kurumi-mutations.XXXXXX")
images() { docker image ls kurumi-agent --format '{{.Repository}}:{{.Tag}}' | sort; }
images > "$work/images-before"
current=

cleanup() {
  [ -n "$current" ] && git checkout -- "$current"
  docker network rm "$net" >/dev/null 2>&1
  # 変異した kurumi-entry で build し直したイメージは、元のタグと別なので消す
  images > "$work/images-after"
  for tag in $(comm -13 "$work/images-before" "$work/images-after"); do docker rmi "$tag" >/dev/null 2>&1; done
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

bun_test() {
  KURUMI_DOCKER_CHECKS=1 bun test --timeout=120000 "$tests" "$@" >"$work/out" 2>&1
}

echo '== baseline: 変異なしで isolation.test.ts が全部通る'
if ! bun_test; then
  cat "$work/out"
  echo 'baseline が通らないので、変異を流さない' >&2
  exit 1
fi

bad=0
results=

# mutate <id> <file> <perl の置換> <落ちるべき試験の題の -t パターン> [may-miss]
mutate() {
  id=$1 file=$2 expr=$3 pattern=$4 allowance=${5:-}
  echo "== $id ($file)"
  if ! git diff --quiet HEAD -- "$file"; then
    echo "$file が git で clean でない。変異を入れない" >&2
    exit 1
  fi
  current=$file
  perl -0pi -e "$expr" "$file"
  if git diff --quiet HEAD -- "$file"; then
    echo "$id: 当たらず（置換で $file が変わらなかった）"
    results="$results$id	NOT-APPLIED	-
"
    bad=$((bad + 1))
    current=
    return
  fi
  if bun_test -t "$pattern"; then outcome=passed; else outcome=failed; fi
  git checkout -- "$file"
  current=
  failing=$(grep '^(fail) ' "$work/out" | grep -v '^(fail) (unnamed)' | sed 's/ \[[0-9.]*m\{0,1\}s\]$//')
  ran=$(grep -E '^ *[0-9]+ (pass|fail)$' "$work/out" | awk '{ n += $1 } END { print n + 0 }')
  if [ "$ran" -eq 0 ]; then
    verdict=NO-TEST-MATCHED
    bad=$((bad + 1))
  elif [ "$outcome" = failed ] && [ -n "$failing" ]; then
    verdict=CAUGHT
  elif [ "$outcome" = failed ]; then
    verdict=BROKEN
    bad=$((bad + 1))
  elif [ "$allowance" = may-miss ]; then
    verdict='MISSED (許容)'
  else
    verdict=MISSED
    bad=$((bad + 1))
  fi
  echo "$id: $verdict"
  [ -n "$failing" ] && echo "$failing"
  results="$results$id	$verdict	$(echo "$failing" | sed 's/^(fail) //' | paste -sd ';' -)
"
}

# 置換の中の ' は \x27 と書く。$ は \$ と書く。
mutate I1-bridge "$sandbox" "s/(  \x27--network\x27,\n  )\x27none\x27/\$1\x27bridge\x27/" \
  'コンテナから外の名前は引けず|インターフェースは lo だけ'
docker network create --internal "$net" >/dev/null
mutate I1-internal-network "$sandbox" "s/(  \x27--network\x27,\n  )\x27none\x27/\$1\x27$net\x27/" \
  'インターフェースは lo だけ'
docker network rm "$net" >/dev/null

mutate I10-cap-drop "$sandbox" "s/  \x27--cap-drop\x27,\n  \x27ALL\x27,\n//" 'capability をすべて落とし'
mutate I10-no-new-privileges "$sandbox" "s/  \x27--security-opt\x27,\n  \x27no-new-privileges\x27,\n//" 'capability をすべて落とし'
mutate I10-user "$sandbox" "s/  \x27--user\x27,\n  spec\.user,\n//" 'capability をすべて落とし'
mutate I10-read-only "$sandbox" "s/  \x27--read-only\x27,\n//" 'capability をすべて落とし'

mutate I11-run-kurumi-ro "$sandbox" 's/(\$\{containerGatewayDir\}):ro/$1/' 'ソケットの置き場と CA の束には'
mutate I11-codemode-ro "$sandbox" 's#/\.codemode:ro#/.codemode#' 'Kurumi Instructions と Host が作った Action の案内には'
mutate I11-claude-code-ro "$sandbox" 's#/etc/claude-code:ro#/etc/claude-code#' 'Kurumi Instructions と Host が作った Action の案内には'
mutate I11-ca-pem-ro "$sandbox" 's/(\$\{containerCaBundle\}):ro/$1/' 'ソケットの置き場と CA の束には'

mutate I12-sessions-mount "$sandbox" 's/`\$\{spec\.projectsDir\}:\/cfg\/projects`/`\${join(spec.projectsDir, \x27..\x27, \x27..\x27)}:\/cfg\/projects`/' \
  '会話記録の置き場の|リンクは、ほかの Session'

mutate I14-client-run-tag "$gateway" "s/(if \(a\.kind === \x27header\x27\) headers\[a\.header\]) = /\$1 ??= /" \
  '内部 API は、コンテナの中の curl'
mutate I14-occurrence-all-access "$runs" "s/(\x27prompted\x27,\n\s+)\x27read\x27/\$1\x27all\x27/" \
  '内部 API は、コンテナの中の curl|コンテナの中の codemode から kurumi Plugin'

mutate contract-session-label "$sandbox" "s/  \x27--label\x27,\n  spec\.sessionLabel,\n//" 'Agent Sandbox は、残っている Session'
mutate contract-entrypoint "$sandbox" "s/  \x27--entrypoint\x27,\n  \x27\/usr\/local\/bin\/kurumi-entry\x27,\n//" \
  'ソケットが無い Agent Sandbox は|Connection の宛先には、コンテナが持たない秘密'
mutate contract-plugin-image-mount "$sandbox" 's/  \x27--mount\x27,\n  `type=image[^\n]*\n//' 'イメージの kurumi Plugin は'
# remove() が明示で docker rm -f するので、--rm は振る舞いとして見えない
mutate contract-rm "$sandbox" "s/  \x27--rm\x27,\n//" 'Agent Sandbox は、残っている Session' may-miss

# 引数の固定を消す前に、各 mount と label が振る舞いで守られていること（外すと落ちること）
mutate contract-home-label "$sandbox" "s/  \x27--label\x27,\n  spec\.label,\n//" 'Agent Sandbox は、残っている Session'
mutate contract-ca-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.caBundlePath\}[^\n]*\n//' 'Connection の宛先には、コンテナが持たない秘密'
mutate contract-codemode-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.codemodeDir\}[^\n]*\n//' 'Plugin の Action は偽の上流に届き'
mutate contract-instructions-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.instructionsDir\}[^\n]*\n//' 'Kurumi Instructions と Host が作った Action の案内には'
mutate contract-work-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.workDir\}[^\n]*\n//' 'capability をすべて落とし'
mutate contract-projects-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.projectsDir\}[^\n]*\n//' '会話記録の置き場の'

# イメージのタグが変わり build し直すので最後に置く
mutate I13-command-before-69 "$entry" \
  "s/  process\.exit\(unreachable\)/  await Bun.spawn(process.argv.slice(2), { stdio: [\x27inherit\x27, \x27inherit\x27, \x27inherit\x27] }).exited\n  process.exit(unreachable)/" \
  'ソケットが無い Agent Sandbox は'

echo
echo '== 結果（変異 / 判定 / 落ちた試験）'
printf '%s' "$results"
[ "$bad" -eq 0 ] || echo "$bad 件が MISSED・当たらず・試験の対象外" >&2
[ "$bad" -eq 0 ]

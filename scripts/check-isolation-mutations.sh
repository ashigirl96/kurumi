#!/bin/sh
# 隔離の不変条件（I1・I10〜I14、Agent 間の隔離、Agent Sandbox の契約）を、わざと入れた不具合で壊し、
# 持ち場の試験（apps/host/src/isolation.test.ts）が落ちることを確かめる。本物の Docker が要る。
# 1 つでも MISSED（落ちなかった）か、置換が当たらなかった変異があれば exit 1。
set -u
cd "$(dirname "$0")/.."

tests=apps/host/src/isolation.test.ts
sandbox=packages/agent/src/sandbox.ts
entry=packages/agent/images/agent-sandbox/kurumi-entry
gateway=packages/credential-gateway/src/gateway.ts
runs=apps/host/src/execution/session-runs.ts
internal_api=apps/host/src/internal-api.ts
docker_sandbox=apps/host/src/agent-sandbox/docker.ts
build_sandbox=apps/host/src/agent-sandbox/build.ts
shell_log=apps/host/src/agent-sandbox/shell-log.ts
net=kurumi-mutation-net

work=$(mktemp -d "${TMPDIR:-/tmp}/kurumi-mutations.XXXXXX")
images() { docker image ls kurumi-agent --format '{{.Repository}}:{{.Tag}}' | sort; }
images > "$work/images-before"
current=

remove_images_built_here() {
  images > "$work/images-after"
  for tag in $(comm -13 "$work/images-before" "$work/images-after"); do docker rmi "$tag" >/dev/null 2>&1; done
}

cleanup() {
  [ -n "$current" ] && git checkout -- "$current"
  docker network rm "$net" >/dev/null 2>&1
  remove_images_built_here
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

mutate() {
  id=$1 file=$2 perl_substitution=$3 test_title_pattern=$4
  echo "== $id ($file)"
  if ! git diff --quiet HEAD -- "$file"; then
    echo "$file が git で clean でない。変異を入れない" >&2
    exit 1
  fi
  current=$file
  perl -0pi -e "$perl_substitution" "$file"
  if git diff --quiet HEAD -- "$file"; then
    echo "$id: 当たらず（置換で $file が変わらなかった）"
    results="$results$id	NOT-APPLIED	-
"
    bad=$((bad + 1))
    current=
    return
  fi
  if bun_test -t "$test_title_pattern"; then outcome=passed; else outcome=failed; fi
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
  else
    verdict=MISSED
    bad=$((bad + 1))
  fi
  echo "$id: $verdict"
  [ -n "$failing" ] && echo "$failing"
  results="$results$id	$verdict	$(echo "$failing" | sed 's/^(fail) //' | paste -sd ';' -)
"
}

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
mutate I11-codemode-ro "$sandbox" 's/(\$\{containerCodemodeDir\}):ro/$1/' 'Kurumi Instructions と Host が作った Action の案内には'
mutate I11-root-codemode-ro "$sandbox" 's#:/\.codemode:ro#:/.codemode#' 'Kurumi Instructions と Host が作った Action の案内には'
mutate contract-root-codemode-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.codemodeDir\}:\/\.codemode:ro`,\n//' 'HOME の外の cwd からも'
mutate I11-claude-code-ro "$sandbox" 's#/etc/claude-code:ro#/etc/claude-code#' 'Kurumi Instructions と Host が作った Action の案内には'
mutate I11-ca-pem-ro "$sandbox" 's/(\$\{containerCaBundle\}):ro/$1/' 'ソケットの置き場と CA の束には'

mutate I12-sessions-mount "$sandbox" 's/`\$\{spec\.projectsDir\}:\/cfg\/projects`/`\${join(spec.projectsDir, \x27..\x27, \x27..\x27)}:\/cfg\/projects`/' \
  '会話記録の置き場の|リンクは、ほかの Session'

mutate I14-client-run-tag "$gateway" "s/(if \(a\.kind === \x27header\x27\) headers\[a\.header\]) = /\$1 ??= /" \
  '内部 API は、コンテナの中の curl'
internal_api_tests='内部 API は、コンテナの中の curl|コンテナの中の codemode から kurumi Plugin'
mutate I14-occurrence-user-origin "$runs" "s/(\x27prompted\x27,\n\s+)\x27occurrence\x27/\$1\x27user\x27/" "$internal_api_tests"
mutate I14-occurrence-operations "$internal_api" "s/(occurrence: \[\x27schedules\.list\x27, \x27schedules\.get\x27)/\$1, \x27schedules.remove\x27/" \
  "$internal_api_tests"
mutate I14-operation-check "$internal_api" 's/if \(!access\.operations\.includes\(operation\)\)/if (false)/' "$internal_api_tests"
mutate I14-unknown-operation "$internal_api" 's/if \(operation === undefined\)/if (operation === undefined) return yield* app\n      if (false)/' \
  '内部 API は、コンテナの中の curl'

two_agents='Agent A の Run の Agent Sandbox から B の Agent Home は見えず'
mutate agent-home-of-all-agents "$build_sandbox" "s/agentHomeDir: agentHomeDir\(home, build\.agentId\),/agentHomeDir: join(home, \x27agents\x27),/" "$two_agents"
mutate agent-gateway-other-grants "$runs" 's/return Effect\.succeed\(grantsOf\(agentId\)\)/return Effect.succeed(grantsOf(db.agents().find((a) => a.id !== agentId)?.id ?? agentId))/' "$two_agents"
mutate agent-name-tag-ignored "$internal_api" 's/Effect\.succeed\(access\.agentId\)/Effect.succeed(undefined)/' "$two_agents"

deleted_agent='消した Agent の Agent Sandbox を、同じ名前で Agent を作り直した後に起動しても|消した Agent の残ったコンテナを後片付けしても'
mutate agent-id-from-name apps/host/src/agents.ts 's/id: crypto\.randomUUID\(\), name, createdAt/id: name, name, createdAt/' "$deleted_agent"
mutate agent-cleanup-home-wide "$docker_sandbox" 's/removeLabeledContainers\(\[dockerLabel\(home\), agentLabel\(agentId\)\]\)/removeLabeledContainers([dockerLabel(home)])/' "$deleted_agent"

mutate contract-session-label "$sandbox" "s/  \.\.\.\(spec\.kind === \x27run\x27 \? \[\x27--label\x27, spec\.sessionLabel\] : \[\]\),\n//" 'Agent Sandbox は、残っている Session'
mutate contract-entrypoint "$sandbox" "s/  \x27--entrypoint\x27,\n  \x27\/usr\/local\/bin\/kurumi-entry\x27,\n//" \
  'ソケットが無い Agent Sandbox は|Connection の宛先には、コンテナが持たない秘密'
mutate contract-plugin-image-mount "$sandbox" 's/  \.\.\.\(spec\.kind === \x27run\x27\n    \? \[\n        \x27--mount\x27,\n[^\n]*\n      \]\n    : \[\]\),\n//' 'イメージの kurumi Plugin は'

mutate contract-home-label "$sandbox" "s/  \x27--label\x27,\n  spec\.label,\n//" 'Agent Sandbox は、残っている Session'
mutate contract-ca-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.caBundlePath\}[^\n]*\n//' 'Connection の宛先には、コンテナが持たない秘密'
mutate contract-codemode-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.codemodeDir\}[^\n]*\n//' 'Plugin の Action は偽の上流に届き'
mutate contract-action-guide-mount "$sandbox" 's/  \.\.\.\(spec\.actionGuide === undefined\n    \? \[\]\n    : \[[^\n]*\]\),\n//' 'Kurumi Instructions と Host が作った Action の案内には'
mutate contract-instructions-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.instructionsDir\}[^\n]*\n//' 'Kurumi Instructions と Host が作った Action の案内には'
mutate contract-agent-home-mount "$sandbox" 's/  \x27-v\x27,\n  `\$\{spec\.agentHomeDir\}[^\n]*\n//' \
  'HOME は Agent Home で|capability をすべて落とし|~/.local/bin に置いた'
mutate contract-session-workspace-mount "$sandbox" 's/: \[\x27-v\x27, `\$\{spec\.sessionWorkspaceDir\}:\$\{containerSessionWorkspace\}`\]/: []/' \
  '~/session に書いたファイルは'
mutate contract-session-workspace-shared "$sandbox" 's/`\$\{spec\.sessionWorkspaceDir\}:/`\${spec.agentHomeDir}\/session:/' \
  '~/session に書いたファイルは'
mutate contract-workspace-cwd "$sandbox" 's/(  \x27-w\x27,\n  )containerWorkspace/$1containerHome/' 'HOME は Agent Home で'
mutate contract-config-links "$sandbox" 's/\$\{containerHome\}\/\.claude\/\$\{name\}/\${containerHome}\/\${name}/' \
  '/cfg の settings.json・skills・agents は'
mutate contract-projects-mount "$sandbox" 's/, \x27-v\x27, `\$\{spec\.projectsDir\}:\/cfg\/projects`//' '会話記録の置き場の'

host_run='Host が始めた Run の Agent Sandbox'
mutate host-denied-hosts "$docker_sandbox" 's/deniedHosts: setup\.deniedHosts,/deniedHosts: new Set(),/' "$host_run"
mutate host-run-denied-hosts "$runs" 's/( +)deniedHosts,\n( +codemodeConfig)/$1deniedHosts: new Set(),\n$2/' "$host_run"
mutate host-user-credentials "$docker_sandbox" 's/new Map\(setup\.credentials\)/new Map()/' "$host_run"
mutate host-agent-home-dir "$build_sandbox" "s/agentHomeDir: agentHomeDir\(home, build\.agentId\),/agentHomeDir: join(home, \x27elsewhere\x27),/" "$host_run"
mutate host-session-workspace-dir "$docker_sandbox" "s/sessionWorkspaceDir: sessionWorkspaceDir\(home, sessionId\),/sessionWorkspaceDir: join(home, \x27elsewhere\x27),/" "$host_run"
mutate host-projects-dir "$docker_sandbox" "s/projectsDir: projects,/projectsDir: join(projects, \x27..\x27),/" "$host_run"

shell_env='Shell の Agent Sandbox は、疑似端末が付き'
mutate shell-no-tty "$sandbox" "s/spec\.kind === \x27shell\x27 \? \x27-it\x27 : \x27-i\x27/\x27-i\x27/" "$shell_env"
mutate shell-plugin-overlay "$sandbox" 's/\.\.\.\(spec\.kind === \x27run\x27(\n    \? \[\n        \x27--mount\x27)/...(true$1/' "$shell_env"
mutate shell-histfile "$sandbox" 's/    \.\.\.\(spec\.kind === \x27shell\x27 \? \{ HISTFILE: shellHistFile \} : \{\}\),\n//' \
  "Shell の bash の履歴は Agent Home に残らず|$shell_env"
mutate shell-session-label "$sandbox" 's#(spec\.kind === \x27run\x27 \? \[\x27--label\x27, spec\.sessionLabel\] : )\[\]#${1}[\x27--label\x27, \x27dev.kurumi.session=\x27 + spec.sessionWorkspaceDir?.split(\x27/\x27).at(-2)]#' \
  'Shell の Scope が閉じる'
mutate shell-internal-api-refusal "$docker_sandbox" 's/\n\s+refusedInternalApi: internalHostName,//' 'Host が作った Shell は、kurumi.internal'
mutate shell-gateway-internal-api "$gateway" "s/    if \(t\.host === refusedInternalApi\) return \{ ok: false, reason: \x27internal-api\x27 \}\n//" 'Host が作った Shell は、kurumi.internal'
mutate revocation-gateway-ignores-signal "$gateway" "s/  o\.revoked\?\.addEventListener\(\x27abort\x27, stop, \{ once: true \}\)\n//" \
  '取り消しの合図が出ると'
mutate shell-log-spread "$shell_log" 's/  kind: event\.kind,/  ...event,\n  kind: event.kind,/' 'Shell の Credential Gateway の記録は'

mutate I13-command-before-69 "$entry" \
  "s/  process\.exit\(unreachable\)/  await Bun.spawn(process.argv.slice(2), { stdio: [\x27inherit\x27, \x27inherit\x27, \x27inherit\x27] }).exited\n  process.exit(unreachable)/" \
  'ソケットが無い Agent Sandbox は'

echo
echo '== 結果（変異 / 判定 / 落ちた試験）'
printf '%s' "$results"
[ "$bad" -eq 0 ] || echo "$bad 件が MISSED・当たらず・試験の対象外" >&2
[ "$bad" -eq 0 ]

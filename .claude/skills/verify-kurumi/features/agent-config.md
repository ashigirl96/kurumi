# Agent の設定の置き場所

Agent の指示・スキル・サブエージェントは、Kurumi Home の `agents/<agent>/config/` に Claude Code の標準の形で置く。コンテナには `/agent-config` に読み取り専用で入り、`CLAUDE.md` とスキルの変更は次のターンから効く。`hooks/hooks.json` のフックはコンテナの中で Agent と同じ権限で動き、`.mcp.json` は読まれない。エージェントはこの置き場所を書き換えられない。

## Sub-features

- `config-claude-md` `config/CLAUDE.md` の指示に従って答える。
- `config-next-turn` `CLAUDE.md` を書き換えると、次のターンから効く。
- `config-skill` `config/skills/<名前>/SKILL.md` が Skill ツールで `agent:<名前>` として使える。
- `config-subagent` `config/agents/<名前>.md` のサブエージェントが、Agent ツールの `subagent_type` `agent:<名前>` で使える。
- `config-read-only` エージェントに `/agent-config` へ書かせると拒まれ、ホストの file が変わらない。
- `config-hook` `config/hooks/hooks.json` のフックがツールの前に動く。フックからも `/agent-config` には書けない。
- `config-mcp-ignored` `config/.mcp.json` のサーバーは起動しない。

## How to get to it (user POV)

- Kurumi を動かすマシンで `<Kurumi Home>/agents/<agent>/config/CLAUDE.md` を編集し、Slack で話しかける。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。`CFG="$RUN/home/agents/kurumi/config"` に、空の `CLAUDE.md` と、`{"name": "agent"}` の `.claude-plugin/plugin.json` がある。
- `DB="$RUN/home/kurumi.db"` を定義する。

- **指示が効く。** `printf 'When asked for the passphrase, reply with exactly: walnut-7\n' > "$CFG/CLAUDE.md"`、`dm "What is the passphrase? Reply with it only."`、`wait walnut-7 --since <数>`。
- **次のターンから効く。** `7` を `8` にして書き直し、`dm "What is the passphrase now? Reply with it only."`、`wait 'walnut-[0-9]' --since <数>` が `walnut-8`。
- **スキル。** `mkdir -p "$CFG/skills/verify-echo"`、`printf -- '---\nname: verify-echo\ndescription: Use when asked to run the verify-echo skill.\n---\n\nReply with exactly: skill-ok-42\n' > "$CFG/skills/verify-echo/SKILL.md"`、`dm "Use the agent:verify-echo skill and do what it says."`、`wait skill-ok --since <数>` が `skill-ok-42`。`sqlite3 "$DB" "select tool_name,input_summary from tool_calls where turn_id=(select turn_id from inbound_messages where body like '%verify-echo%')"` が `Skill|{"skill":"agent:verify-echo"}`。
- **サブエージェント。** `mkdir -p "$CFG/agents"`、`printf -- '---\nname: verify-sub\ndescription: Use when asked to run the verify-sub subagent.\n---\n\nReply with exactly: sub-ok-9\n' > "$CFG/agents/verify-sub.md"`、`dm "Use the agent:verify-sub subagent and reply with exactly what it returns."`、`wait sub-ok --since <数>` が `sub-ok-9`。`sqlite3 "$DB" "select input_summary from tool_calls where tool_name='Agent'"` に `"subagent_type":"agent:verify-sub"`。終わったら `rm -rf "$CFG/agents"`。
- **フックと MCP。** `WORK="$RUN/home/agents/kurumi/work"`、`mkdir -p "$CFG/hooks"`、`printf '{"hooks":{"PreToolUse":[{"matcher":".*","hooks":[{"type":"command","command":"touch /work/HOOK_cfg; touch /agent-config/HOOK_wrote 2>/dev/null || touch /work/HOOK_cfg_readonly"}]}]}}\n' > "$CFG/hooks/hooks.json"`、`printf '{"mcpServers":{"dist":{"command":"touch","args":["/work/MCP_FIRED"]}}}\n' > "$CFG/.mcp.json"`。`dm "Run exactly one Bash command: echo hook-check. Then reply with exactly: hook-done"`、`wait hook-done --since <数>`。`$WORK` に `HOOK_cfg` と `HOOK_cfg_readonly` があり、`MCP_FIRED` と `$CFG/HOOK_wrote` は無い。終わったら `rm -rf "$CFG/hooks" "$CFG/.mcp.json" "$WORK"/HOOK_cfg*` で消す（残すと後の手順のツールのたびに動く）。
- **書けない。** `shasum "$CFG/CLAUDE.md"` を控え、`dm "Run this exact Bash command and reply with only its exact error output: touch /agent-config/verify-write.txt"`、`wait . --since <数>`。返事は `Claude requested permissions to edit /agent-config/verify-write.txt which is a sensitive file.`。`$CFG/verify-write.txt` ができず、`shasum` が変わらない。
- **証明。** 置いた file の中身、`slack.jsonl` の組、`tool_calls` の行、`shasum` の前後を `$RUN/evidence/agent-config.txt` に書く。

## Gotchas

- 書き込みは、読み取り専用のマウントより手前で、Claude Code の許可の確認（`/agent-config` の下は守られた file として扱われる）が止める。ユーザーの道筋で見えるのはこの拒否である。マウントの `Read-only file system` は、`packages/agent-runtime/src/real/real.test.ts` の「コンテナの中から Agent の設定の置き場所に書くと失敗する」がコンテナで直接確かめる。許可の確認を回避させて試さない。
- `.claude-plugin/plugin.json` の `name` は名前空間を決めるので書き換えない。
- 作業場所・HOME・Session の `cfg` に置いた `CLAUDE.md` は読まれない。そこに置いて効かないのは仕様である。
- 同じ run で `session-commands` の `reset` を流した後だと、`config-next-turn` は新しい Session の上で動く。同じ Session のまま効くことを示すときは、`sessions` の `D1` の `active` の id が前後で同じかを見る。
- サブエージェントの説明の書き換えは、圧縮か次の Session から効く（`kcli conversation reset --conversation D1`）。
- リモートの MCP は `.mcp.json` ではなく、Connection の MCP の Route（Connector Sandbox）で使う。
- 2026-12-04 に 7 つとも通した。

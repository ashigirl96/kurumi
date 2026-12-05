# Kurumi の機能の地図

Kurumi の利用者から見える振る舞いを確かめるための、保守する手順の置き場所である。動かす前にこの索引を読み、確かめる機能の file を手順として使う。

## 機能

| id | file | 入口 | 最後に通した日 |
| --- | --- | --- | --- |
| `dm-turn` | [dm-turn.md](dm-turn.md) | Slack の DM と作業中の表示 | 2026-12-04 |
| `channel-access` | [channel-access.md](channel-access.md) | チャンネルのメンションとスレッド、`access set`、`style set` | 2026-12-04 |
| `session-commands` | [session-commands.md](session-commands.md) | `kcli conversation reset`、`kcli conversation stop`、`kcli agent stop`、作業中の表示の止めるボタン | 2026-12-04 |
| `cli-setup` | [cli-setup.md](cli-setup.md) | `connection`・`migrate`・`set`・`agent` の CLI | 2026-12-04 |
| `agent-config` | [agent-config.md](agent-config.md) | Agent の設定の置き場所 `config/` | 2026-12-04 |
| `memory` | [memory.md](memory.md) | 夜の整理、`kcli memory backups`・`restore` | 2026-12-04 |
| `egress-rules` | [egress-rules.md](egress-rules.md) | `kcli egress`・`rule`・`connection stop`・`resume` と、DM で頼む通信 | 2026-12-04 |
| `connector-actions` | [connector-actions.md](connector-actions.md) | `connector add`、DM で頼む Action、DM の Approval Request のボタンとモーダル、`--file`・`--out` | 2026-12-04 |
| `github-work` | [github-work.md](github-work.md) | DM で頼む clone・push・PR（`up.sh --github real`） | 2026-12-04 |
| `schedule` | [schedule.md](schedule.md) | `kcli schedule`、予定のカードのボタン、会話で頼む予定と Wake Check、利用者の DM の予定の知らせ | 2026-12-04 |
| `attachments` | [attachments.md](attachments.md) | Slack の発言に付けたファイル、`attach_file`・`send_message` の `files` | 2026-12-04 |

どの機能も、Sub-features をすべて通した。通したら日付を書き換え、違っていた手順は直す。

1 つの run で続けて流すときは、`cli-setup` → `dm-turn` → `session-commands` → `channel-access` → `agent-config` → `memory` → `egress-rules` → `connector-actions` → `github-work` → `attachments` → `schedule` の順にする。`egress-rules` の Rule の手順と `github-work` は `up.sh --github real` の run が要る。`schedule` の承認の手順は `connector-actions` の Connection を使い、Wake Check の手順は同梱の Connector（`connectors/echo/`）で Connection を足す。`* * * * *` の予定は止めるまで毎分ターンを起こすので、`schedule` は最後に流す。前の手順が残す Session と利用許可は、後の手順の Preconditions と Gotchas に書いてある。

## 共通の前提

- `sh .claude/skills/verify-kurumi/scripts/up.sh` で起こした run の上で動かす。`RUN` にその run-dir を入れる。
- `sh .claude/skills/verify-kurumi/scripts/doctor.sh "$RUN"` がすべて `ok` である。
- `S=.claude/skills/verify-kurumi/scripts/slack.ts`、CLI は `kcli`（SKILL.md の「起動」にある関数）で流す。`kcli` はシェルの関数なので、新しいシェルでは `RUN` と一緒に定義し直す。
- この run が起こした Host でないものを操作しない。本番の LaunchAgent（`dev.kurumi.host.<本番の Kurumi Home の識別子>`）には触れない。

## 動かし方の決まり

- 各手順は `up.sh` 直後の状態から始める。前の手順の Session や利用許可が残ると結果が変わる手順は、Preconditions に書いてある。
- 返事は `posts | wc -l` で数を控えてから `wait --since` で待つ。
- 設定を変える手順は、終わったら元に戻すか、run ごと `down.sh` で捨てる。

## 証明と、通せなかったときの報告

- 証拠は `$RUN/evidence/` に置く（SKILL.md の「証拠」）。機能の id と入口を、取った証拠の file 名か中身に残す。
- Slack の証明は、`slack.jsonl` の `sent`・`press`・`submit` と、それに続く `post`・`ephemeral`・`ack`・`view`・`update` の組と、DB の行である。
- CLI の証明は、コマンド、標準出力、標準エラー、終了コードである。
- 前提が満たせず通せなかった入口は、試したコマンドと満たせなかった前提を書いて報告する。別の入口で通したものを、その入口の証明として報告しない。

## 機能の file の形

H1 の題と、利用者から見た振る舞いの 1 段落で始め、次の 4 つの H2 をこの順に置く。

1. `Sub-features`: 短い id と 1 行の説明。
2. `How to get to it (user POV)`: 利用者の入口をすべて。
3. `Driving it with verify-kurumi`: `Preconditions:` で始め、利用者の操作・正確なコマンド・見える結果を組にした箇条書き。
4. `Gotchas`: 確認を無駄にするか、誤らせる罠。

## 地図にまだ無いもの

次の利用者の面は、偽の Slack の run だけでは通せないか、まだ手順を通していない。手順を通したら機能の file にする。

- **OAuth の Connection**（`oauth-client`、`connection connect|reconnect`）。同意にブラウザと OAuth の提供元が要る。
- **リモートの MCP**（`connection route add --mcp`）。ゲートウェイは loopback と LAN を断るので、手元の偽の MCP サーバーには Agent から届かない。
- **`connection discard-credentials`・設定トークンの無い `slack create-app`**。鍵を退避して Host を起こし直す手順、manifest を開くブラウザがそれぞれ要る。設定トークンのある `slack create-app` と `agent create`・`agent remove` は、偽の Slack の `apps`（`slack.ts <run> apps`）で通る。

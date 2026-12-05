# 本物での確認

本物の Docker と Claude Code CLI（モデルは haiku）で、偽の CLI では分からない振る舞いを確かめる。
目的は 2 つある。偽の CLI（`../testing/fake-cli.ts`）が本物からずれていないことと、SDK の型定義に載っていない依存がまだ動くことを、SDK と CLI の版を上げるたびに流し直して確かめる。

ふだんの `bun run check` では流れない。`KURUMI_REAL_CHECKS=1` のときだけ流れ、それ以外は skip される。

ホストは Docker Desktop for Mac だけを対象にする。確認は arm64 だけで行った。隔離の確認は `isolation-check.md`。

## 流し方

必要なもの: Docker、定額プランのトークン、検証用リポジトリに書ける PAT、ネットワーク。

```sh
bun run kurumi image prepare
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> \
GITHUB_REAL_PAT=<検証用リポジトリに書ける PAT> \
  KURUMI_REAL_CHECKS=1 bun test packages/agent-runtime/src/real/real.test.ts
```

全部で 3 分半ほどかかる。テストは自分でゲートウェイと中継を起こして片付けるので、手で起こす必要はない。

- 本物の資格情報は、テストのプロセスだけが環境変数から読む。`startRealStack`（`stack.ts`）が Credential Gateway に渡した後で環境から消す。コンテナには、ターンごとの偽の token（プロキシの利用者情報）と、決まったダミーの値だけが渡る。表示も記録もしない。
- 経路は本番と同じ形である。ゲートウェイはテストのプロセスの中で動き、`127.0.0.1` の空いている port で待つ。中継のコンテナ（`kurumi-real-relay`）が各ターンの `--internal` ネットワークに繋がり、`host.docker.internal` のゲートウェイに流す。CA は一時ディレクトリに作る。
- ゲートウェイが判断した要求は、結果が決まるたびに標準エラー出力へ `[gateway] {...}` と出る（本番の `gateway_requests` の行と同じ項目）。同じものを `stack.ports.seen` からも読める。Turn に結び付かない出来事（407・400・取り消し）も同じ形で出る。
- GitHub への書き込みは、検証用の非公開リポジトリ `ashigirl96/kurumi-sandbox` だけに限る。使い捨ての branch は `kurumi-check/<uuid>` で、テストの最後に PR を閉じて branch を消す。
- エージェントのコンテナのラベルは `kurumi.agent=real-checks`。ホストのラベル（置き場所ごとの `kurumi.agent=<印>`）と分けてあるので、`Runtime` の起動時の掃除が、手元の別のコンテナを巻き込まない。各テストの後と全部の後に、このラベルのコンテナと中継、ネットワーク、一時ディレクトリを消す。
- 途中で落とした後に残ったものは `docker rm -f $(docker ps -aq --filter label=kurumi.agent=real-checks) $(docker ps -aq --filter label=kurumi.agent=real-checks-kill) kurumi-real-relay kurumi-real-kill-relay; docker network rm $(docker network ls -q --filter label=kurumi.agent=real-checks) $(docker network ls -q --filter label=kurumi.agent=real-checks-kill)` で消せる。残った PR と branch は、検証用リポジトリで `kurumi-check/` の branch を探して消す。
- ホストを強制終了するテストの後、`write /dev/stdout: broken pipe` という docker の行が出ることがある。ホストと一緒に死んだ docker の client が、読み手のいない pipe に書いた跡で、失敗ではない。

## 手元で使ってみる

ターミナルを 1 つのチャンネルに見立てて、本物の Docker と Claude Code CLI で `Runtime` に話しかける開発用の script。チャンネルの実装でも Credential Gateway でもない。

```sh
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> \
GITHUB_REAL_PAT=<検証用リポジトリに書ける PAT> \
  bun packages/agent-runtime/src/real/try.ts [--model haiku]
```

- `GITHUB_REAL_PAT` は GitHub を使わないなら要らない。
- イメージがなければ、上の `docker build` を示して終わる。ゲートウェイと中継（`kurumi-try-relay`）は起動時に作り、終了時（Ctrl-C か入力の終わり）に片付ける。入力の終わりのときは、動いているターンが終わり、送信が届くのを待ってから閉じる。
- 1 行が 1 つの受信になる。停止とやり直しは受信ではなく、管理の CLI が書く要求の行を `Runtime` が読んで行う（ハーネスの `stopConversation` と `resetConversation`）。
- 状態は `KURUMI_TRY_DIR`（既定は `~/.kurumi/try`）の `try.db` と `data/` に残り、起こし直しても会話が続く。最初からやり直すには、このディレクトリを消す。
- コンテナのラベルは `kurumi.agent=try`。
- ゲートウェイは試用のプロセスの中で動く。プロセスが落ちると、エージェントの通信はすべて止まる。

## 確かめていること

| テスト | 確かめること | 偽の CLI との対応・型定義に載っていない依存 |
|---|---|---|
| 遅れて押し込んだ `next` | ツール結果の後に押し込んだ受信が、別の `result` で答えられる。1 つのターン、2 つの `final`、受信は両方 `answered` | `priority: 'next'` と `command_lifecycle` の順序 |
| ホストを関所の中で強制終了する | 別のプロセスでゲートウェイ、中継、`Runtime` を起こし、関所（`policy`）の中で SIGKILL する（`kill-host.ts`）。ツールが動かない。コンテナも止まる（ユーザーストーリー 32）。残ったターンのネットワークは、次の起動の掃除（`sweep`）で消える。コンテナが止まるまでの約 3 分を、ほかの試験と同時に待つ（ラベルは `kurumi.agent=real-checks-kill`） | `onFailure: 'block'` のフック |
| `result` の直後にコンテナを捨てても `resume` できる | ターンの後にコンテナが残らず、次のターンが前の内容を覚えている。`claude_session_id` が変わらない | `resume` と会話記録の照合 |
| `cancelQueued` | 停止で、待っていた押し込みが `cancelled` になり、実行されない（`started` は 1 つ、`result` は 1 つ） | `interrupt({ cancelQueued: true })`（型定義に無い） |
| `_meta` | 送るツールの `progress` の冪等キーが、CLI の `tool_use` の id と `tool_calls` の行に一致する | `extra._meta["claudecode/toolUseId"]`（型定義に無い） |
| 見送り | Agent の設定の `CLAUDE.md` に従い、DM の締めの言葉に `skip_reply` が呼ばれる。送信は最初の答えの `final` 1 つだけで、受信は `answered` と `skipped` になる。モデルの判断に頼るので、流すたびに通るとは限らない | `skip_reply` の `alwaysLoad`（道具の `_meta`）、`result` の `user_message_uuids` |
| 硬化フラグ | 動いているコンテナを `docker inspect` で見て、フラグが付いている。そのうえで 1 つのターンが完走する | `dockerRunArgs` のフラグ一式 |
| 仕込まれた設定 | 作業場所と `CLAUDE_CONFIG_DIR` に置いたフックと MCP の設定が動かない。同じファイルは `settingSources` を開けると動く（対照） | `settingSources: []`、`strictMcpConfig` |
| 配布物の Skill | `config/skills/` に参照ファイルごと置いた Skill が、次のターンから `Skill` ツールで読まれ、参照ファイルの中身で答えられる。`KURUMI_PUBLIC_SKILL_DIR` に公開されている Skill のディレクトリを渡すと、それも置いて読まれることを確かめる | `agent@inline` の plugin の `skills/` |
| 配布物のフックと MCP の設定 | `hooks/hooks.json` のフックが動く（Agent の権限の中で、`/agent-config` には書けない）。フックが `allow` と答えても、Tool Gate の `deny` は覆らない。`.mcp.json` のサーバーは起動せず、`mcp_servers` は `kurumi` だけ | plugin の `hooks/hooks.json` の読み込み、`strictMcpConfig` |
| Agent の設定の置き場所 | 読み取り専用の置き場所の `CLAUDE.md`（合言葉を答える）、スキル、サブエージェント（`init` の `skills`・`agents` に `agent:<名前>`）が読まれる。`CLAUDE.md` の書き換えとスキルの追加が、同じ Session の次のターンから効く | `additionalDirectories` と `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD`、`plugins`（local） |
| 設定の置き場所に書く | コンテナの中から `/agent-config` に書くと `Read-only file system` で失敗し、ホストのファイルが変わらない | `:ro` のマウント |
| 書ける場所の設定 | 作業場所、HOME、`cfg` に置いた `CLAUDE.md`、スキル、サブエージェントが読まれない（合言葉も名前も出ない） | `settingSources: []` |
| Auto Memory | 記憶の節を尋ねても無いと答え、`cfg/projects/*/memory` ができない。環境変数を外した対照では、記憶のディレクトリを答える | `CLAUDE_CODE_DISABLE_AUTO_MEMORY` |
| 記憶の目次（始まりと resume） | 新しい Session の最初のターンで、記憶の目次の合言葉を答える。目次を書き換えた後の resume のターンでは、古い合言葉を答え、`SessionStart` のフックの出力は `startup` の 1 つだけ | イメージに焼いたプラグインの `SessionStart` の `matcher`（`startup\|compact`） |
| 記憶の目次（圧縮） | 目次を書き換えてから同じ Session を `/compact` で圧縮すると、`SessionStart:compact` の出力に新しい目次が入り、次のターンで新しい合言葉を答える。Kurumi は利用者の `/compact` をコマンドにしないので、圧縮は SDK から直接行う。自動の圧縮は試していない | 圧縮の後の `SessionStart` |
| 圧縮の前の指示（手動と自動） | 決定事項と未決の事項を含む会話を、手動（`/compact`）と自動（コンテナの環境に直接渡した `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=1`、3 つ目のターンの前）で圧縮すると、会話記録の要約に `決定事項` と `未決の事項` の見出しと、会話の内容が入る。`PreCompact` のフック自体は stream に出ない | イメージに焼いたプラグインの `PreCompact`（標準出力が要約の指示になる） |
| 記憶の目次が無い、大きすぎる | 目次が無くても、8000 バイトを超えても、ターンが完了する。大きいときは上限の手前の行までを出し、切ったことを書く。文字の途中で切らない | フックのスクリプト |
| 止めてから `resume` | 停止の後の次のターンが、組み直しにならずに完了する | 照合（`transcriptHolds`） |
| 途中のディレクトリのリンク | 本物の CLI が書いた会話記録の `projects` の下のディレクトリを、同じ中身を置いた場所への相対のリンクにすると（コンテナの中でも解けるので、たどれば resume が通る）、次のターンが、History から文脈を組み直した新しい CLI の会話で完了し、知らせが 1 回出る | 照合がリンクをたどらないこと |
| `/` で始まる文 | `/help` が CLI のコマンドとして実行されず、エージェントへの文として答えられる。`client_composed` を付けない対照では、コマンドとして実行されてモデルが呼ばれない | user のメッセージの `client_composed: true` |
| 1 往復 | Claude Code と 1 往復でき、`api.anthropic.com` の呼び出しがゲートウェイで差し込まれて 200 になる | プロキシ越しの `CLAUDE_CODE_OAUTH_TOKEN`（ダミー）と CA の束 |
| Web 検索と取得 | `WebSearch` と `WebFetch` が動く | プロキシ越しのモデルの外への通信 |
| パッケージのインストール | `npm install -g`、`pip install`、`bun add -g` が HOME に入り、`/tmp` で作った実行ファイルが動く（`--tmpfs /tmp:exec`） | 読み取り専用のルートと HOME の prefix |
| 応答に本物の資格情報が無い | 差し込む先の 3 つの API（`api.anthropic.com`、`api.github.com`、`github.com`）の応答のヘッダーと本文、コンテナの環境に、本物の資格情報（と PAT の Basic 形）が含まれない。GitHub の 2 つは 200 | ゲートウェイは応答を掃除しない |
| clone、push、PR | 非公開の検証用リポジトリを clone し、`kurumi-check/<uuid>` に push し、`gh pr create` で PR を作れる。コミットの名前とメールアドレスは設定の値 | 資格情報の差し込み、`GH_TOKEN` のダミー、PAT の権限 |
| ワークフローの push | `.github/workflows/` のファイルを含む push が拒まれ、branch ができない | PAT に Workflows の権限が無いこと |

`CLAUDE_CODE_MAX_RETRIES`（型定義に載っていない 3 つ目の依存）は、仕様の 8 つの筋書きに入っていないので、ここでは確かめていない。

## 分かっていること

- `client_composed: true` を付けない user のメッセージでは、`/help` のような `/` で始まる文が CLI のコマンドとして実行される。`system` の `local_command_outcome` が `unavailable_headless` で、`num_turns` は 0、モデルは呼ばれない（SDK 0.3.332、CLI 2.1.332、Mac）。`Runtime` はすべての user のメッセージに `client_composed: true` を付ける。`client_composed` は型定義にあるが、この振る舞いは型定義に書かれていないので、版を上げたら流し直す。
- 道具の説明だけでは、DM の締めの言葉への見送りは安定しない。`claude-sonnet-5-5` で、依頼に答えた後の「ありがとう」に `skip_reply` が呼ばれたのは 22 回中 2 回、haiku では 1 回中 0 回だった（残りは「どういたしまして」と答えた）。同じ文言を Agent の設定の `CLAUDE.md` に書くと、haiku で 6 回中 6 回呼ばれた。上の「見送り」のテストは後者である。

## SDK と CLI の版を上げるとき

1. root の `package.json` の catalog と `images/agent-sandbox/Dockerfile` の版を変え、`bun run check` を流す。`scripts/check-image-sdk.sh` が、2 つの版のずれを指す。
2. イメージを作り直す（`bun run kurumi image prepare --rebuild`）。
3. 上の「流し方」で本物の確認を流す。落ちたテストが、ずれた依存を指している。
4. 偽の CLI がずれていないかを見る。`testing/recordings/record.ts` で記録を取り直し（`testing/recordings/README.md`）、`git diff` で形の変化を見て、`testing/fake-cli.ts` とそのテストを合わせる。
5. 隔離の確認も流し直す（`isolation-check.md`）。

## ファイル

| file | 役割 |
|---|---|
| `real.test.ts` | 上の筋書き。`describe.skipIf` で環境変数がないと skip |
| `support.ts` | 本物の Docker 用の `Runtime` の道具、CLI の出力を控える Sandbox の包み（`tappedSandbox`）、本番と同じ引数でコマンドを流す `runInContainer`、待つ関数 |
| `kill-host.ts` | ホストを強制終了する筋書きで、別のプロセスとして起こすホスト |
| `stack.ts` | Credential Gateway、中継、私設 CA を起こして片付ける（`startRealStack`）。確認と試用の script が使う |
| `try.ts` | 手元で使ってみる script（上の「手元で使ってみる」） |
| `approval-hold.ts` | 承認待ちの Bash が、本物の Claude Code の中で切れずに待てるかと、承認の保留の長さを測る script（コンテナのラベルは `kurumi.agent=approval-hold`）。`--hold <秒>` の後に許可を出す。省くと時間切れ（既定 15 分、`--timeout <秒>`）まで待ち、Agent に「答えが無かった」が返る |
| `isolation-check.ts` | 隔離の確認の script（`isolation-check.md`） |
| `connector-hold.test.ts` | 本物の Connector Sandbox が、Host の持つ要求の答えを 70 秒待っても打ち切らない（承認待ちの代わり）。Docker と Connector のイメージだけを使い、`KURUMI_REAL_CHECKS=1 bun test packages/agent-runtime/src/real/connector-hold.test.ts` で流す |
| `connector-files.test.ts` | 本物の Connector Sandbox で、外から足した Connector の action が、渡したファイルを path で読み、`ctx.outputDir` に書いたファイルが呼び出しの結果に付く。Docker と Connector のイメージだけを使い、`KURUMI_REAL_CHECKS=1 bun test packages/agent-runtime/src/real/connector-files.test.ts` で流す |
| `connector-script.test.ts` | 本物の Connector Sandbox で、Wake Check の本文が Code Mode の本文として流れる。`input` を読み、Action を関数として呼び、返した値がそのまま返る。`return` の無い本文は値が null、投げた本文は done の失敗、Action を並べて呼ぶ本文は Connector Sandbox ごと捨てられる。Docker と Connector のイメージだけを使い、`KURUMI_REAL_CHECKS=1 bun test packages/agent-runtime/src/real/connector-script.test.ts` で流す |

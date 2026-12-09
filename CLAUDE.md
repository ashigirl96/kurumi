## Agent skills

### Issue tracker

issue は GitHub Issues（`ashigirl96/kurumi`）で管理し、`gh` で操作する。詳しくは `docs/agents/issue-tracker.md` を見る。

### Triage labels

triage の 5 つの役割に、既定のラベル名（`needs-triage`・`needs-info`・`ready-for-agent`・`ready-for-human`・`wontfix`）をそのまま使う。詳しくは `docs/agents/triage-labels.md` を見る。

### Domain docs

単一コンテキスト構成で、ルートに `GLOSSARY.md` を 1 つ置き、ADR は置かない。grilling の時点の意図は issue に、実装でほかの選び方があったときは、選んだもの・選ばなかったもの・理由・証拠をその commit の本文に書く。詳しくは `docs/agents/domain.md` を見る。

`to-spec` で仕様を公開する前に、作業中の `GLOSSARY.md` の変更を、最新の main の上の、その file だけの commit にして main に直接 push する。仕様と issue が使う用語を、実装の PR より先に main の正本に置くため。

## CI

CI は `static`（`bun run check:static`）と `test`（`bun run test`）と `docker`（本物の Docker での `apps/host/src/isolation.test.ts`）を Linux で流し、必須のチェック `ts` が 3 つの結果をまとめる。`test` では隔離の試験は環境変数が無く skip される。本物の Claude Code が要る試験（`apps/cli/src/real.test.ts` など）は CI では流れない。

## 振る舞いの変更と手動確認

利用者や Agent から観測できる振る舞いが変わる場合は、自動で Shipping に進まない。

- 新機能の追加、既存機能の変更、バグ修正、CLI・Web・API の振る舞いの変更を対象とする。
- 実装、自動テスト、PR 作成までは自律的に進める。
- PR 作成後、`dev` skill で開発環境を起こし、動作確認方法、確認すべき変更点、期待する結果を利用者に提示し、作業を止める。
- 利用者による手動確認と明示的な承認を得てから、Shipping に進む。
- 振る舞いを変えないリファクタリング、内部構造の改善、テストやドキュメントの整備は、手動確認を必要とせず Shipping まで進めてよい。

振る舞いが変わるか判断できない場合は、変更があるものとして扱う。自動テストの成功を、利用者による手動確認の代わりにしてはならない。

## 繰り返した間違いと、それを止める仕組み

この repo で 2 回以上起きた間違いと、それを止めているものの表。間違いを直したら、ここに行を足す。止める仕組みが「判断」の行は、何も落ちないので、PR を出す前に自分で確かめる。

| 規則 | 止めるもの |
| --- | --- |
| `packages/agent/images/agent-sandbox/Dockerfile` の SDK の版は root の `package.json` の catalog に揃える。イメージのタグはコンテキストの全ファイルの hash から自動で決まり、手で書かない | `scripts/check-image-sdk.sh`（`bun run check`）。`agentImageTag()` がタグをコンテキストから作る |
| PR を開く前と、CI だけが落ちたときに `bun run check:linux` を流す。macOS の `bun run check` では、Linux でだけ出る失敗が見えない | 判断。`scripts/check-linux.sh` が CI と同じ版の Bun のコンテナで `bun run check` を流す |
| PR に commit を足したら、本文の Evidence、残した危険、積み方の説明を読み直す | 判断 |
| root の `README.md` には一言の紹介と構成の図（mermaid）だけを、英語で置く。使い方・手順・設定の説明は `apps/host/README.md` に書く | 判断 |
| PR を出す前に、macOS の手元で `sh scripts/check-test.sh` を流す。隔離の試験（`apps/host/src/isolation.test.ts`）は Linux の CI の `docker` が流すので、手元では Docker Desktop に固有の確認（VirtioFS 越しの Unix ソケットの権限など、Linux では起きないもの）のために、サンドボックス・Credential Gateway・Host を変えたときに `KURUMI_DOCKER_CHECKS=1` で流す。macOS では Agent Sandbox から Credential Gateway への接続がまれに切れる（#421）。状態 `0`、curl の終了コード 56 か 52、Codemode の `remote outcome may be unknown` で落ちたときは手で流し直してよいが、試験にも製品にも自動の再試行は足さない。流し直して通ったことだけで不具合が無いとせず、落ちた値がこのどれかであることを確かめる。隔離の保証に当たる変更（`packages/agent/src/sandbox.ts` の引数、`kurumi-entry`、Gateway の名札の上書きなど）は `sh scripts/check-isolation-mutations.sh` で、わざと入れた不具合に試験が落ちることも確かめる。エージェントの実行を変えたら `CLAUDE_REAL_TOKEN` を付けて `apps/cli/src/real.test.ts` も流す（CI は流さない） | 隔離の試験は CI の `docker`。変異の確認、本物の Claude Code、macOS での流し直しは判断 |
| 試験の時間切れは、root の `package.json` の `test` の `--timeout=30000` に任せる。ただし、ファイルを直に `bun test` で流すとこのフラグが渡らず 5 秒のままなので、本物の Host を起こす試験で単独でも 5 秒を越えるものには、試験ごとに `30_000` を付ける | `package.json` の `test`（CI が流し、`scripts/check-test.sh` も通す）の `--timeout=30000`。ファイルを直に流すときの `30_000` は判断 |

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `node_modules/effect/AGENTS.md` **completely**, and follow the links in the file when required.
If you need to learn more about particular Effect apis and concepts that the guide doesn't cover, search through the source code in `node_modules/effect/src`.

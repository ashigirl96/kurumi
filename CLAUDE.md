## Agent skills

### Issue tracker

issue は GitHub Issues（`ashigirl96/kurumi`）で管理し、`gh` で操作する。詳しくは `docs/agents/issue-tracker.md` を見る。

### Triage labels

triage の 5 つの役割に、既定のラベル名（`needs-triage`・`needs-info`・`ready-for-agent`・`ready-for-human`・`wontfix`）をそのまま使う。詳しくは `docs/agents/triage-labels.md` を見る。

### Domain docs

単一コンテキスト構成で、ルートに `GLOSSARY.md` を 1 つ置き、ADR は置かない。grilling の時点の意図は issue に、実装でほかの選び方があったときは、選んだもの・選ばなかったもの・理由・証拠をその commit の本文に書く。詳しくは `docs/agents/domain.md` を見る。

`to-spec` で仕様を公開する前に、作業中の `GLOSSARY.md` の変更を、最新の main の上の、その file だけの commit にして main に直接 push する。仕様と issue が使う用語を、実装の PR より先に main の正本に置くため。

## CI

CI の `test` のジョブは、root の `test-timings.json`（ファイルごとの試験の時間）で試験のファイルを 4 つに分ける。試験のファイルを足す・分ける・大きく変えたら、`scripts/check-linux.sh` と同じ Linux のコンテナで `bun test --timings=test-timings.json --update-timings ./apps ./packages` を流し、できた表を写して commit する。macOS で作ると、Linux では skip される試験の時間が入って分け方が偏る。表が古くても全部の試験は流れるが、4 つの時間が偏って必須の `ts` が遅くなる。

## 繰り返した間違いと、それを止める仕組み

この repo で 2 回以上起きた間違いと、それを止めているものの表。間違いを直したら、ここに行を足す。止める仕組みが「判断」の行は、何も落ちないので、PR を出す前に自分で確かめる。

| 規則 | 止めるもの |
| --- | --- |
| `packages/agent-runtime/images/agent-sandbox/Dockerfile` の SDK の版は root の `package.json` の catalog に揃える。イメージのタグはコンテキストの全ファイルの hash から自動で決まり、手で書かない | `scripts/check-image-sdk.sh`（`bun run check`）。`agentImageTag()` がタグをコンテキストから作る |
| Codemode は Connector Sandbox のイメージ（`packages/agent-runtime/images/connector-sandbox/`）の中だけに入れ、版は `package.json` の 1 か所で exact に固定する。Host の依存（`apps/*`・`packages/*` の `package.json` と root の `bun.lock`）と Agent のイメージには入れない | `scripts/check-image-sdk.sh`（`bun run check`）が、exact の版・Host の側に無いこと・Agent の Dockerfile に無いことを確かめる。イメージのタグは `connectorImageTag()`（`agentImageTag()` と同じ `imageTag`）がコンテキストの全ファイルから作り、手で書かない |
| コンテナの名札・中継の名前・LaunchAgent の label は、Kurumi Home の識別子で分ける | `DockerConfig.label` が必須の型。既定の名札は無い。`apps/host/src/docker-names.ts` の `dockerNames` と `apps/cli/src/launch-agent.ts` の `hostLabel` が Kurumi Home の識別子から作り、`docker-names.test.ts` が Kurumi Home ごとに名前が分かれることを確かめる |
| 二重起動の防止は、置き場所の `host.lock` を `O_EXLOCK` で開いて、ホストのプロセスが生きている間 fd を閉じずに持つ。DB の排他には頼らない | `packages/home/src/lock.ts` の `tryLock` が macOS 以外では throw する。`lock.test.ts` が子プロセスで、二重起動・`kill -9` 直後・回収をかけ続けた間を確かめる |
| PR を開く前と、CI だけが落ちたときに `bun run check:linux` を流す。macOS の `bun run check` では、Linux でだけ出る失敗が見えない | 判断。`scripts/check-linux.sh` が CI と同じ版の Bun のコンテナで `bun run check` を流す |
| PR に commit を足したら、本文の Evidence、残した危険、積み方の説明を読み直す | 判断 |
| root の `README.md` には一言の紹介と構成の図（mermaid）だけを、英語で置く。使い方・手順・設定の説明は `apps/host/README.md` に書く | 判断 |
| 名前・ホスト名・ヘッダー名の正規表現は `packages/connections/src/names.ts`（`@kurumi/connections/names`）の `nameRule`・`hostRule`・`headerRule` を読む。同じ規則を写して書かない。新しい規則も `names.ts` に足す | `scripts/check-name-rules.sh`（`bun run check:static`）が、`names.ts` の正規表現と同じ文字列を `apps`・`packages` の `.ts` から探して落とす。`names.ts` に 1 行の `export const <名前> = /<規則>/<flag>` でない行があるか、読んだ規則と `names.ts` が export する値が食い違っても落とす。`new RegExp(...)` や文字の書き換えでの写しは拾わないので、判断 |
| 承認を待つ呼び出しの内側の時間切れ（Bash の上限など）は、`approvalTimeout` より長くする | `sandbox/agent-sandbox.test.ts` の `lets a Bash call outlive the approval it waits for` |
| テストは、確かめる状態（DB の行など）が書かれるのを `until`・`eventually`・`deliveredRows` で待ってから読む。偽の Slack の数や `Bun.sleep` を待っても、Host の書き込みは終わっていない。偽物の順序は時間でなく `Deferred` の関門で作る | 眠り: `scripts/check-test-sleep.ts`（`bun run check:static`）が、試験のコード（`apps`・`packages` の `.ts` のうち、試験の外で動く入口から import でたどれない file。`src/real/` の本物の環境の補助も入る）ごとの `Bun.sleep`・`Effect.sleep`・`setTimeout` の呼び出しの数を `scripts/test-sleep-baseline.txt` と比べ、違えば落とす。眠りを別名や `node:timers/promises` で書いても落とす。数が 0 になったら行を消す。数を上げるのは、起きないことを確かめる眠りと、`src/real/` で本物の Docker や Claude Code を待つ眠りだけで、PR の本文に理由を書く。本番が path で起こす入口を足したら、script の `outsideTests` に足す。偽の Slack の数を待つこと: 判断 |
| ターンの始まりと終わり（`executeTurn` の準備と finalizer）に、fs の非同期の待ち（`fs/promises`・`Effect.promise`）を足さない。同期の API で書く。待ちが挟まると、途中の受信の押し込みと配達の記録との順序がずれる | `schedule/schedule.test.ts` の `最初の投稿の配達の記録の途中で落ちたら…` と `schedule/tools.test.ts` の 2 人の発言を含むターンの試験が、数回に 1 回の時間切れで落ちる |
| PR を出す前と、PR に commit を足したら、macOS の手元で `sh scripts/check-test.sh` を流す。Host の結合試験（`apps/host/src/startup.test.ts`・`apps/cli/src/install.test.ts` など）は `lockSupported` が偽の Linux では飛ばされ、CI の `macos` のジョブは main への push でしか流れない。`bun run test` は試験のファイルを 1 本ずつ流すので、手元では使わない。`check:linux` と一緒に流すときは `bun run --parallel --no-exit-on-error check:linux 'sh scripts/check-test.sh'` で並べる | 判断。main で `macos` が落ちたら、その commit を直す PR を先に出す |

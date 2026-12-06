## Agent skills

### Issue tracker

issue は GitHub Issues（`ashigirl96/kurumi`）で管理し、`gh` で操作する。詳しくは `docs/agents/issue-tracker.md` を見る。

### Triage labels

triage の 5 つの役割に、既定のラベル名（`needs-triage`・`needs-info`・`ready-for-agent`・`ready-for-human`・`wontfix`）をそのまま使う。詳しくは `docs/agents/triage-labels.md` を見る。

### Domain docs

単一コンテキスト構成で、ルートに `GLOSSARY.md` を 1 つ置き、ADR は置かない。grilling の時点の意図は issue に、実装でほかの選び方があったときは、選んだもの・選ばなかったもの・理由・証拠をその commit の本文に書く。詳しくは `docs/agents/domain.md` を見る。

`to-spec` で仕様を公開する前に、作業中の `GLOSSARY.md` の変更を、最新の main の上の、その file だけの commit にして main に直接 push する。仕様と issue が使う用語を、実装の PR より先に main の正本に置くため。

## CI

CI は `static`（`bun run check:static`）と `test`（`bun run test`）を Linux で流し、必須のチェック `ts` が 2 つの結果をまとめる。本物の Docker と Claude Code が要る試験（`apps/host/src/isolation.test.ts`・`apps/cli/src/real.test.ts`）は、環境変数が無いと skip され、CI では流れない。

## 繰り返した間違いと、それを止める仕組み

この repo で 2 回以上起きた間違いと、それを止めているものの表。間違いを直したら、ここに行を足す。止める仕組みが「判断」の行は、何も落ちないので、PR を出す前に自分で確かめる。

| 規則 | 止めるもの |
| --- | --- |
| `packages/agent/images/agent-sandbox/Dockerfile` の SDK の版は root の `package.json` の catalog に揃える。イメージのタグはコンテキストの全ファイルの hash から自動で決まり、手で書かない | `scripts/check-image-sdk.sh`（`bun run check`）。`agentImageTag()` がタグをコンテキストから作る |
| PR を開く前と、CI だけが落ちたときに `bun run check:linux` を流す。macOS の `bun run check` では、Linux でだけ出る失敗が見えない | 判断。`scripts/check-linux.sh` が CI と同じ版の Bun のコンテナで `bun run check` を流す |
| PR に commit を足したら、本文の Evidence、残した危険、積み方の説明を読み直す | 判断 |
| root の `README.md` には一言の紹介と構成の図（mermaid）だけを、英語で置く。使い方・手順・設定の説明は `apps/host/README.md` に書く | 判断 |
| PR を出す前に、macOS の手元で `sh scripts/check-test.sh` を流す。サンドボックス・Credential Gateway・Host を変えたら `KURUMI_DOCKER_CHECKS=1` で `apps/host/src/isolation.test.ts` を、エージェントの実行を変えたら `CLAUDE_REAL_TOKEN` を付けて `apps/cli/src/real.test.ts` も流す。CI はこの 2 つを流さない | 判断 |

## Learning more about Effect

This repository uses the Effect Typescript library.

Before writing any Effect code, first read `apps/host/node_modules/effect/AGENTS.md`
**completely**, and follow the links in the file when required.

If you need to learn more about particular Effect apis and concepts that the
guide doesn't cover, search through the source code in `apps/host/node_modules/effect/src`.

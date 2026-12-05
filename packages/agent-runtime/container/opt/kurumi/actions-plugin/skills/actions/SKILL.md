---
name: actions
description: 利用者が Kurumi につないだ外部サービス（GitHub など）を使う仕事で、使える操作（Action）を調べて呼ぶときに使う。操作の一覧、入力の定義、前もっての許可の確認、コードからの呼び出しを扱う。
---
# 外部サービスの Action

外部サービスの操作は、`kurumi-action` で調べて呼ぶ。Credential は見えず、持たない。操作の名前と入力の形は、指示に書かれていなくても、実行時に調べる。

## 調べる

- `kurumi-action list` : この Agent に割り当てられた Connection（名前、service、状態、Route、宛先）。ほかの Agent の Connection は出ない。
- `kurumi-action describe <connection>` : その Connection の Action の一覧。
- `kurumi-action describe <connection> <action>` : 1 つの Action の説明と入力の定義（JSON Schema）。`output` は多くの場合 null で、結果の形は 1 回呼んで確かめる。
- `kurumi-action ask <connection> <METHOD> <path> [--host h] [--port p]` : 送らずに、許可・承認・拒否のどれになるかを尋ねる。Action の名前だけでは答えられない（`requires-request-shape`）。

## 呼ぶ

- `kurumi-action call <connection> <action> '<入力の JSON>'` : 1 回呼ぶ。答えは JSON で、`ok` が true なら `value` が結果。
- 複数回の呼び出し、繰り返し、分岐、結果の加工は、モデルを挟まずに 1 つのスクリプトで書く。`import { call } from '/opt/kurumi/actions.mjs'` を Bun のスクリプトに書き、`await call(connection, action, input)` を使う。1 件ずつモデルに戻らない。
- 同じ Rule と承認を通る。断られたときは `ok: false` で `error.kind` が理由の種類（`denied`、`approval-required`、`unassigned`、`destination`、`malformed`、`unknown` など）。`unassigned` の message に、利用者が割り当てる命令が入る。それを利用者に伝える。
- `unknown` は、送り始めた後で結果が分からないこと。Host は送り直していない。やり直す前に相手の状態を確かめる。
- 承認が要る要求は、利用者の答えを最大 15 分待つ。待つ可能性のある呼び出しは、Bash の `timeout`（ミリ秒）を明示して長くする（例: 1000000）。既定の 2 分で切れると、呼び出しは途中で捨てられる。この環境は裏の仕事を止めてあるので、`run_in_background` に頼らない。

## ファイル

Connector は Workspace に触れない。ファイルは中身で渡す。大きいファイル（合計 8 MiB 超）は扱えない。

- 渡す: `kurumi-action call <connection> <action> '{"src":{"$file":"a.txt"}}' --file ./a.txt`。入力の `{"$file":"<name>"}` が、Action からは渡したファイルの path に見える。
- 受け取る: `--out <dir>` を付けると、Action が書いた結果のファイルが `<dir>` に保存され、答えの `files` に path が並ぶ。スクリプトでは `file(path)` と `save(result, dir)` を使う。

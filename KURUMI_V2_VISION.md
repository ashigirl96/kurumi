# Kurumi v2 — Vision & Architecture

> Kurumiはエージェントが存在し、安全に動ける環境を提供する。Codemodeはエージェントができることを提供する。

**文書の位置づけ：** v2の設計方針・再構築の出発点（2026-12-07。同日、Host・CLI・Webの分離と操作・観測の開発原則、Codemodeの導入方針（#348）を反映）

この文書は、Kurumi v2を作ることになった経緯、最初に残すべき最小構成、将来的に目指す世界観を記述する。開発者とClaude Codeなどのエージェントが、個別の実装判断をする際に同じ設計意図を参照できるようにすることが目的である。

ここで示す最終形は設計上の目標であり、確定した実装仕様ではない。特に、パッケージ構成、プロセス構成、Codemodeの拡張方法は、実際の必要性とライブラリの仕様を調査した上で決める。

---

## 1. なぜv2を作るのか

現在のKurumiは、エージェント実行、会話管理、Bot管理、Slack連携、スケジューラー、外部サービス連携、資格情報保護など、多くの機能を実現している。一方、機能を積み上げる過程で抽象化や実行経路も増え、全体の構造と各パッケージの責務を把握しづらくなっている。

今回の議論は、`conversation-tools.ts` で公開されているMCPツールが、既存の `kurumi-action` を経由しているのかを確認したことから始まった。

### 1.1 現在の問題意識

調査時点の `main` には、大きく二つのエージェント向け機能の提供経路が存在していた。

- Kurumi固有の機能は、Claude Agent SDKのMCPサーバーを通じて公開されている。会話検索、会話履歴の取得、途中経過の送信、添付、返信の見送り、スレッド分岐、スケジュール操作などが該当する。
- 外部サービス向けの機能は、`kurumi-action` を入口として、Connector Sandbox内のCodemodeプラグインを通じて実行される。外部へのHTTP要求はCredential Gatewayで制御される。

さらに、Slackのリンク先メッセージを読み取る `read_message_link` は、MCPからChannelPortを経由してSlack APIを直接呼び出している。CodemodeのSlackプラグインにも履歴やスレッドを取得する操作があり、外部APIを操作する低レベルの処理と実行経路が一部重複している。

ただし、既存のMCPには会話の公開範囲に応じたアクセス制御などのKurumi固有の意味があるため、単純なSlack API呼び出しと機能として完全に同一ではない。また、Slackのイベント受信や自動返信の配信は、エージェントが能動的に呼び出すツールとは異なる責務である。

```mermaid
flowchart TD
    A["Agent / Claude Agent SDK"]
    A --> M["MCP: conversation-tools"]
    A --> K["kurumi-action"]
    M --> R["Agent Runtime / 会話・ターン管理"]
    R --> D["会話 DB / Scheduler"]
    R --> S["Slack ChannelPort"]
    K --> H["Action のホスト側処理"]
    H --> C["Connector Sandbox / Codemode"]
    C --> P["Slack / Gmail などのプラグイン"]
    P --> G["Credential Gateway"]
    G --> N["Connection"]
    S --> SL["Slack API"]
    G --> SL
    G --> EX["Gmail などの外部 API"]
```

上図は調査時点の主な呼び出し経路を表す概念図であり、厳密なソースコードの依存関係図ではない。

### 1.2 Codemodeを調べて見えてきた可能性

Codemodeには既にSlack、Gmail、Google Calendarなどの外部サービス向けプラグインが存在する。例えばSlackのプラグインは `message.post`、`channel.history`、`channel.replies` などを、共通のプラグインAPIでActionとして定義している。

Kurumi側もCodemodeを利用しており、個々の外部サービスを直接インポートして呼び出すのではなく、共通のアダプターでプラグインを読み込み、Actionを実行する仕組みがある。

この構造を見て、外部サービスの操作をCodemodeに寄せるだけでなく、Kurumi自身の機能も同じプラグインの形式で公開し、機能の定義・発見・実行を一本化できるのではないか、という発想に至った。

また、Action実行の前後をKurumiがラップできれば、個々のプラグインにKurumi固有の認可、承認、監査、記録処理を埋め込まずに済む可能性がある。

この発想は#348で調べて試し、Action単位の制御を信頼できる側に置かず、外部サービスへの認可をCredential Gatewayで強制する方針にした（6章）。

### 1.3 なぜ既存コードのリファクタリングだけではないのか

当初はMCPのCodemodeへの移行を中心に考えていたが、議論を進める中で、Conversation、Turn、Scheduler、Botなどの概念をそもそも現在の形で維持する必要があるのか、という疑問が生まれた。

既存のコードを動作させたまま部分的に整理すると、削除したい抽象化を別の機能が参照しているため、既存の設計が新しい設計の制約になりやすい。さらに、既存データとの互換性を維持する必要があれば、DBスキーマやマイグレーションも引き継ぐことになる。

今回はその制約を外し、現在の機能を復元すること自体をゴールにしない。

**既存のKurumiから不要なものを少しずつ引き算するのではなく、新しいKurumiに必要なものだけを持っていく。**

これが、`main` を維持した上で `v2` ブランチを作り、最小構成から再構築する理由である。

---

## 2. v2の設計原則

### 2.1 基盤と機能を区別する

Kurumiの基盤は、エージェントの起動・実行・隔離と、安全な外部通信を成立させるためのものである。Slack連携、会話管理、スケジューラーなどは、その基盤を利用する機能であり、基盤そのものではない。

機能を増やすたびに基盤の構造や呼び出し経路が増える設計は避ける。

### 2.2 既存の抽象化を所与としない

以前から存在するパッケージ、データモデル、インターフェース、名称に拘束されない。既存の実装は再利用可能な資産であって、新しい設計の必須条件ではない。

特に、Claude Agent SDKが既に提供する機能をKurumi独自の抽象化で重複して実装しない。独自のConversationやTurnを導入する場合は、SDKだけでは解決できない具体的な要求が発生してから検討する。

### 2.3 自分たちで実装する範囲を最小化する

Codemodeが既に提供する外部サービスのプラグインや実行機構を、可能な限りそのまま利用する。Kurumi固有の価値に関係しないAPIラッパーやツール定義を重複して実装しない。

一方、依存ライブラリに委ねることで認可や隔離の保証を失ってはならない。Kurumiが安全性の責任を持つ境界については、必要な制御を自分たちで実装する。

### 2.4 インターフェースは浅く、実装は深くする

呼び出し側が知るべき概念や手順を減らす。新しい機能を使うために、Host、Connection、Gateway、サンドボックスの個別の仕組みを毎回理解し直す必要がないことを目指す。

単なる転送のためのラッパー、複数の登録箇所、同じ情報の重複定義を増やさない。抽象化は実際に呼び出し側の理解コストや変更範囲を減らせる場合に導入する。

### 2.5 機能と、それを操作・観測する仕組みをセットで作る

従来のKurumiでは、機能や抽象化を積み上げる過程で、開発者のメンタルモデルと実際のシステムの構造・状態が食い違っていった。v2では、機能が正しく動くことに加えて、開発者がシステムを操作・観測しながら構造と状態を理解できることを重視する。

そのため、機能の実装と、その機能を人間がCLIとWebから操作・観測できる仕組みの実装をセットにする。機能を足すたびに、開発者が実際に操作し、想定していたメンタルモデルと実装が一致しているかを確かめる。

| 機能 | CLI・Webから操作・観測したい内容 | 現状 |
| --- | --- | --- |
| Host | 起動状態、稼働状況 | 実装済み（Kurumi Home、PID、起動時刻、実行中のRunの数） |
| Agent SDK | 実行状態、実行結果、ツールの呼び出し | 実装済み（Runの開始・一覧・詳細、実行中・成功・失敗、返事、RunごとのTool Call） |
| Connection | 接続先、有効・無効、接続状態 | 接続先と有効・無効は実装済み。接続状態は未実装 |
| Credential Gateway | 通信経路、認可結果、通信履歴 | Runごとの通信履歴（送った要求・断った要求）は実装済み |
| Codemode | プラグイン、利用可能なAction、実行状況 | 未実装。Phase 2でPluginとActionの一覧を足す。実行状況は、Tool Callの `codemode exec` とCredential Gatewayの出来事で見る（5.3） |
| 認可・承認 | 適用された規則、承認待ちの操作 | 未実装 |

資格情報などの機密情報はCLIやWebに露出させない。

---

## 3. 最小構成 — v2の出発点

一度すべてを取り除くことも検討したが、最終的に残したいのは次の四つの責務である。これらは個別の機能ではなく、エージェントが安全に存在できる環境を成立させる基盤である。

| 責務 | 最小限の役割 |
| --- | --- |
| Host | エージェントを起動し、実行環境の準備・停止・後片付けを行う。隔離環境の管理も担う。 |
| Agent SDK | モデルとのやり取りやエージェントの実行を担う。原則としてClaude Agent SDKの既存機能を使用する。 |
| Credential Gateway | 外部への通信を制御する。有効なConnectionの宛先には資格情報を付けて送り、ほかの公開の宛先へは資格情報を付けずに繋ぐ。内部の番地とDenied Hostは断る。 |
| Connection | 外部サービスの接続先・認証方式・資格情報またはその参照などを管理する。Gatewayが必要な接続情報を取得できるようにする。 |

ここでの四つは論理的な責務であり、四つの独立したプロセスやパッケージを作るという決定ではない。HostとGatewayを同一プロセス内に置くか、分離するかも未決定である。

```mermaid
flowchart TD
    subgraph Kurumi["Kurumi v2 — 最小構成"]
        H["Host"]
        subgraph Isolation["隔離されたエージェント実行環境"]
            A["Agent SDK / エージェント実行"]
        end
        G["Credential Gateway"]
        C["Connection"]
        H -->|"起動・停止・管理"| A
        A -->|"許可された外部通信"| G
        G -->|"接続情報の解決"| C
    end
    G --> E["External API"]
```

SDKとエージェント実行環境の箱は論理的な表現であり、SDK本体が必ずコンテナ内で動くことを意味しない。現在の実装のようにSDKをHost側に置き、エージェントのプロセスやツール実行を隔離する方式も候補である。

### 3.1 この段階でできること

- HostからAgent SDKを使って、エージェントを単発で起動・実行できる。
- 実行が終了したら、必要なリソースを解放できる。
- 外部サービスにアクセスさせる場合に、GatewayとConnectionによる制御が成立していることを検証できる。

単発実行とは、開発者が最小限の入口から一度エージェントを動かせることである。ユーザー向けの会話UI、継続した会話、独自の履歴管理、Botの登録や運用は必要ない。

外部通信の確認も、実際のSlackやGmailに接続する必要はなく、テスト用の宛先や偽の資格情報を使った検証でよい。Codemodeを導入する前から、任意の外部APIをエージェントに広く開放する必要はない。

### 3.2 この段階で存在しなくてよいもの

- Bot管理・Assignmentなど、既存の利用者向け管理機能
- Slack連携、イベント受信、返信配信
- Kurumi独自のConversation、Session、Turn、会話履歴の永続化
- Scheduler、自律的な定期実行
- MCPおよび `conversation-tools.ts` による機能公開
- 既存のKurumi Action、Connector Sandbox、Codemode連携
- 上記に付随するCLI、UI、データモデル、設定、マイグレーション、テスト、依存パッケージ

このリストは削除対象の例である。残す四つの責務に不要なものは、原則として持ち込まない。

ただし、実行の有効範囲を識別する情報やアクセスの主体を識別する仕組みなど、安全な実行に本質的に必要な情報まで無理に消す必要はない。それらを保持することと、既存のTurnやConversationという大きなデータモデルを維持することは別である。

---

## 4. Host・CLI・Web — 操作と観測の入口

最小構成の四つの責務の上に、Host・CLI・Webを独立した実行単位として分ける。Hostが唯一の実行主体であり、CLIとWebは同じHost APIを通してHostを操作し、状態を読む。

```mermaid
flowchart TD
    CLI["CLI / Effect CLI<br/>apps/cli"]
    Web["Web / React + UI SDK<br/>apps/web"]
    Contract["Host API の契約<br/>packages/host-api"]

    CLI -->|"HttpApiClient"| API
    Web -->|"HttpApiClient"| API
    Contract -.- CLI
    Contract -.- Web
    Contract -.- API

    subgraph Host["Host Server / apps/host"]
        API["Host API のハンドラー"]
        App["Application Service: Kurumi"]
        State["作業ファイル・Session・Run の記録（Kurumi Home）"]
        DB[("Connection の保管")]
        Core["Agent SDK・サンドボックス・Credential Gateway"]

        API --> App
        App --> State
        App --> DB
        App --> Core
    end
```

### 4.1 実行単位と責務

| 実行単位 | 場所 | 責務 | 持たないもの |
| --- | --- | --- | --- |
| Host | `apps/host` | EffectのHttpApiのサーバー。ドメインの処理、状態、永続化、Agent SDK・サンドボックス・Credential Gatewayの起動を担う | 表示 |
| CLI | `apps/cli` | Effect CLI。引数の解析、標準入出力、終了コード | ドメインの処理、状態、永続化 |
| Web | `apps/web` | React と UI SDK（`@ui-sdk/react`）の画面と、それを配る Bun のサーバー（`Bun.serve` の HTML import）。開発者がHostの内部状態を見て操作する画面。CLIでできる操作と確認はWebでもできる | ドメインの処理、状態、永続化 |

Host自体の起動は、Host APIを使えない操作なので、CLIからではなく `bun run host` で行う。

### 4.2 Host API

Host APIは、CLIとWebに公開する唯一の操作の契約である。Effectの `HttpApi` で、操作の名前・入力・出力・エラーを型として定義する。契約の定義（`packages/host-api`）はサーバーの実装から分け、CLIとWebは同じ定義から `HttpApiClient` を作る。`packages/host-api` は `effect` にだけ依存し、ブラウザでも読み込める。

| グループ | 操作 | エラー |
| --- | --- | --- |
| host | `GET /api/status` Hostの状態 | なし |
| connections | `GET /api/connections` 一覧、`GET /api/templates` 雛形、`POST /api/connections` 追加、`PUT /api/connections/:name/enabled` 有効・無効、`DELETE /api/connections/:name` 削除 | `ConnectionRejected`（400）、`ConnectionNotFound`（404） |
| runs | `GET /api/runs` 一覧、`GET /api/runs/:id` 詳細（自分のReplyを持つ）、`POST /api/runs/:id/cancel` 中断（終わったRunはそのまま返す） | `RunNotFound`（404） |
| messages | `POST /api/messages` Messageを送る（Sessionの指定は省ける。知らない欄は断る。保存してから202で返す）、`GET /api/messages/:id` Messageの状態と答えたReply | `MessageRejected`（400）、`MessageNotFound`（404）、`SessionNotFound`（404）、`SessionBusy`（409） |
| sessions | `GET /api/sessions` 一覧、`GET /api/sessions/:id` 詳細（SessionとそのMessage・Reply・Runの一覧、古いAgent Sandboxが残っているか）、`DELETE /api/sessions/:id` 削除（会話記録・Runの記録。作業ファイルは残す） | `SessionNotFound`（404）、`SessionBusy`（409） |

秘密は `POST /api/connections` の本文でだけ受け取り、どの応答にも入れない。Runの状態は `running`・`succeeded`・`failed`（理由）・`interrupted`（利用者が止めた `user` か、Hostが止まった `host` か）のタグ付きの共用体で表し、Credential Gatewayの出来事とRunが出したReplyをRunに積む。Messageの状態は `pending`（待ち）・`delivered`（処理中。Runに渡したこと）・`answered`（返事済み）・`unanswered`（返事なし）のタグ付きの共用体で表す。RunはSessionのIDを持つ。Sessionを指定しないMessageは新しいSessionを作る。SessionのIDはHostが作る小文字のUUID（v4）の形だけを受け付ける。SessionのMessageは、削除中、古いAgent Sandboxの停止を確かめられない間は `SessionBusy` で断り、保存しない。Runが入力を受け付けているSessionへのMessageは、そのRunに `priority: 'next'` で渡して処理中にする。Runが入力を締め切った後か止めている最中なら、Messageは待ちになり、そのRunが終わったあとの次のRunが処理する。Sessionの削除は、Runが動いている間も `SessionBusy` で断る。異なるSessionのRunは並行に動く。Hostの状態は、動いているRunに当たらないAgent Sandboxの数（Dockerに問い合わせられないときは分からない）を返す。

ハンドラーはドメインの処理を持たず、Application Serviceに委ねる。

### 4.3 Application Service

`Kurumi`（`apps/host/src/kurumi.ts`）が、Hostのユースケースを提供する唯一のサービスである。HTTP・CLI・Reactに依存しない。Host APIの型（`packages/host-api` のスキーマ）を入出力に使うので、契約とサービスの間に変換の層を置かない。

- Connectionは、今の保管（`packages/connections` の SQLite）に読み書きする。
- Messageは、`kurumi.db` に保存してから受け付けたと応答する。そのSessionでRunが動いていなければ、待ちのMessageを古い順に全部入力に入れたRunを `running` として記録し、Hostの寿命に結んだfiberの中でStreaming Inputで実行する。動いていて入力を受け付けていれば、`uuid` と `priority: 'next'` を付けてそのRunの入力に渡し、処理中にする。入力を締め切った後か止めている最中なら、Messageは待ちのまま残り、そのRunが終わったあとの次のRunが処理する。保存した後にRunの記録に失敗しても、Messageは断らず、待ちのまま受け付ける。RunはResultを受けるたびにReplyを記録し、渡したMessageのすべてにReplyが付き、Sessionに待ちのMessageが無ければ入力を閉じて成功で終わる。Hostが止まると、走っているRunを中断し、コンテナとCredential Gatewayを片付けてから終わる。利用者がRunを止めたときも、同じ片付けを終えてから応答する。
- 作業ファイルはKurumi Homeの `work/` に1つ置き、すべてのSessionのRunが `/work` で読み書きする。Hostは作業ファイルの競合を防がない。Session・Run・Message・Replyの記録はKurumi Homeの直下の `kurumi.db`（SQLite）に置き、書くのはHostの1本の接続だけである。Hostが落ちても、コミットした記録は再起動の後も残る。古い版のJSONのRunの記録は、起動のときに1度だけ取り込む。走っているRunのTool CallとCredential Gatewayの出来事はHostのメモリにだけあり、Runを終えたときに記録に入る。Hostが落ちたときに動いていたRunは、次の起動で `interrupted`（`host`）になり、再実行しない。
- Agentのコンテナには、Kurumi HomeとSessionの名札を付ける。Hostは、Sessionを指定したMessageとSessionの削除を受け付ける前に、その名札のコンテナをDockerに問い合わせて消し直す。消えたと確かめられない（コンテナが残る、Dockerに問い合わせられない）間は、古いAgent Sandboxの停止を確かめられないという理由の `SessionBusy` で断る。別のSessionのRunは断らない。Hostが覚えていなくても名札で見分けるので、再起動の後も同じく守る。Sessionの詳細は、古いAgent Sandboxが残っているかを返す。
- 会話の文脈はClaude Agent SDKのSessionの保存と再開で引き継ぎ、Kurumiは独自の会話の履歴を持たない。Hostは、前のRunの最後の発言が会話記録に残っているかを確かめてから再開し、残っていなければ会話記録の消失としてRunを失敗させる。

ドメイン、状態管理、永続化のための空の層は作らない。今あるドメインは `packages/agent`・`packages/credential-gateway`・`packages/connections` で、サービスはそれらを直接使う。

### 4.4 操作の実行経路

```mermaid
sequenceDiagram
    participant U as CLI / Web
    participant A as Host API
    participant K as Kurumi（Application Service）
    participant C as Connection の保管
    participant R as Run の fiber
    participant G as Credential Gateway
    participant S as Agent Sandbox

    U->>A: POST /api/messages（Messageの文、Session）
    A->>K: sendMessage
    K->>C: 有効なConnectionの秘密を読む
    K-->>A: Message（保存した）
    A-->>U: 202 Message
    K->>R: fiberで実行
    R->>G: Runだけのプロキシの資格情報で起動
    R->>S: --network none のコンテナでClaude Code CLIを起動（Gatewayの Unix ソケットだけをmount）
    S->>G: 外部への要求
    G-->>R: 出来事をRunに積む
    R-->>K: succeeded / failed / interrupted を記録
    U->>A: GET /api/messages/:id（CLIは0.2秒ごと）、GET /api/runs（Webは1秒ごと）
    A-->>U: Message（状態、Reply）、Run（状態、Reply、通信履歴）
```

### 4.5 Host APIの守り

Host APIはConnectionを足し、Runを始められるので、HostはCLIやWebから独立していても、無防備にはしない。

- Hostは `127.0.0.1` だけで待ち、起動のたびに作るトークン（`<Kurumi Home>/host-token`、0600）が無い要求を403で断る。Docker Desktopではどのコンテナからもホストの `127.0.0.1` に届き、`Host` ヘッダーも偽れるため。CLIはトークンをKurumi Homeから読む。
- 自分の番地でない `Host` ヘッダー（DNS rebinding）の要求を403で断る。
- 許したWebの出自（既定は `http://localhost:5173` と `http://127.0.0.1:5173`、`KURUMI_WEB_ORIGIN` で変える）でない `Origin` の要求を403で断る。
- WebのBunのサーバーは、起動時に端末へ出す入場のURL（`<Kurumi Home>/web-token`、0600 から作る）を開いたページが、`x-kurumi-web-token` ヘッダーで入場のトークンを付けた要求だけを中継する。コンテナからはWebのサーバーにも届き、ヘッダーも偽れるため。トークンは出自ごとの `localStorage` に置き、ポートを区別しないクッキーには置かない。
- WebのBunのサーバーは `/api` をHostへ中継し、そのときにトークンを付ける。ブラウザにはトークンを渡さない。ブラウザからは同じ出自に見えるので、HostにCORSを足さない。中継がトークンを付けるので、ほかのサイトのページからの要求はHostの `Origin` の検査と、中継の `Host` ヘッダーの検査で止める。

---

## 5. Codemodeの導入 — 機能はAgent Sandboxの中で提供する

この章と6章は、#348の調査・試作とGrillingで合意した方針である（2026-12-07）。

CodemodeはAgentが使える機能の定義・発見・実行を担い、安全性を保証する境界にはしない。Codemodeと本物のPluginはAgent Sandboxの中だけで動く。外部サービスへの認可は、Codemodeを経てもBashを経ても、Credential Gatewayで強制する。

```mermaid
flowchart TD
    CLI["CLI"] -->|"Host API"| API
    Web["Web"] -->|"Host API"| API
    subgraph Host["Host"]
        API["Host API<br/>GET /api/actions"] --> K["Kurumi（Application Service）"]
        K --> Store[("Connection の保管<br/>Connection ごとに多くて 1 つの Plugin")]
        LIST[("Action の一覧<br/>イメージを作るときに codemode actions --json で出す")] --> K
        K -->|"Connection の変更と Host の起動のときに、有効な Connection から作る"| GEN[("Kurumi Home<br/>kurumi-actions.md<br/>codemode の設定（偽の値）")]
        K -->|"Run ごとに 1 つ起こす"| GW
        subgraph GW["Credential Gateway"]
            CORE["宛先の判断・Credential の付与・出来事"]
            POL["Policy の口（必要になってから）"]
            CORE -.-> POL
        end
    end
    subgraph AS["Agent Sandbox（--network none）"]
        CC["Claude Code CLI<br/>settingSources: user・project で指示と rules を読む"] -->|"Bash"| EX["codemode exec<br/>モデルのコードと同梱の Plugin"]
        CC -->|"Bash"| ANY["git・gh・curl など"]
        Entry["kurumi-entry<br/>127.0.0.1:3128 を Unix ソケットへ流す"]
    end
    GEN -.->|"案内は /etc/claude-code の中に、設定は /.codemode に読み取り専用で mount"| AS
    EX -->|"HTTPS_PROXY"| Entry
    ANY -->|"HTTPS_PROXY"| Entry
    CC -->|"HTTPS_PROXY"| Entry
    Entry -->|"/run/kurumi/gateway.sock<br/>Run ごとの Unix ソケット"| CORE
    CORE --> EXT["外部の API"]
    CORE -.->|"内部機能が要るときだけ<br/>予約した宛先 kurumi.internal"| INT["Host の内部機能の API"]
```

### 5.1 機能の提供：CodemodeとPlugin

- Codemode（`@shiftlabs/codemode` 0.48.0）をAgent Sandboxのイメージに入れる。AgentはBashから `codemode exec` でコードを動かし、1つのコードで複数のActionを組み合わせられる。
- Codemodeに同梱のPluginをそのまま使う。Kurumiは外部サービスのAPIの包みを書かない。
- ConnectionはTemplateから写した、対応するPlugin（名前と、秘密を入れる設定の欄の名前）を多くて1つ持つ。Pluginを持たないConnectionは、BashやCLIから直接使う。
- Connectionは有効・無効を持ち、有効なConnectionだけを、すべてのSessionのRunが使う。有効・無効は `connections.db` に1か所で持ち、Runごとには選ばない。足したConnectionは有効で、有効・無効の表を持たない古い保管のConnectionは無効で読む。
- Hostは、有効なConnectionからCodemodeの設定を作り、`<Kurumi Home>/etc/codemode/config.json` に置いて、Agent Sandboxの `/.codemode/config.json` に読み取り専用で mount する。Connectionの追加・削除・有効化・無効化とHostの起動のときに作り直す。設定の秘密は偽の値で、本物のCredentialはCredential Gatewayが付ける。
- 新しい外部サービスは、Templateに宛先・付け方・対応するPluginを足せば使える。HostやCredential Gatewayに、サービスごとのActionを登録しない。

### 5.2 Agentに使えるActionを知らせる

- Actionの定義の正本は、イメージに入れたPluginのコードである。イメージを作るときに `codemode actions --json` で同梱の全Pluginの一覧を出し、Hostはイメージのタグごとに1度取り出して、ConnectionのPluginで絞る。HostはCodemodeに依存せず、Pluginのコードを読まない。
- Hostは、有効なConnectionから `<Kurumi Home>/etc/claude-code/.claude/rules/kurumi-actions.md` を作り（Actionが無いときも作る）、Kurumi Instructionsの一部としてAgent Sandboxの `/etc/claude-code` ごと読み取り専用で mount する。中身は、Actionの名前・読み書きの別・1行の説明と、`codemode exec` と `actions.describe` の使い方である。入力の詳しい形は、Agentが `actions.describe` で調べる。
- Claude Codeは `/etc/claude-code` を管理者向けの範囲として読み、このファイルをrulesとして読む。`settingSources` は `['user', 'project']` で、`local` は入れない。Sessionを再開したときも読み直す（#348の試作で確認した）。
- 生成するファイルは正本ではない。正本はConnectionの保管で、Hostの1つの処理が、変更のたびとHostの起動のときに作り直す。作り直しに失敗しても、保管の状態は変わっており、次のRunの開始で作り直す。人間が管理する指示（`CLAUDE.md`）とは別のファイルにする。動いているRunには、mount越しに新しいファイルが見えるが、Credential GatewayはRunの開始時のConnectionのままである。
- 指示は持ち主で2つに分ける。Kurumi Instructionsは、repoの `packages/agent/images/agent-sandbox/etc/claude-code/` を正本とし、Hostが起動のたびに `<Kurumi Home>/etc/claude-code/` を置き換え、Agent Sandboxの `/etc/claude-code` に読み取り専用で mount する（`CLAUDE.md`・`.claude/rules/`・`.claude/skills/`）。User Instructionsは `/work/CLAUDE.md` と `/work/.claude/` で、Claude Codeが project の範囲として読み、利用者とAgentが直接書く。Kurumiは写さず、記録せず、専用の操作も持たない。会話記録の自動削除（`cleanupPeriodDays`）はKurumiが渡さず、Claude Codeの標準に任せる。
- 生成するファイルとCodemodeの設定は `/work` の外に置き、Agentが `/work` をcommitしても混ざらないようにする。
- 案内は認可ではない。Agentが生成されたファイルや設定を書き換えても、外への要求は有効なConnectionとCredential Gatewayで決まり、権限は増えない。

### 5.3 CLI・Webから操作・観測する

- `GET /api/actions` で、PluginとActionの一覧を返す。
- 実行状況は、Tool Callとして記録した `codemode exec` のコードと結果、Credential Gatewayの出来事（送った要求・断った要求）で見る。
- Tool Callは、Claude Agent SDKがHostに渡すメッセージ（`tool_use` と `tool_result`）から、ツールを問わず同じ仕組みで記録する。Codemode専用の記録は作らない。
- Tool CallはAgentが中身を左右できる観測で、監査の記録ではない。HTTPの要求の正本はCredential Gatewayの出来事である。件数と文字数に上限を置き、Runのプロキシのトークンを伏せる。Runの間はHostのメモリに持ち、Runを終えたときにRunの記録に入れるので、Hostが落ちたRunのTool Callは失われうる。

### 5.4 Kurumi自身の内部機能

Kurumi自身の内部機能（会話の検索、予定など）は、外部のCredentialを持たず、Hostの状態に触れるので、外部サービスと分けて扱う。Agent Sandboxの `kurumi` Pluginが、Credential Gatewayの予約した宛先（`kurumi.internal`）を通してHostの内部機能のAPIを呼ぶ。Runの識別はCredential Gatewayが決め、認可はHostの内部機能のAPIが行う。`kurumi` Pluginはイメージの `~/.codemode/plugins/` に置いて読み取り専用で重ね、Connectionの設定行は要らず、Actionは内部機能のAPIの定義から作る。今の内部機能はScheduleである。

---

## 6. 認可はCredential Gatewayで強制する

### 6.1 3段の認可

| 段 | 何で決まるか | 例 |
| --- | --- | --- |
| 1. 有効なConnection | 利用者がConnectionを有効にする。有効なConnectionをすべてのRunが使う | SlackのConnectionを無効にしておけば、どのRunにもSlackの資格情報を渡さない。Credential Gatewayは宛先ごと断る |
| 2. Credential自体の権限 | 外部サービスに登録した権限の範囲 | どのRunにもDMを読ませないなら、Slackのbotのtokenに `im:history` を付けない |
| 3. Policy | Runの文脈 | 公開チャンネルから起こしたRunは、そのチャンネルだけを読み書きできる |

Credential GatewayはRunごとに1つである。Codemodeを経てもBashを経ても、外部サービスへの要求は同じCredential Gatewayを通り、同じ規則で判断される。ConnectionとCredentialの権限で足りるときは、Policyを作らない。

### 6.2 Policy（必要になってから）

Policyは、Kurumi固有の制約が要るときに初めて足す。#348の試作で、次の形が成り立つことを確かめた。

- Credential Gatewayのコアは、Connectionごとの任意の口だけを持つ。コアは本文を溜めてPolicyに渡し、断るか、Policyが読んだ値から作り直した本文を送る。サービス固有の規則は、コアの外の別のファイルに書く。
- Policyは許可の表で書く。例えば「DMなら断る」ではなく「Runのチャンネルなら通す」と書く。IDの形から種類を見分けずに済む。
- Policyの寿命はRunと同じで、Runの文脈はHostがRunの開始時に渡す。
- 本文を溜めるのは、PolicyのあるConnectionだけで、上限を設ける。
- 作り直した本文を送るのは、Policyと外部サービスで引数の読み方が食い違う余地を残さないためである。試作では、JSONの重複した鍵を、Policyは後ろの値で、上流は元のバイト列で受け取った。

### 6.3 Action単位の制御を外して失うもの

Actionを信頼できる側で実行しないので、次の保証は持たない。これらが要る要求が出たPhaseで、応答を見るPolicyや内部機能の経路などの手段を決める。

- Actionの名前つきの記録。Credential Gatewayが知るのはHTTPの要求だけである。
- 複数の要求にまたがる承認。例えばファイルのアップロードは複数の要求に分かれ、途中で断ると副作用が残る。
- 要求だけでは決められない規則。例えばGmailのmessageのIDから、ラベルで絞る規則である。

一方、HTTPの要求で判断するので、承認の根拠は実際に送る要求そのものになる。

### 6.4 通信の状態と副作用

Credential Gatewayの出来事の `sent`・`failed` は通信の状態であり、外部サービスでの副作用の成否を保証しない。例えば、`failed` でも外部サービスが要求を処理していることがある。副作用の成否が要る処理は、外部サービスの状態を確かめて判断する。

### 6.5 先送りした論点

- OAuthのCredentialの更新。方向として、Credential Gatewayがrefresh tokenを持って更新し、常に有効なaccess tokenを付ける。サービスごとではなく、OAuthとして汎用に書く。
- 外部サービスの応答を考慮した認可。Policyに応答を渡すか、Credential Gatewayが先に問い合わせるか。
- 人間による承認と、その待ち時間。`codemode exec` の既定の時間の上限（30秒）と、Credential Gatewayが要求を握る時間を合わせる。
- Policyの置き場所のpackage、Runの文脈の型、Pluginの版を上げたときの許可の表の保守。
- 本文の上限の値と、ファイルのアップロードのような大きい本文の扱い。
- 実行結果と監査記録の永続化。

---

## 7. 安全性は設計の単純化と両立させる

v2は機能を削減するが、安全性を削減するプロジェクトではない。エージェントやプラグインが信頼できない入力に影響される可能性を前提とする。

維持したい性質は以下のとおりである。

| 性質 | 意味 |
| --- | --- |
| 資格情報の保護 | エージェントや外部プラグインから本物の資格情報を直接取得できない。 |
| 完全な仲介 | 制御対象となる外部通信が、信頼できる認可境界を迂回しない。 |
| 最小権限 | 許可された主体が、許可された対象に対し、必要な操作だけを実行できる。 |
| 実際の操作に基づく承認 | 承認の判断と実際に送られる要求が食い違わない。 |
| 隔離 | 外部プラグインやエージェントが、Hostのファイル・DB・他の実行環境に無制限にアクセスできない。 |
| 監査と復旧 | 許可・拒否・失敗・結果不明を区別し、必要な証跡を信頼できる側で保持する。 |

Credential Gatewayは資格情報漏洩と権限誤用の抑制に重要だが、許可された操作を通じて私的データが外部へ持ち出される問題まで自動的に解決するものではない。将来、異なるConnection間で情報を移動できるようになる際は、データの持ち出しに対する制御も別途検討する。

SDKのモデル通信、Host自身の制御通信、イベント受信などの経路も明示的に区別する。Gatewayを迂回できる一般的なネットワークアクセスを、エージェントに例外として開放しない。

---

## 8. 最小構成から最終形までの進め方

```mermaid
flowchart TD
    V0["Phase 0: main から v2 を作成"]
    V1["Phase 1: 必要な基盤だけを残す"]
    V15["Phase 1.5: Host・CLI・Web を分離する"]
    V2["Phase 2: Codemode の導入"]
    V3["Phase 3: Kurumi 固有の制約（Policy）"]
    V4["Phase 4: 必要なプラグイン・機能を追加"]
    V0 --> V1 --> V15 --> V2 --> V3 --> V4
```

これは暫定的な順序であり、実装の詳細や全機能の復活を約束するロードマップではない。Phase 2で実サービスへアクセスさせるのは、有効なConnectionの宛先だけであり、認可はCredential Gatewayが行う（6章）。

### Phase 0：既存の設計から自由になる

- `main` から `v2` ブランチを作成する。
- Gitの履歴と既存の実装は参照できる状態にしておく。
- `main` の実行環境やデータと、v2の実行環境やデータを分離する。Gitブランチを切るだけではDBやボリューム、資格情報の保存先まで分離されるとは限らない。

### Phase 1：最小構成に戻す（完了）

Host、Agent SDK、Credential Gateway、Connectionの四つの責務に必要な実装だけを残す。必要であれば残す機能のコードも縮小するが、新しい機能の設計や実装は始めない。

既存データとの互換性は不要とする。Bot、会話、スケジュール、接続設定などの既存データをv2に引き継がず、空の状態から始めてよい。不要なDBスキーマやマイグレーションも削除し、Connectionなどに永続化が必要なら最小限の仕組みだけを残す。

データの初期化はv2専用の保存先に限定する。`main` のDB、共有ボリューム、外部サービス上の実データは削除対象ではない。既存の未コミット変更も無断で破棄しない。

最小限の単発実行と安全性の検証が成立した段階で、いったん変更を区切る。

### Phase 1.5：Host・CLI・Webを分離する（完了）

最小構成の上に、Hostを独立したサーバーとして起こし、CLIとWebを同じHost APIのクライアントとして分ける（4章）。今あるHostの操作と状態（Hostの状態、Connectionの一覧・追加・削除、Runの開始・一覧・詳細と通信履歴）を、CLIとWebの両方から操作・観測できる。

以後のPhaseでは、機能と、それを操作・観測する仕組みをセットで足す（2.5）。

### Phase 2：Codemodeを導入する

CodemodeとCodemodeに同梱のPluginをAgent Sandboxに入れ、Pluginの読み込み・発見・Actionの実行が成立することを確認する（5章）。対象は同梱の `github` のPluginと、今ある `github` のConnectionである。Credential Gatewayは変えない。

以前の `kurumi-action` やConnector Sandboxをそのまま復元することは前提としない。ただし、旧実装が持っていた有効な隔離や安全性の保証は、必要に応じて新しい構造にも引き継ぐ。

### Phase 3：Kurumi固有の制約を足せるようにする

ConnectionとCredentialの権限で表せない、Runの文脈に応じた制約が要るときに、Credential GatewayにPolicyの口を足す（6.2）。Pluginが、Codemodeを経てもBashを経ても、Credential Gatewayを迂回できないことを検証する。

### Phase 4：必要な機能を追加する

Slack、Gmailなどの外部連携や、Kurumi固有の機能を実際の要求に応じて追加する。既存のCodemodeプラグインを優先し、足りない操作だけを追加する。

Conversation、Turn、Bot、Schedulerなどについては、それぞれが解決する問題を改めて定義し、必要になった場合にのみ導入する。以前の設計や実装をそのまま復活させることは目的ではない。

Slackのイベント受信やエージェントの自動返信配信などは、Action実行とは異なる責務として後から検討する。将来的に外部サービス操作の実装を共通化できる場合は共通化するが、受信イベントや常駐処理まで無理にActionへ押し込める必要はない。

---

## 9. パッケージ構成

Phase 1.5 の時点の構成と依存の向きは次のとおりである。

```text
kurumi/
  apps/
    host/                  # Hostのサーバー。Application Service（Kurumi）とHost APIのハンドラー
    cli/                   # Effect CLI。Host APIのクライアント
    web/                   # React と UI SDK。Host APIのクライアント
  packages/
    host-api/              # Host APIの契約（HttpApi）。effect にだけ依存する
    agent/                 # Claude Agent SDKでの実行とDockerのサンドボックス
    credential-gateway/    # 外部通信の制御・資格情報の注入
    connections/           # 接続情報と資格情報の保管
```

```mermaid
flowchart TD
    CLI["apps/cli"] --> API["packages/host-api"]
    Web["apps/web"] --> API
    Host["apps/host"] --> API
    Host --> Agent["packages/agent"]
    Host --> GW["packages/credential-gateway"]
    Host --> Conn["packages/connections"]
    GW -->|"型だけ"| Conn
```

CLIとWebはHostのパッケージに依存しない（CLIの試験だけが、本物のHostを起こす補助を使う）。Codemodeの導入では新しいパッケージを足さない。CodemodeとPluginはAgent Sandboxのイメージに入る。Policyの置き場所は、必要になった時点で決める。空のパッケージは作らない。

パッケージ分割は、依存関係の方向、変更単位、隔離境界、テストの必要性などを理由として決める。責務が異なることだけを理由に独立したパッケージやサービスへ分けない。

---

## 10. 現時点の決定と未決定事項

### 合意している方向性

- `main` を維持し、`v2` で最小構成から再構築する。
- 既存の機能、独自のデータモデル、既存データの互換性を維持することを前提としない。
- Host、Agent SDK、Credential Gateway、Connectionの四つの責務を最初の基盤とする。
- Codemodeを機能拡張の中心に据え、既存プラグインを積極的に再利用する。CodemodeとPluginはAgent Sandboxの中だけで動き、安全性を保証する境界にはしない（5章）。
- 外部サービスへの認可は、Connection、Credential自体の権限、必要に応じたPolicyの3段で考え、Credential Gatewayで強制する。Credential GatewayはRunごとに1つである（6章）。
- Agentに使えるActionは、Runの開始時に、実際に許したConnectionから生成するファイルで知らせる。生成するファイルは正本ではない（5.2）。
- 安全性を犠牲にして構造を単純化しない。
- HostはCLIとWebから独立したサーバーで、唯一の実行主体である。Credential GatewayはHostのプロセスの中でRunごとに起こし、ConnectionはHostが保管する。
- CLIとWebは同じHost API（EffectのHttpApi）のクライアントで、ドメインの処理・状態・永続化を持たない。
- 機能と、それを操作・観測する仕組みをセットで作る。

### まだ決めていないこと

- Hostの状態の変化をCLIとWebへ押し出すか（今は問い合わせを繰り返す）。
- 6.5の先送りした論点（OAuthの更新、応答を考慮した認可、人間による承認、Policyの置き場所と保守、本文の上限）。
- 完全な監査の記録を持つか、その永続化方式。Runの記録はKurumi Homeの `kurumi.db` に置くが、Hostが落ちたRunのTool CallとCredential Gatewayの出来事は失われうる。
- 記録の保存期限と定期的な削除（今は記録をSessionを消すまで残す）。
- Slackの受信・返信配信、Conversation、Turn、Bot、Schedulerなどを将来的にどのように実現するか。
- 旧AssignmentやRuleのような概念を再導入する必要があるか。必要な認可の性質と、既存のデータモデルを再利用することは区別する。

---

## 11. Claude Codeなどの実装エージェントへの指針

この文書を、実装の詳細を先回りして決める仕様書として扱わない。現在依頼されているフェーズの範囲を理解し、それより先の機能を予測して実装しないこと。

変更を提案・実装する際には、次の観点を確認する。

1. その機能や抽象化は、今の要求を満たすために本当に必要か。
2. Claude Agent SDKやCodemodeが既に提供している機能では代替できないか。
3. その抽象化を追加することで、呼び出し側が知るべきことや変更箇所は減るか。
4. 外部サービスの追加や変更が、Kurumiのコアに波及しないか。
5. 実行経路を統一することで、隔離・認可・資格情報保護が弱くなっていないか。
6. 既存の実装があるという理由だけで、不要な概念を引き継いでいないか。
7. その機能の操作と状態をHost APIに置き、CLIとWebの両方から操作・観測できるか。CLIやWebにドメインの処理を置いていないか。

Phase 1の完了条件は、不要なファイルの数を減らすことそのものではない。**四つの責務だけで構成され、独自の会話管理を必要とせずにエージェントを単発実行でき、安全な外部通信の基盤が検証できる状態**を作ることである。

作業後は、最終的なディレクトリ構成、主要な依存関係、残したものと削除したもの、その判断理由、検証結果を示すこと。未検証事項が残る場合は明記する。

---

## 12. 参考：v2の議論の出発点となった実装

以下は設計の議論に使ったソースコードである。旧Kurumiの実装を再利用する必要が生じた場合や、安全性の保証を確認する場合の参照先とする。

Kurumiについては議論時に確認した `main` のコミット `26a008d497a2b77df01ab41139057cb32f4647f9` を固定している。

- [conversation-tools.ts — MCPによるKurumi固有機能の公開](https://github.com/ashigirl96/kurumi/blob/26a008d497a2b77df01ab41139057cb32f4647f9/packages/agent-runtime/src/turn/conversation-tools.ts)
- [turn.ts — Claude Agent SDKへのMCP登録、エージェント実行](https://github.com/ashigirl96/kurumi/blob/26a008d497a2b77df01ab41139057cb32f4647f9/packages/agent-runtime/src/turn/turn.ts)
- [actions.mjs — kurumi-actionの呼び出し口](https://github.com/ashigirl96/kurumi/blob/26a008d497a2b77df01ab41139057cb32f4647f9/packages/agent-runtime/images/agent-sandbox/opt/kurumi/actions.mjs)
- [codemode.ts — プラグインの読み込み・Action実行・Credential Broker](https://github.com/ashigirl96/kurumi/blob/26a008d497a2b77df01ab41139057cb32f4647f9/packages/agent-runtime/images/connector-sandbox/codemode.ts)
- [slack-channel/message-link.ts — Slack APIを直接利用する経路](https://github.com/ashigirl96/kurumi/blob/26a008d497a2b77df01ab41139057cb32f4647f9/packages/slack-channel/src/message-link.ts)
- [connector-sandbox/package.json — Codemodeの依存バージョン](https://github.com/ashigirl96/kurumi/blob/26a008d497a2b77df01ab41139057cb32f4647f9/packages/agent-runtime/images/connector-sandbox/package.json)
- [Codemode — Slackプラグイン](https://github.com/shift-labs-ai/codemode/blob/main/packages/codemode-plugins/slack/src/index.ts)
- [Codemode — Gmailプラグイン](https://github.com/shift-labs-ai/codemode/blob/main/packages/codemode-plugins/gmail/src/index.ts)

議論時のKurumiは `@shiftlabs/codemode` の `0.48.0` を使用していた。リンク先のCodemodeプラグインは上流の `main` であり、固定バージョンとAPIや機能が完全に一致するとは限らない。再導入時には対象バージョンの仕様と実装を確認すること。

---

## 13. 最後に

Kurumi v2で目指すのは、機能が少ないエージェントではない。機能が増えても、コアの構造と開発者が理解すべき概念が必要以上に増えないエージェント基盤である。

**以前存在していた機能だから復活させるのではなく、必要になったから追加する。**

Kurumiはエージェントの実行環境と安全性に責任を持つ。Codemodeは、その環境でエージェントが利用できる機能の定義・発見・実行の基盤となる。個々の機能はプラグインとして追加され、外部への要求はCredential Gatewayで制御される。

この関係を崩さずに機能を積み上げられる状態が、v2の目指す世界である。

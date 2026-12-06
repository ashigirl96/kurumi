# Kurumi v2 — Vision & Architecture

> Kurumiはエージェントが存在し、安全に動ける環境を提供する。Codemodeはエージェントができることを提供する。

**文書の位置づけ：** v2の設計方針・再構築の出発点（2026-12-07。同日、Host・CLI・Webの分離と操作・観測の開発原則を反映）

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
| Agent SDK | 実行状態、実行結果 | 実装済み（Runの開始・一覧・詳細、実行中・成功・失敗、返事） |
| Connection | 接続先、接続状態 | 接続先は実装済み。接続状態は未実装 |
| Credential Gateway | 通信経路、認可結果、通信履歴 | Runごとの通信履歴（送った要求・断った要求）は実装済み |
| Codemode | プラグイン、利用可能なAction、実行状況 | 未実装 |
| 認可・承認 | 適用された規則、承認待ちの操作 | 未実装 |

資格情報などの機密情報はCLIやWebに露出させない。

---

## 3. 最小構成 — v2の出発点

一度すべてを取り除くことも検討したが、最終的に残したいのは次の四つの責務である。これらは個別の機能ではなく、エージェントが安全に存在できる環境を成立させる基盤である。

| 責務 | 最小限の役割 |
| --- | --- |
| Host | エージェントを起動し、実行環境の準備・停止・後片付けを行う。隔離環境の管理も担う。 |
| Agent SDK | モデルとのやり取りやエージェントの実行を担う。原則としてClaude Agent SDKの既存機能を使用する。 |
| Credential Gateway | 外部への通信を制御する。許可された要求だけを送信し、必要な資格情報を安全に付与する。 |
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
        State["Run の状態（メモリ）"]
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
| connections | `GET /api/connections` 一覧、`GET /api/templates` 雛形、`POST /api/connections` 追加、`DELETE /api/connections/:name` 削除 | `ConnectionRejected`（400）、`ConnectionNotFound`（404） |
| runs | `GET /api/runs` 一覧、`GET /api/runs/:id` 詳細、`POST /api/runs` 開始 | `RunRejected`（400）、`RunNotFound`（404） |

秘密は `POST /api/connections` の本文でだけ受け取り、どの応答にも入れない。Runの状態は `running`・`succeeded`（返事）・`failed`（理由）のタグ付きの共用体で表し、Credential Gatewayの出来事をRunに積む。

ハンドラーはドメインの処理を持たず、Application Serviceに委ねる。

### 4.3 Application Service

`Kurumi`（`apps/host/src/kurumi.ts`）が、Hostのユースケースを提供する唯一のサービスである。HTTP・CLI・Reactに依存しない。Host APIの型（`packages/host-api` のスキーマ）を入出力に使うので、契約とサービスの間に変換の層を置かない。

- Connectionは、今の保管（`packages/connections` の SQLite）に読み書きする。
- Runは、受け付けた時点で `running` として記録して応答し、Hostの寿命に結んだfiberの中で実行する。Hostが止まると、走っているRunを中断し、コンテナ・中継・ネットワーク・Credential Gatewayを片付けてから終わる。
- Runの状態はHostのメモリに持ち、永続化しない。必要になってから永続化を決める。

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

    U->>A: POST /api/runs（プロンプト、Connection名）
    A->>K: startRun
    K->>C: 名指したConnectionの秘密を読む
    K-->>A: Run（running）
    A-->>U: 202 Run
    K->>R: fiberで実行
    R->>G: Runだけのプロキシの資格情報で起動
    R->>S: --internal のネットワークでClaude Code CLIを起動
    S->>G: 外部への要求
    G-->>R: 出来事をRunに積む
    R-->>K: succeeded / failed を記録
    U->>A: GET /api/runs/:id（CLIは1秒ごと、Webは一覧を1秒ごと）
    A-->>U: Run（状態、返事、通信履歴）
```

### 4.5 Host APIの守り

Host APIはConnectionを足し、Runを始められるので、HostはCLIやWebから独立していても、無防備にはしない。

- Hostは `127.0.0.1` だけで待ち、起動のたびに作るトークン（`<Kurumi Home>/host-token`、0600）が無い要求を403で断る。Docker Desktopではどのコンテナからもホストの `127.0.0.1` に届き、`Host` ヘッダーも偽れるため。CLIはトークンをKurumi Homeから読む。
- 自分の番地でない `Host` ヘッダー（DNS rebinding）の要求を403で断る。
- 許したWebの出自（既定は `http://localhost:5173` と `http://127.0.0.1:5173`、`KURUMI_WEB_ORIGIN` で変える）でない `Origin` の要求を403で断る。
- WebのBunのサーバーは、起動時に端末へ出す入場のURL（`<Kurumi Home>/web-token`、0600 から作る）を開いたページが、`x-kurumi-web-token` ヘッダーで入場のトークンを付けた要求だけを中継する。コンテナからはWebのサーバーにも届き、ヘッダーも偽れるため。トークンは出自ごとの `localStorage` に置き、ポートを区別しないクッキーには置かない。
- WebのBunのサーバーは `/api` をHostへ中継し、そのときにトークンを付ける。ブラウザにはトークンを渡さない。ブラウザからは同じ出自に見えるので、HostにCORSを足さない。中継がトークンを付けるので、ほかのサイトのページからの要求はHostの `Origin` の検査と、中継の `Host` ヘッダーの検査で止める。

---

## 5. 最終的に目指す世界 — Codemodeを機能拡張の基盤にする

最小構成が成立した後、Codemodeをその上に導入する。

最終的な目標は、エージェントが能動的に利用する機能の定義・発見・実行を、可能な限りCodemodeのプラグインとActionの形式に統一することである。

Kurumiのコアは、Gmailのメール検索方法やSlackのメッセージ送信方法を知らなくてよい。個々の操作はプラグインが定義し、Kurumiはそれを安全に実行できる環境と制御を提供する。

```mermaid
flowchart TD
    H["Host"] --> A["Agent SDK / Agent Sandbox"]
    A --> B["共通の Action 実行境界"]
    B --> PRE["Before: 実行可否・認可・必要な承認"]
    PRE --> CM["Codemode: プラグインの発見・実行"]

    subgraph Plugins["Codemode Plugins"]
        E["既存プラグイン: Slack / Gmail / Calendar"]
        K["独自プラグイン: Kurumi / その他"]
    end
    CM --> E
    CM --> K
    E --> G["Credential Gateway"]
    G --> C["Connection"]
    G --> API["External APIs"]
    K --> HC["制限された Host 機能の呼び出し"]
    HC --> CORE["Kurumi の必要な内部機能"]
    E -.->|"実行結果"| POST["After: 監査・結果の記録・必要な状態更新"]
    K -.->|"実行結果"| POST
    POST -.->|"結果 / エラー"| A
```

この図では、実行時の主要な呼び出し方向と結果の返却を示している。Before/AfterはKurumiが管理する論理的な実行境界であり、現時点で特定のCodemode APIや新しいミドルウェアパッケージの採用が決まったわけではない。

### 5.1 外部サービスは既存プラグインを再利用する

例えば、Gmailの検索・取得・送信、Slackの検索・投稿・チャンネル操作などは、既存のCodemodeプラグインで提供されているものを優先する。

外部サービスが一つ増えても、HostやCredential Gatewayに、そのサービス固有のActionを登録するコードを毎回追加しなくてよい構造を目指す。認証方式や通信先に固有の対応が本当に必要であれば、その宣言や共通機構を拡張する。

### 5.2 Kurumi自身の機能もプラグインとして表現する

将来、Kurumiに独自の会話管理やスケジュール機能が必要になった場合も、エージェントに対する公開形式を別途MCPで実装するのではなく、Codemodeのプラグインとして表現できないかをまず検討する。

例えば、将来的に以下のようなActionがあり得る。

```typescript
// エージェントから見た呼び出しイメージ。実際のAPIや機能を確定するものではない。
await gmail.message.list({ q: "is:unread" });
await slack.channel.history({ channel: "C123" });
await kurumi.conversation.search({ query: "設計方針" });
await kurumi.schedule.create({ /* 必要な入力 */ });
```

ここで重要なのは、Gmail、Slack、Kurumi固有の機能が同じ形式で発見・実行できることであり、上記の会話やスケジュール機能を必ず実装するという意味ではない。

内部機能は外部APIと異なり、Hostが管理する状態やファイルに触れる可能性がある。外部プラグインが動く隔離環境にHost全体の権限を与えるのではなく、必要な操作だけを公開した制限付きの入口を通じて実行する。実行主体、対象範囲、有効期間などは信頼できる側で決定する。

### 5.3 プラグインの追加だけで機能を拡張できる

機能追加の中心がプラグインになることを目指す。既存プラグインは依存として利用し、必要な独自プラグインだけをKurumi側で実装する。

例えば、論理的には次のような構成が考えられる。

```text
plugins/
  gmail/             # 既存プラグインの参照・設定
  slack/             # 既存プラグインの参照・設定
  google-calendar/   # 既存プラグインの参照・設定
  kurumi/            # 必要になった独自プラグイン
```

このツリーは将来的な管理方法のイメージである。既存プラグインのソースコードをKurumiにコピーする必要はない。Codemodeが標準で提供するプラグインの登録・読み込み方法が利用できるなら、不要なディレクトリや独自の登録機構も作らない。

理想は、新しいプラグインの追加が、その定義・宣言・設定の追加で完結し、通常はコアの変更を必要としない状態である。

### 5.4 エージェントに利用可能な機能を最初から知らせる

現状の `kurumi-action list` や `describe` のように、モデルが毎回何を利用できるかを調べなければならない方式だけに依存しない。

プラグインの定義と、当該エージェントに許されたConnectionや機能を基に、利用可能なActionの名前、説明、必要に応じた入力スキーマを自動生成し、モデルに渡すコンテキストに展開する。

```mermaid
flowchart LR
    P["プラグインの定義"] --> L["利用可能な Action 一覧の生成"]
    C["Connection / 利用可能な権限"] --> L
    L --> I["モデルのコンテキスト"]
    I --> A["Agent"]
    A --> X["共通の Action 実行境界"]
```

これによって、エージェントは余分な検索を行わず、自分ができることを把握した状態で仕事を始められる。

すべての入力スキーマを常に展開するか、名前と概要だけを先に渡し、詳細を必要に応じて取得するかは、トークン消費、モデルの発見精度、機能数に応じて判断する。Claude Agent SDKのセッション中に動的な情報をどう更新するかも検証する。

なお、コンテキストに表示されていることは実行許可を保証しない。実際の認可は、実行時点の権限と要求内容に基づいて信頼できる側で行う。資格情報自体をコンテキストに含めてはならない。

---

## 6. Codemodeの前後をKurumiが制御する

Kurumiの役割は、外部サービスのAPIを自分で再実装することではなく、Actionを安全に実行し、その結果をシステムとして適切に扱うことである。

```mermaid
sequenceDiagram
    participant A as Agent
    participant W as Action実行境界
    participant M as Codemode / Plugin
    participant G as Credential Gateway
    participant C as Connection
    participant E as External API

    A->>W: Actionと入力を渡す
    W->>W: Before：主体・入力・利用権限を確認
    W->>M: 許可したActionを実行
    M->>G: 外部への具体的な通信要求
    G->>C: 接続情報・資格情報を解決
    G->>G: 宛先・要求内容の認可／必要な承認
    G->>E: 資格情報を付与して送信
    E-->>G: 応答
    G-->>M: 応答（秘密情報を露出しない）
    M-->>W: Actionの結果またはエラー
    W->>W: After：結果・実行状態を記録
    W-->>A: 結果または適切なエラー
```

### 6.1 Before：実行前

Action名、入力、呼び出し主体、使用するConnection、実行可能な範囲などを確認する。Action単位で判断できる拒否や承認は、可能であればこの境界で処理する。

複数Actionを含むコードを実行する場合も、コード全体を一度承認しただけで個別のActionが自由に動ける設計にはしない。個々のAction実行に対して、必要な制御を適用できることが望ましい。

### 6.2 Credential Gateway：外部通信時

Actionの実行前チェックと、外部への具体的な通信の認可は別の役割である。

一つのActionが複数のAPIリクエストを発行することもあれば、実際の宛先や要求内容がActionの実行中に初めて判明することもある。そのため、Action名やプラグインの `read` / `write` という宣言だけを信頼して、外部通信を許可してはならない。

Gatewayは、通信が行われる時点で、実際の宛先、メソッド、パス、必要に応じて本文などを確認する。承認が必要な場合は、モデルの説明だけではなく、実際に行われる操作を根拠に判断できるようにする。

エージェントと外部プラグインに本物の資格情報を渡さず、信頼できる側で必要なときだけ付与する。また、隔離やネットワーク制御によってGatewayを迂回できないことを保証する。

### 6.3 After：実行後

Actionの結果、失敗、拒否、外部操作の成否が不明な場合などを適切に扱う。必要に応じてKurumi側で監査記録やDBへの保存、状態更新を行う。

ただし、すべての結果を無条件にDBへ保存する必要はない。何を保存するかは実際の要求から決める。監査情報に資格情報や不要な私的データを残さないことにも注意する。

外部サービスへの書き込みが成功した後にKurumi側の保存が失敗する可能性もある。外部の副作用をDBトランザクションのように巻き戻せるとは限らない。結果が不明な操作を安易に再試行せず、必要に応じて重複防止や復旧方法を設計する。

### 6.4 実装に先立って確認すること

このBefore/After構造は設計上の意図であり、Codemodeの既存フックだけで実現できることが確認済みという意味ではない。

Codemodeの `connectionProvider`、`credentialBroker`、Action実行時のイベント・フックなどを調査し、どこまで標準機構を利用できるかを確認する。もし不足する場合にのみ、Kurumi側の薄いラッパーや必要最小限の拡張を検討する。

複数のActionを含むコード、内部プラグイン、失敗時の挙動まで含めて制御が成立するかを検証することが重要である。Codemodeをラップするためだけに、独自の汎用フレームワークを新たに作ることは目的ではない。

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
    V3["Phase 3: 実行境界と安全性の検証"]
    V4["Phase 4: 必要なプラグイン・機能を追加"]
    V0 --> V1 --> V15 --> V2 --> V3 --> V4
```

これは暫定的な順序であり、実装の詳細や全機能の復活を約束するロードマップではない。Phase 2で実サービスへのアクセスを許可する前に、Phase 1で維持するGatewayの制御に加え、必要な実行時の認可境界が成立していることを確認する。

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

既存のプラグイン読み込み・Action実行の機構を調査し、最小限の統合を試す。この段階では、テスト用の安全なActionや通信先でプラグインの読み込み・発見・実行が成立することを確認する。

以前の `kurumi-action` やConnector Sandboxをそのまま復元することは前提としない。ただし、旧実装が持っていた有効な隔離や安全性の保証は、必要に応じて新しい構造にも引き継ぐ。

### Phase 3：実行前後を制御できるようにする

標準のCodemodeの機構を活用しながら、必要な実行前後の制御、権限チェック、Gatewayとの連携、監査・記録を成立させる。外部プラグインがGatewayを迂回できないことも検証する。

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

CLIとWebはHostのパッケージに依存しない（CLIの試験だけが、本物のHostを起こす補助を使う）。将来の `actions`（Codemodeとの統合・実行境界）や `plugins` は、必要になった時点で足す。空のパッケージは作らない。

パッケージ分割は、依存関係の方向、変更単位、隔離境界、テストの必要性などを理由として決める。責務が異なることだけを理由に独立したパッケージやサービスへ分けない。

---

## 10. 現時点の決定と未決定事項

### 合意している方向性

- `main` を維持し、`v2` で最小構成から再構築する。
- 既存の機能、独自のデータモデル、既存データの互換性を維持することを前提としない。
- Host、Agent SDK、Credential Gateway、Connectionの四つの責務を最初の基盤とする。
- 将来的にはCodemodeを機能拡張の中心に据え、既存プラグインを積極的に再利用する。
- 機能の発見と実行の入口を統一し、Kurumi固有の処理はできる限り共通の実行境界に集約する。
- 安全性を犠牲にして構造を単純化しない。
- HostはCLIとWebから独立したサーバーで、唯一の実行主体である。Credential GatewayはHostのプロセスの中でRunごとに起こし、ConnectionはHostが保管する。
- CLIとWebは同じHost API（EffectのHttpApi）のクライアントで、ドメインの処理・状態・永続化を持たない。
- 機能と、それを操作・観測する仕組みをセットで作る。

### まだ決めていないこと

- Runの状態と通信履歴を永続化するか。今はHostのメモリにあり、Hostを止めると消える。
- Hostの状態の変化をCLIとWebへ押し出すか（今は問い合わせを繰り返す）。
- Codemodeの標準APIだけで、Action単位の前後処理や内部機能の呼び出しをどこまで実現できるか。
- Codemodeとサンドボックスの具体的な配置、既存のConnector Sandboxの隔離方式をどこまで再利用するか。
- Action一覧をどの粒度で、どのタイミングでモデルのコンテキストに展開するか。
- 実行結果や監査記録の永続化方式。DBの有無・スキーマ・マイグレーションは要求から決める。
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

Kurumiはエージェントの実行環境と安全性に責任を持つ。Codemodeは、その環境でエージェントが利用できる機能の定義・発見・実行の基盤となる。個々の機能はプラグインとして追加され、共通の実行境界の内側で制御される。

この関係を崩さずに機能を積み上げられる状態が、v2の目指す世界である。

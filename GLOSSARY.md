# Kurumi

1 人の利用者のために、チャットから届いた依頼を隔離された環境のエージェントに処理させ、結果を返す個人用のエージェント基盤。

## エージェントと会話

**Agent（エージェント）**:
指示と権限をひと組にした、依頼を処理する主体で、情報と権限を共有し隔離する単位。
1 つの Instance に属し、自分の作業場所、記憶、使ってよい資格情報の割り当てを持つ。
_Avoid_: agent group、bot

**Channel（チャンネル）**:
1 つのエージェントに属する、チャットサービスとの接続 1 つ。Slack では 1 つの app に当たる。
_Avoid_: adapter、platform

**Conversation（会話）**:
チャンネル上の 1 つのやり取りの場。チャットの部屋やスレッドに当たる。
_Avoid_: messaging group、chat、room

**Participation（参加）**:
エージェントが会話に加わっていること。チャンネルの側の仕組みで決まり、Slack では bot の招待と退出で決まる。
_Avoid_: membership、wiring、routing

**Access（利用許可）**:
1 つのエージェントと 1 つの会話の組について、誰の受信メッセージでエージェントを動かすかを利用者が決めたもの。未許可、利用者のみ、全員のいずれか。DM ではいつも利用者のみ。
_Avoid_: permission、allowlist、ACL

**Session（セッション）**:
1 つの会話で、1 つのエージェントが文脈を持ち続ける単位。同じエージェントの別の会話とは、文脈も実行の状態も共有しない。
_Avoid_: thread、wiring

**Workspace（作業場所）**:
1 つのエージェントが持ち、そのエージェントが処理するすべての会話で使うファイルの置き場。Session が新しくなっても残る。
_Avoid_: workdir、sandbox、group folder

**Memory（記憶）**:
エージェントが自分で書き、そのエージェントのすべての会話の文脈に入る知識。作業場所の中に置き、利用者が管理する設定とは別に扱う。
_Avoid_: auto memory、notes、knowledge base

**Turn（ターン）**:
エージェントが入力を受けてから、受け取ったすべての受信メッセージに答え終えるまでの 1 回の処理。処理の途中で届いて受け取った受信メッセージも、そのターンに含める。
_Avoid_: run、query

**Interrupted Turn（中断されたターン）**:
利用者の停止、Kurumi の停止、エージェントの環境の異常な終わりのいずれかで、受け取った受信メッセージに答え終える前に止まったターン。やり直さず、止まったことを利用者に知らせる。
_Avoid_: failed turn、crashed turn

**Approval Request（承認依頼）**:
エージェントの操作を進めてよいか、ターンの途中で利用者に尋ねるもの。利用者の返事はこの依頼への答えであり、エージェントへの受信メッセージではない。
_Avoid_: permission prompt、confirmation

## メッセージ

**Inbound Message（受信メッセージ）**:
会話からエージェントに届くメッセージ。
_Avoid_: messages_in、input

**Outbound Message（送信メッセージ）**:
エージェントから会話へ返すメッセージ。
_Avoid_: messages_out、reply、output

## 境界

**Credential Gateway（資格情報ゲートウェイ）**:
エージェントの外への通信をすべて受け、許可した宛先にだけ、そのエージェントに割り当てた本物の資格情報を差し込んで通すもの。エージェントは本物の資格情報を持たず、ほかのエージェントの資格情報も使えない。
_Avoid_: proxy、vault、OneCLI

**Credential（資格情報）**:
Kurumi が外のサービスに自分を証明するための 1 つ以上の値と、その名前と種類のひと組。種類は、モデルのトークン、GitHub のトークン、Slack の app（app-level のトークンと bot のトークンの組）のいずれか。Kurumi Home ごとの 1 つの台帳で管理し、同じ Kurumi Home のどの Instance からも使える。
_Avoid_: secret、token、key

## 運用

**Kurumi Home（Kurumi ホーム）**:
1 つの台帳と、そこに属する Instance 群を持つ置き場所。本番の Release か 1 つの worktree の、どちらか 1 つのコードの系統だけが扱う。
_Avoid_: data dir、environment、profile

**Release（リリース）**:
main の 1 つの commit から作った、書き換えないコード・依存・Bun のひと組。本番の CLI と Host は、いつも同じ Release で動く。
_Avoid_: deploy、build、version、app worktree

**Instance（インスタンス）**:
1 つの Kurumi Home に属し、自分の置き場所を持ち、1 つの Kurumi のホストとして動くもの。本番も開発も同じ扱いで、別々の Instance なら同時にいくつも動かせる。同じ Instance は同時に 1 つしか動かない。チャンネルとの接続と会話の記録を持ち、その中で Agent が依頼を処理する。
_Avoid_: environment、home、deployment

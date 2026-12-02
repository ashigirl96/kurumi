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
チャンネル上の 1 つの時系列のやり取りの場で、Session を同時に最大 1 つ持つ。DM の本流、チャットの部屋、スレッドのそれぞれが 1 つの会話に当たる。
_Avoid_: messaging group、chat、room

**Parent Conversation（親の会話）**:
スレッドではない会話。チャットサービスの DM や部屋そのものに当たり、そこから分かれたスレッドを持つ。
_Avoid_: root、top-level

**Thread（スレッド）**:
親の会話の 1 つのメッセージから分かれた会話。スレッドの中にさらにスレッドを作れるかは、チャットサービスによる。
_Avoid_: child conversation、subthread

**Joined Thread（加わったスレッド）**:
メンションの無い発言もエージェントに届くスレッド。DM と流れの型の部屋ではすべてのスレッドが、スレッドの型の部屋ではエージェントがメンションされたか発言したスレッドが当たる。一度加わると、加わったままである。
_Avoid_: sticky thread、subscribed thread、engaged thread

**Conversation Style（会話の型）**:
親の会話ごとに利用者が決める、エージェントがどの受信メッセージで動き、どこで答えるかの型。流れ（`timeline`）とスレッド（`threads`）のいずれかで、DM はいつも流れである。型を変えても、それまでの会話、Session、会話履歴は残る。
_Avoid_: mode、routing、policy

**Participation（参加）**:
エージェントが会話に加わっていること。チャンネルの側の仕組みで決まり、Slack では bot の招待と退出で決まる。
_Avoid_: membership、wiring、routing

**Access（利用許可）**:
1 つのエージェントと 1 つの親の会話の組について、誰の受信メッセージでエージェントを動かすかを利用者が決めたもの。未許可、利用者のみ、全員のいずれか。DM ではいつも利用者のみ。スレッドは親の会話の利用許可に従う。メンションの無い発言を残す会話では、許されない人の発言も参考として会話履歴に残り、エージェントに見える。ただし、その発言はエージェントを動かさず、その人の指示に従う根拠にもならない。
_Avoid_: permission、allowlist、ACL

**Session（セッション）**:
1 つの会話で、1 つのエージェントが文脈を持ち続ける単位。同じエージェントの別の会話とは、文脈も実行の状態も共有しない。
_Avoid_: wiring

**Workspace（作業場所）**:
1 つのエージェントが持ち、そのエージェントが処理するすべての会話で使うファイルの置き場。Session が新しくなっても残る。
_Avoid_: workdir、sandbox、group folder

**Memory（記憶）**:
エージェントが自分で書き、そのエージェントのすべての会話の文脈に入る知識。会話の中でエージェントが書くほか、整理のターンが会話履歴から統合する。作業場所の中に置き、利用者が管理する設定とは別に扱う。
_Avoid_: auto memory、notes、knowledge base

**History（会話履歴）**:
エージェントが加わった会話の、受信メッセージと送信メッセージの本文を Kurumi が残したもの。会話の内容の正本である。
_Avoid_: archive、log、transcript

**Transcript（会話記録）**:
Session の文脈として Claude Code が書く記録。文脈を続けるための写しで、正本ではない。
_Avoid_: history、log

**Turn（ターン）**:
エージェントが入力を受けてから、処理を終えるまでの 1 回の実行。受信メッセージに答えるターンでは、処理の途中で届いて受け取った受信メッセージもそのターンに含め、受け取ったすべてに答え終えるまで続く。
_Avoid_: run、query

**Skip（見送り）**:
エージェントが受信メッセージを読んだうえで、送信メッセージを返さないと決めること。ターンは正常に終わり、中断や失敗とは別に扱う。DM でも選べる。
_Avoid_: silence、no-reply、ignore

**Maintenance Turn（整理のターン）**:
受信メッセージを持たず、Memory の統合などの整理だけを行うターン。チャットには何も送らず、整理に要る能力だけを持つ。
_Avoid_: background job、cron run

**Interrupted Turn（中断されたターン）**:
利用者の停止、Kurumi の停止、エージェントの環境の異常な終わりのいずれかで、エージェントが実行を始めた後、処理を終える前に止まったターン。やり直さず、受信メッセージに答えるターンなら止まったことを利用者に知らせる。エージェントが実行を始める前に止まったターンは、これに当たらない。
_Avoid_: failed turn、crashed turn

**Working Indicator（作業中の表示）**:
受信メッセージに答えるターンが走っている間、チャットサービスがその会話に出す表示。利用者はここからターンを止められる。ターンが終わるか止まると消える。Slack では agent_view のセッションに当たり、スレッドの根か、本流ではターンを動かした受信メッセージに付く。
_Avoid_: session、typing indicator、status

**Branch（分岐）**:
親の会話の会話履歴のうち、分岐の時点までを文脈として、スレッドの Session を始めること。分岐の時点は、スレッドの根のメッセージの直前か、エージェントが分岐を決めたターンの終わりである。スレッドの内容は、親の会話へ自動では戻らない。
_Avoid_: fork、split

**Rebuild（組み直し）**:
Session の文脈をそのまま続けられないときに、会話履歴から新しい Session の文脈を作ること。その会話の最後のやり直しより後の分だけを使い、スレッドでは分岐で引き継いだ親の会話の分も使う。止まったターンをもう一度動かすことではない。
_Avoid_: restore、recovery、retry

**Reset（やり直し）**:
1 つの会話の Session を終え、次の受信メッセージから何も引き継がない新しい Session で始めること。それまでの会話履歴は残って参照できるが、組み直しにも分岐にも使わない。その会話のスレッドの Session には触れない。
_Avoid_: clear、new session、restart

**Handoff（引き継ぎ）**:
エージェントが分岐を決めたときに、親の会話のターンからスレッドの最初のターンへ渡す入力。利用者の受信メッセージではない。
_Avoid_: seed、synthetic message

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

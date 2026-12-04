# 添付ファイルの受け渡し

利用者が Slack の発言にファイルを付けると、Host はファイルの参照（名前・種類・Slack の file id）を受信の行に残す。ターンがその受信を受け取るとき、許された人の発言の添付だけを Slack から取り込み、コンテナの `/attachments/<受信の id>-<番号>/` に読み取り専用で見せる。置き場はターンの終わりに消える。エージェントは `attach_file`（答えに付ける）か `send_message` の `files`（途中経過に付ける）で、コンテナの中のファイルを Slack へ上げられる。上げるファイルの Host の写しは、送信メッセージが届くか諦めるまで残り、その後に消える。

## Sub-features

- `attach-receive` 利用者の DM の添付ファイルを、エージェントが中身まで読んで答える。
- `attach-image` 画像の添付を、エージェントが Read で見て答える。
- `attach-turn-only` 前のターンの添付は、次のターンの `/attachments` に無い。
- `attach-send` エージェントが作ったファイルが、答えと同じ会話とスレッドに上がる。
- `attach-cleanup` ターンと配達の後に、`turn-attachments/` と `outbox/` が空になる。

## How to get to it (user POV)

- Slack の DM かチャンネルの発言に、ファイルを付けて送る。
- エージェントにファイルを作って送るよう頼む。

## Driving it with verify-kurumi

Preconditions:

- `up.sh` 直後の run。`D=<空の作業ディレクトリ>` に、決まった言葉を書いた `note.txt` と、赤一色の PNG `square.png` を置く。

- **中身を読んで答える。** `bun $S "$RUN" dm --file $D/note.txt "添付したファイルに書かれた秘密の言葉を、その言葉だけで答えてください。"`、`bun $S "$RUN" wait <その言葉>`。その言葉の投稿が返る。`bun $S "$RUN" downloads` が `{"id":"FV...","withBotToken":true}` を出す。`sqlite3 "$RUN/home/kurumi.db" "select attachments from inbound_messages"` は `[{"name":"note.txt","type":"text/plain","ref":"FV...","size":...}]`。会話記録（`$RUN/home/agents/kurumi/sessions/*/cfg/projects/-work/*.jsonl`）の入力に `"path":"/attachments/1-0/note.txt"` があり、`Read` がそのパスを読んでいる。
- **画像。** `N=...` で数を控え、`bun $S "$RUN" dm --file $D/square.png "添付した画像は何色一色ですか。色の英単語 1 語だけで答えてください。"`、`bun $S "$RUN" wait red --since $N`。
- **ターンの間だけ。** 画像のターンの会話記録で、エージェントが `/attachments` を見たなら `2-0/square.png` だけがあり、`note.txt` は無い。
- **送る。** `N=...`、`bun $S "$RUN" dm "/work/greeting.txt に 'hello from kurumi' と 1 行だけ書き、attach_file でそのファイルを答えに付けて、答えの本文は「付けました」とだけ書いてください。"`、`bun $S "$RUN" wait 付けました --since $N`。`bun $S "$RUN" uploads` が `{"name":"greeting.txt","bytes":18,"sha256":"<printf 'hello from kurumi\n' | shasum -a 256 と同じ>","channel":"D1","thread_ts":"<答えと同じ>"}` を出す。
- **片付け。** `ls -A "$RUN/home/agents/kurumi/turn-attachments" "$RUN/home/agents/kurumi/outbox"` が両方とも空。
- **証明。** `slack.jsonl` の `file`→`sent`→`post` の組、`uploads` と `downloads` の出力、上の DB と会話記録の行を `$RUN/evidence/attachments.txt` に書く。

## Gotchas

- `wait` の正規表現は JavaScript の `RegExp` で、大文字と小文字は区別しない。`(?i)` を付けると偽の Slack が HTML のエラーを返す。
- DM の型の既定は `threads` なので、DM の発言はそれぞれ別のスレッドになる。後のスレッドは親の会話の発言を引き継ぐので、エージェントが前の発言の添付（参照だけ見える）を探すことがある。
- 偽の Slack は `http://127.0.0.1` なので、Host は `KURUMI_SLACK_API_BASE` の宛先にだけ、`files.slack.com` と同じくトークンを付ける。本物の Slack の Connect・外部ファイル・`files:read` の無い app は、偽の Slack では確かめられない（`real-slack` で確かめる）。
- 2026-12-04 に 5 つとも通した（haiku）。

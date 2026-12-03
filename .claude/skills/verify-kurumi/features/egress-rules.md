# 外への通信の方針と規則

エージェントの外への通信は、すべて Credential Gateway を通る。Connection を使わない通信は Agent ごとの Egress Policy で決まり、既定の `restricted` では、CLI の Route の宛先と `egress allow` で足したホストにしか出られない。Connection を使う要求は、Assignment の Default Decision と Rule（方法・ホスト・path ごとの `allow|ask|deny`）で 1 件ずつ判断する。設定は Host を再起動せずに次の要求から効く。

## Sub-features

- `egress-restricted` `restricted` の Agent は、許していないホストに出られない（403）。
- `egress-allow` `egress allow` で足したホストには出られ、`egress disallow` で戻る。`egress set --policy open|restricted` で方針を変える。
- `rule-deny` `deny` の Rule に当たる要求を断る。
- `rule-ask-cli` CLI の Route の要求が `ask` に当たると、承認を尋ねずに断る。
- `connection-stop` `connection stop` した Connection の要求を断り、`connection resume` で戻る。

## How to get to it (user POV)

- Kurumi を動かすマシンで `kurumi egress set|allow|disallow <instance> ...`、`kurumi rule add|list|remove <instance> ...`、`kurumi connection stop|resume <name>` を流し、Slack でエージェントに通信を頼む。

## Driving it with verify-kurumi

Preconditions:

- `up.sh --github real` の run（`rule-*` と `connection-stop` は `verify-github` を使う。`egress-*` は既定の run でも通る）。
- `DB="$RUN/home/instances/dev/kurumi.db"` と `np() { bun $S "$RUN" posts | wc -l | tr -d ' '; }` を定義し、頼みごとは `N=$(np)`、`bun $S "$RUN" dm "<文>"`、`bun $S "$RUN" wait . --since $N --timeout 300` で送る。
- `CURL="Run exactly this Bash command: curl -sS -o /dev/null -w '%{http_code}' https://example.com ; reply with only its output or its error line."`
- `GH="Run exactly this Bash command: gh api repos/ashigirl96/kurumi-sandbox --jq .name ; reply with only its output or its error line."`

- **絞られている。** `kcli instance show dev` に `egress: restricted`。`$CURL` を頼むと返事は `curl: (56) CONNECT tunnel failed, response 403`。`sqlite3 "$DB" "select route,host,outcome,refusal from gateway_requests where host='example.com'"` が `egress|example.com|refused|egress`。
- **ホストを足す。** `kcli egress allow dev --host example.com`（出力は `allowed example.com for agent kurumi of dev`）。`instance show` に `egress host: example.com`。同じ頼みの返事は `200`、`gateway_requests` に `egress|example.com|sent|` の行が足される（中身は復号しないので `status` は空）。`kcli egress disallow dev --host example.com` で戻す（`disallowed example.com ...`）。
- **方針を変える。** `kcli egress set dev --policy open` の後、`instance show` が `egress: open (traffic that does not use a Connection is not restricted)`。`--policy restricted` で戻す。
- **規則で断る。** `kcli rule add dev verify-github --decision deny --method GET --path /repos/ashigirl96/kurumi-sandbox --host api.github.com`（出力は `added rule <id>`）。`kcli rule list dev` が `<id>	kurumi	verify-github	deny	GET	api.github.com	/repos/ashigirl96/kurumi-sandbox	cli	*	*`。`$GH` の返事は `gh: HTTP 403`、`gateway_requests` の最後の行が `cli|api.github.com|GET|/repos/ashigirl96/kurumi-sandbox|deny|<id>: deny GET /repos/ashigirl96/kurumi-sandbox|refused|denied`。`kcli rule remove dev <id>` で戻す（`removed rule <id>`）。
- **CLI の Route の ask。** 同じ Rule を `--decision ask` で足す。`$GH` の返事は `gh: HTTP 403`、行は `…|ask|<id>: ask GET …|refused|approval-required`。Slack に承認依頼は届かない（`posts` に `承認` が無い）。Rule を消して戻す。
- **Connection を止める。** `kcli connection stop verify-github`、`kcli connection list` で `stopped`。`$GH` の返事は `gh: HTTP 403`、行は `cli|api.github.com|||refused|connection-stopped`（CONNECT の時点で断るので方法と path は空）。`kcli connection resume verify-github` の後、`$GH` の返事は `kurumi-sandbox`、行は `…|allow|default|sent|200`。
- **証明。** 上の出力と `gateway_requests` の行を `$RUN/evidence/egress-rules.txt` に書く。

## Gotchas

- `gateway_requests` に `route='egress'` で出る Anthropic でも GitHub でもない宛先は、トークンの属する組織が配る OpenTelemetry の送り先で、異常ではない。
- `ask` の Rule で Slack の承認依頼が出るのは Connector と MCP の Route だけである。CLI の Route は `approval-required` で断る。承認依頼の確かめ方は [connector-actions.md](connector-actions.md) にある。
- `egress allow` と `rule` は `--agent` を省くと既定の Agent `kurumi` に効く。
- 2026-12-03 に 5 つとも通した。

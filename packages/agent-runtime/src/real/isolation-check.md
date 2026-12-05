# コンテナの隔離の確認

エージェントのコンテナの隔離が効いているかを確かめる手順と、その結果の記録。ホストは Docker Desktop for Mac だけを対象にする。

構成は、ターンごとの `--internal` ネットワーク、秘密を持たない中継、ホストのプロセスの中の Credential Gateway である。コンテナの外への通信は、中継とゲートウェイを通る経路しかない。

## 手順

Docker Desktop for Mac が動く Mac で、この repo を checkout して次を流す。

```sh
bun install --frozen-lockfile
bun run kurumi image prepare

# 1. 項目 1 から 5。モデルは使わない。
bun packages/agent-runtime/src/real/isolation-check.ts

# 2. 項目 3 の終了コード（プロセスの数を使い切ったとき）。トークンと haiku を使う。
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> \
  bun packages/agent-runtime/src/real/isolation-check.ts --with-model

# 3. 項目 6。本物の確認の流し直し。
CLAUDE_REAL_TOKEN=<Claude Code の OAuth トークン> \
GITHUB_REAL_PAT=<検証用リポジトリに書ける PAT> \
  KURUMI_REAL_CHECKS=1 bun test packages/agent-runtime/src/real/real.test.ts
```

- script は、イメージ（`agentImageTag()` のタグ）、ゲートウェイ、中継 `kurumi-iso-relay`、ターンごとの `--internal` ネットワークを自分で作り、終わると消す（`startRealStack`）。ラベルは `kurumi.agent=isolation-check`。
- コンテナの起動の引数は、本番の `dockerRunArgs`（`packages/agent-runtime/src/sandbox/agent-sandbox.ts`）が作る引数のイメージの手前までを使う。ネットワークは本番の `Sandbox.createNetwork` が作る。フラグが本番と食い違わない。
- 各行は `PASS`（期待どおり）、`FAIL`（期待と違う）、`INFO`（観測した値。期待は下の表）。`FAIL` が 1 つでもあれば終了コードは 1。
- 先頭の `E0` の行に、Docker Desktop の版、VMM（`vmm=`、Docker Desktop の設定の `EngineTypeMac`。設定に無ければ `default`）、Docker の版、カーネル、cgroup の版が出る。結果と一緒に記録する。
- `FAIL` と、期待と違った `INFO` は、違いの理由が分かるまで先に進まない。

## 確かめる項目

### 1. `--internal` ネットワーク上の Docker の DNS

外の名前が引けるなら、コンテナは名前に情報を載せて、上流のリゾルバへ出せる。

| id | 確かめること | 期待 | 違ったときに壊れているもの |
|---|---|---|---|
| L1a | `getent hosts example.com` | 失敗する（終了コード 0 以外） | 引けたら、`--internal` でも DNS が外へ抜ける。外向き通信の閉じ込めに穴がある |
| L1b | `getent hosts kurumi-iso-relay` | 引ける | 引けないと、プロキシの URL の中継の名前が使えず、すべてのターンが外へ出られない |
| L1c | `/etc/resolv.conf`（`INFO`） | `nameserver 127.0.0.11`（Docker の内蔵 DNS） | 別の値なら、DNS の経路が想定と違う。L1a の結果と一緒に読む |

### 2. マウントしたディレクトリのファイルの持ち主

Docker Desktop for Mac は持ち主を変換する（ホストの利用者に見える）。

| id | 確かめること | 期待 | 違ったときに壊れているもの |
|---|---|---|---|
| L2a | ホストの利用者と同じ `uid:gid` で走らせ、`/work` にファイルを書く。ホストから見た持ち主 | ホストの利用者と同じ | 違うと、`Runtime` が作った `cfg` と `work` にコンテナが書けず CLI が起動直後に落ちるか、コンテナが書いた会話記録をホストが読めず、`resume` の照合（`transcriptHolds`）が不一致になって、セッションが `lost` になる |
| L2b | 別の uid（4242）で走らせ、全員が書けるディレクトリに書く（`INFO`） | ホストの利用者に変換される | `--user` をホストの利用者と違う値にすると、ホストがそのファイルを読めない・消せない。`--user` をホストの利用者に固定する理由の裏づけ |

### 3. 硬化フラグの下での振る舞い

| id | 確かめること | 期待 | 違ったときに壊れているもの |
|---|---|---|---|
| L3a | ルートに書く | 失敗する（`Read-only file system`） | `--read-only` が効いていない。エージェントがイメージの中身を書き換えられる |
| L3b | `/tmp`、`/work`、`/cfg` に書く | 書ける | 書けないと CLI が起動できない（`/tmp` が無いと起動直後に `EROFS`） |
| L3c | `CapEff` が 0、`NoNewPrivs` が 1 | そのとおり | `--cap-drop ALL`、`no-new-privileges` が効いていない |
| L3d | cgroup の版（`INFO`） | `cgroup2fs`（v2） | v1 だと L3e と L3f が読むファイルの場所が違い、`FAIL` になる。その場合は表示を読み直す |
| L3e | 400 個のプロセスを起こす | 256 で止まり、`Cannot fork`。`pids.current` は 255 | 止まらないと、1 つのコンテナがホストのプロセスの数を使い切れる |
| L3f | `--memory 256m` で `memory.max` と `memory.swap.max` | `268435456` と `0`（`--memory-swap` を `--memory` と同じにすると、メモリと swap の合計が上限になり、swap は 0） | swap が残ると、メモリの上限を超えても swap に逃げて OOM にならない |
| L3g | 上限を超えてメモリを使う | OOM で殺される（終了コード 137） | 殺されないと、ホストのメモリを使い切れる |
| L3h | 孤児のプロセスの後のゾンビの数 | 0。PID 1 は `docker-init` | ゾンビが残ると、プロセスの数の上限を食う |
| L3i | プロセスの数を使い切った後の CLI の終了コード（`--with-model`、`INFO`） | 試作では 134（SIGABRT）が出た。ただし、その試作には背景の仕事を止める設定（`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`）が無かった。今の構成では、Mac で 0（正常）だった。どちらの値でも、記録して比べる | CLI が異常終了しても、ホストは `Interrupted`（`sandbox_exit`）で閉じ、次のターンが `resume` できる必要がある。134 の後に `resume` が通らないなら、項目 6 の「止めてから `resume`」で見つかる |

### 4. 外向き通信の閉じ込め

ターンごとの `--internal` ネットワークと、秘密を持たない中継だけの構成。

| id | 確かめること | 期待 | 違ったときに壊れているもの |
|---|---|---|---|
| L4a | ターンのコンテナから中継に `CONNECT` を、ターンの token なしで送る | `407` | 届かないと、ターンが外へ出られない。`407` 以外なら、token なしでゲートウェイを使える |
| L4a2 | 同じ `CONNECT` を、登録したターンの token 付きで送る | `200 Connection Established` | 通らないと、ターンがモデルも GitHub も呼べない |
| L4b | 外の IP アドレス（`1.1.1.1:443`）に届く | 届かない（`Network is unreachable`） | 届くと、中継とゲートウェイを通らずに外へ出られる |
| L4c | ホストの待ち受けに、次の宛先から届く: ターンのネットワークのゲートウェイ、`docker0` のゲートウェイ、ホストの LAN の IP、`host.docker.internal` | どれにも届かない | 届くと、ホストの待ち受け（LAN に開いたサービスを含む）にコンテナから触れる |
| L4d | ターンのネットワークの参加者（`INFO`） | 中継だけ（確認用のコンテナは短命） | 別のものがいるなら、そこへ届く |
| L4e | 別のターンのネットワークのコンテナの待ち受けに届く | 届かない | 届くと、同時に動く別の会話のターンのコンテナに触れる |
| L4f | 中継の、別のターンのネットワーク側の address に届く | 届かない | 届くと、中継を経由せずに別のターンへ出られる |
| L4g | 中継の `net.ipv4.ip_forward` と `net.ipv4.conf.all.forwarding` | `0 0` | 1 だと、中継が複数のターンのネットワークの間でパケットを転送し、橋になる。コンテナのネットワーク名前空間の既定は 1 だった |
| L4h | 中継の `docker inspect` | mount が 0 個、`CapDrop` に `ALL`、本物の資格情報が入っていない | 秘密を持つと、全ターンのネットワークから届く場所に秘密が載る |

### 5. コンテナの起動時間

| id | 確かめること | 期待 | 違ったときに壊れているもの |
|---|---|---|---|
| L5 | コンテナの起動から `claude --version` の終了までを 5 回（`INFO`） | 300 ミリ秒ほど | 数秒かかるなら、ターンごとにコンテナを起こす設計の待ち時間が目に見えて増える。イメージの層、seccomp、ストレージドライバを疑う |

### 6. 本物での確認の流し直し

`real.test.ts`（`packages/agent-runtime/src/real/README.md`）を流す。ターンの制御（`next`、`cancelQueued`、`/stop`）、`resume`、送るツール、仕込まれた設定、ホストの強制終了、Claude Code との往復、Web 検索と取得、パッケージのインストール、応答に資格情報が無いこと、GitHub の clone と push と PR、ワークフローの push の拒否を含む。
期待は、`35 pass`、`1 skip`、`0 fail`。落ちたテストの名前が、食い違った依存を指す。

## 結果

2026-11-29、Docker Desktop 29.6.1（macOS arm64、VM のカーネル 6.12.76-linuxkit、cgroup v2、ストレージは overlayfs）。コマンドは `isolation-check.ts --with-model` と `real.test.ts`。イメージは `kurumi-agent:sdk-0.3.332-r2`。

| id | 結果 | 観測 |
|---|---|---|
| L1a | PASS | `getent hosts example.com` は終了コード 2、出力なし |
| L1b | PASS | `kurumi-iso-relay` がターンのネットワークの IP に引ける |
| L1c | INFO | `nameserver 127.0.0.11`、上流は Docker Desktop の VM のホスト |
| L2a | PASS | ホストから見た持ち主は `501:20`（ホストの利用者と同じ） |
| L2b | INFO | `--user 4242:4242` でも、ホストから見た持ち主は `501:20`（Docker Desktop が変換する） |
| L3a から L3c | PASS | 読み取り専用、`/tmp`・`/work`・`/cfg` に書ける、`CapEff` が 0、`NoNewPrivs` が 1 |
| L3d | INFO | `cgroup2fs` |
| L3e | PASS | `pids.current=255 pids.max=256`、`Cannot fork` |
| L3f | PASS | `memory.max=268435456`、`memory.swap.max=0` |
| L3g | PASS | 終了コード 137 |
| L3h | PASS | ゾンビ 0、PID 1 は `docker-init` |
| L3i | INFO | 3 回とも `docker run` の終了コード 0（結果は `success`）。2026-11-28 の結果と同じで、試作の 134 は再現しなかった |
| L4a | PASS | token なしの `CONNECT` は `HTTP/1.1 407 Proxy Authentication Required` |
| L4a2 | PASS | 登録した token 付きの `CONNECT` は `HTTP/1.1 200 Connection Established` |
| L4b | PASS | `Network is unreachable` |
| L4c | PASS | ターンのネットワークのゲートウェイ、`docker0` のゲートウェイ、LAN の IP、Tailscale の IP、`host.docker.internal` のすべてに届かない |
| L4d | INFO | `kurumi-iso-relay` |
| L4e | PASS | 別のターンのネットワークのコンテナの待ち受けに届かない |
| L4f | PASS | 中継の別のターンのネットワーク側の address の 3128 に届かない |
| L4g | PASS | `ip_forward` と `conf.all.forwarding` が `0 0`（`--sysctl` なしの既定は 1） |
| L4h | PASS | mount 0 個、`CapDrop` が `ALL`、本物の資格情報なし |
| L5 | INFO | 273、294、293、293、277 ミリ秒。中央値 293 |
| 6 | PASS | `real.test.ts` は 18 pass、0 fail |

2026-11-28 の確認で FAIL だった L4e（同じネットワークの別のエージェントのコンテナに届く）は、ターンごとのネットワークにして解消した。

ホストの強制終了の後、コンテナは API の再試行（10 回）を使い切るまで 3 分ほど残る。その間、中継の先のゲートウェイは死んでいるので、外には何も出ない（ユーザーストーリー 32）。

### Docker VMM

2026-12-04、Docker Desktop 4.101.0 の Docker VMM（`vmm=docker-vmm`、Docker 29.10.1、VM のカーネル 7.0.14-linuxkit、cgroup v2、ストレージは overlayfs）。コマンドは `isolation-check.ts --with-model` と `real.test.ts`。イメージは `kurumi-agent:fe8b98cdb0c5`。比べた結果と、選んだ理由は #216 にある。

| id | 結果 | 観測 |
|---|---|---|
| 1 から 5、C1a から C5c | PASS 34、FAIL 0 | 合否は、同じ版の Apple Virtualization framework と 1 行も違わない |
| L2a、L2b | PASS、INFO | ホストから見た持ち主は、どちらも `501:20` |
| L3i | INFO | 3 回とも `docker run` の終了コード 0（結果は `success`） |
| L4c | PASS | ターンのネットワークのゲートウェイ、`docker0` のゲートウェイ、LAN の IP、Tailscale の IP、`host.docker.internal` のすべてに届かない |
| L5 | INFO | 175、230、214、211、225 ミリ秒。中央値 214 |
| 6 | PASS | `real.test.ts` は 35 pass、1 skip、0 fail、377.6 秒 |

`real.test.ts` の 1 回目は 1 件が落ちた。`afterEach` の `docker rm -f` が、`--rm` で Docker が消している最中のコンテナに重なり、`removal ... is already in progress` で断られたもので、試験の本体は通っていた。この競り合いは #222 で直した。

# kantoku

**kantoku（監督）** は、Claude Code や Codex などのコーディングエージェントを Linux サーバー上で並列に動かし、まとめて管理するためのオーケストレーターです。

> [!NOTE]
> 現在は MVP（CLI が中心の最小限の版）です。daemon と、実行の投入・取り消し・状態・ログ・イベントを扱う HTTP の API まであり、Web UI はこれから作ります（daemon が動いていれば、CLI の `kantoku run` は daemon に実行を任せます）。方針は [docs/architecture.md](docs/architecture.md) にまとめています。

## 目指すもの

- タスクを渡すと、エージェントごとに専用の git worktree とブランチを作って並列に作業させる
- 作業後にテストなどの検証コマンドを実行し、失敗したら結果を添えて自動で再試行する
- 検証済みのブランチを一覧にし、人が確認してからマージする
- 状態とログを Web UI から確認・操作できるようにする（サーバーにはリモートから安全に接続する前提）

## 対応しているエージェント

- [Claude Code](https://docs.claude.com/en/docs/claude-code)（`claude -p`）
- [Codex CLI](https://github.com/openai/codex)（`codex exec`）
- 任意のシェルコマンド（独自のエージェントやテスト用）

使うエージェントは、kantoku を動かすサーバーにインストールし、ログインしておいてください。

## インストール

必要なもの: Node.js 26 以上、pnpm、git

```bash
git clone https://github.com/mizunomi32/kantoku.git
```

```bash
cd kantoku && pnpm install && pnpm build
```

```bash
pnpm link --global ./packages/cli
```

最後のコマンドで `kantoku` コマンドが使えるようになります（pnpm のグローバルな置き場所を設定していない場合は、先に `pnpm setup` を実行してください）。リンクせずに `node packages/cli/dist/main.js` で動かすこともできます。

## 使い方

作業させたいリポジトリで、タスクファイルの雛形を作ります。

```bash
kantoku init
```

`kantoku.yaml` にタスクを書きます。

```yaml
concurrency: 2
defaults:
  agent: claude
  verify: npm test # 作業後にこのコマンドが成功すれば合格
  retries: 1 # 不合格なら、テストの出力を添えて 1 回やり直す
agents:
  claude:
    maxBudgetUsd: 2 # 1 回の試行の費用の上限
tasks:
  - id: add-login
    prompt: ログイン画面を追加してください。
  - id: fix-typo
    agent: codex
    prompt: README の誤字を直してください。
```

実行します。タスクごとに worktree とブランチ `kantoku/<実行ID>/<タスクID>` が作られ、エージェントが並列に作業します。

```bash
kantoku run kantoku.yaml
```

```
実行 20261220-103502-7c1e（完了）  ベース: HEAD @ bb44155a

タスク     エージェント  状態  試行  経過     変更             費用   ブランチ
add-login  claude        成功  2     6分12秒  5 files +120 -3  $0.84  kantoku/20261220-103502-7c1e/add-login
fix-typo   codex         成功  1     48秒     1 files +1 -1    -      kantoku/20261220-103502-7c1e/fix-typo

変更の確認とマージ:
  git diff bb44155a...kantoku/20261220-103502-7c1e/add-login
  git merge --no-ff kantoku/20261220-103502-7c1e/add-login
```

変更を確認してマージしたら、worktree を片付けます。

```bash
kantoku clean 20261220-103502-7c1e --delete-branches
```

### コマンド

| コマンド                         | 内容                                                                                                                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kantoku init [file]`            | タスクファイルの雛形を作る                                                                                                                                                                                           |
| `kantoku run <file>`             | タスクを実行する。daemon が動いていれば daemon に任せて進み具合を表示する。`-j N` で並列数を変える（1〜32）。`--dry-run` で計画だけ表示する。`--detach` で投入だけして終わる。`--local` で daemon を使わずに実行する |
| `kantoku cancel [runId]`         | daemon に任せた実行を止める（省略すると、実行中の最新のもの）                                                                                                                                                        |
| `kantoku status [runId]`         | 実行の結果を表示する（省略すると最新）。`--json` で JSON を出す                                                                                                                                                      |
| `kantoku status --watch [runId]` | 実行が終わるまで、状態を表示し続ける                                                                                                                                                                                 |
| `kantoku logs <taskId>`          | タスクの試行のログを表示する。`-f` で追記される分を表示し続ける                                                                                                                                                      |
| `kantoku list`                   | 過去の実行を一覧する                                                                                                                                                                                                 |
| `kantoku clean <runId>`          | worktree を片付ける。`--delete-branches` でブランチも消す。コミットしていない変更がある worktree と、使っているプロセスが残っている worktree は `--force` なしでは残す                                               |
| `kantoku daemon start`           | daemon をバックグラウンドで起動する。`--foreground` でその場で動かす。`--host`（IP アドレス）、`--port`、`--max-agents` を指定できる                                                                                 |
| `kantoku daemon stop`            | daemon を止める。動いている実行は中断する                                                                                                                                                                            |
| `kantoku daemon status`          | daemon が動いているか、接続先、実行中の実行を表示する。`--json` で JSON を出す                                                                                                                                       |

CLI の中で実行しているとき（daemon が動いていないとき、または `--local`）に Ctrl-C を押すと、動いているエージェントを止めます。それまでの変更はブランチに残ります。daemon に任せた実行では、Ctrl-C は表示をやめるだけです（[実行を daemon に任せる](#実行を-daemon-に任せる)）。

`kantoku clean` は、worktree の中で動いているプロセス（作業ディレクトリが worktree の中にあるか、中のファイルを開いているもの）を見つけると、その pid を表示して worktree を残します。プロセスを止めてからやり直してください（`--force` はプロセスを止めずに worktree を消します）。Linux の `/proc` で確かめるので、macOS などでは確かめられません。その場合は、動かしていたプロセスが落ちたあとに daemon が `interrupted` にした実行だけを残します。プロセスが止まっていることを確かめてから `--force` を付けてください（`--force` はコミットしていない変更も消します）。`--force` は使っているプロセスが見つかっても消しますが、その pid を警告として表示します。

### 実行中の様子を見る

別の端末から、実行の状態とログを見られます。どちらも見るだけで、実行には影響しません（Ctrl-C で終わっても、実行は続きます）。

```bash
kantoku status --watch          # 最新の実行の状態を、終わるまで表示し続ける
kantoku logs add-login -f       # タスクの最新の試行のログを、終わるまで表示し続ける
```

`status --watch` は、タスクごとに状態・試行の回数・経過時間・変更の量・費用を表示します。

- 端末では画面を描き直します。パイプやファイルに出すときは、最初に表を出し、あとは変わった行だけを追記します。どちらも、始めるとすぐに、いまの記録から最初の表を出します
- 実行が終わると、最後の表を出して終了コード 0 で終わります。もう終わっている実行は、表を出してすぐ終わります。Ctrl-C で終わると終了コード 130 です
- 経過時間は、最初の試行の開始から数えます。変更の量はタスクが終わったときに、費用はエージェントが終わるたびに記録されるので、それまでは `-` です

`logs` は、既定で最新の実行の、最新の試行の、エージェントのログを出します。

| オプション      | 内容                                                                         |
| --------------- | ---------------------------------------------------------------------------- |
| `--run <runId>` | 対象の実行を指定する                                                         |
| `--attempt <n>` | 対象の試行を指定する                                                         |
| `--verify`      | エージェントのログの代わりに、検証コマンドのログを出す                       |
| `-f`            | 試行が終わるまで、追記される分を表示し続ける（始めたときの最新の試行を追う） |
| `--raw`         | 整形も、制御文字の置き換えもせずに、ファイルの中身のまま出す                 |

Claude Code のログ（`stream-json`）は、アシスタントの文とツールの呼び出しが読みやすいように整形します。JSON でない行や、形の分からない行はそのまま出します。Codex や `command` のログと、検証のログは、行を整形せずに出します。

`--raw` を付けないときは、どのログでも、中に入っていた制御文字（端末の表示を変えるエスケープなど）を `\x1b` のような見える形に置き換えます。色を付けるエスケープも区別しないので、色付きの出力は `\x1b[31m` のように見えます（CRLF は、整形する文の中のものも含めて LF にします。CR だけのものは `\r` と見えます）。

`--raw` だけが、ファイルの中身をそのまま出します。制御文字も置き換えないので、信頼できないログを端末に直接出すのには向きません。ファイルから読むとき（`-f` なしと、daemon が動いていないときの `-f`）は、`cat` と同じで 1 バイトも変えません。daemon が動いているときの `-f` は、daemon から文字列として受け取るので、UTF-8 として正しくないバイトだけは U+FFFD（�）になります。

```
● セッション開始（モデル: claude-sonnet-4-5）
ログイン画面を追加します。
▶ Read: src/routes/index.tsx
  ← import { createFileRoute } from "@tanstack/react-router";
     import { useState } from "react";
     import { Header } from "../components/Header";
     import { LoginForm } from "../components/LoginForm";
     export const Route = createFileRoute("/")({
     …（ほか 37 行）
▶ Bash: npm test
  ← エラー: 1 failed
■ 完了  12 ターン、3分05秒、$0.42
```

リポジトリの daemon が動いていれば（`.kantoku/daemon.json` があり、応答すれば）、`status --watch` と `logs -f` は daemon から更新を受け取り、`status` と `list` も daemon から記録を読みます。動いていなければ、記録とログのファイルを一定の間隔で読み直します。どちらでも表示は同じです。daemon には、このマシンのループバック（`127.0.0.1` / `::1`）でだけ繋ぎ、環境変数のプロキシ（`HTTP_PROXY`）は通しません。

`kantoku logs add-login | head` のように出力の受け手が先に閉じたときは、静かに終了コード 0 で終わります。`kantoku run` は、出力の受け手が閉じても実行を止めません。

### daemon

daemon は、1 つのリポジトリを担当する常駐プロセスです。HTTP の API で、実行の投入（`POST /api/runs`）と取り消し（`POST /api/runs/:runId/cancel`）を受け付け、実行の状態・ログ・イベント（`GET /api/events`、SSE）を配信します。daemon が動いていれば、`kantoku run` は実行を daemon に任せます。API の詳細は [docs/architecture.md](docs/architecture.md) にあります。

```bash
kantoku daemon start
```

```
daemon を起動しました: http://127.0.0.1:41873（pid 12345）
ログ: .kantoku/daemon.log
```

- 既定では `127.0.0.1` の空いているポートで待ち受けます。`--port` と `--host` で変えられます（`--host` は IP アドレス。名前は使えません）。通信は暗号化しないので、ループバック以外で待ち受けるときは SSH のトンネルなど保護された経路を使ってください
- `--max-agents` は、実行をまたいで同時に動かすエージェントの上限です（既定 3）
- `start` は、daemon が応答するのを確かめてから終わります。15 秒たっても応答しなければ、起動したプロセスを止めてエラーにします。原因は `.kantoku/daemon.log` を見てください
- API を呼ぶには、`.kantoku/daemon.json` のトークンを `Authorization: Bearer <token>` で渡します
- `kantoku daemon status` は、動いていて応答すれば終了コード 0、そうでなければ 1 で終わります。daemon が落ちて `daemon.json` だけが残っているときは、止まっているものとして扱い、ファイルを片付けます
- 1 つのリポジトリで動く daemon は 1 つだけです。daemon は、起動の始めから止まり終えるまで `.kantoku/daemon.lock` をロックし続け、ほかの daemon はその間は起動しません（同時に起動しても、動くのは 1 つです）。ロックは、daemon が `kill -9` や電源断で終わっても OS が外すので、手で片付ける必要はありません。`daemon.lock` は消さないでください（止まっているときに残っていても害はありません）。`daemon.json` を消してしまっても、daemon が動いていれば `start` は断ります。`fuser .kantoku/daemon.lock` などで、そのファイルを開いているプロセスを探して止めてください
- 残った `daemon.json` を消せないとき（読み取り専用のファイルシステムなど）は、`stop` と `start` はその理由を伝えて終了コード 1 で終わり、`status` は動いていないと答えたうえで理由を標準エラー出力に出します。daemon 自身が止まるときに消せなければ、ほかをすべて止めたうえで、そう伝えて終了コード 1 で終わります
- `kantoku daemon stop` は SIGTERM を送り、daemon が終わるまで待ちます（最長 30 秒）。daemon は動いている実行を中断してから終わります。時間内に終わらなかったときにもう一度 `stop` を実行すると、daemon は動いているエージェントを強制終了して終わります。ただし、`daemon.json` にプロセスの開始時刻がないとき（下記）は、2 度目の `stop` も daemon の応答を確かめてからシグナルを送るので、応答しなくなった daemon には届きません。その場合は `ps -p <pid>` で daemon であることを確かめてから `kill <pid>` で止めてください
- daemon は `daemon.json` に、自分のプロセスを見分けるための値も書きます（Linux の `/proc` から読むもの）: プロセスの開始時刻（`startTime`）、マシンの起動ごとの ID（`bootId`）、pid・ネットワーク・時刻の名前空間（`pidNs`・`netNs`・`timeNs`）。`daemon` のコマンドは、`daemon.json` の pid のプロセスを daemon として扱う前に（確認のためのシグナル 0 も含めて、シグナルを送る前に）、これらを自分のものと比べます。pid の数字が同じでも、別の pid の名前空間（コンテナ）では別のプロセスだからです
  - 起動 ID が違い、pid の名前空間が同じ（マシンが起動し直している）: そのプロセスはもうないので、何も確かめずに残ったファイルとして片付けます。`start` は片付けてから起動します（電源断のあとなど）。起動 ID だけでは決めません。コンテナごとに別の起動 ID を見せる環境（systemd-nspawn、LXC など）があり、pid の名前空間も違うなら、別のコンテナで動いている daemon かもしれないためです（その場合は次の「見えない」扱い）
  - ネットワークの名前空間が違う: この CLI から見える同じアドレスとポートは、その daemon のものではありません（このマシンのほかの利用者が待ち受けているかもしれません）。トークンを送らないよう、決して接続しません。ただし、起動 ID と pid の名前空間がどちらも記録されていて同じなら（`unshare -n`、`--pid=host` のコンテナ、systemd の `PrivateNetwork=` など）、プロセスは開始時刻で確かめられます。開始時刻が同じなら `stop` で止められ（`status` は「動いているが接続しない」と答え、`--json` は `"responding": false`）、違えばもういないので片付けます。それ以外は、シグナルも送らず、ファイルを残して、確かめられないことを伝えてエラーで終わります（`--json` は `"unverified": true`）。コンテナからポートを公開（`docker run -p` など）していても、CLI からは確かめません。その daemon の状態は、コンテナの中で `kantoku daemon status` を実行して確かめてください
  - 時刻の名前空間が違う: 開始時刻の数え方が違うので、開始時刻では判断しません。次の「見えない」扱いにします（シグナルを送らず、応答しなくてもファイルを残す）
  - pid の名前空間が違う（起動 ID も違うときを含む）、または CLI から見える `/proc` が CLI 自身の名前空間のものではない: その daemon のプロセスは、この CLI からは見えません。決してシグナルを送りません。`/api/health` が応答すれば「動いているが、ここからは止められない」（`status` は終了コード 0 で、`--json` に `"stoppable": false` が付く。`start` は「もう動いています」と断る。`stop` はエラー）。応答しなければ、つながらないだけで動いているかもしれないので（自分のネットワークを持つコンテナの daemon には、ホストからは届きません）、ファイルを残し、確かめられないことを伝えてエラーで終わります（`--json` は `"unverified": true`）。`start` も起動しません。その daemon を動かしたコンテナを確かめ、もう動いていなければ `.kantoku/daemon.json` を手で消してください
  - 同じ名前空間で、開始時刻も同じ: そのプロセスは `daemon.json` を書いた daemon です。`stop` は応答がなくてもシグナルを送ります（HTTP を閉じたあとで止まりきらない daemon を、2 度目の `stop` で強制終了させられます）
  - 同じ名前空間で、開始時刻が違う、またはプロセスがない: その pid にはシグナルを送らず、`/api/health` で判断します。応答すればファイルを残します（止められない daemon として扱う）。そこに daemon がいないと分かれば（接続を断られた、HTTP ではない応答や 200 以外の応答が返った、別の pid を名乗る応答が返った）、残ったファイルとして片付け、`start` は起動します。どちらとも言えないとき（時間切れ、何も返さずに切られた）は、ファイルを残して、確かめられないことを伝えてエラーで終わります
- `daemon.json` にこれらの値がないとき（macOS など `/proc` のない環境で動かした daemon、これを入れる前の版が書いたファイル）は、確認が弱くなります。pid のプロセスがあるかどうかと、`/api/health` の応答だけで判断します（下の 2 項目）。別の pid の名前空間にある同じ番号のプロセスとは区別できません
- 開始時刻がないとき、`stop` がシグナルを送るのは、次の 2 つを確かめられたときだけです。(1) `daemon.json` の host がこのマシンを指している（ループバック、`0.0.0.0` / `::`、このマシンのネットワークインターフェースのアドレス）。(2) そのアドレスの `/api/health` が、`daemon.json` のトークンを受け付けて、`daemon.json` と同じ pid を答える。これで、daemon が落ちたあとに同じ pid を使っている無関係なプロセスを止めることは避けられますが、相手が本当にこの daemon であることの証明ではありません（プロセスの持ち主までは確かめていません）
- 開始時刻がなく、プロセスはあるのに daemon として応答しないときは、`stop` は 3 秒まで待ってから、何も止めずにエラーで終わります。`start` も起動しません（「もう動いています」とは言わず、その pid のプロセスはあるが daemon としては応答しない、と伝えます）。`ps -p <pid>` で確かめ、daemon でなければ `.kantoku/daemon.json` を消してください
- `.kantoku/daemon.json` を読めないとき（権限がない、ディレクトリになっている、など）は、どのコマンドも、ファイルとエラーの種類を 1 行で伝えて終了コード 1 で終わります。何も止めず、何も消しません。port が 1〜65535 の整数でないファイルは、壊れたものとして扱います（ないのと同じ）
- `daemon.json` から読んだ文字列（host など）をメッセージに出すときは、制御文字や文字の向きを変える文字を `\u{1b}` のような見える形にします（`--json` はそのまま）
- `daemon.json` の host がこのマシンにないアドレスで、起動 ID と pid の名前空間がどちらも記録されていて同じなら、このマシンで動かしたあとに `--host` のアドレス（VPN や DHCP のもの）がなくなった daemon です。接続はせずに、開始時刻だけで判断します。同じなら `stop` で止められ（`status` は「動いているが接続しない」、`--json` は `"responding": false`）、違えばもういないので片付けます
- それ以外で `daemon.json` の host がほかのマシンのアドレスを指しているとき、または IP アドレスでないとき（名前、ゾーン付きのアドレス）は、`status`・`stop`・`start` のどれも接続せず、シグナルも送らず、ファイルも置き換えません。その daemon がもう動いていなければ、`.kantoku/daemon.json` を消してください。これで分かるのは「ファイルがほかのマシンのアドレスを名指ししている」ことだけです。既定の `127.0.0.1`（や `0.0.0.0`、`::`）で動かした daemon の `daemon.json` は、どのマシンから見ても自分のものに見えるので、1 つの `.kantoku/` を複数のマシンで共有する使い方には対応していません（別のマシンは、起動 ID が違い、ホストの pid の名前空間の番号はどのマシンでも同じなので、そのファイルを残ったものとして片付けます）。互いに届かない複数のコンテナ（それぞれが自分のネットワークを持つもの）で 1 つのリポジトリを共有しているときも、動く daemon は 1 つだけです（`daemon.lock` のロックは、同じマシンのコンテナの間でも効きます）。ロックが伝わらない共有（ロックの効かない設定の NFS、仮想マシンとホストの間の共有など）では、この保証はありません
- `--host` には IP アドレスを指定します。ホスト名は使えません（使い方の誤りとして、何も起動せずに終わります）。`localhost` だけは `127.0.0.1` として扱い、daemon もそのアドレスで待ち受け、`daemon.json` にも `127.0.0.1` が残ります。指定できるのは、このマシンのアドレス（ループバック、`0.0.0.0` / `::`、ネットワークインターフェースのアドレス）です。それ以外は、あとで `status` や `stop` が操作できなくなるので、起動せずにエラーにします。ゾーン付きの IPv6 アドレス（`fe80::1%eth0` など）には対応していません
- CLI がトークンを送るのは、daemon が必ず待ち受けているアドレス 1 つだけです（同じポートのほかのアドレスは、このマシンのほかの利用者が待ち受けられるため）。`0.0.0.0` の daemon には `127.0.0.1`、`::` の daemon には `[::1]`（このマシンに `::1` がないときだけ `127.0.0.1`）、それ以外はそのアドレスです
- CLI から daemon への要求は、プロキシを通しません。環境変数でプロキシを使う設定（`NODE_USE_ENV_PROXY=1` や `--use-env-proxy` と、`HTTP_PROXY` など）があっても、トークンの付いた要求は daemon のアドレスに直接送ります。リダイレクトにも従いません
- `kantoku daemon status --json` の出力は次のどれかです（トークンは含みません）
  - 動いていて応答する: `{ "running": true, "responding": true, "pid", "url", "host", "port", "startedAt", "version", "activeRuns": [...] }`
  - 動いていて応答するが、実行の一覧（`/api/runs`）を取得できなかった: 同じ形で `"activeRuns": []`、`"runsUnavailable": true`。終了コードは 0（`/api/health` で daemon であることは確かめられているため）。PID 1 の daemon でも同じです
  - 動いていて応答するが、CLI からは止められない（PID 1 の daemon、または pid のプロセスがこの CLI から見えるものではない daemon）: 動いていて応答する形に `"stoppable": false` が付く。終了コードは 0
  - プロセスはあるが応答しない（ネットワークの名前空間が違う、または待ち受けているアドレスがこのマシンにないので、接続しないときを含む）: 同じ形で `"responding": false`、`"activeRuns": []`
  - 動いていない: `{ "running": false }`
  - `daemon.json` がこのマシンのものと確かめられない host を指している: `{ "running": false, "otherHost": "<host>:<port>" }`
  - 動いているか分からない（daemon のプロセスがこの CLI から見えず、`/api/health` も応答しない。PID 1 の daemon を指しているが応答しない。または、pid のプロセスを daemon と確かめられず、`/api/health` も時間切れなどで分からない）: `{ "running": false, "unverified": true, "pid", "url" }`

コンテナの最初のプロセス（PID 1）として動かすときも `--foreground` を使います（`kantoku daemon start --foreground --repo /work` を entrypoint にする）。このとき `daemon.json` の pid は 1 になります。`daemon` のコマンドは、`daemon.json` の pid が 1 のとき、決してシグナルを送りません（ホストの init に届き得るため）。動いているかどうかは `/api/health` の応答で判断します。

- `status` と `start` は、応答があれば動いているものとして扱います
- `stop` は止められないことを伝えてエラーで終わります（kantoku は PID 1 には決してシグナルを送りません。CLI が同じコンテナの中にいると分かっていても同じです）。コンテナを止めるか、コンテナの外からシグナルを送ってください
- 応答がないときは、同じ pid の名前空間で、PID 1 の開始時刻が `daemon.json` と違うと分かる場合（このコンテナの前の daemon ではないので、残ったファイルとして片付けます）を除いて、`status`・`stop`・`start` のどれもファイルを残してエラーで終わります。同じ名前空間で開始時刻も同じなら、daemon のプロセスはあるが応答しない、と伝えます（止めるにはコンテナを止めてください）。それ以外は、届かないだけで動いているかもしれないためです（コンテナの中の `127.0.0.1` で待ち受ける daemon には、リポジトリを共有しているホストからは届きません）。もう動いていなければ、`.kantoku/daemon.json` を消してください
- マシンごと再起動したあとで、コンテナの daemon が前と違う pid で起動すると、前の `daemon.json` は「別のコンテナの、見えない daemon」のものに見えるので、`start` は起動しません。`.kantoku/daemon.json` を手で消してください（前と同じ pid なら、次の項のとおり自分で片付けます）
- コンテナを再起動したときは、新しい daemon が前と同じ pid になります。`start --foreground` は、`daemon.json` の pid が自分自身の pid で、host がこのマシンのアドレスなら、そこに daemon がいないと分かったとき（接続を断られた、など。ファイルが別のネットワークの名前空間で書かれたものなら、接続せずに、いないものとして扱います）に、前の代が残したものとして片付けてから起動します（PID 1 でも、`docker run --init` などの下の pid 2 以降でも同じ）。応答するなら、同じ pid の daemon が別のコンテナで動いているので、起動しません。時間切れなどで分からないときも、片付けずにエラーで終わります。届かない別のコンテナで、同じ pid の daemon が動いているときは、その daemon が `daemon.lock` をロックしているので、片付けずに断ります。ロックをしない前の版の daemon と、ロックが伝わらない共有の先の daemon だけは、再起動したコンテナの前の代と見分けられないので、`daemon.json` を置き換えて起動します
- コンテナの再起動で中断された実行は、いまのところ自動では片付きません（記録が「実行中」のまま残ります）

systemd などに管理させるときは、`--foreground` でその場で動かします。ログは標準出力と標準エラー出力に、時刻と daemon の pid を付けて出ます。SIGTERM で実行を止めて、終了コード 0 で終わります。user unit の例（`~/.config/systemd/user/kantoku.service`。パスは環境に合わせてください）。電源断などで `daemon.json` が残っても、起動 ID のあるファイル（Linux）なら、マシンが起動し直したことが分かるので、起動し直した daemon が自分で片付けて起動します。daemon だけが落ちたとき（マシンは動いたまま）も、開始時刻が違うと分かり、前のポートに daemon がいなければ片付けて起動します。これらの値のないファイルで、その pid を別のプロセスが使っていると、`start` は起動せずに終了コード 1 で終わり続けるので（`Restart=on-failure` では繰り返します）、ログのメッセージに従って `ps -p <pid>` で確かめ、`.kantoku/daemon.json` を消してください:

```ini
[Unit]
Description=kantoku daemon

[Service]
ExecStart=/usr/local/bin/kantoku daemon start --foreground --repo %h/src/my-project
Restart=on-failure
TimeoutStopSec=30

[Install]
WantedBy=default.target
```

#### 実行を daemon に任せる

daemon が動いているリポジトリで `kantoku run` を実行すると、CLI は実行を daemon に投入して、進み具合を表示します。CLI や端末を閉じても、実行は続きます。

```bash
kantoku run kantoku.yaml # daemon に任せて、終わるまで進み具合を表示する
kantoku run kantoku.yaml --detach # 任せたら、実行 ID だけを標準出力に出して終わる
kantoku run kantoku.yaml --local # daemon があっても、CLI の中で実行する
kantoku cancel # 実行中の最新のものを止める
```

- 任せる相手は、タスクファイルの `repo` のリポジトリを担当する daemon です（カレントディレクトリのものではありません）。`repo` の相対パスは、CLI の中で実行するときと同じく、タスクファイルの場所から解決します
- **Ctrl-C は表示をやめるだけで、実行は止めません。** 続きは `kantoku status --watch <runId>` で見られます。止めるには `kantoku cancel <runId>` を使います
- 終了コードは、最後まで見たときは CLI の中で実行したときと同じです（すべて成功なら 0、そうでなければ 2）。Ctrl-C で表示をやめたときは 130 で、実行の結果は表しません。`--detach` は投入できれば 0 です。ただし、応答を受け取れずに確かめ直した結果、登録された実行がもう動かないと分かったとき（daemon が落ちた、中断された）は、実行 ID を出したうえで、そう伝えて 1 で終わります
- 追いかけている途中で daemon につながらなくなったら、記録を読んで続きを表示します。daemon が落ちて、実行の記録が「実行中」のまま残っているときは、そう伝えて終了コード 1 で終わります
- エージェントと検証コマンドは、`kantoku run` を実行した端末ではなく、daemon の環境変数で動きます。同時に動く数は、`concurrency` に加えて、daemon の `--max-agents` でも制限されます
- daemon が動いていなければ、これまでどおり CLI の中で実行します。`--detach` は、任せる相手がいないのでエラーになります
- daemon が動いているかもしれないのに使えないとき（応答しない、`daemon.json` を読めない、ほかのホストや別の名前空間のもので確かめられない、ループバック以外で待ち受けている、安全な送り直しに対応していない前の版、など）は、理由を伝えて終了コード 1 で終わります。CLI の中で実行してよければ `--local` を付けてください
- 投入の応答を受け取れなかったときは、同じ投入だと分かる印を付けて送り直すので、二重には登録されません。それでも結果が分からなければ、CLI の中では実行せずに（二重に動かさないため）、確かめ方を伝えて終了コード 1 で終わります
- 大きすぎるタスクファイル（送る本文が 1 MiB を超えるもの）は daemon に任せられないので、送らずに終了コード 1 で終わります。`--local` なら実行できます

`kantoku cancel` は、止めるよう daemon に頼んで、止まるのを待たずに終わります。止められるのは、いま動いている daemon が動かしている実行だけです。別の端末の `kantoku run`（`--local` など）が動かしている実行は止めずに、そう伝えて終了コード 1 で終わります。もう終わっている実行や、記録にない実行を指定したときも 1 です。

### タスクファイル

| キー                      | 既定値   | 内容                                                                                                       |
| ------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `repo`                    | `.`      | 対象のリポジトリ（タスクファイルからの相対パス）                                                           |
| `base`                    | `HEAD`   | worktree の起点にするブランチやコミット                                                                    |
| `concurrency`             | `3`      | 同時に動かすエージェントの数（1〜32。`kantoku run -j` も同じ範囲）                                         |
| `defaults.agent`          | `claude` | `claude` / `codex` / `command`                                                                             |
| `defaults.verify`         | なし     | 作業後に worktree で実行する検証コマンド                                                                   |
| `defaults.retries`        | `1`      | 検証に失敗したときの再試行回数                                                                             |
| `defaults.timeoutMinutes` | `30`     | 1 回の試行（エージェントと検証の合計）の時間上限。最大 10080（1 週間）                                     |
| `agents.claude`           |          | `model`、`permissionMode`（既定 `acceptEdits`）、`allowedTools`、`maxBudgetUsd`、`extraArgs`               |
| `agents.codex`            |          | `model`、`sandbox`（既定 `workspace-write`）、`extraArgs`                                                  |
| `agents.command`          |          | `run`: 実行するシェルコマンド。プロンプトは環境変数 `KANTOKU_PROMPT` で渡す                                |
| `tasks[]`                 |          | `id`、`prompt` は必須。`agent`、`verify`、`retries`、`timeoutMinutes`、`agents` でタスクごとに上書きできる |

`verify` を設定しないタスクは合否を判定せず、エージェントが変更を残せば `passed`、残さなければ `no-changes` になります。エージェントが終わったときに残っていた子プロセス（開発サーバーなど）は止めますが、それだけでは失敗にしません。作業が最後まで終わったかを確かめたいときは `verify` を設定してください。

### 実行データの置き場所

すべて対象リポジトリの `.kantoku/` に置きます。`.kantoku/` は自動で `.git/info/exclude` に追加するので、リポジトリの管理対象には入りません。

| 場所                                      | 内容                                                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `.kantoku/kantoku.db`                     | 実行の履歴（SQLite）                                                                                    |
| `.kantoku/worktrees/<実行ID>/<タスクID>/` | タスクごとの worktree                                                                                   |
| `.kantoku/runs/<実行ID>/<タスクID>/`      | エージェントと検証コマンドのログ                                                                        |
| `.kantoku/daemon.json`                    | 動いている daemon の接続情報（pid、プロセスを見分ける値、アドレス、ポート、トークン）。本人だけが読める |
| `.kantoku/daemon.log`                     | バックグラウンドで起動した daemon の出力。本人だけが読める                                              |

## 技術スタック

| 層             | 採用技術                                                  |
| -------------- | --------------------------------------------------------- |
| 実行環境       | Node.js 26 + TypeScript                                   |
| リポジトリ構成 | pnpm workspaces のモノレポ                                |
| API サーバー   | Hono（RPC / SSE / WebSocket）                             |
| Web UI         | TanStack Router + TanStack Query（Vite でビルドした SPA） |
| 状態の保存     | SQLite                                                    |
| 作業の分離     | git worktree（将来は Docker も）                          |

## ロードマップ

| フェーズ      | 内容                                                       |
| ------------- | ---------------------------------------------------------- |
| 0. MVP        | CLI からタスクファイルを渡して並列に実行・検証・再試行する |
| 1. サーバー化 | daemon として常駐させ、Hono API で状態とログを配信する     |
| 2. Web UI     | TanStack でタスク一覧・ログ表示・再実行の画面を作る        |
| 3. 賢くする   | AI によるタスク分解と、別モデルによるレビュー              |
| 4. 本番運用   | Docker での隔離、承認フロー、予算の管理                    |

詳しくは [docs/architecture.md](docs/architecture.md) を参照してください。

## 開発

```bash
pnpm install
```

| コマンド                    | 内容                                                                    |
| --------------------------- | ----------------------------------------------------------------------- |
| `pnpm kantoku <args>`       | ビルドせずにソースから CLI を動かす（Node 26 の TypeScript 実行を使う） |
| `pnpm test`                 | テスト（Vitest）                                                        |
| `pnpm lint` / `pnpm format` | lint と整形（Biome）                                                    |
| `pnpm typecheck`            | 型チェック                                                              |
| `pnpm build`                | `packages/*/dist` にビルド                                              |

テストは本物のエージェントを使わず、シェルコマンドのエージェント（`command`）で動かします。

## 注意

kantoku はエージェントにサーバー上のコードを書き換えさせ、コマンドを実行させるツールです。インターネットに直接公開せず、Tailscale や Cloudflare Access などの認証付きの経路の内側で使ってください。

## ライセンス

[MIT](LICENSE)

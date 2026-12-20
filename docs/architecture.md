# kantoku 設計方針

この文書は、実装を始める前に決めた方針と、実装してわかったことをまとめたものです。実装を進める中で変わった点は、この文書も合わせて更新します。

**現在の状況**: フェーズ 0（MVP）を実装済み。`packages/core` と `packages/cli` があります。

## 1. 目的

Claude Code や Codex などのコーディングエージェントを Linux サーバー上で動かし、次のことをできるようにします。

- 複数のタスクを並列に実行する
- エージェント同士の作業が衝突しないよう分離する
- 作業結果を自動で検証し、失敗したら再試行する
- 状態とログをリモートから確認・操作する

人の役割は「タスクを渡すこと」と「結果を確認してマージすること」に絞ります。

## 2. 技術スタック

| 層             | 採用技術                                     | 理由                                                                                                                                   |
| -------------- | -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 実行環境       | Node.js 26 + TypeScript                      | Claude Agent SDK が TypeScript に対応している。Claude Code も Codex CLI も npm で配布されている。API と UI で型を共有できる            |
| リポジトリ構成 | pnpm workspaces                              | core / daemon / api / web / cli を分け、型を共有する                                                                                   |
| API サーバー   | Hono                                         | SSE（`streamSSE`）と WebSocket が Node で使える。`hono/client` の RPC で UI に型を渡せる。ビルドした SPA も `serveStatic` で配信できる |
| Web UI         | TanStack Router + Query（+ Table / Virtual） | 内部向けの管理画面なので SSR は不要。Vite でビルドした SPA を Hono から配信する                                                        |
| 状態の保存     | SQLite                                       | サーバー 1 台なら十分。Node 組み込みの `node:sqlite` を採用（ネイティブの依存が不要）                                                  |
| 設定の検証     | YAML + zod                                   | タスク定義を YAML で書き、zod で検証する                                                                                               |
| テスト         | Vitest                                       | 本物のエージェントの代わりに、シェルコマンドを実行する偽エージェントで並列化と再試行を検証する                                         |
| lint / format  | Biome                                        | ESLint + Prettier より設定が少なく済む                                                                                                 |

### 検討して採用しなかったもの

- **Void**: 標準の動作先は Cloudflare Workers で、プロセスの起動や git の操作ができない。`target: "node"` にすると DB・認証などの機能と WebSocket のルートが使えなくなり、中身はほぼ Hono になるため、Hono を直接使う
- **Next.js**: SSR や SEO が不要な内部向けの画面では強みが活きない。独自のサーバーを持つため Hono と役割が重なる。リクエスト単位の処理が前提で、エージェントの常駐管理には向かない

## 3. パッケージ構成

```
packages/
  core     … オーケストレーター本体。フレームワークに依存しない
  daemon   … core を常駐させるプロセス。ワーカーを管理し、SQLite に記録する
  api      … Hono。daemon の状態を返し、SSE / WebSocket で配信する。ビルドした web も配信する
  web      … TanStack Router + Query の SPA
  cli      … コマンドラインから実行・確認する
```

### 方針

- **core はフレームワークに依存させない。** API や UI の技術を変えても core は変えずに済むようにする
- **daemon と API サーバーは分けられるようにする。** 同じプロセスで動かすと、開発中にサーバーが再起動するたびに実行中のエージェントも止まるため。MVP では 1 プロセスにまとめてもよい
- **web・TUI・cli は、どれも daemon の API を使うクライアントにする。** 表示の方法を増やしても core に手を入れずに済む

## 4. 処理の流れ

```
タスクファイル (YAML)
   │
   ▼
core: タスクごとに
   1. git worktree とブランチ kantoku/<runId>/<taskId> を作る
   2. エージェントを起動する
        - Claude Code: claude -p --output-format stream-json
        - Codex:       codex exec --json
   3. 変更を自動でコミットする
   4. 検証コマンド (npm test など) を worktree で実行する
   5. 失敗したら、検証の出力を添えて再試行する (回数に上限あり)
   │
   ▼
結果の一覧 (状態・変更量・費用・ブランチ) → 人が確認してマージする
```

### エージェントの扱い

- エージェントは共通のアダプター（起動方法・出力の読み方）の裏に置き、種類を増やしやすくする
- 最初は CLI をサブプロセスとして起動する。承認フローなど細かい制御が必要になったら Claude Agent SDK に移行する
- 無人で動かすため、権限は必要な範囲に絞る（Claude Code は `--permission-mode` と `--allowed-tools`、Codex は `--sandbox workspace-write`）

### 制御

- 同時に動かすエージェント数の上限
- タスクごとの時間上限（超えたらプロセスグループごと止める）
- 再試行回数の上限
- 費用の上限（Claude Code は `--max-budget-usd`）
- Ctrl-C などで中断したときに、子プロセスを確実に止める

## 5. フェーズ計画

| フェーズ      | 内容                                                                                                          | 主なパッケージ |
| ------------- | ------------------------------------------------------------------------------------------------------------- | -------------- |
| 0. MVP        | 下の「MVP の範囲」                                                                                            | core, cli      |
| 1. サーバー化 | daemon として常駐させ、Hono API で状態を返し、SSE でログを流す。`kantoku status --watch` で状態を表示し続ける | daemon, api    |
| 2. Web UI     | タスク一覧、ログ表示、再実行ボタン                                                                            | web            |
| 2.5（任意）   | 必要なら Ink で本格的な TUI を作る                                                                            | tui            |
| 3. 賢くする   | AI によるタスク分解（人が承認してから実行）、別モデルによるレビュー                                           | core           |
| 4. 本番運用   | Docker での隔離、Agent SDK での承認フロー、予算の管理                                                         | core           |

### MVP の範囲

**作るもの**

- YAML のタスク定義（id、prompt、agent、verify、retries、timeout）と zod による検証
- タスクごとの git worktree とブランチ
- Claude Code と Codex のアダプター
- 並列数と時間の上限
- 検証と再試行のループ
- 変更の自動コミットと、結果の一覧表示
- 状態は SQLite、エージェントの生ログはファイルに保存
- CLI: `init` / `run` / `status` / `list` / `clean`

**作らないもの（後のフェーズに回す）**

- API サーバーと Web UI
- AI によるタスク分解とレビュー
- 自動マージと PR の作成
- Docker での隔離と承認フロー

## 6. TUI の扱い

Web UI と役割が重なるため、MVP には入れない。フェーズ 1 の `kantoku status --watch` でまず代わりにし、足りなければフェーズ 2.5 で Ink を使って作る。作る場合も、daemon の API を使うクライアントの 1 つにする。

## 7. セキュリティ

- kantoku はエージェントにコードを書き換えさせ、コマンドを実行させる。API と Web UI はインターネットに直接公開せず、Tailscale や Cloudflare Access などの認証付きの経路の内側で使う
- 実行データ（`.kantoku/`：worktree、ログ、状態 DB）は git の管理対象から外す
- API キーなどの秘密情報はリポジトリやタスクファイルに書かず、環境変数か各 CLI のログイン情報を使う
- シェルコマンドを組み立てるときは、プロンプトやタスク ID をそのままシェルに渡さない
- **検証コマンドにはエージェントの権限の制限が及ばない。** 検証コマンドは kantoku を起動したユーザーの権限と環境変数で、エージェントが書き換えたコードを実行する（`npm test` ならテストコードを実行する）。Claude Code のツール制限や Codex の `workspace-write` で守れるのはエージェント自身の操作だけなので、信頼できないリポジトリやプロンプトでは使わない。検証を隔離して実行するのはフェーズ 4（Docker での隔離）で扱う

## 8. 実装メモ（MVP）

### core のモジュール

| モジュール        | 役割                                                                                          |
| ----------------- | --------------------------------------------------------------------------------------------- |
| `config.ts`       | タスクファイル（YAML）を zod で検証し、既定値を埋めて `RunConfig` にする                      |
| `process.ts`      | プロセスをプロセスグループで起動し、ログの書き出し・JSON 行の収集・時間切れと中断の処理を行う |
| `git.ts`          | worktree の作成と削除、自動コミット、差分の集計、`.git/info/exclude` への追加                 |
| `agents.ts`       | エージェントごとのアダプター（起動するコマンドと、出力からの結果の読み取り）                  |
| `store.ts`        | 実行・タスク・試行の記録（`node:sqlite`、WAL モード）                                         |
| `orchestrator.ts` | 並列実行、検証、再試行。進捗はイベントで通知する                                              |

### タスクの状態

| 状態          | 条件                                                                                   |
| ------------- | -------------------------------------------------------------------------------------- |
| `passed`      | 変更があり、検証に合格した（検証がなければ、変更があった）。合格したコミットを記録する |
| `failed`      | 再試行しても検証に合格しなかった（検証コマンドの時間切れも含む）                       |
| `no-changes`  | エージェントが何も変更しなかった                                                       |
| `timeout`     | エージェントが時間内に終わらなかった（再試行はしない）                                 |
| `error`       | エージェントを起動できない、変更なしで異常終了した、git の操作に失敗した               |
| `interrupted` | 中断された                                                                             |

時間切れや中断のときも、それまでの変更はブランチにコミットして残す。

- 時間上限（`timeoutMinutes`）は 1 回の試行にかかる。エージェントと検証コマンドの合計で、検証コマンドには残りの時間だけを渡す
- 検証コマンドがファイルを書き換えた場合（フォーマッターなど）も、その内容をコミットする。合格したときのブランチの内容は、検証した内容と同じになる。生成物をコミットしたくなければ `.gitignore` に入れる
- 自動コミットではリポジトリのフックを走らせない（`core.hooksPath=/dev/null`）
- `clean` が消すのは、kantoku が作れた worktree とブランチだけ。既存のブランチと衝突して作れなかったタスクのものは消さない

### daemon から使うための API（フェーズ 1 の準備）

- 実行は `prepareRun`（ベースのコミットを確かめ、タスクを `pending` で登録する）と `executeRun`（実際に動かす）に分かれる。`runTasks` はこの 2 つを続けて呼ぶ。daemon は `prepareRun` が返した時点で実行 ID を返し、`executeRun` をバックグラウンドで動かす
- イベントには必ず `runId` と `at`（ISO 8601 の時刻）が付く。複数の実行のイベントを 1 本の流れにまとめても区別できる
- `slots`（`createSlots(n)` で作る）を渡すと、実行の `concurrency` に加えて、実行をまたいだエージェントの数も n 個までに制限する。枠はタスクの全試行のあいだ持ち続け、待った順に渡す。枠を待っている間に中断されたタスクは、試行せずに `interrupted` になる
- 実行には動かしているプロセスの ID（`pid`）を記録する。`Store.recoverInterrupted` は、状態が `running` のままで、そのプロセスがもう動いていない実行を `interrupted` にし、終わっていないタスクと試行も閉じる。daemon の起動時に呼ぶ。同じマシンで `kantoku run` が動かしている実行には触れない（DB はリポジトリの中にあるので、別のマシンから同じ DB を使うことは考えない）
- DB は WAL モードで `busy_timeout` を 5 秒にしている。別のプロセスが書き込んでいる間も読め、書き込みはロックが外れるまで待つ
- 試行のログは `.kantoku/runs/<runId>/<taskId>/attempt-N.agent.log` と `attempt-N.verify.log`。パスは `attemptLogPath` で得る

### API（フェーズ 1）

`packages/api` の `createApp(deps)` が Hono のアプリを返す。サーバーの起動は daemon が行い、api は daemon の実装ではなく `ApiDeps`（トークン、実行の記録を読む `store`、daemon の情報）だけに依存する。

- 認証: `/api/health` を含め、すべての `/api/*` で `Authorization: Bearer <token>` を確かめる。トークンはハッシュをとってから `timingSafeEqual` で比べる。`/api/health` も認証するのは、リポジトリのパスや pid を他のユーザーに見せないため。CLI は `.kantoku/daemon.json` からトークンを読めるので困らない
- エラーはすべて `{ error: { code, message } }`。主な `code` は `unauthorized`（401）、`invalid_request`（400）、`run_not_found` / `not_found`（404）、`internal_error`（500）
- `GET /api/runs?limit=` の `limit` は 1〜200（既定 20）
- `AppType` を公開しているので、CLI や Web UI は `hono/client` の `hc<AppType>()` で型付きで呼べる

### daemon（フェーズ 1）

`packages/daemon` の `startDaemon({ repo })` が、1 つのリポジトリを担当する daemon を起動する。

- **RunManager**
  - `submit` は `prepareRun` で記録を作った時点で実行 ID を返し、`executeRun` を裏で動かす
  - `cancel` はその実行の `AbortController` を止める
  - 実行をまたいだエージェントの数は `maxAgents`（既定 3）までに抑える。core の `slots` を全実行で共有する
  - 担当と違うリポジトリの実行は断る
  - 想定外のエラーで終わった実行は、`Store.closeRun` で `interrupted` にする
- **EventHub**
  - 全実行のイベントに daemon 内の連番 `seq` を振り、直近 1000 件を残す
  - `since(seq)` は、その後のイベントと、欠けずに返せたか（`complete`）を返す
  - 最後の連番より大きい `seq`（再起動前の daemon のもの）は `complete: false` にして、状態を取り直させる
- **接続情報**
  - `.kantoku/daemon.json`（`{ pid, host, port, token, startedAt, version }`）を 0600 で作る
  - 作るときは排他的に作る（`wx`）。動いている daemon のファイルがあれば起動しない。プロセスがもういないファイルは置き換える
  - トークンは起動ごとに `randomBytes(32)` から作る
- **起動**
  - 待ち受けるのは既定で `127.0.0.1` の空いているポート。ループバック以外の host では警告を出す
  - 起動時に `Store.recoverInterrupted` で前の daemon の実行を片付ける。エージェントのプロセスが残っている可能性があることも警告する（プロセスを止めるところまではしない。pid が再利用されて別のプロセスを止める危険があるため）
- **停止**: `stop()`（`stopOnSignals` で SIGTERM / SIGINT に結びつける）は次の順で止める
  1. 新しい実行を断る
  2. 登録の途中のものを待つ
  3. 動いている実行を止めて `interrupted` にする
  4. HTTP サーバーを閉じ、`daemon.json` を消す

### 開発環境の決めごと

- ソースの import は `.ts` 拡張子で書く。Node 26 はそのまま実行でき、ビルド時は tsc が `.js` に書き換える（`rewriteRelativeImportExtensions`）。Node の型除去で実行できない構文（`enum`、コンストラクター引数でのプロパティ宣言など）は `erasableSyntaxOnly` で禁止している
- ワークスペースのパッケージは export 条件 `source` で src を公開する。`pnpm kantoku` はこれを使ってビルドなしで動く。Vitest ではこの条件が Node 向けのテストに効かないため、エイリアスで src を指している
- テストは本物のエージェントを使わず、`command` エージェントと一時的な git リポジトリで行う。一時ディレクトリはテストごとに片付ける

### 未確認のこと

- Codex は本物ではまだ動かしていない。イベントの形式は Codex のソースコード（`codex-rs/exec/src/exec_events.rs`）の定義に合わせ、テストは模擬のイベントで行っている

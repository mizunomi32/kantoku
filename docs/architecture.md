# kantoku 設計方針

この文書は、実装を始める前に決めた方針をまとめたものです。実装を進める中で変わった点は、この文書も合わせて更新します。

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
| 状態の保存     | SQLite                                       | サーバー 1 台なら十分。まず `node:sqlite` を試し、問題があれば `better-sqlite3` に切り替える                                           |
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

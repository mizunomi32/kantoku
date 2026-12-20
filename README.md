# kantoku

**kantoku（監督）** は、Claude Code や Codex などのコーディングエージェントを Linux サーバー上で並列に動かし、まとめて管理するためのオーケストレーターです。

> [!NOTE]
> 現在は設計段階で、まだ動くコードはありません。方針は [docs/architecture.md](docs/architecture.md) にまとめています。

## 目指すもの

- タスクを渡すと、エージェントごとに専用の git worktree とブランチを作って並列に作業させる
- 作業後にテストなどの検証コマンドを実行し、失敗したら結果を添えて自動で再試行する
- 検証済みのブランチを一覧にし、人が確認してからマージする
- 状態とログを Web UI から確認・操作できるようにする（サーバーにはリモートから安全に接続する前提）

## 対応予定のエージェント

- [Claude Code](https://docs.claude.com/en/docs/claude-code)（`claude -p`）
- [Codex CLI](https://github.com/openai/codex)（`codex exec`）
- 任意のシェルコマンド（独自のエージェントやテスト用）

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

## 注意

kantoku はエージェントにサーバー上のコードを書き換えさせ、コマンドを実行させるツールです。インターネットに直接公開せず、Tailscale や Cloudflare Access などの認証付きの経路の内側で使ってください。

## ライセンス

[MIT](LICENSE)

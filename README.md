# kantoku

**kantoku（監督）** は、Claude Code や Codex などのコーディングエージェントを Linux サーバー上で並列に動かし、まとめて管理するためのオーケストレーターです。

> [!NOTE]
> 現在は MVP（CLI だけの最小限の版）です。API サーバーと Web UI はこれから作ります。方針は [docs/architecture.md](docs/architecture.md) にまとめています。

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

| コマンド                         | 内容                                                                                                                                                                   |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kantoku init [file]`            | タスクファイルの雛形を作る                                                                                                                                             |
| `kantoku run <file>`             | タスクを実行する。`-j N` で並列数を変える。`--dry-run` で計画だけ表示する                                                                                              |
| `kantoku status [runId]`         | 実行の結果を表示する（省略すると最新）。`--json` で JSON を出す                                                                                                        |
| `kantoku status --watch [runId]` | 実行が終わるまで、状態を表示し続ける                                                                                                                                   |
| `kantoku logs <taskId>`          | タスクの試行のログを表示する。`-f` で追記される分を表示し続ける                                                                                                        |
| `kantoku list`                   | 過去の実行を一覧する                                                                                                                                                   |
| `kantoku clean <runId>`          | worktree を片付ける。`--delete-branches` でブランチも消す。コミットしていない変更がある worktree と、使っているプロセスが残っている worktree は `--force` なしでは残す |

実行中に Ctrl-C を押すと、動いているエージェントを止めます。それまでの変更はブランチに残ります。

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

リポジトリの daemon が動いていれば（`.kantoku/daemon.json` があり、応答すれば）、`status --watch` と `logs -f` は daemon から更新を受け取ります。動いていなければ、記録とログのファイルを一定の間隔で読み直します。どちらでも表示は同じです。daemon には、このマシンのループバック（`127.0.0.1` / `::1`）でだけ繋ぎ、環境変数のプロキシ（`HTTP_PROXY`）は通しません。

`kantoku logs add-login | head` のように出力の受け手が先に閉じたときは、静かに終了コード 0 で終わります。`kantoku run` は、出力の受け手が閉じても実行を止めません。

### タスクファイル

| キー                      | 既定値   | 内容                                                                                                       |
| ------------------------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `repo`                    | `.`      | 対象のリポジトリ（タスクファイルからの相対パス）                                                           |
| `base`                    | `HEAD`   | worktree の起点にするブランチやコミット                                                                    |
| `concurrency`             | `3`      | 同時に動かすエージェントの数                                                                               |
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

| 場所                                      | 内容                             |
| ----------------------------------------- | -------------------------------- |
| `.kantoku/kantoku.db`                     | 実行の履歴（SQLite）             |
| `.kantoku/worktrees/<実行ID>/<タスクID>/` | タスクごとの worktree            |
| `.kantoku/runs/<実行ID>/<タスクID>/`      | エージェントと検証コマンドのログ |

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

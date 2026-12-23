import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ConfigError,
  deleteBranch,
  GitError,
  git,
  hasUncommittedChanges,
  loadConfig,
  processesUsingDirs,
  removeWorktree,
  repoRoot,
  runTasks,
  Store,
  VERSION,
} from "@kantoku/core";
import { DEFAULT_HOST, DEFAULT_MAX_AGENTS } from "@kantoku/daemon";
import { type DaemonHooks, daemonStart, daemonStatus, daemonStop, hostOption } from "./daemon.ts";
import { formatEvent, formatRun, formatRunList, formatTable } from "./format.ts";

export interface Io {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  /** 相対パスの基準 */
  cwd: string;
  /** Ctrl-C などで中断するためのシグナル */
  signal?: AbortSignal;
  /** 呼び出し側が掛けている SIGINT / SIGTERM の処理を外す。フォアグラウンドの daemon が自分で受けるため */
  releaseSignals?: () => void;
  /** daemon のコマンドの待ち時間などの調整。テストや組み込みのためのもの */
  daemon?: DaemonHooks;
  /**
   * ディレクトリごとの、それを使っているプロセスの pid。確かめられない環境では undefined。
   * 省略すると core の processesUsingDirs (テストで差し替える)
   */
  processesUsingDirs?: (dirs: string[]) => Map<string, number[]> | undefined;
}

export const HELP = `kantoku ${VERSION} — コーディングエージェントを git worktree で並列に動かすオーケストレーター

使い方:
  kantoku init [file]              タスクファイルの雛形を作る（既定: kantoku.yaml）
  kantoku run <file>               タスクファイルのタスクを実行する
  kantoku status [runId]           実行の結果を表示する（runId を省略すると最新）
  kantoku list                     過去の実行を一覧する
  kantoku clean <runId>            実行で作った worktree を片付ける
  kantoku daemon start             daemon（実行を管理し、API を配信する常駐プロセス）を起動する
  kantoku daemon stop              daemon を止める（動いている実行は中断する）
  kantoku daemon status            daemon が動いているか、接続先、実行中の実行を表示する

オプション:
  -j, --concurrency <n>   run: 同時に動かすエージェントの数（タスクファイルの値を上書き）
  --dry-run               run: 実行せずに計画だけ表示する
  --repo <dir>            status / list / clean / daemon: 対象のリポジトリ（既定: カレントディレクトリ）
  --json                  status / daemon status: JSON で出力する
  -n, --limit <n>         list: 表示する件数（既定: 20）
  --delete-branches       clean: ブランチも削除する
  --force                 clean: 実行中の記録や、コミットしていない変更、worktree を使っているプロセスがあっても片付ける
                          （使っているプロセスがあれば、pid を警告として表示する）
  --foreground            daemon start: バックグラウンドにせず、その場で動かす（systemd など向け）
  --host <address>        daemon start: 待ち受ける IP アドレス（既定: ${DEFAULT_HOST}。名前は不可）
  --port <n>              daemon start: 待ち受けるポート（既定: 空いているポート）
  --max-agents <n>        daemon start: 同時に動かすエージェントの上限（既定: ${DEFAULT_MAX_AGENTS}）
  -h, --help              このヘルプを表示する
  -v, --version           バージョンを表示する

終了コード:
  0  成功（run はすべてのタスクが成功）
  1  エラー（設定の誤り、git の失敗など）。daemon status は daemon が動いていないとき
  2  run で成功しなかったタスクがある
`;

export const TEMPLATE = `# kantoku のタスクファイル
# 詳しくは https://github.com/mizunomi32/kantoku を参照してください。

repo: .          # 対象の git リポジトリ（このファイルからの相対パス）
base: HEAD       # worktree の起点にするブランチやコミット
concurrency: 3   # 同時に動かすエージェントの数

defaults:
  agent: claude          # claude / codex / command
  timeoutMinutes: 30     # 1 回の試行の時間上限
  retries: 1             # 検証に失敗したときの再試行回数
  # verify: npm test     # 作業後に worktree で実行する検証コマンド（終了コード 0 で合格）

agents:
  claude:
    permissionMode: acceptEdits
    # model: sonnet
    # maxBudgetUsd: 2                       # 1 回の試行の費用の上限（USD）
    # allowedTools: ["Bash(npm test)"]      # 確認なしで使わせるツール
  codex:
    sandbox: workspace-write
    # model: <Codex のモデル名>

tasks:
  - id: readme-usage
    prompt: |
      README.md に使い方の節を追加してください。
  # - id: add-tests
  #   agent: codex
  #   verify: npm test
  #   prompt: |
  #     テストが足りない箇所にテストを追加してください。
`;

class UsageError extends Error {}

const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

function positiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`${name} は 1 以上の整数で指定してください`);
  return n;
}

function portNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || n > 65535) throw new UsageError("--port は 0〜65535 の整数で指定してください");
  return n;
}

function timestamp(): string {
  return new Date().toTimeString().slice(0, 8);
}

/** 履歴がまだないリポジトリでは、データベースを作らずに undefined を返す */
async function openStore(repo: string): Promise<Store | undefined> {
  const file = path.join(repo, ".kantoku", "kantoku.db");
  return (await exists(file)) ? new Store(file) : undefined;
}

/**
 * Ctrl-C を受けたときに出す文。エージェントを動かすのは run だけなので、ほかのコマンドでは、エージェントを止めているとは言わない。
 * 引数の解釈はまだなので、コマンドより前に値を取るオプションがあってもよいよう、単語があるかだけを見る
 */
export function interruptNote(args: string[]): string {
  return args.includes("run") && !args.includes("daemon")
    ? "中断します。実行中のエージェントを止めています…（もう一度 Ctrl-C で強制終了）"
    : "中断します…（もう一度 Ctrl-C で強制終了）";
}

export async function main(argv: string[], io: Io): Promise<number> {
  try {
    return await dispatch(argv, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`${e.message}\n\n${HELP}`);
      return 1;
    }
    if (e instanceof ConfigError || e instanceof GitError) {
      io.stderr(`エラー: ${e.message}\n`);
      return 1;
    }
    if (e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS")) {
      io.stderr(`${e.message}\n\n${HELP}`);
      return 1;
    }
    throw e;
  }
}

async function dispatch(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      concurrency: { type: "string", short: "j" },
      "dry-run": { type: "boolean" },
      repo: { type: "string" },
      json: { type: "boolean" },
      limit: { type: "string", short: "n" },
      "delete-branches": { type: "boolean" },
      force: { type: "boolean" },
      foreground: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      "max-agents": { type: "string" },
    },
  });
  const [command, arg, ...rest] = positionals;
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !command) {
    io.stdout(HELP);
    return values.help ? 0 : 1;
  }
  if (rest.length) throw new UsageError(`余分な引数があります: ${rest.join(" ")}`);

  const resolve = (p: string) => path.resolve(io.cwd, p);
  const targetRepo = () => repoRoot(resolve(values.repo ?? "."));

  switch (command) {
    case "init": {
      const file = resolve(arg ?? "kantoku.yaml");
      if (await exists(file)) {
        io.stderr(`${path.relative(io.cwd, file)} はすでにあります\n`);
        return 1;
      }
      await writeFile(file, TEMPLATE);
      io.stdout(
        `${path.relative(io.cwd, file)} を作りました。タスクを書いて kantoku run で実行してください。\n`,
      );
      return 0;
    }

    case "run": {
      if (!arg) throw new UsageError("タスクファイルを指定してください: kantoku run <file>");
      const concurrency = positiveInt(values.concurrency, "--concurrency");
      const file = resolve(arg);
      const config = await loadConfig(file);
      if (concurrency) config.concurrency = concurrency;

      if (values["dry-run"]) {
        const rows = [["タスク", "エージェント", "検証", "再試行", "時間上限"]];
        for (const t of config.tasks) {
          rows.push([t.id, t.agent, t.verify ?? "-", String(t.retries), `${t.timeoutMinutes} 分`]);
        }
        io.stdout(`リポジトリ: ${config.repo}\nベース: ${config.base}\n並列数: ${config.concurrency}\n\n`);
        io.stdout(`${formatTable(rows)}\n`);
        return 0;
      }

      const record = await runTasks(config, {
        taskFile: file,
        ...(io.signal ? { signal: io.signal } : {}),
        onEvent: (e) => {
          const line = formatEvent(e);
          if (line) io.stderr(`${timestamp()} ${line}\n`);
        },
      });
      io.stdout(`\n${formatRun(record)}\n`);
      return record.tasks.every((t) => t.status === "passed") ? 0 : 2;
    }

    case "status": {
      const store = await openStore(await targetRepo());
      try {
        const runId = arg ?? store?.latestRunId();
        const record = runId ? store?.getRun(runId) : undefined;
        if (!record) {
          io.stderr(arg ? `実行 ${arg} は見つかりません\n` : "実行の履歴がありません\n");
          return 1;
        }
        io.stdout(values.json ? `${JSON.stringify(record, null, 2)}\n` : `${formatRun(record)}\n`);
        return 0;
      } finally {
        store?.close();
      }
    }

    case "list": {
      const limit = positiveInt(values.limit, "--limit") ?? 20;
      const store = await openStore(await targetRepo());
      try {
        const runs = store?.listRuns(limit) ?? [];
        io.stdout(runs.length ? `${formatRunList(runs)}\n` : "実行の履歴がありません\n");
        return 0;
      } finally {
        store?.close();
      }
    }

    case "clean": {
      if (!arg) throw new UsageError("実行 ID を指定してください: kantoku clean <runId>");
      const repo = await targetRepo();
      const store = await openStore(repo);
      try {
        const record = store?.getRun(arg);
        if (!record) {
          io.stderr(`実行 ${arg} は見つかりません\n`);
          return 1;
        }
        if (record.status === "running" && !values.force) {
          io.stderr(
            `実行 ${arg} は実行中として記録されています。止まっているなら --force を付けて実行してください\n`,
          );
          return 1;
        }
        let kept = false;
        // kantoku が作って、いまもある worktree。途中で止まった実行では、コミットする前の作業が残っていることがある
        // (--force では確かめない)
        const dirty = new Map<string, boolean>();
        // .git が壊れているなどで、変更の有無を確かめられない worktree。ほかの worktree の片付けは続ける
        const unreadable = new Map<string, string>();
        for (const t of record.tasks) {
          if (!t.created || !(await exists(t.worktree))) continue;
          let changed = false;
          try {
            changed = !values.force && (await hasUncommittedChanges(t.worktree));
          } catch (e) {
            unreadable.set(t.worktree, e instanceof Error ? e.message : String(e));
          }
          dirty.set(t.worktree, changed);
        }
        // 親が落ちたあとに残ったエージェントの子孫などが、まだ worktree で動いていることがある。
        // 消し始める直前に確かめる (ある時点の確認なので、このあとに始まるプロセスまでは防げない)。
        // /proc を読むのには時間がかかりうるので、worktree ごとに読み直さず、1 度だけ読む。
        // 変更が残っている worktree こそ使われていることが多いので、変更の有無に関係なく確かめ、理由は両方とも伝える
        const scanned = dirty.size
          ? (io.processesUsingDirs ?? processesUsingDirs)([...dirty.keys()])
          : new Map<string, number[]>();
        // 確かめられない環境では、落ちた daemon の実行 (recoverInterrupted が閉じたもの) だけを疑う。
        // その実行は、親と試行のプロセスグループしか確かめずに interrupted にしている
        const unverified = scanned === undefined && record.recoveredAt !== undefined;
        for (const t of record.tasks) {
          // 既存のブランチや worktree と衝突して作れなかったタスクは、他人のものなので消さない
          if (!t.created) {
            if (await exists(t.worktree)) {
              io.stdout(`kantoku が作ったものではないので残します: ${path.relative(repo, t.worktree)}\n`);
            }
            continue;
          }
          // 上で調べたときにあったものだけを扱う
          if (dirty.has(t.worktree)) {
            const rel = path.relative(repo, t.worktree);
            const users: number[] = scanned?.get(t.worktree) ?? [];
            if (values.force) {
              // --force は消す。ただし、プロセスがまだ書き込んでいるかもしれないことは伝える
              if (users.length) {
                io.stderr(
                  `警告: 使っているプロセスがあるまま消します: ${rel}（pid ${users.join(", ")}。まだ動いていて、書き込みを続けるかもしれません。確かめて止めてください）\n`,
                );
              } else if (unverified) {
                io.stderr(
                  `警告: プロセスが残っていないことを確かめられないまま消します: ${rel}（動かしていたプロセスが落ちたあとに閉じた実行です。エージェントや検証のプロセスが残っていないか確かめてください）\n`,
                );
              }
            } else {
              const suspect = users.length > 0 || unverified;
              if (dirty.get(t.worktree)) {
                // プロセスの理由もあるときは、--force の案内はそちらに 1 度だけ、注意と一緒に書く
                io.stderr(
                  `コミットしていない変更があるので残します: ${rel}${suspect ? "" : "（消すときは --force を付けてください）"}\n`,
                );
              }
              const unreadableReason = unreadable.get(t.worktree);
              if (unreadableReason !== undefined) {
                io.stderr(`変更の有無を確かめられないので残します: ${rel}（${unreadableReason}）\n`);
              }
              if (users.length) {
                io.stderr(
                  `使っているプロセスがあるので残します: ${rel}（pid ${users.join(", ")}。先にプロセスを止めてから、やり直してください。--force はプロセスを止めずに worktree を消します。プロセスは書き込みを続けるかもしれず、コミットしていない変更も確かめずに消します）\n`,
                );
              } else if (unverified) {
                io.stderr(
                  `プロセスが残っていないことを確かめられないので残します: ${rel}（動かしていたプロセスが落ちたあとに閉じた実行です。エージェントや検証のプロセスが止まっていることを確かめてから --force を付けてください。--force はコミットしていない変更も確かめずに消します）\n`,
                );
              }
              if (dirty.get(t.worktree) || unreadableReason !== undefined || suspect) {
                kept = true;
                continue;
              }
            }
            // 確認のあとに書き込まれた変更は、削除する Git がもう一度確かめて断る
            try {
              await removeWorktree(repo, t.worktree, { force: values.force === true });
            } catch (e) {
              io.stderr(
                `削除できないので残します: ${path.relative(repo, t.worktree)}（${e instanceof Error ? e.message : String(e)}。消すときは --force を付けてください）\n`,
              );
              kept = true;
              continue;
            }
            io.stdout(`worktree を削除: ${path.relative(repo, t.worktree)}\n`);
          }
          if (values["delete-branches"]) {
            const found = await git(repo, ["branch", "--list", "--", t.branch]);
            if (found) {
              await deleteBranch(repo, t.branch);
              io.stdout(`ブランチを削除: ${t.branch}\n`);
            }
          }
        }
        // prune は、中を読めない worktree の登録 (index や HEAD を含む) も消す。残すと伝えたものを使えなくしないよう、行わない
        if (!unreadable.size) await git(repo, ["worktree", "prune"]);
        if (!values["delete-branches"]) {
          io.stdout("ブランチは残しています。消すときは --delete-branches を付けてください\n");
        }
        return kept ? 1 : 0;
      } finally {
        store?.close();
      }
    }

    case "daemon": {
      switch (arg) {
        case "start": {
          const port = portNumber(values.port);
          const maxAgents = positiveInt(values["max-agents"], "--max-agents");
          if (values.host === "") throw new UsageError("--host を指定してください");
          // 名前とゾーン付きのアドレスは、あとで daemon につなぐ先を 1 つに決められないので受け付けない
          const host = values.host === undefined ? undefined : hostOption(values.host);
          if (host && "error" in host) throw new UsageError(host.error);
          return daemonStart(
            await targetRepo(),
            {
              foreground: values.foreground === true,
              ...(host ? { host: host.host } : {}),
              ...(port !== undefined ? { port } : {}),
              ...(maxAgents !== undefined ? { maxAgents } : {}),
            },
            io,
          );
        }
        case "stop":
          return daemonStop(await targetRepo(), io);
        case "status":
          return daemonStatus(await targetRepo(), values.json === true, io);
        default:
          throw new UsageError(
            arg
              ? `不明なコマンドです: daemon ${arg}`
              : "start / stop / status のどれかを指定してください: kantoku daemon <start|stop|status>",
          );
      }
    }

    default:
      throw new UsageError(`不明なコマンドです: ${command}`);
  }
}

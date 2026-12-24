import { access, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  ConfigError,
  failedTaskIds,
  GitError,
  killAllProcesses,
  MAX_CONCURRENCY,
  parseConfig,
  planRerun,
  RerunError,
  type RunConfig,
  type RunOptions,
  type RunRecord,
  type RunSummary,
  readTaskFile,
  repoRoot,
  resolveCommit,
  runTasks,
  Store,
  VERSION,
} from "@kantoku/core";
import { formatEvent, formatRun, formatRunList, formatTable, runExitCode } from "./format.ts";
import type { Io } from "./io.ts";
import { receivingDir, repoPlaces, rootAllowed, rootRefusal } from "./root.ts";
import type { DaemonRequest } from "./run.ts";
import { sanitize, sanitizeBlock, sanitizeLine } from "./sanitize.ts";

export type { Io, Timing } from "./io.ts";

export const HELP = `kantoku ${VERSION} — コーディングエージェントを git worktree で並列に動かすオーケストレーター

使い方:
  kantoku init [file]              タスクファイルの雛形を作る（既定: kantoku.yaml）
  kantoku run <file>               タスクファイルのタスクを実行する。daemon が動いていれば daemon に任せ、進み具合を表示する
                                   （任せた実行は、Ctrl-C で表示をやめても、端末を閉じても続く）
  kantoku rerun [runId]            終わった実行を、同じ設定でもう一度、新しい実行として動かす（既定: 最新の実行）。
                                   ベースは、元の指定（base）をいま解決したコミット。前の実行の作業は引き継がない
  kantoku cancel [runId]           daemon に任せた実行を止める（既定: 実行中の最新のもの）
  kantoku status [runId]           実行の結果を表示する（runId を省略すると最新）
  kantoku status --watch [runId]   実行が終わるまで、状態を表示し続ける（Ctrl-C で終了）
  kantoku logs <taskId>            タスクの試行のログを表示する（既定: 最新の実行の、最新の試行）
  kantoku list                     過去の実行を一覧する
  kantoku close <runId>            動かしていたプロセスが落ちて「実行中」のまま残った記録を、中断として閉じる
                                   （プロセスは止めない。daemon は要らない）
  kantoku clean <runId>            実行で作った worktree を片付ける
  kantoku daemon start             daemon（実行を管理し、API を配信する常駐プロセス）を起動する
  kantoku daemon stop              daemon を止める（動いている実行は中断する）
  kantoku daemon status            daemon が動いているか、接続先、実行中の実行を表示する
  kantoku web                      ブラウザで画面を開くための URL を表示する（daemon が要る。URL にはトークンが入る）

オプション:
  -j, --concurrency <n>   run: 同時に動かすエージェントの数（1〜${MAX_CONCURRENCY}。タスクファイルの値を上書き）
  --dry-run               run / rerun: 実行せずに計画だけ表示する
  -d, --detach            run / rerun: daemon に任せたら、実行 ID を表示してすぐ終わる（daemon が動いていなければエラー）
  --local                 run / rerun: daemon が動いていても、この CLI の中で実行する
  --failed                rerun: 成功（変更なしを含む）しなかったタスクだけを動かす
  --read                  web: 見るだけで操作はできない、参照用のトークンの URL を表示する
  --repo <dir>            rerun / status / logs / list / cancel / close / clean / daemon / web: 対象のリポジトリ（既定: カレントディレクトリ）
  --json                  status / daemon status: JSON で出力する
  -w, --watch             status: 表示し続ける。端末では画面を描き直し、パイプでは変わった行だけを追記する
  --run <runId>           logs: 対象の実行（既定: 最新）
  --attempt <n>           logs: 対象の試行（既定: 最新）
  --verify                logs: エージェントのログの代わりに、検証コマンドのログを表示する
  -f, --follow            logs: 試行が終わるまで、追記される分を表示し続ける（Ctrl-C で終了）
  --raw                   logs: 整形も、制御文字の置き換えもせずに、ファイルの中身のまま表示する
                          （付けないときは、どのログでも、色などのエスケープを \\x1b のような見える形にする）
  -n, --limit <n>         list: 表示する件数（既定: 20）
  --delete-branches       clean: ブランチも削除する
  --force                 clean: 実行中の記録や、コミットしていない変更、worktree を使っているプロセスがあっても片付ける
                          （使っているプロセスがあれば、止めずに pid を警告として表示する。ロックした worktree は消さない）
                          close: もう動いていないことを確かめられなくても閉じる（動いていると分かっている実行は閉じない）
  --foreground            daemon start: バックグラウンドにせず、その場で動かす（systemd など向け）
  --host <address>        daemon start: 待ち受ける IP アドレス（既定: 127.0.0.1。名前は不可）
  --port <n>              daemon start: 待ち受けるポート（既定: 空いているポート）
  --max-agents <n>        daemon start: 同時に動かすエージェントの上限（既定: 3）
  --allow-root            init / run / rerun / clean / daemon start: root で、持ち主が root でないリポジトリでも続ける
                          （付けないと、root のファイルを残さないよう、何もせずに終わる。KANTOKU_ALLOW_ROOT=1 でも同じ）
  -h, --help              このヘルプを表示する
  -v, --version           バージョンを表示する

終了コード:
  0  成功（run と rerun はすべてのタスクが成功。rerun --failed で、動かすタスクがないときも）
  1  エラー（設定の誤り、git の失敗など）。daemon status は daemon が動いていないとき
  2  run か rerun で成功しなかったタスクがある
  130  Ctrl-C や SIGTERM、端末を閉じたこと（SIGHUP）で中断した。daemon に任せた run では、表示をやめただけで、実行の結果は表さない
`;

export const TEMPLATE = `# kantoku のタスクファイル
# 詳しくは https://github.com/mizunomi32/kantoku を参照してください。

repo: .          # 対象の git リポジトリ（このファイルからの相対パス）
base: HEAD       # worktree の起点にするブランチやコミット
concurrency: 3   # 同時に動かすエージェントの数

defaults:
  agent: claude          # claude / codex / command
  timeoutMinutes: 30     # 1 回の試行の時間上限
  retries: 1             # 検証に失敗したときや、競合が残ったときの再試行回数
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
/** 実行の記録があるかを確かめられない */
class RecordsError extends Error {}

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

/** タスクファイルの concurrency と同じ範囲だけを受け付ける (daemon に任せても、CLI の中で実行しても同じ) */
function concurrencyNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) {
    throw new UsageError(`--concurrency (-j) は 1〜${MAX_CONCURRENCY} の整数で指定してください`);
  }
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
  try {
    await access(file);
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT") return undefined;
    // .kantoku/ は作った人だけが入れる。ほかの利用者に「履歴がない」と答えない
    throw new RecordsError(`実行の記録 (${file}) を確かめられません: ${code}`);
  }
  return new Store(file);
}

export async function main(argv: string[], given: Io): Promise<number> {
  // 標準エラー出力に出すのは人が読む文だけなので、コマンドごとの置き換えに漏れがあっても端末を操作されないよう、必ず通す
  const io: Io = { ...given, stderr: (text) => given.stderr(sanitize(text)) };
  try {
    return await dispatch(argv, io);
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`${sanitize(e.message)}\n\n${HELP}`);
      return 1;
    }
    if (
      e instanceof ConfigError ||
      e instanceof GitError ||
      e instanceof RerunError ||
      e instanceof RecordsError
    ) {
      io.stderr(`エラー: ${sanitizeBlock(e.message)}\n`);
      return 1;
    }
    if (e instanceof TypeError && "code" in e && String(e.code).startsWith("ERR_PARSE_ARGS")) {
      io.stderr(`${sanitizeBlock(e.message)}\n\n${HELP}`);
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
      detach: { type: "boolean", short: "d" },
      local: { type: "boolean" },
      repo: { type: "string" },
      json: { type: "boolean" },
      limit: { type: "string", short: "n" },
      "delete-branches": { type: "boolean" },
      force: { type: "boolean" },
      watch: { type: "boolean", short: "w" },
      run: { type: "string" },
      attempt: { type: "string" },
      verify: { type: "boolean" },
      follow: { type: "boolean", short: "f" },
      raw: { type: "boolean" },
      read: { type: "boolean" },
      foreground: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      "max-agents": { type: "string" },
      "allow-root": { type: "boolean" },
      failed: { type: "boolean" },
    },
  });
  const [command, arg, ...rest] = positionals;
  // 記録・git・タスクファイル・daemon から来る文字列を含むので、制御文字を見える形にしてから出す (stderr は main で通している)。
  // io.stdout をそのまま使うのは、機械向けの --json、画面を描き直す status --watch、ログを自分で置き換える logs だけ
  const out = (text: string) => io.stdout(sanitize(text));
  const err = io.stderr;
  const textIo: Io = { ...io, stdout: out };
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !command) {
    io.stdout(HELP);
    return values.help ? 0 : 1;
  }
  if (rest.length) throw new UsageError(`余分な引数があります: ${sanitizeLine(rest.join(" "))}`);

  const resolve = (p: string) => path.resolve(io.cwd, p);
  const targetRepo = () => repoRoot(resolve(values.repo ?? "."));

  const allowRoot = rootAllowed(values["allow-root"]);
  /** ファイルを作るコマンドで、何かを作る前に確かめる。続けてはいけなければ、その理由 */
  const refuseRoot = (places: () => Promise<string[]>) =>
    allowRoot ? undefined : rootRefusal(places, argv, io.user);

  /** --dry-run の表示 */
  const showPlan = (config: RunConfig, baseCommit: string) => {
    const rows = [["タスク", "エージェント", "検証", "再試行", "時間上限"]];
    for (const t of config.tasks) {
      rows.push([t.id, t.agent, t.verify ?? "-", String(t.retries), `${t.timeoutMinutes} 分`]);
    }
    out(
      `リポジトリ: ${sanitizeLine(config.repo)}\nベース: ${sanitizeLine(config.base)} @ ${baseCommit.slice(0, 8)}\n並列数: ${config.concurrency}\n\n`,
    );
    out(`${formatTable(rows)}\n`);
    return 0;
  };

  /** 実行を daemon に任せるか、daemon が動いていなければ (--local でも) この CLI の中で動かす */
  const launch = async (config: RunConfig, options: RunOptions, request: DaemonRequest): Promise<number> => {
    const repo = await repoRoot(config.repo);
    const refusal = await refuseRoot(() => repoPlaces(repo));
    if (!values.local) {
      const { runThroughDaemon } = await import("./run.ts");
      // 任せるのは、タスクファイルの repo を担当する daemon。カレントディレクトリのものではない
      const code = await runThroughDaemon({
        repo,
        request,
        detach: values.detach === true,
        // 動いている daemon に任せるだけなら、この CLI は何も作らないので、root でも断らない
        // (daemon が root で動いていれば root のファイルができるが、それは daemon start で許したもの)
        io: refusal ? { ...textIo, keepStale: true } : textIo,
        localRefused: refusal !== undefined,
      });
      if (code !== undefined) return code;
      // 断るなら、daemon の起動や --detach を外すことを勧めても、それも断ることになる
      if (values.detach && !refusal) {
        err(
          "エラー: daemon が動いていないので、--detach では実行できません。\n" +
            "  kantoku daemon start で起動するか、--detach を外してこの CLI の中で実行してください\n",
        );
        return 1;
      }
    }

    if (refusal) {
      err(
        `${refusal}  リポジトリの daemon を持ち主が動かしていれば（kantoku daemon start）、root の ${command} も daemon に任せられます\n`,
      );
      return 1;
    }

    // Ctrl-C のときだけ、止めていることを伝える (止まるまで少しかかるため)
    const onAbort = () => {
      if (io.signal?.reason === "SIGINT") {
        err("\n中断します。実行中のエージェントを止めています…（もう一度 Ctrl-C で強制終了）\n");
      }
    };
    io.signal?.addEventListener("abort", onAbort, { once: true });
    const release = io.holdProcesses?.(() => killAllProcesses("SIGKILL"));
    const record = await runTasks(config, {
      ...options,
      ...(io.signal ? { signal: io.signal } : {}),
      onEvent: (e) => {
        const line = formatEvent(e);
        if (line) err(`${timestamp()} ${line}\n`);
      },
    }).finally(() => {
      release?.();
      io.signal?.removeEventListener("abort", onAbort);
    });
    out(`\n${formatRun(record)}\n`);
    return runExitCode(record);
  };

  if (values.failed && command !== "rerun") throw new UsageError("--failed は rerun だけで使えます");

  switch (command) {
    case "init": {
      const file = resolve(arg ?? "kantoku.yaml");
      if (await exists(file)) {
        err(`${sanitizeLine(path.relative(io.cwd, file))} はすでにあります\n`);
        return 1;
      }
      const refusal = await refuseRoot(async () => [await receivingDir(file)]);
      if (refusal) {
        err(refusal);
        return 1;
      }
      await writeFile(file, TEMPLATE);
      out(
        `${sanitizeLine(path.relative(io.cwd, file))} を作りました。タスクを書いて kantoku run で実行してください。\n`,
      );
      return 0;
    }

    case "run": {
      if (!arg) throw new UsageError("タスクファイルを指定してください: kantoku run <file>");
      const concurrency = concurrencyNumber(values.concurrency);
      if (values.detach && values.local) throw new UsageError("--detach と --local は一緒に使えません");
      const file = resolve(arg);
      // daemon に送る中身と、ここで検証する中身が食い違わないよう、1 度だけ読む
      const text = await readTaskFile(file);
      const config = parseConfig(text, path.dirname(file));
      if (concurrency) config.concurrency = concurrency;

      if (values["dry-run"]) {
        // 動かすときに断られるものを、計画だけ見て「動く」と思わせない
        const baseCommit = await resolveCommit(await repoRoot(config.repo), config.base);
        return showPlan(config, baseCommit);
      }
      return launch(
        config,
        { taskFile: file },
        { kind: "submit", taskFile: file, text, ...(concurrency !== undefined ? { concurrency } : {}) },
      );
    }

    case "rerun": {
      // 空の変数を渡されたときなどに、最新の実行を黙って動かさない (費用がかかる)
      if (arg === "") throw new UsageError("実行 ID を指定してください");
      // 効かないオプションを黙って無視すると、違うものを動かしてしまう (--run で実行を選んだつもり、など)
      const allowed = ["failed", "detach", "local", "dry-run", "repo", "allow-root"];
      const extra = Object.keys(values).find((name) => !allowed.includes(name));
      if (extra) throw new UsageError(`--${extra} は rerun では使えません`);
      if (values.detach && values.local) throw new UsageError("--detach と --local は一緒に使えません");
      const repo = await targetRepo();
      const store = await openStore(repo);
      try {
        const runId = arg ?? store?.latestRunId();
        const record = runId ? store?.getRun(runId) : undefined;
        if (!store || !record) {
          err(arg ? `実行 ${sanitizeLine(arg)} は見つかりません\n` : "実行の履歴がありません\n");
          return 1;
        }
        const tasks = values.failed ? failedTaskIds(record) : undefined;
        if (tasks && !tasks.length && record.status !== "running") {
          err(
            `実行 ${sanitizeLine(record.id)} に、成功しなかったタスクはありません。何も実行しませんでした\n`,
          );
          return 0;
        }
        const { config, ...plan } = await planRerun(store, repo, record.id, tasks);
        if (values["dry-run"]) return showPlan(config, plan.baseCommit);
        // daemon に送り直しても別の実行を選ばないよう、実行 ID もタスクも、ここで決めたものを送る
        return await launch(config, plan, {
          kind: "rerun",
          runId: record.id,
          ...(tasks ? { tasks } : {}),
        });
      } finally {
        store?.close();
      }
    }

    case "cancel": {
      if (arg === "") throw new UsageError("実行 ID を指定してください");
      const repo = await targetRepo();
      const store = await openStore(repo);
      try {
        const { cancelRun } = await import("./cancel.ts");
        return await cancelRun({ repo, store, ...(arg !== undefined ? { runId: arg } : {}), io: textIo });
      } finally {
        store?.close();
      }
    }

    case "close": {
      if (!arg) throw new UsageError("実行 ID を指定してください: kantoku close <runId>");
      const repo = await targetRepo();
      const store = await openStore(repo);
      try {
        const { closeRun } = await import("./close.ts");
        return await closeRun({ repo, store, runId: arg, force: values.force === true, io: textIo });
      } finally {
        store?.close();
      }
    }

    case "status": {
      const repo = await targetRepo();
      // --json は機械向けなので、そのまま出す
      const show = (record: RunRecord) => {
        if (values.json) io.stdout(`${JSON.stringify(record, null, 2)}\n`);
        else out(`${formatRun(record)}\n`);
        return 0;
      };
      if (!values.watch) {
        const { fetchRun } = await import("./records.ts");
        const record = await fetchRun(repo, arg, io);
        if (record) return show(record);
      }
      const store = await openStore(repo);
      try {
        const runId = arg ?? store?.latestRunId();
        // API から読んだときと同じ項目にする
        const record = runId ? store?.getRun(runId, { details: true }) : undefined;
        if (!record || !store) {
          err(arg ? `実行 ${sanitizeLine(arg)} は見つかりません\n` : "実行の履歴がありません\n");
          return 1;
        }
        if (values.watch) {
          if (values.json) throw new UsageError("--watch と --json は一緒に使えません");
          const { watchStatus } = await import("./watch.ts");
          return await watchStatus({ repo, store, runId: record.id, io });
        }
        return show(record);
      } finally {
        store?.close();
      }
    }

    case "logs": {
      if (!arg) throw new UsageError("タスク ID を指定してください: kantoku logs <taskId>");
      const attempt = positiveInt(values.attempt, "--attempt");
      if (values.run === "") throw new UsageError("--run には実行 ID を指定してください");
      const repo = await targetRepo();
      const store = await openStore(repo);
      try {
        if (!store) {
          err("実行の履歴がありません\n");
          return 1;
        }
        const { showLogs } = await import("./logs.ts");
        return await showLogs({
          repo,
          store,
          taskId: arg,
          ...(values.run !== undefined ? { runId: values.run } : {}),
          ...(attempt !== undefined ? { attempt } : {}),
          kind: values.verify ? "verify" : "agent",
          follow: values.follow === true,
          raw: values.raw === true,
          io,
        });
      } finally {
        store?.close();
      }
    }

    case "list": {
      const limit = positiveInt(values.limit, "--limit") ?? 20;
      const repo = await targetRepo();
      const show = (runs: RunSummary[]) => {
        out(runs.length ? `${formatRunList(runs)}\n` : "実行の履歴がありません\n");
        return 0;
      };
      const { fetchRuns } = await import("./records.ts");
      const fetched = await fetchRuns(repo, limit, io);
      if (fetched) return show(fetched);
      const store = await openStore(repo);
      try {
        return show(store?.listRuns(limit) ?? []);
      } finally {
        store?.close();
      }
    }

    case "clean": {
      if (!arg) throw new UsageError("実行 ID を指定してください: kantoku clean <runId>");
      const repo = await targetRepo();
      // git が設定や ref のファイルを作り直すので、消すだけでも root のファイルが残る
      const refusal = await refuseRoot(() => repoPlaces(repo));
      if (refusal) {
        err(refusal);
        return 1;
      }
      const store = await openStore(repo);
      try {
        const record = store?.getRun(arg);
        if (!record) {
          err(`実行 ${sanitizeLine(arg)} は見つかりません\n`);
          return 1;
        }
        const { cleanRun } = await import("./clean.ts");
        return await cleanRun({
          repo,
          record,
          force: values.force === true,
          deleteBranches: values["delete-branches"] === true,
          onAdopt: (taskId) => store?.updateTask(arg, taskId, { created: true, creationMark: null }),
          ...(io.processesUsingDirs ? { processesUsingDirs: io.processesUsingDirs } : {}),
          out,
          err,
        });
      } finally {
        store?.close();
      }
    }

    case "web": {
      if (arg !== undefined) throw new UsageError(`余分な引数があります: ${sanitizeLine(arg)}`);
      const { showWebUrl } = await import("./web.ts");
      return await showWebUrl({ repo: await targetRepo(), read: values.read === true, io: textIo });
    }

    case "daemon": {
      if (arg !== "start" && arg !== "stop" && arg !== "status") {
        throw new UsageError(
          arg
            ? `不明なコマンドです: daemon ${sanitizeLine(arg)}`
            : "start / stop / status のどれかを指定してください: kantoku daemon <start|stop|status>",
        );
      }
      const { daemonStart, daemonStatus, daemonStop, hostOption } = await import("./daemon.ts");
      // Ctrl-C のときだけ、受けたことを伝える。フォアグラウンドの daemon は、シグナルを自分で受ける (releaseSignals)
      const onAbort = () => {
        if (io.signal?.reason === "SIGINT") err("\n中断します…（もう一度 Ctrl-C で強制終了）\n");
      };
      io.signal?.addEventListener("abort", onAbort, { once: true });
      try {
        if (arg === "stop") return await daemonStop(await targetRepo(), textIo);
        if (arg === "status") {
          const json = values.json === true;
          return await daemonStatus(await targetRepo(), json, json ? io : textIo);
        }
        const port = portNumber(values.port);
        const maxAgents = positiveInt(values["max-agents"], "--max-agents");
        if (values.host === "") throw new UsageError("--host を指定してください");
        // 名前とゾーン付きのアドレスは、あとで daemon につなぐ先を 1 つに決められないので受け付けない
        const host = values.host === undefined ? undefined : hostOption(values.host);
        if (host && "error" in host) throw new UsageError(host.error);
        const repo = await targetRepo();
        const refusal = await refuseRoot(() => repoPlaces(repo));
        if (refusal) {
          err(refusal);
          return 1;
        }
        return await daemonStart(
          repo,
          {
            foreground: values.foreground === true,
            ...(host ? { host: host.host } : {}),
            ...(port !== undefined ? { port } : {}),
            ...(maxAgents !== undefined ? { maxAgents } : {}),
            ...(allowRoot ? { allowRoot } : {}),
          },
          textIo,
        );
      } finally {
        io.signal?.removeEventListener("abort", onAbort);
      }
    }

    default:
      throw new UsageError(`不明なコマンドです: ${sanitizeLine(command)}`);
  }
}

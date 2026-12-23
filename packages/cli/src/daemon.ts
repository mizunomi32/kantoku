import { spawn } from "node:child_process";
import { mkdir, open, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureExcluded, kantokuDir, processAlive, type RunSummary } from "@kantoku/core";
import {
  DaemonAlreadyRunningError,
  type DaemonInfo,
  readDaemonFile,
  removeDaemonFile,
  startDaemon,
  stopOnSignals,
} from "@kantoku/daemon";
import { formatRunList } from "./format.ts";

/** daemon のコマンドが使う入出力。cli.ts の Io のうち、ここで使う部分 */
export interface DaemonIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  signal?: AbortSignal;
  /** 呼び出し側が掛けている SIGINT / SIGTERM の処理を外す。フォアグラウンドの daemon が自分で受けるため */
  releaseSignals?: () => void;
  /** 待ち時間などの調整。テストや組み込みのためのもの */
  daemon?: DaemonHooks;
}

export interface DaemonHooks {
  /** バックグラウンドで起動するコマンド（既定: この CLI の `daemon start --foreground`）。引数はそのあとに足さない */
  command?: string[];
  /** バックグラウンドの起動で、応答を待つ時間 */
  startTimeoutMs?: number;
  /** stop で、プロセスが終わるのを待つ時間 */
  stopTimeoutMs?: number;
  /** バックグラウンドのプロセスを起動した直後に呼ぶ */
  onSpawn?: (pid: number) => void;
}

export interface DaemonStartOptions {
  foreground: boolean;
  host?: string;
  port?: number;
  maxAgents?: number;
}

/** `kantoku daemon status --json` の出力 */
export type DaemonStatus =
  | { running: false }
  | {
      running: true;
      /** /api/health が応答したか */
      responding: boolean;
      pid: number;
      url: string;
      host: string;
      port: number;
      startedAt: string;
      version: string;
      /** 実行中の実行。応答しなかったときは空 */
      activeRuns: RunSummary[];
    };

export const DEFAULT_START_TIMEOUT_MS = 15_000;
/** daemon は実行中のエージェントを止めるのに最長で 10 秒ほど待つので、それより長くする */
export const DEFAULT_STOP_TIMEOUT_MS = 30_000;
const POLL_MS = 50;
const HEALTH_TIMEOUT_MS = 2_000;
/** 応答しなかったプロセスに SIGTERM を送ってから SIGKILL を送るまでの猶予 */
const KILL_GRACE_MS = 5_000;

const STARTED = "daemon を起動しました";

export const DAEMON_LOG = "daemon.log";

export function daemonLogPath(repo: string): string {
  return path.join(kantokuDir(repo), DAEMON_LOG);
}

/** daemon.json の接続先の URL。すべてのアドレスで待ち受けているときは、ループバックにつなぐ */
export function daemonUrl(info: Pick<DaemonInfo, "host" | "port">): string {
  const host = info.host === "0.0.0.0" ? "127.0.0.1" : info.host === "::" ? "::1" : info.host;
  return `http://${host.includes(":") ? `[${host}]` : host}:${info.port}`;
}

async function apiGet(info: DaemonInfo, pathname: string, timeoutMs: number): Promise<unknown> {
  const res = await fetch(`${daemonUrl(info)}${pathname}`, {
    headers: { authorization: `Bearer ${info.token}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${pathname} が ${res.status} を返しました`);
  return res.json();
}

/** /api/health が、その daemon.json を書いたプロセスから返ってくるか */
async function healthy(info: DaemonInfo, timeoutMs = HEALTH_TIMEOUT_MS): Promise<boolean> {
  try {
    const body = (await apiGet(info, "/api/health", timeoutMs)) as { ok?: unknown; pid?: unknown };
    return body?.ok === true && body.pid === info.pid;
  } catch {
    return false;
  }
}

/** この CLI を、いまと同じ動かし方（ソースのまま、またはビルドしたもの）で起動するコマンド */
function selfCommand(): string[] {
  const self = fileURLToPath(import.meta.url);
  const ext = path.extname(self);
  const main = path.join(path.dirname(self), `main${ext}`);
  // ソースのまま動かすときは、ワークスペースのパッケージも src を読ませる
  return [process.execPath, ...(ext === ".ts" ? ["--conditions=source"] : []), main];
}

async function logTail(file: string, from: number, lines = 10): Promise<string> {
  try {
    const text = (await readFile(file)).subarray(from).toString("utf8").trimEnd();
    return text.split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} 秒`;

function isListenError(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && (e as NodeJS.ErrnoException).syscall === "listen";
}

export async function daemonStart(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  return opts.foreground ? startForeground(repo, opts, io) : startBackground(repo, opts, io);
}

async function startForeground(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  // 止める合図は daemon が自分で受ける (1 度目で実行を止めて終わり、2 度目でエージェントを強制終了する)
  io.releaseSignals?.();
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  try {
    daemon = await startDaemon({
      repo,
      ...(opts.host !== undefined ? { host: opts.host } : {}),
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      ...(opts.maxAgents !== undefined ? { maxAgents: opts.maxAgents } : {}),
      log: (m) => io.stderr(`${new Date().toISOString()} ${m}\n`),
    });
  } catch (e) {
    if (e instanceof DaemonAlreadyRunningError) {
      io.stderr(`エラー: ${e.message}\n`);
      return 1;
    }
    if (isListenError(e)) {
      io.stderr(`エラー: 待ち受けを始められませんでした: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  io.stdout(
    `${new Date().toISOString()} ${STARTED}: ${daemonUrl(daemon.info)}（pid ${daemon.info.pid}、リポジトリ: ${daemon.repo}）\n`,
  );

  return new Promise<number>((resolve) => {
    const finish = (code: number, message: string) => {
      release();
      io.signal?.removeEventListener("abort", onAbort);
      io.stdout(`${new Date().toISOString()} ${message}\n`);
      resolve(code);
    };
    const release = stopOnSignals(daemon, (signal, result) => {
      if (result.forced) finish(1, `${signal} をもう一度受けたので、エージェントを強制終了して終わります`);
      else if (result.error) {
        finish(1, `daemon の停止に失敗しました: ${(result.error as Error)?.message ?? result.error}`);
      } else finish(0, `${signal} を受けて daemon を止めました`);
    });
    // シグナルを呼び出し側が受けている場合 (組み込みやテスト) は、中断の合図で止める
    const onAbort = () => {
      daemon.stop().then(
        () => finish(0, "daemon を止めました"),
        (e: unknown) => finish(1, `daemon の停止に失敗しました: ${(e as Error)?.message ?? e}`),
      );
    };
    if (io.signal?.aborted) onAbort();
    else io.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function startBackground(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  const existing = await readDaemonFile(repo);
  if (existing && processAlive(existing.pid)) {
    io.stderr(
      `エラー: このリポジトリの daemon はもう動いています (pid ${existing.pid}、${daemonUrl(existing)})\n`,
    );
    return 1;
  }

  const timeoutMs = io.daemon?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const command = io.daemon?.command ?? [
    ...selfCommand(),
    "daemon",
    "start",
    "--foreground",
    "--repo",
    repo,
    ...(opts.host !== undefined ? ["--host", opts.host] : []),
    ...(opts.port !== undefined ? ["--port", String(opts.port)] : []),
    ...(opts.maxAgents !== undefined ? ["--max-agents", String(opts.maxAgents)] : []),
  ];
  const [file, ...args] = command;
  if (!file) throw new Error("daemon を起動するコマンドが空です");

  await mkdir(kantokuDir(repo), { recursive: true });
  await ensureExcluded(repo, ".kantoku/");
  const logFile = daemonLogPath(repo);
  const log = await open(logFile, "a", 0o600);
  let logStart = 0;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;
  let child: ReturnType<typeof spawn>;
  try {
    logStart = (await log.stat()).size;
    // 端末を閉じても動き続けるよう、別のセッションで動かす。出力はログのファイルに足していく
    child = spawn(file, args, { cwd: repo, detached: true, stdio: ["ignore", log.fd, log.fd] });
  } finally {
    await log.close();
  }
  const exited = new Promise<void>((resolve) => {
    child.once("exit", (code, signal) => {
      exit = { code, signal };
      resolve();
    });
    child.once("error", (e) => {
      spawnError = e;
      resolve();
    });
  });
  child.unref();
  const pid = child.pid;
  if (pid !== undefined) io.daemon?.onSpawn?.(pid);

  const rel = path.join(".kantoku", DAEMON_LOG);
  /** 起動しきれなかったプロセスを残さない */
  const killChild = async () => {
    if (exit || spawnError) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    await exited;
    clearTimeout(timer);
  };
  const fail = async (message: string) => {
    const tail = await logTail(logFile, logStart);
    io.stderr(`エラー: ${message}\n${tail ? `${rel} の最後:\n${tail.replace(/^/gm, "  ")}\n` : ""}`);
    return 1;
  };

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (spawnError) return fail(`daemon を起動できませんでした: ${spawnError.message}`);
    if (exit) {
      const how = exit.signal ? `シグナル ${exit.signal}` : `終了コード ${exit.code}`;
      return fail(`daemon が起動の途中で終わりました（${how}）`);
    }
    if (io.signal?.aborted) {
      await killChild();
      io.stderr("中断したので、起動しかけた daemon を止めました\n");
      return 1;
    }
    const info = await readDaemonFile(repo);
    const left = deadline - Date.now();
    // 起動したプロセスが書いた daemon.json だけを見る (前の daemon が残したものと取り違えない)
    if (info && info.pid === pid && (await healthy(info, Math.max(100, Math.min(HEALTH_TIMEOUT_MS, left))))) {
      // 起動時の警告 (ループバック以外での待ち受け、前の daemon が残した実行の片付けなど) はログにしか出ないので見せる
      const notes = (await logTail(logFile, logStart, 50)).split("\n").filter((l) => !l.includes(STARTED));
      if (notes.some((l) => l.trim())) io.stderr(`${notes.join("\n")}\n`);
      io.stdout(`${STARTED}: ${daemonUrl(info)}（pid ${info.pid}）\nログ: ${rel}\n`);
      return 0;
    }
    if (Date.now() >= deadline) {
      await killChild();
      return fail(
        `daemon が ${seconds(timeoutMs)}以内に応答しませんでした。起動したプロセス (pid ${pid}) は止めました`,
      );
    }
    await sleep(POLL_MS);
  }
}

export async function daemonStop(repo: string, io: DaemonIo): Promise<number> {
  const info = await readDaemonFile(repo);
  if (!info) {
    io.stdout("daemon は動いていません\n");
    return 0;
  }
  if (!processAlive(info.pid)) {
    await removeDaemonFile(repo, info.pid);
    io.stdout(`daemon は動いていません（pid ${info.pid} が残した daemon.json を片付けました）\n`);
    return 0;
  }
  try {
    process.kill(info.pid, "SIGTERM");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      io.stderr(`エラー: daemon (pid ${info.pid}) を止める権限がありません\n`);
      return 1;
    }
    if (code !== "ESRCH") throw e;
  }

  const timeoutMs = io.daemon?.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (processAlive(info.pid)) {
    if (io.signal?.aborted) {
      io.stderr(`中断しました。daemon (pid ${info.pid}) はまだ止まっていないかもしれません\n`);
      return 1;
    }
    if (Date.now() >= deadline) {
      io.stderr(
        `エラー: daemon (pid ${info.pid}) が ${seconds(timeoutMs)}以内に終わりませんでした。実行を止めている途中かもしれません。\n` +
          "  もう一度 kantoku daemon stop を実行すると、daemon は動いているエージェントを強制終了して終わります\n",
      );
      return 1;
    }
    await sleep(POLL_MS);
  }
  // 強制終了されたときなど、daemon が自分で消せなかった分を片付ける
  await removeDaemonFile(repo, info.pid);
  io.stdout(`daemon を止めました (pid ${info.pid})\n`);
  return 0;
}

/** daemon の状態を調べる。プロセスがもうない daemon.json は片付ける */
export async function getDaemonStatus(repo: string): Promise<DaemonStatus> {
  const info = await readDaemonFile(repo);
  if (!info) return { running: false };
  if (!processAlive(info.pid)) {
    await removeDaemonFile(repo, info.pid);
    return { running: false };
  }
  const base = {
    running: true as const,
    pid: info.pid,
    url: daemonUrl(info),
    host: info.host,
    port: info.port,
    startedAt: info.startedAt,
    version: info.version,
  };
  if (!(await healthy(info))) return { ...base, responding: false, activeRuns: [] };
  try {
    // 一覧は新しい順。実行中のものは新しい側にあるので、API の上限まで取れば足りる
    const body = (await apiGet(info, "/api/runs?limit=200", HEALTH_TIMEOUT_MS)) as { runs?: RunSummary[] };
    const runs = Array.isArray(body?.runs) ? body.runs : [];
    return { ...base, responding: true, activeRuns: runs.filter((r) => r.status === "running") };
  } catch {
    return { ...base, responding: false, activeRuns: [] };
  }
}

/** 動いていて応答すれば 0、そうでなければ 1 */
export async function daemonStatus(repo: string, json: boolean, io: DaemonIo): Promise<number> {
  const status = await getDaemonStatus(repo);
  const code = status.running && status.responding ? 0 : 1;
  if (json) {
    io.stdout(`${JSON.stringify(status, null, 2)}\n`);
    return code;
  }
  if (!status.running) {
    io.stdout("daemon は動いていません\n");
    return code;
  }
  if (!status.responding) {
    io.stdout(
      `daemon のプロセス (pid ${status.pid}) はありますが、${status.url} が応答しません\n` +
        `  起動の途中か、止まりかけているか、pid がほかのプロセスに使われています。ログ: ${path.join(".kantoku", DAEMON_LOG)}\n`,
    );
    return code;
  }
  io.stdout(
    `daemon は動いています\n  接続先: ${status.url}\n  pid: ${status.pid}\n  開始: ${status.startedAt}\n  バージョン: ${status.version}\n\n`,
  );
  io.stdout(
    status.activeRuns.length
      ? `実行中の実行:\n${formatRunList(status.activeRuns)}\n`
      : "実行中の実行はありません\n",
  );
  return code;
}

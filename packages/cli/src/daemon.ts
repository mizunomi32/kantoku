import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { constants } from "node:fs";
import { type FileHandle, mkdir, open, readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ensureExcluded, kantokuDir, type RunSummary } from "@kantoku/core";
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
  /** stop で、pid のプロセスがこの daemon かどうかを確かめられないときに、確かめ直す時間 */
  verifyTimeoutMs?: number;
  /** 応答しなかった子プロセスに SIGTERM を送ってから SIGKILL を送るまでの猶予 */
  killGraceMs?: number;
  /** ホスト名をアドレスに解決する（既定: dns.lookup のすべての結果） */
  resolveHost?: (host: string) => Promise<string[]>;
  /** プロセスの確認 (シグナル 0) とシグナルの送信に使う（既定: process.kill） */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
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
  | {
      running: false;
      /** daemon.json がこのマシンではないホストを指しているときの、その host:port。確かめていないので、動いているかは分からない */
      otherHost?: string;
    }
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
/** stop の前に、止まりかけ・起動しかけの daemon が終わるか応答するのを待つ時間 */
export const DEFAULT_VERIFY_TIMEOUT_MS = 3_000;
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

/** つなぐ相手。url は、このマシンのものだと確かめたアドレス */
interface Target {
  info: DaemonInfo;
  url: string;
}

async function apiGet(target: Target, pathname: string, timeoutMs: number, signal?: AbortSignal) {
  const res = await fetch(`${target.url}${pathname}`, {
    headers: { authorization: `Bearer ${target.info.token}` },
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
  });
  if (!res.ok) throw new Error(`${pathname} が ${res.status} を返しました`);
  return res.json() as Promise<unknown>;
}

/** /api/health が、その daemon.json を書いたプロセスから返ってくるか */
async function healthy(
  target: Target,
  timeoutMs = HEALTH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const body = (await apiGet(target, "/api/health", timeoutMs, signal)) as { ok?: unknown; pid?: unknown };
    return body?.ok === true && body.pid === target.info.pid;
  } catch {
    return false;
  }
}

const hostPort = (info: Pick<DaemonInfo, "host" | "port">) =>
  `${info.host.includes(":") ? `[${info.host}]` : info.host}:${info.port}`;

/** このマシンのアドレスか (ループバックか、ネットワークインターフェースに付いているもの) */
function localAddress(address: string): boolean {
  const a = address.toLowerCase().replace(/%.*$/, "");
  if (a === "::1" || /^127\.\d+\.\d+\.\d+$/.test(a)) return true;
  return Object.values(networkInterfaces()).some((list) => list?.some((i) => i.address.toLowerCase() === a));
}

/**
 * daemon.json の host がこのマシンを指していれば、つなぐ先のホストを返す。そうでなければ undefined。
 * pid とシグナルはこのマシンの中でしか意味を持たないので、ほかのマシンを指す daemon.json
 * (リポジトリに入っていたファイルや、共有のファイルシステムの上のリポジトリ) にはつながず、シグナルも送らない
 */
async function localHost(host: string, io: DaemonIo): Promise<string | undefined> {
  const h = host.toLowerCase();
  if (h === "localhost") return h;
  // すべてのアドレスで待ち受けているときは、ループバックにつなぐ
  const connectable = (a: string) => (a === "0.0.0.0" ? "127.0.0.1" : a === "::" ? "::1" : a);
  const local = (a: string) => a === "0.0.0.0" || a === "::" || localAddress(a);
  if (isIP(h.replace(/%.*$/, ""))) return local(h) ? connectable(h) : undefined;
  // 名前は解決して、すべてのアドレスがこのマシンのものであることを確かめる。つなぐ先は確かめたアドレスにする
  let addresses: string[];
  try {
    addresses = await (
      io.daemon?.resolveHost ?? (async (n) => (await lookup(n, { all: true })).map((r) => r.address))
    )(host);
  } catch {
    return undefined;
  }
  const first = addresses[0];
  return first !== undefined && addresses.every(local) ? connectable(first) : undefined;
}

const urlOf = (host: string, port: number) => `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

/** この CLI を、いまと同じ動かし方（ソースのまま、またはビルドしたもの）で起動するコマンド */
function selfCommand(): string[] {
  const self = fileURLToPath(import.meta.url);
  const ext = path.extname(self);
  const main = path.join(path.dirname(self), `main${ext}`);
  // ソースのまま動かすときは、ワークスペースのパッケージも src を読ませる
  return [process.execPath, ...(ext === ".ts" ? ["--conditions=source"] : []), main];
}

/** フォアグラウンドの daemon が出す行の頭。ログのファイルは複数のプロセスが足していくので、pid でどの daemon の行かを区別する */
function logLine(message: string, pid = process.pid): string {
  const head = `${new Date().toISOString()} [${pid}] `;
  return `${message.replace(/^/gm, head)}\n`;
}

const LOG_LINE_PID = /^\S+ \[(\d+)\] /;

/**
 * ログの from バイト目より後から、pid のプロセスが出した行を返す。
 * own が "only" なら pid の印が付いた行だけ、"loose" なら印のない行 (異常終了の出力など) も含める。ほかの pid の行は含めない
 */
async function logLinesOf(file: string, from: number, pid: number | undefined, own: "only" | "loose") {
  let text: string;
  try {
    text = (await readFile(file)).subarray(from).toString("utf8").trimEnd();
  } catch {
    return [];
  }
  return text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    const owner = LOG_LINE_PID.exec(line)?.[1];
    return owner === undefined ? own === "loose" : Number(owner) === pid;
  });
}

/** daemon のプロセスの ID としてあり得ない値。0 や負の数はプロセスグループや全プロセスを指すので、確認にもシグナルにも使わない */
function impossiblePid(pid: number): boolean {
  return !Number.isSafeInteger(pid) || pid <= 1;
}

type Kill = (pid: number, signal: NodeJS.Signals | 0) => void;

const killOf = (io: DaemonIo): Kill => io.daemon?.kill ?? ((pid, signal) => void process.kill(pid, signal));

/** プロセスが動いているか。権限がなくて確かめられないものは、動いているとみなす (core の processAlive と同じ) */
function alive(kill: Kill, pid: number): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

type Located =
  | { kind: "none" }
  /** pid があり得ない値だったので、ファイルを片付けた */
  | { kind: "invalid"; pid: number }
  /** このマシンではないホストを指している。何も確かめず、ファイルも残す */
  | { kind: "remote"; info: DaemonInfo }
  /** プロセスがもうなかったので、ファイルを片付けた */
  | { kind: "stale"; pid: number }
  | { kind: "alive"; info: DaemonInfo; target: Target };

/** daemon.json を読み、pid のプロセスがあるかを確かめる。動いていないと分かったファイルは片付ける */
async function locate(repo: string, io: DaemonIo): Promise<Located> {
  const info = await readDaemonFile(repo);
  if (!info) return { kind: "none" };
  if (impossiblePid(info.pid)) {
    await removeDaemonFile(repo, info.pid);
    return { kind: "invalid", pid: info.pid };
  }
  const host = await localHost(info.host, io);
  if (host === undefined) return { kind: "remote", info };
  if (!alive(killOf(io), info.pid)) {
    await removeDaemonFile(repo, info.pid);
    return { kind: "stale", pid: info.pid };
  }
  return { kind: "alive", info, target: { info, url: urlOf(host, info.port) } };
}

const remoteNote = (info: DaemonInfo) =>
  `.kantoku/daemon.json は、このマシンではないホスト (${hostPort(info)}) の daemon を指しています。pid はこのマシンのものではないので、接続もシグナルの送信もしません。\n` +
  "  その daemon がもう動いていなければ、.kantoku/daemon.json を消してからやり直してください\n";

/** ログを追記用に開く。通常のファイルでなければ開かない */
async function openLog(file: string): Promise<{ handle: FileHandle; size: number } | { error: string }> {
  let handle: FileHandle;
  try {
    // シンボリックリンクはたどらない (リンクの先のファイルに書き足したり、権限を変えたりしないように)。
    // 読み手のいない FIFO で止まらないよう、待たずに開く
    handle = await open(
      file,
      constants.O_WRONLY |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const reason =
      code === "ELOOP"
        ? "シンボリックリンクです"
        : code === "EISDIR"
          ? "ディレクトリです"
          : code === "ENXIO"
            ? "通常のファイルではありません"
            : code === "EACCES" || code === "EPERM"
              ? "書き込む権限がありません"
              : ((e as Error)?.message ?? String(e));
    return { error: reason };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      await handle.close();
      return { error: "通常のファイルではありません" };
    }
    // 前からあるファイルも、本人だけが読めるようにする
    await handle.chmod(0o600);
    return { handle, size: stat.size };
  } catch (e) {
    await handle.close().catch(() => {});
    return { error: (e as Error)?.message ?? String(e) };
  }
}

const invalidNote = (pid: number) =>
  `.kantoku/daemon.json の pid (${pid}) は daemon のものではあり得ないので、ファイルを片付けました\n`;

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} 秒`;

function isListenError(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && ["listen", "getaddrinfo"].includes((e as NodeJS.ErrnoException).syscall ?? "");
}

export async function daemonStart(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  return opts.foreground ? startForeground(repo, opts, io) : startBackground(repo, opts, io);
}

async function startForeground(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  // 止める合図は daemon が自分で受ける (1 度目で実行を止めて終わり、2 度目でエージェントを強制終了する)
  io.releaseSignals?.();
  // startDaemon は daemon.json の pid をそのまま確かめるので、あり得ない pid のファイルは先に片付ける
  const found = await locate(repo, io);
  if (found.kind === "invalid") io.stderr(logLine(invalidNote(found.pid).trimEnd()));
  if (found.kind === "remote") {
    io.stderr(logLine(`エラー: ${remoteNote(found.info).trimEnd()}`));
    return 1;
  }
  let daemon: Awaited<ReturnType<typeof startDaemon>>;
  try {
    daemon = await startDaemon({
      repo,
      ...(opts.host !== undefined ? { host: opts.host } : {}),
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      ...(opts.maxAgents !== undefined ? { maxAgents: opts.maxAgents } : {}),
      log: (m) => io.stderr(logLine(m)),
    });
  } catch (e) {
    if (e instanceof DaemonAlreadyRunningError) {
      io.stderr(logLine(`エラー: ${e.message}`));
      return 1;
    }
    if (isListenError(e)) {
      // ポートが使われている、アドレスが使えない、ホスト名を解決できない、など
      io.stderr(logLine(`エラー: 待ち受けを始められませんでした: ${e.message}`));
      return 1;
    }
    throw e;
  }
  io.stdout(
    logLine(`${STARTED}: ${daemonUrl(daemon.info)}（pid ${daemon.info.pid}、リポジトリ: ${daemon.repo}）`),
  );

  return new Promise<number>((resolve) => {
    const finish = (code: number, message: string) => {
      release();
      io.signal?.removeEventListener("abort", onAbort);
      io.stdout(logLine(message));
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
  const alreadyRunning = (info: DaemonInfo) => {
    io.stderr(`エラー: このリポジトリの daemon はもう動いています (pid ${info.pid}、${daemonUrl(info)})\n`);
    return 1;
  };
  const found = await locate(repo, io);
  if (found.kind === "alive") return alreadyRunning(found.info);
  if (found.kind === "remote") {
    io.stderr(`エラー: ${remoteNote(found.info)}`);
    return 1;
  }
  if (found.kind === "invalid") io.stderr(invalidNote(found.pid));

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
  const rel = path.join(".kantoku", DAEMON_LOG);
  const opened = await openLog(logFile);
  if ("error" in opened) {
    io.stderr(`エラー: ログ (${rel}) を開けません: ${opened.error}\n`);
    return 1;
  }
  const log = opened.handle;
  const logStart = opened.size;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;
  let child: ReturnType<typeof spawn>;
  try {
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
  // 起動を見届けるまでは、子プロセスの終了を待てるようにしておく (unref するのは起動に成功したとき)
  const pid = child.pid;
  if (pid !== undefined) io.daemon?.onSpawn?.(pid);

  /** 起動しきれなかったプロセスを残さない */
  const killChild = async () => {
    if (exit || spawnError) return;
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), io.daemon?.killGraceMs ?? KILL_GRACE_MS);
    await exited;
    clearTimeout(timer);
  };
  const fail = async (message: string) => {
    // 同時に起動したほかの daemon の行は見せない
    const tail = (await logLinesOf(logFile, logStart, pid, "loose")).slice(-10).join("\n");
    io.stderr(`エラー: ${message}\n${tail ? `${rel} の最後:\n${tail.replace(/^/gm, "  ")}\n` : ""}`);
    return 1;
  };

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (spawnError) return fail(`daemon を起動できませんでした: ${spawnError.message}`);
    if (exit) {
      // 同時に起動したほかの daemon に先を越されたとき
      const other = await locate(repo, io);
      if (other.kind === "alive" && other.info.pid !== pid) return alreadyRunning(other.info);
      const how = exit.signal ? `シグナル ${exit.signal}` : `終了コード ${exit.code}`;
      return fail(`daemon が起動の途中で終わりました（${how}）`);
    }
    if (io.signal?.aborted) {
      await killChild();
      io.stderr("中断したので、起動しかけた daemon を止めました\n");
      return 130;
    }
    const info = await readDaemonFile(repo);
    const left = deadline - Date.now();
    // 起動したプロセスが書いた daemon.json だけを見る (前の daemon が残したものと取り違えない)
    const target = info && info.pid === pid ? { info, url: daemonUrl(info) } : undefined;
    if (
      info &&
      target &&
      (await healthy(target, Math.max(100, Math.min(HEALTH_TIMEOUT_MS, left)), io.signal))
    ) {
      // 端末を閉じても、この CLI が終わっても動き続けるようにする
      child.unref();
      // 起動時の警告 (ループバック以外での待ち受け、前の daemon が残した実行の片付けなど) はログにしか出ないので見せる
      // ログにはほかのプロセスの行も入るので、起動した daemon の pid が付いた行だけを選ぶ
      const notes = (await logLinesOf(logFile, logStart, pid, "only")).filter((l) => !l.includes(STARTED));
      if (notes.length) io.stderr(`${notes.join("\n")}\n`);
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
  const kill = killOf(io);
  const found = await locate(repo, io);
  if (found.kind === "none") {
    io.stdout("daemon は動いていません\n");
    return 0;
  }
  if (found.kind === "invalid") {
    io.stderr(invalidNote(found.pid));
    io.stdout("daemon は動いていません\n");
    return 0;
  }
  const gone = (pid: number) => {
    io.stdout(`daemon は動いていません（pid ${pid} が残した daemon.json を片付けました）\n`);
    return 0;
  };
  if (found.kind === "remote") {
    io.stderr(`エラー: ${remoteNote(found.info)}`);
    return 1;
  }
  if (found.kind === "stale") return gone(found.pid);
  const { info, target } = found;
  if (info.pid === process.pid) {
    io.stderr(`エラー: daemon.json の pid (${info.pid}) はこのプロセス自身なので、シグナルを送りません\n`);
    return 1;
  }

  // pid だけでは、daemon が落ちたあとにその pid を使っている別のプロセスと区別できない。
  // このマシンのアドレスで、トークン付きの /api/health がその pid を答えたときだけ、シグナルを送る。
  // 止まりかけ (HTTP を閉じたあと) や起動しかけの daemon は答えないので、終わるか答えるまで少し待つ
  const verifyDeadline = Date.now() + (io.daemon?.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
  const interrupted = () => {
    io.stderr(`中断しました。daemon (pid ${info.pid}) にはシグナルを送っていません\n`);
    return 130;
  };
  for (;;) {
    if (io.signal?.aborted) return interrupted();
    // 1 回の確認にかける時間は、残りの時間まで
    const budget = Math.max(1, Math.min(HEALTH_TIMEOUT_MS, verifyDeadline - Date.now()));
    if (await healthy(target, budget, io.signal)) break;
    if (io.signal?.aborted) return interrupted();
    if (!alive(kill, info.pid)) {
      await removeDaemonFile(repo, info.pid);
      return gone(info.pid);
    }
    const left = verifyDeadline - Date.now();
    if (left <= 0) {
      io.stderr(
        `エラー: pid ${info.pid} のプロセスはありますが、kantoku の daemon として応答しない (${target.url}) ので、止めませんでした。\n` +
          "  daemon が落ちたあとに、同じ pid を別のプロセスが使っているのかもしれません。\n" +
          `  ps -p ${info.pid} でプロセスを確かめ、daemon でなければ .kantoku/daemon.json を消してください。\n` +
          `  応答しなくなった daemon なら、kill ${info.pid} で止めてください\n`,
      );
      return 1;
    }
    await sleep(Math.min(POLL_MS, left));
  }

  try {
    kill(info.pid, "SIGTERM");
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
  while (alive(kill, info.pid)) {
    if (io.signal?.aborted) {
      io.stderr(`中断しました。daemon (pid ${info.pid}) はまだ止まっていないかもしれません\n`);
      return 130;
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

/** daemon の状態を調べる。プロセスがもうない daemon.json と、pid があり得ない daemon.json は片付ける */
export async function getDaemonStatus(repo: string, io?: DaemonIo): Promise<DaemonStatus> {
  const quiet: DaemonIo = { stdout: () => {}, stderr: () => {} };
  const found = await locate(repo, io ?? quiet);
  if (found.kind === "invalid") io?.stderr(invalidNote(found.pid));
  if (found.kind === "remote") return { running: false, otherHost: hostPort(found.info) };
  if (found.kind !== "alive") return { running: false };
  const { info, target } = found;
  const base = {
    running: true as const,
    pid: info.pid,
    url: target.url,
    host: info.host,
    port: info.port,
    startedAt: info.startedAt,
    version: info.version,
  };
  if (!(await healthy(target, HEALTH_TIMEOUT_MS, io?.signal))) {
    return { ...base, responding: false, activeRuns: [] };
  }
  try {
    // 一覧は新しい順。実行中のものは新しい側にあるので、API の上限まで取れば足りる
    const body = (await apiGet(target, "/api/runs?limit=200", HEALTH_TIMEOUT_MS, io?.signal)) as {
      runs?: RunSummary[];
    };
    const runs = Array.isArray(body?.runs) ? body.runs : [];
    return { ...base, responding: true, activeRuns: runs.filter((r) => r.status === "running") };
  } catch {
    return { ...base, responding: false, activeRuns: [] };
  }
}

/** 動いていて応答すれば 0、そうでなければ 1 */
export async function daemonStatus(repo: string, json: boolean, io: DaemonIo): Promise<number> {
  const status = await getDaemonStatus(repo, io);
  const code = status.running && status.responding ? 0 : 1;
  if (json) {
    io.stdout(`${JSON.stringify(status, null, 2)}\n`);
    return code;
  }
  if (!status.running) {
    const info = status.otherHost === undefined ? undefined : await readDaemonFile(repo);
    io.stdout(info ? remoteNote(info) : "daemon は動いていません\n");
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

import { spawn } from "node:child_process";
import { lookup } from "node:dns/promises";
import { constants, readFileSync } from "node:fs";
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
  DEFAULT_HOST,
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
  /** このマシンのネットワークインターフェースに付いているアドレス（既定: os.networkInterfaces）*/
  interfaces?: () => string[];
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
      /** PID 1 の daemon を指す daemon.json があるが、/api/health が応答しない。PID 1 のプロセスは確かめないので、動いているかは分からない */
      running: false;
      unverified: true;
      pid: 1;
      url: string;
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

/**
 * つなぐ相手。トークンを付けた要求は、daemon が必ず待ち受けているアドレスにだけ送る。
 * 同じポートのほかのアドレスは、このマシンのほかの利用者が待ち受けてトークンを受け取れるため
 */
interface Target {
  info: DaemonInfo;
  url: string;
  /** url のアドレスがこのマシンにないと分かったときだけ試す先 */
  fallbackUrl?: string;
}

/** つなぐ先のホスト */
interface Connect {
  host: string;
  fallback?: string;
}

const targetOf = (info: DaemonInfo, connect: Connect): Target => ({
  info,
  url: urlOf(connect.host, info.port),
  ...(connect.fallback !== undefined ? { fallbackUrl: urlOf(connect.fallback, info.port) } : {}),
});

async function apiGet(url: string, token: string, pathname: string, timeoutMs: number, signal?: AbortSignal) {
  const res = await fetch(`${url}${pathname}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
  });
  if (!res.ok) throw new Error(`${pathname} が ${res.status} を返しました`);
  return res.json() as Promise<unknown>;
}

/** つなげなかった理由が「そのアドレスがこのマシンにない」ことか (断られた・時間切れ・HTTP のエラーは含めない) */
function addressMissing(e: unknown): boolean {
  const cause = (e as { cause?: { code?: unknown; errors?: { code?: unknown }[] } })?.cause;
  const codes = [cause?.code, ...(Array.isArray(cause?.errors) ? cause.errors.map((x) => x?.code) : [])];
  return codes.some((c) => c === "EADDRNOTAVAIL" || c === "ENETUNREACH" || c === "EAFNOSUPPORT");
}

/**
 * /api/health が、daemon.json のトークンを受け付けて、daemon.json と同じ pid を答えるか。答えた URL を返す。
 * fallbackUrl は、url のアドレスがこのマシンにないと分かったときだけ試す
 */
async function healthy(
  target: Target,
  timeoutMs = HEALTH_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const ask = async (url: string) => {
    const body = (await apiGet(url, target.info.token, "/api/health", timeoutMs, signal)) as {
      ok?: unknown;
      pid?: unknown;
    };
    return body?.ok === true && body.pid === target.info.pid ? url : undefined;
  };
  try {
    return await ask(target.url);
  } catch (e) {
    if (target.fallbackUrl === undefined || !addressMissing(e)) return undefined;
  }
  try {
    return await ask(target.fallbackUrl);
  } catch {
    return undefined;
  }
}

const hostPort = (info: Pick<DaemonInfo, "host" | "port">) =>
  `${info.host.includes(":") ? `[${info.host}]` : info.host}:${info.port}`;

const urlOf = (host: string, port: number) => `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

/**
 * IP アドレスを、比べられる 1 つの書き方にそろえる (IPv6 は小文字の省略形、IPv4 を埋め込んだ IPv6 は IPv4)。
 * IP アドレスでなければ undefined。ゾーン (%eth0 など) の付いたものは扱わない
 */
export function canonicalAddress(address: string): string | undefined {
  if (address.includes("%")) return undefined;
  const family = isIP(address);
  if (family === 4) return address;
  if (family !== 6) return undefined;
  let host: string;
  try {
    host = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const hi = Number.parseInt(mapped[1] ?? "", 16);
  const lo = Number.parseInt(mapped[2] ?? "", 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

const systemInterfaces = () =>
  Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));

let pendingLookups = 0;

/** 時間切れや中断で待つのをやめた名前の解決が、まだ裏で続いているか。続いている間はプロセスが自然には終わらない */
export function lookupPending(): boolean {
  return pendingLookups > 0;
}

/** 名前を解決する。budgetMs を過ぎるか中断されたら、待つのをやめる (遅れて届いた結果は使わない) */
function resolveWithin(
  host: string,
  io: DaemonIo,
  budgetMs: number,
): Promise<string[] | "failed" | "timeout" | "aborted"> {
  if (io.signal?.aborted) return Promise.resolve("aborted");
  const resolver =
    io.daemon?.resolveHost ?? (async (n: string) => (await lookup(n, { all: true })).map((r) => r.address));
  pendingLookups++;
  const work = Promise.resolve()
    .then(() => resolver(host))
    .then(
      (addresses) => addresses,
      () => "failed" as const,
    )
    .finally(() => {
      pendingLookups--;
    });
  return new Promise((resolve) => {
    const done = (value: string[] | "failed" | "timeout" | "aborted") => {
      clearTimeout(timer);
      io.signal?.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const timer = setTimeout(() => done("timeout"), Math.max(1, budgetMs));
    const onAbort = () => done("aborted");
    io.signal?.addEventListener("abort", onAbort, { once: true });
    void work.then(done);
  });
}

type HostCheck =
  /** このマシンを指している */
  | { kind: "local"; connect: Connect }
  /** このマシンのものではないアドレスを指している */
  | { kind: "other" }
  /** 名前を解決できなかった (時間切れも含む) */
  | { kind: "unresolved" }
  /** ゾーン付きのアドレス。URL にできないので対応しない */
  | { kind: "zone" }
  | { kind: "aborted" };

/**
 * host がこのマシンを指しているかを調べ、つなぐ先を決める。start の --host と、daemon.json の host の両方に同じ判断を使う。
 * pid とシグナルはこのマシンの中でしか意味を持たないので、ほかのマシンのアドレスを指す daemon.json にはつながず、シグナルも送らない。
 * このマシンのアドレスとは、ループバック、すべてのアドレス (0.0.0.0 / ::)、ネットワークインターフェースに付いているもの。
 *
 * つなぐ先は、daemon が必ず待ち受けているアドレス 1 つにする (トークンをほかのアドレスに送らないため):
 * - 0.0.0.0 は IPv4 だけの待ち受けなので 127.0.0.1。[::1] の同じポートは daemon のものではない
 * - :: は [::1]。Node の :: の待ち受けは IPv4 も受ける (dual-stack) ので、::1 がこのマシンにないとき
 *   (インターフェースの一覧にない、または接続が「そのアドレスはない」で失敗した) に限って 127.0.0.1 を試す。
 *   ::1 があるのに断られたのなら、daemon はそこにいないので、ほかのアドレスは試さない
 * - 名前は、解決したすべてのアドレスがこのマシンのものであることを確かめたうえで、最初のアドレス (listen が待ち受けるもの) だけ。
 *   localhost も同じ (名前のままつなぐと、fetch が解決したほかのアドレスも試してしまう)
 */
async function checkHost(host: string, io: DaemonIo, budgetMs: number): Promise<HostCheck> {
  if (host.includes("%")) return { kind: "zone" };
  let listed: Set<string | undefined> | undefined;
  const interfaces = () => {
    listed ??= new Set((io.daemon?.interfaces ?? systemInterfaces)().map(canonicalAddress));
    return listed;
  };
  const local = (address: string) =>
    address === "0.0.0.0" ||
    address === "::" ||
    address === "::1" ||
    /^127\.\d+\.\d+\.\d+$/.test(address) ||
    interfaces().has(address);
  const connectTo = (address: string): Connect => {
    if (address === "0.0.0.0") return { host: "127.0.0.1" };
    if (address === "::") {
      return interfaces().has("::1") ? { host: "::1", fallback: "127.0.0.1" } : { host: "127.0.0.1" };
    }
    return { host: address };
  };
  const literal = canonicalAddress(host);
  if (literal !== undefined) {
    return local(literal) ? { kind: "local", connect: connectTo(literal) } : { kind: "other" };
  }
  const resolved = await resolveWithin(host, io, budgetMs);
  if (resolved === "aborted") return { kind: "aborted" };
  if (!Array.isArray(resolved) || resolved.length === 0) return { kind: "unresolved" };
  const addresses = resolved.map(canonicalAddress);
  const first = addresses[0];
  if (first === undefined || !addresses.every((a) => a !== undefined && local(a))) return { kind: "other" };
  return { kind: "local", connect: connectTo(first) };
}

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

/**
 * daemon のプロセスの ID としてあり得ない値。0 と負の数は、シグナルの宛先としてはプロセスグループや全プロセスを指す。
 * 1 はあり得る (コンテナの最初のプロセスとして動かした daemon) ので、ここには含めず、別に扱う
 */
function impossiblePid(pid: number): boolean {
  return !Number.isSafeInteger(pid) || pid <= 0;
}

type Kill = (pid: number, signal: NodeJS.Signals | 0) => void;

/**
 * プロセスの確認 (シグナル 0) とシグナルの送信。pid 1 以下には、確認も含めて決して送らない。
 * 0 と負の数はプロセスグループや全プロセスを指す。1 は init で、CLI が daemon と同じ pid の名前空間にいるとは限らない
 */
const killOf = (io: DaemonIo): Kill => {
  const kill = io.daemon?.kill ?? ((pid, signal) => void process.kill(pid, signal));
  return (pid, signal) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error(`pid ${pid} にはシグナルを送りません`);
    kill(pid, signal);
  };
};

/** 終わったが親がまだ回収していないプロセス (ゾンビ) か。/proc を読めない環境では false */
function zombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // 2 つ目の欄 (コマンド名) は括弧で囲まれ、空白や括弧を含み得る。状態はその次の欄
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z");
  } catch {
    return false;
  }
}

/** プロセスが動いているか。権限がなくて確かめられないものは、動いているとみなす (core の processAlive と同じ)。ゾンビは終わったものとみなす */
function alive(kill: Kill, pid: number): boolean {
  try {
    kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  return !zombie(pid);
}

type RemoteReason = "other" | "unresolved" | "zone";

type Located =
  | { kind: "none" }
  | { kind: "aborted" }
  /** pid があり得ない値だったので、ファイルを片付けた */
  | { kind: "invalid"; pid: number }
  /** このマシンを指しているとは確かめられなかった。何も確かめず、ファイルも残す */
  | { kind: "remote"; info: DaemonInfo; reason: RemoteReason }
  /** プロセスがもうなかったので、ファイルを片付けた */
  | { kind: "stale"; pid: number }
  /** pid が 1。プロセスは確かめていない (確かめない) */
  | { kind: "init"; info: DaemonInfo; target: Target }
  | { kind: "alive"; info: DaemonInfo; target: Target };

/**
 * daemon.json を読み、pid のプロセスがあるかを確かめる。動いていないと分かったファイルは片付ける。
 * budgetMs は、host の名前の解決にかけてよい時間
 */
async function locate(repo: string, io: DaemonIo, budgetMs = HEALTH_TIMEOUT_MS): Promise<Located> {
  const info = await readDaemonFile(repo);
  if (!info) return { kind: "none" };
  if (impossiblePid(info.pid)) {
    await removeDaemonFile(repo, info.pid);
    return { kind: "invalid", pid: info.pid };
  }
  const host = await checkHost(info.host, io, budgetMs);
  if (host.kind === "aborted") return { kind: "aborted" };
  if (host.kind !== "local") return { kind: "remote", info, reason: host.kind };
  const target = targetOf(info, host.connect);
  if (info.pid === 1) return { kind: "init", info, target };
  if (!alive(killOf(io), info.pid)) {
    await removeDaemonFile(repo, info.pid);
    return { kind: "stale", pid: info.pid };
  }
  return { kind: "alive", info, target };
}

const REMOTE_REASON: Record<RemoteReason, (info: DaemonInfo) => string> = {
  other: (info) =>
    `.kantoku/daemon.json は、このマシンではないホスト (${hostPort(info)}) の daemon を指しています。pid はこのマシンのものではないので`,
  unresolved: (info) =>
    `.kantoku/daemon.json の host (${hostPort(info)}) を解決できず、このマシンの daemon かどうかを確かめられないので`,
  zone: (info) =>
    `.kantoku/daemon.json の host (${hostPort(info)}) はゾーン (%) 付きのアドレスで、対応していないので`,
};

const remoteNote = (info: DaemonInfo, reason: RemoteReason) =>
  `${REMOTE_REASON[reason](info)}、接続もシグナルの送信もしません。\n` +
  "  その daemon がもう動いていなければ、.kantoku/daemon.json を消してからやり直してください\n";

const initSilentNote = (target: Target) =>
  `.kantoku/daemon.json は PID 1 の daemon（コンテナの最初のプロセスとして動かしたもの）を指していますが、${target.url} が応答しません。\n` +
  "  PID 1 のプロセスは確かめないので、動いているかどうかは分かりません。ファイルは残しています。\n" +
  "  もう動いていなければ、.kantoku/daemon.json を消してください（コンテナを再起動したときは、新しい daemon が自分で置き換えます）\n";

/**
 * daemon が /api/health に答えるまで、deadline まで待つ。答えた URL を返す。
 * poll が false なら 1 回だけ試す。stillThere が false を返したら (プロセスがなくなったら) "gone"。
 * 1 回の確認にかける時間は残りの時間までにし、中断されたら途中の要求も打ち切る
 */
async function waitHealthy(
  target: Target,
  io: DaemonIo,
  deadline: number,
  opts: { poll: boolean; stillThere?: () => boolean },
): Promise<string | "aborted" | "gone" | undefined> {
  for (;;) {
    if (io.signal?.aborted) return "aborted";
    const budget = Math.max(1, Math.min(HEALTH_TIMEOUT_MS, deadline - Date.now()));
    const url = await healthy(target, budget, io.signal);
    if (url) return url;
    if (io.signal?.aborted) return "aborted";
    if (opts.stillThere && !opts.stillThere()) return "gone";
    const left = deadline - Date.now();
    if (!opts.poll || left <= 0) return undefined;
    await sleep(Math.min(POLL_MS, left));
  }
}

/**
 * start の前に、いまある daemon.json を調べる。起動してはいけないときは終了コードを返す。
 * あり得ない pid のファイルは片付ける。startDaemon は daemon.json の pid をそのまま確かめるので、その前に必ずこれを通す
 */
async function clearForStart(
  repo: string,
  io: DaemonIo,
  say: (text: string) => void,
): Promise<{ code: number } | { found: Located }> {
  const found = await locate(repo, io);
  if (found.kind === "aborted") return { code: 130 };
  if (found.kind === "invalid") say(invalidNote(found.pid));
  if (found.kind === "remote") {
    say(`エラー: ${remoteNote(found.info, found.reason)}`);
    return { code: 1 };
  }
  if (found.kind === "init") {
    const url = await healthy(found.target, HEALTH_TIMEOUT_MS, io.signal);
    if (io.signal?.aborted) return { code: 130 };
    if (url) {
      say(`エラー: このリポジトリの daemon はもう動いています (pid 1、${url})\n`);
      return { code: 1 };
    }
    // 届かないことは、止まっていることを意味しない (コンテナの中のループバックで待ち受ける daemon には、外からは届かない)
    say(
      `エラー: .kantoku/daemon.json は PID 1 の daemon を指していますが、${found.target.url} が応答しません。\n` +
        "  PID 1 として動いている daemon（おそらくコンテナの中）が、このリポジトリを担当しているかもしれないので、起動しません。\n" +
        "  その daemon がもう動いていなければ、.kantoku/daemon.json を消してから、もう一度起動してください\n",
    );
    return { code: 1 };
  }
  return { found };
}

/** start の --host が、あとのコマンドでもこのマシンのものと判断されるか。だめなら終了コードを返す */
async function checkRequestedHost(
  host: string,
  io: DaemonIo,
  say: (text: string) => void,
): Promise<{ code: number } | { connect: Connect }> {
  const check = await checkHost(host, io, HEALTH_TIMEOUT_MS);
  switch (check.kind) {
    case "local":
      return { connect: check.connect };
    case "aborted":
      return { code: 130 };
    case "zone":
      say(`エラー: --host ${host} はゾーン (%) 付きのアドレスで、対応していません\n`);
      return { code: 1 };
    case "unresolved":
      say(`エラー: --host ${host} を解決できません\n`);
      return { code: 1 };
    default:
      say(
        `エラー: --host ${host} は、このマシンのアドレスではありません（ループバック、0.0.0.0 / ::、このマシンのネットワークインターフェースのアドレスを指定してください）\n`,
      );
      return { code: 1 };
  }
}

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
  const say = (text: string) => io.stderr(logLine(text.trimEnd()));
  // daemon.json の pid がこのプロセス自身なら、前の代のもの (コンテナを再起動すると、daemon は前と同じ pid になる。
  // PID 1 でも、docker run --init などの下の pid 2 以降でも)。このプロセスはまだ daemon を始めていないので、確かめるまでもなく古い
  const own = await readDaemonFile(repo);
  if (own?.pid === process.pid) {
    await removeDaemonFile(repo, process.pid);
    say(
      `.kantoku/daemon.json の pid (${process.pid}) はこのプロセス自身なので、前に動いていた daemon が残したものとして片付けました\n`,
    );
  }
  const requested = await checkRequestedHost(opts.host ?? DEFAULT_HOST, io, say);
  if ("code" in requested) return requested.code;
  const cleared = await clearForStart(repo, io, say);
  if ("code" in cleared) return cleared.code;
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
  const say = (text: string) => io.stderr(text);
  const requested = await checkRequestedHost(opts.host ?? DEFAULT_HOST, io, say);
  if ("code" in requested) return requested.code;
  const cleared = await clearForStart(repo, io, say);
  if ("code" in cleared) return cleared.code;
  if (cleared.found.kind === "alive") return alreadyRunning(cleared.found.info);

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
      if ((other.kind === "alive" || other.kind === "init") && other.info.pid !== pid) {
        return alreadyRunning(other.info);
      }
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
    // 起動したプロセスが書いた daemon.json だけを見る (前の daemon が残したものと取り違えない)。
    // つなぐ先は --host を調べたときの候補にする (あとのコマンドが daemon.json の host から求めるものと同じ)
    const target = info && info.pid === pid ? targetOf(info, requested.connect) : undefined;
    const url = target
      ? await healthy(target, Math.max(100, Math.min(HEALTH_TIMEOUT_MS, left)), io.signal)
      : undefined;
    if (info && url) {
      // 端末を閉じても、この CLI が終わっても動き続けるようにする
      child.unref();
      // 起動時の警告 (ループバック以外での待ち受け、前の daemon が残した実行の片付けなど) はログにしか出ないので見せる
      // ログにはほかのプロセスの行も入るので、起動した daemon の pid が付いた行だけを選ぶ
      const notes = (await logLinesOf(logFile, logStart, pid, "only")).filter((l) => !l.includes(STARTED));
      if (notes.length) io.stderr(`${notes.join("\n")}\n`);
      io.stdout(`${STARTED}: ${url}（pid ${info.pid}）\nログ: ${rel}\n`);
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
  // 名前の解決と daemon の確認を合わせて、この時間のうちに終える
  const verifyDeadline = Date.now() + (io.daemon?.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
  const found = await locate(repo, io, verifyDeadline - Date.now());
  const interrupted = (pid?: number) => {
    io.stderr(
      pid === undefined
        ? "中断しました。シグナルは送っていません\n"
        : `中断しました。daemon (pid ${pid}) にはシグナルを送っていません\n`,
    );
    return 130;
  };
  if (found.kind === "aborted") return interrupted();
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
    io.stderr(`エラー: ${remoteNote(found.info, found.reason)}`);
    return 1;
  }
  if (found.kind === "stale") return gone(found.pid);
  const { info, target } = found;

  if (found.kind === "init") {
    // PID 1 は確かめもせず、シグナルも送らない。/api/health が答えても、CLI が同じ pid の名前空間にいる証明にはならない
    const url = await waitHealthy(target, io, verifyDeadline, { poll: true });
    if (url === "aborted") return interrupted(1);
    if (url) {
      io.stderr(
        `エラー: この daemon (${url}) は PID 1（コンテナの最初のプロセス）として動いているので、CLI からは止められません。\n` +
          "  CLI が同じコンテナの中で動いているとは確かめられず、PID 1 へのシグナルはホストの init に届き得るためです。\n" +
          "  コンテナを止めるか、コンテナの外から daemon のプロセスに SIGTERM を送ってください\n",
      );
      return 1;
    }
    io.stderr(`エラー: ${initSilentNote(target)}`);
    return 1;
  }

  if (info.pid === process.pid) {
    io.stderr(`エラー: daemon.json の pid (${info.pid}) はこのプロセス自身なので、シグナルを送りません\n`);
    return 1;
  }

  // pid だけでは、daemon が落ちたあとにその pid を使っている別のプロセスと区別できない。
  // このマシンのアドレスで、トークン付きの /api/health がその pid を答えたときだけ、シグナルを送る。
  // 止まりかけ (HTTP を閉じたあと) や起動しかけの daemon は答えないので、終わるか答えるまで少し待つ
  const verified = await waitHealthy(target, io, verifyDeadline, {
    poll: true,
    stillThere: () => alive(kill, info.pid),
  });
  if (verified === "aborted") return interrupted(info.pid);
  if (verified === "gone") {
    await removeDaemonFile(repo, info.pid);
    return gone(info.pid);
  }
  if (!verified) {
    io.stderr(
      `エラー: pid ${info.pid} のプロセスはありますが、kantoku の daemon として応答しない (${target.url}) ので、止めませんでした。\n` +
        "  daemon が落ちたあとに、同じ pid を別のプロセスが使っているのかもしれません。\n" +
        `  ps -p ${info.pid} でプロセスを確かめ、daemon でなければ .kantoku/daemon.json を消してください。\n` +
        `  応答しなくなった daemon なら、kill ${info.pid} で止めてください\n`,
    );
    return 1;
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
  // 親がまだ回収していないだけのプロセス (ゾンビ) は、終わったものとして扱う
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

interface Inspected {
  status: DaemonStatus;
  /** status の代わりに見せる説明 */
  text?: string;
  /** 標準エラー出力に出す注意 */
  note?: string;
  aborted?: boolean;
}

async function inspect(repo: string, io: DaemonIo): Promise<Inspected> {
  const found = await locate(repo, io);
  if (found.kind === "aborted") return { status: { running: false }, aborted: true };
  if (found.kind === "invalid") return { status: { running: false }, note: invalidNote(found.pid) };
  if (found.kind === "remote") {
    return {
      status: { running: false, otherHost: hostPort(found.info) },
      text: remoteNote(found.info, found.reason),
    };
  }
  if (found.kind !== "alive" && found.kind !== "init") return { status: { running: false } };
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
  const silent: Inspected = {
    status:
      found.kind === "init"
        ? { running: false, unverified: true, pid: 1, url: target.url }
        : { ...base, responding: false, activeRuns: [] },
    text:
      found.kind === "init"
        ? initSilentNote(target)
        : `daemon のプロセス (pid ${info.pid}) はありますが、${base.url} が応答しません\n` +
          `  起動の途中か、止まりかけているか、pid がほかのプロセスに使われています。ログ: ${path.join(".kantoku", DAEMON_LOG)}\n`,
  };
  const url = await healthy(target, HEALTH_TIMEOUT_MS, io.signal);
  if (io.signal?.aborted) return { status: { running: false }, aborted: true };
  if (!url) return silent;
  try {
    // 一覧は新しい順。実行中のものは新しい側にあるので、API の上限まで取れば足りる
    const body = (await apiGet(url, info.token, "/api/runs?limit=200", HEALTH_TIMEOUT_MS, io.signal)) as {
      runs?: RunSummary[];
    };
    const runs = Array.isArray(body?.runs) ? body.runs : [];
    return {
      status: { ...base, url, responding: true, activeRuns: runs.filter((r) => r.status === "running") },
    };
  } catch {
    return io.signal?.aborted ? { status: { running: false }, aborted: true } : silent;
  }
}

/**
 * daemon の状態を調べる。プロセスがもうない daemon.json と、pid があり得ない daemon.json は片付ける。
 * pid が 1 の daemon は、プロセスを確かめずに /api/health の応答だけで判断する (応答しなければ running: false、unverified: true)
 */
export async function getDaemonStatus(repo: string, io?: DaemonIo): Promise<DaemonStatus> {
  return (await inspect(repo, io ?? { stdout: () => {}, stderr: () => {} })).status;
}

/** 動いていて応答すれば 0、そうでなければ 1 */
export async function daemonStatus(repo: string, json: boolean, io: DaemonIo): Promise<number> {
  const { status, text, note, aborted } = await inspect(repo, io);
  if (aborted) {
    io.stderr("中断しました\n");
    return 130;
  }
  if (note) io.stderr(note);
  const code = status.running && status.responding ? 0 : 1;
  if (json) {
    io.stdout(`${JSON.stringify(status, null, 2)}\n`);
    return code;
  }
  if (text) {
    io.stdout(text);
    return code;
  }
  if (!status.running) {
    io.stdout("daemon は動いていません\n");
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

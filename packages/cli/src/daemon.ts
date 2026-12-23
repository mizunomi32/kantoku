import { spawn } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { type FileHandle, lstat, mkdir, open } from "node:fs/promises";
import { connect as connectTcp, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  type DescriptorUse,
  descriptorUse,
  ensureExcluded,
  kantokuDir,
  type RunSummary,
  Store,
} from "@kantoku/core";
import {
  clearDaemonFile,
  DaemonAlreadyRunningError,
  DaemonFileRemoveError,
  type DaemonInfo,
  DaemonLockError,
  DEFAULT_HOST,
  daemonFilePath,
  daemonLockHeld,
  impossiblePid,
  isZombieStat,
  ownIdentity,
  type ProcessIdentity,
  RunsNotClosedError,
  readDaemonFile,
  type Sight,
  sight as sightFrom,
  startDaemon,
  stopOnSignals,
} from "@kantoku/daemon";
import { isLoopbackHost } from "./client.ts";
import { type DaemonGet, DaemonResponseError, daemonGet } from "./daemon-http.ts";
import { formatRunList } from "./format.ts";
import { sanitizeLine } from "./sanitize.ts";

/** daemon のコマンドが使う入出力。cli.ts の Io のうち、ここで使う部分 */
export interface DaemonIo {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  signal?: AbortSignal;
  /** 呼び出し側が掛けている SIGINT / SIGTERM の処理を外す。フォアグラウンドの daemon が自分で受けるため */
  releaseSignals?: () => void;
  /** 止めずに終わると残るプロセスを動かしている間、登録しておく (Io と同じ) */
  holdProcesses?: (kill: () => void) => () => void;
  /** 頼まれたことが終わったので、このあとは中断されても終了コードを変えない (Io と同じ) */
  completed?: () => void;
  /** 残った daemon.json を片付けない (ロックのファイルも作らない)。何も作らずに daemon を探すとき */
  keepStale?: boolean;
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
  /** ロックを持つ daemon がいるのに daemon.json から分からないとき、見直す時間 */
  heldWaitMs?: number;
  /** 応答しなかった子プロセスに SIGTERM を送ってから SIGKILL を送るまでの猶予 */
  killGraceMs?: number;
  /** このマシンのネットワークインターフェースに付いているアドレス（既定: os.networkInterfaces）*/
  interfaces?: () => string[];
  /** daemon の API への GET（既定: プロキシを通さない node:http） */
  get?: DaemonGet;
  /** プロセスの確認 (シグナル 0) とシグナルの送信に使う（既定: process.kill） */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** この CLI のプロセスの pid の名前空間・マシンの起動 ID と、/proc を信用できるか（既定: /proc から読む） */
  self?: () => ProcessIdentity;
  /** /proc/<pid>/stat の中身。そのプロセスがない、または /proc を読めなければ undefined（既定: ファイルを読む） */
  procStat?: (pid: number) => string | undefined;
  /** プロセスが開いているファイル記述子の数と上限。分からなければ undefined（既定: /proc から読む） */
  descriptors?: (pid: number) => DescriptorUse | undefined;
  /** バックグラウンドのプロセスを起動した直後に呼ぶ */
  onSpawn?: (pid: number) => void;
}

export interface DaemonStartOptions {
  foreground: boolean;
  host?: string;
  port?: number;
  maxAgents?: number;
  /** root のまま続けることを許した (--allow-root)。バックグラウンドの daemon にも伝える */
  allowRoot?: boolean;
}

/** `kantoku daemon status --json` の出力 */
export type DaemonStatus =
  | {
      running: false;
      /** daemon.json がこのマシンのものと確かめられないホストを指しているときの、その host:port。確かめていないので、動いているかは分からない */
      otherHost?: string;
    }
  | {
      /**
       * daemon.json の pid のプロセスを、この CLI からは daemon と確かめられず (pid が 1、または開始時刻が違う・プロセスがない)、
       * /api/health も、動いていないとは言い切れない形で答えなかった。動いているかは分からない
       */
      running: false;
      unverified: true;
      pid: number;
      url: string;
    }
  | {
      /**
       * daemon が .kantoku/daemon.lock をロックしているのに、daemon.json からはその daemon が分からない
       * (ファイルがない、壊れている、またはもういないはずの daemon のもの)。どの daemon かは分からないので、pid と url はない
       */
      running: false;
      unverified: true;
      locked: true;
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
      /** 実行中の実行。応答しなかったときと、一覧を取得できなかったときは空 */
      activeRuns: RunSummary[];
      /** /api/health は応答したが、実行の一覧 (/api/runs) を取得できなかった */
      runsUnavailable?: true;
      /** ファイル記述子をほとんど使い切っているときだけ、開いている数と上限 */
      lowDescriptors?: DescriptorUse;
      /**
       * この CLI からは止められない。/api/health は応答したが、pid のプロセスは CLI から見えるものではない
       * (pid が 1、または開始時刻が違う・プロセスがない。別の pid の名前空間で動いている)
       */
      stoppable?: false;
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
  /**
   * 接続してはいけない理由。url の先にいるのは daemon ではない (トークンを別の相手に送ってしまう)。
   * - "boot": daemon を起動したところの起動 ID が、ここと違う。別のマシンのものかもしれない
   * - "net": daemon は別のネットワークの名前空間で待ち受けている
   * - "address": 待ち受けているアドレスが、いまはこのマシンにない
   * - "unlisted": このマシンのアドレスを調べられず、待ち受けているアドレスがこのマシンのものかを確かめられない
   */
  noConnect?: "boot" | "net" | "address" | "unlisted";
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

/** つなげなかった理由が「そのアドレスがこのマシンにない」ことか (断られた・時間切れ・HTTP のエラーは含めない) */
export function addressMissing(e: unknown): boolean {
  const error = e as { code?: unknown; errors?: { code?: unknown }[] };
  const codes = [error?.code, ...(Array.isArray(error?.errors) ? error.errors.map((x) => x?.code) : [])];
  return codes.some((c) => c === "EADDRNOTAVAIL" || c === "ENETUNREACH" || c === "EAFNOSUPPORT");
}

/** 断られた (そのポートで待ち受けているものがない) か */
export function refused(e: unknown): boolean {
  const error = e as { code?: unknown; errors?: { code?: unknown }[] };
  const codes = [error?.code, ...(Array.isArray(error?.errors) ? error.errors.map((x) => x?.code) : [])];
  return (
    codes.length > 0 &&
    codes.every((c) => c === "ECONNREFUSED" || c === undefined) &&
    codes.includes("ECONNREFUSED")
  );
}

/**
 * /api/health に尋ねた結果。
 * - url: daemon.json のトークンを受け付けて、daemon.json と同じ pid を答えた (body はその応答)
 * - "no": そこに、その daemon はいない (断られた、アドレスがない、daemon ではない応答)
 * - "unknown": 分からない (時間切れ、中断、そのほかの失敗)。動いていないとは言えない
 */
type Probe = { url: string; body: Record<string, unknown> } | "no" | "unknown";

/** 読むだけの要求に使うトークン。参照用のトークンを書かない前の版の daemon.json のときだけ、すべてを許すトークンを使う */
const readTokenOf = (info: DaemonInfo) => info.readToken ?? info.token;

/** fallbackUrl は、url のアドレスがこのマシンにないと分かったときだけ試す */
async function probe(target: Target, io: DaemonIo, timeoutMs = HEALTH_TIMEOUT_MS): Promise<Probe> {
  if (target.noConnect) return "unknown";
  const get = io.daemon?.get ?? daemonGet;
  const ask = async (url: string): Promise<Probe | "missing"> => {
    try {
      const body = (await get(`${url}/api/health`, readTokenOf(target.info), {
        timeoutMs,
        ...(io.signal ? { signal: io.signal } : {}),
      })) as Record<string, unknown> | null;
      return body?.ok === true && body.pid === target.info.pid ? { url, body } : "no";
    } catch (e) {
      if (io.signal?.aborted) return "unknown";
      if (addressMissing(e)) return "missing";
      // HTTP として読めない応答 (別のサービスが待ち受けている) も、daemon ではない応答
      const garbled = String((e as NodeJS.ErrnoException)?.code ?? "").startsWith("HPE_");
      return refused(e) || garbled || e instanceof DaemonResponseError ? "no" : "unknown";
    }
  };
  const first = await ask(target.url);
  if (first !== "missing") return first;
  if (target.fallbackUrl === undefined) return "no";
  const second = await ask(target.fallbackUrl);
  return second === "missing" ? "no" : second;
}

/**
 * つないではいけない相手のポートで、何かが待ち受けているか。TCP でつないで、何も送らずに (トークンも) 切る。
 * 誰が待ち受けているかは分からないので、「そこにいない」("no") と言うためにだけ使う。
 * 中断されたら、待たずに "unknown"
 */
async function listening(
  target: Target,
  signal?: AbortSignal,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<"yes" | "no" | "unknown"> {
  const ask = (url: string) =>
    new Promise<"yes" | "no" | "missing" | "unknown">((resolve) => {
      if (signal?.aborted) return resolve("unknown");
      const { hostname, port } = new URL(url);
      const socket = connectTcp({ host: hostname.replace(/^\[|\]$/g, ""), port: Number(port || 80) });
      const done = (answer: "yes" | "no" | "missing" | "unknown") => {
        signal?.removeEventListener("abort", onAbort);
        socket.destroy();
        resolve(answer);
      };
      const onAbort = () => done("unknown");
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.setTimeout(timeoutMs, () => done("unknown"));
      socket.once("connect", () => done("yes"));
      socket.on("error", (e) => done(addressMissing(e) ? "missing" : refused(e) ? "no" : "unknown"));
    });
  const first = await ask(target.url);
  if (first !== "missing") return first;
  const second = target.fallbackUrl === undefined ? "missing" : await ask(target.fallbackUrl);
  return second === "missing" ? "no" : second;
}

/** /api/health が、daemon.json のトークンを受け付けて、daemon.json と同じ pid を答えるか。答えた URL を返す */
async function healthy(
  target: Target,
  io: DaemonIo,
  timeoutMs = HEALTH_TIMEOUT_MS,
): Promise<string | undefined> {
  const answer = await probe(target, io, timeoutMs);
  return typeof answer === "object" ? answer.url : undefined;
}

/** daemon.json や引数から来た文字列を、メッセージの 1 行に出せる形にする */
const visible = sanitizeLine;

/** daemon.json を読めなかった (権限がない、ディレクトリになっている、など) */
class DaemonFileError extends Error {
  readonly code: string;
  constructor(cause: unknown) {
    const code = String((cause as NodeJS.ErrnoException)?.code ?? (cause as Error)?.message ?? cause);
    super(`.kantoku/daemon.json を読めません (${visible(code)})`);
    this.name = "DaemonFileError";
    this.code = code;
  }
}

async function readInfo(repo: string): Promise<DaemonInfo | undefined> {
  try {
    return await readDaemonFile(repo);
  } catch (e) {
    throw new DaemonFileError(e);
  }
}

/** 片付けるはずの daemon.json を消せなかった理由。lock は、daemon.lock をロックできなかったときの説明 */
type Left = { reason: string } | { lock: string };

/**
 * 残ったと分かった daemon.json (info の起動が書いたもの) を片付ける。
 * - busy: ほかがロックを持ったままなので残した
 * - changed: もうないか、別の起動のものに変わっていた
 * - left: 消せなかった
 */
async function removeInfo(
  repo: string,
  info: DaemonInfo,
  waitMs?: number,
): Promise<{ busy?: true; changed?: true; left?: Left }> {
  try {
    const result = await clearDaemonFile(repo, info, waitMs);
    return result === "busy" ? { busy: true } : result === "changed" ? { changed: true } : {};
  } catch (e) {
    if (e instanceof DaemonLockError) return { left: { lock: e.message } };
    if (e instanceof DaemonFileRemoveError) return { left: { reason: e.reason } };
    throw e;
  }
}

const leftNote = (left: Left) =>
  "lock" in left
    ? `.kantoku/daemon.json を片付けられませんでした。${left.lock}\n`
    : `.kantoku/daemon.json を消せませんでした (${visible(left.reason)})。\n` +
      "  ファイルとディレクトリの権限や、ファイルシステムが読み取り専用でないかを確かめて、消してください\n";

/** daemon.json を読めなかったときは、1 行で伝えて終了コード 1 にする (何も確かめず、何も消さない) */
async function guarded(io: DaemonIo, run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (e) {
    if (!(e instanceof DaemonFileError)) throw e;
    io.stderr(`エラー: ${e.message}。ファイルを確かめてください（何も止めず、何も消していません）\n`);
    return 1;
  }
}

const hostPort = (info: Pick<DaemonInfo, "host" | "port">) =>
  `${info.host.includes(":") ? `[${info.host}]` : info.host}:${info.port}`;

/** メッセージに出す host:port */
const shownHostPort = (info: Pick<DaemonInfo, "host" | "port">) => visible(hostPort(info));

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

/** このマシンのアドレス。サンドボックスなどで調べられなければ undefined (ループバックの daemon は、それでも使える) */
function ownAddresses(io: DaemonIo): Set<string | undefined> | undefined {
  try {
    return new Set((io.daemon?.interfaces ?? systemInterfaces)().map(canonicalAddress));
  } catch {
    return undefined;
  }
}

type HostCheck =
  /** このマシンを指している */
  | { kind: "local"; connect: Connect }
  /** このマシンのものではないアドレスを指している */
  | { kind: "other" }
  /** このマシンのアドレスの一覧を調べられないので、どちらとも言えない。"other" と同じに扱い、伝え方だけを変える */
  | { kind: "unlisted" }
  /** ゾーン付きのアドレス。URL にできないので対応しない */
  | { kind: "zone" }
  /** IP アドレスではない (名前)。対応しない */
  | { kind: "name" };

/**
 * host がこのマシンを指しているかを調べ、つなぐ先を決める。start の --host と、daemon.json の host の両方に同じ判断を使う。
 * pid とシグナルはこのマシンの中でしか意味を持たないので、ほかのマシンのアドレスを指す daemon.json にはつながず、シグナルも送らない。
 * このマシンのアドレスとは、ループバック、すべてのアドレス (0.0.0.0 / ::)、ネットワークインターフェースに付いているもの。
 *
 * 名前には対応しない。CLI が名前を解決して得るアドレスは、daemon の listen が待ち受けたアドレスと同じとは限らず
 * (複数のアドレスの順番、解決の設定の違い、/etc/hosts の変更)、違えば、トークンを daemon ではない相手に送ってしまう。
 *
 * つなぐ先は、daemon が必ず待ち受けているアドレス 1 つにする (トークンをほかのアドレスに送らないため):
 * - 0.0.0.0 は IPv4 だけの待ち受けなので 127.0.0.1。[::1] の同じポートは daemon のものではない
 * - :: は [::1]。Node の :: の待ち受けは IPv4 も受ける (dual-stack) ので、::1 がこのマシンにないとき
 *   (インターフェースの一覧にない、または接続が「そのアドレスはない」で失敗した) に限って 127.0.0.1 を試す。
 *   ::1 があるのに断られたのなら、daemon はそこにいないので、ほかのアドレスは試さない
 */
function checkHost(host: string, io: DaemonIo): HostCheck {
  if (host.includes("%")) return { kind: "zone" };
  const address = canonicalAddress(host);
  if (address === undefined) return { kind: "name" };
  const interfaces = ownAddresses(io);
  if (address === "0.0.0.0") return { kind: "local", connect: { host: "127.0.0.1" } };
  if (address === "::") {
    return {
      kind: "local",
      connect:
        !interfaces || interfaces.has("::1") ? { host: "::1", fallback: "127.0.0.1" } : { host: "127.0.0.1" },
    };
  }
  const local = address === "::1" || /^127\.\d+\.\d+\.\d+$/.test(address) || interfaces?.has(address);
  if (local) return { kind: "local", connect: { host: address } };
  return { kind: interfaces ? "other" : "unlisted" };
}

/**
 * daemon.json の daemon に、どうつなぐか。トークンを送ってよい相手かは、どのコマンドもここだけで決める。
 * target に noConnect があれば、決して接続しない (送る前に必ず確かめる)。理由の詳しいことは host と see から分かる
 */
function approach(io: DaemonIo, info: DaemonInfo): { host: HostCheck; see: Sight; target: Target } {
  const host = checkHost(info.host, io);
  const see = sight(io, info);
  const target: Target =
    host.kind !== "local"
      ? {
          info,
          url: urlOf(info.host, info.port),
          noConnect: host.kind === "unlisted" ? "unlisted" : "address",
        }
      : {
          ...targetOf(info, host.connect),
          ...(see.connect ? {} : { noConnect: see.otherBoot ? "boot" : "net" }),
        };
  return { host, see, target };
}

/** つなぐ先がループバックか。違えば、記録や操作のトークンを暗号化せずに外へ送ることになる */
const onLoopback = (target: Target) => isLoopbackHost(new URL(target.url).hostname);

/**
 * 見るだけのコマンド (status・list・logs) が、daemon.json の daemon につないでよいか。よければ、つなぐ先の URL。
 * だめなら、つながずに記録を読めばよいだけなので、動いているかどうかまでは調べず、ファイルも片付けない。
 * - "address": このマシンのループバックではない (名前も含む)
 * - "boot": 起動 ID が違う。ここから見える同じアドレスにいるのは、別の相手かもしれない
 * - "net": 別のネットワークの名前空間で待ち受けている。ここから見える同じアドレスにいるのは、別の相手
 * - "gone": もう動いていない (マシンが起動し直した、または、ここから見えるはずのプロセスがない)
 */
export function readableUrl(
  info: DaemonInfo,
  io: DaemonIo,
): { url: string } | { refused: "address" | "boot" | "net" | "gone" } {
  if (impossiblePid(info.pid)) return { refused: "gone" };
  const { host, see, target } = approach(io, info);
  if (host.kind !== "local" || !onLoopback(target)) return { refused: "address" };
  if (target.noConnect) {
    const gone = see.process === "gone" || (see.here && see.process === "other");
    return { refused: gone ? "gone" : see.otherBoot ? "boot" : "net" };
  }
  return { url: target.url };
}

/**
 * start の --host を確かめる。IP アドレス (ゾーンなし) だけを受け付ける。localhost だけは 127.0.0.1 に読み替える
 * (daemon もそのアドレスで起動し、daemon.json にもそれが残る)
 */
export function hostOption(value: string): { host: string } | { error: string } {
  if (value.toLowerCase() === "localhost") return { host: "127.0.0.1" };
  if (value.includes("%")) return { error: "--host にゾーン（%）付きのアドレスは指定できません" };
  if (canonicalAddress(value) === undefined) {
    return {
      error: `--host には IP アドレスを指定してください（名前には対応していません。localhost だけは 127.0.0.1 として扱います）: ${visible(value)}`,
    };
  }
  return { host: value };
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
  // 行を分けるのは改行だけ (m の付いた ^ は、U+2028 などのあとも行の頭とみなす)
  return `${head}${message.replaceAll("\n", `\n${head}`)}\n`;
}

const LOG_LINE_PID = /^\S+ \[(\d+)\] /;

/** ログから見せる行を探す範囲。大きいログを読んでいる間、CLI を待たせない (中断の合図にも応じられなくなる) */
const LOG_TAIL_BYTES = 256 * 1024;

/**
 * file の from バイト目より後のうち、終わりの LOG_TAIL_BYTES まで。途中から読むときは、最初の (切れている) 行を除く。
 * 切れている行しかなければ、頭に印を付けて、その残りを返す
 */
async function logTail(file: string, from: number): Promise<string> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    // 行の境目で切れたのかが分かるように、1 バイト前から読む
    const start = Math.max(from, size - LOG_TAIL_BYTES - 1);
    if (start >= size) return "";
    const buffer = Buffer.alloc(size - start);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const text = buffer.subarray(0, filled);
    if (start === from) return text.toString("utf8");
    const newline = text.indexOf(10);
    const rest = newline < 0 ? "" : text.subarray(newline + 1).toString("utf8");
    if (rest.trim()) return rest;
    // 文字の途中から始まっていれば、その文字の残り (UTF-8 の 2 バイト目以降) を除く
    let first = 0;
    while (first < 3 && ((text[first] ?? 0) & 0xc0) === 0x80) first++;
    return `…${text.subarray(first).toString("utf8")}`;
  } finally {
    await handle.close();
  }
}

/**
 * ログの from バイト目より後 (終わりの LOG_TAIL_BYTES まで) から、pid のプロセスが出した行を返す。
 * own が "only" なら pid の印が付いた行だけ、"loose" なら印のない行 (異常終了の出力など) も含める。ほかの pid の行は含めない
 */
async function logLinesOf(file: string, from: number, pid: number | undefined, own: "only" | "loose") {
  let text: string;
  try {
    text = (await logTail(file, from)).trimEnd();
  } catch {
    return [];
  }
  return text.split("\n").filter((line) => {
    if (!line.trim()) return false;
    const owner = LOG_LINE_PID.exec(line)?.[1];
    return owner === undefined ? own === "loose" : Number(owner) === pid;
  });
}

type Kill = (pid: number, signal: NodeJS.Signals | 0) => void;

/**
 * プロセスの確認 (シグナル 0) とシグナルの送信。pid 1 以下には、確認も含めて決して送らない。
 * 0 と負の数はプロセスグループや全プロセスを指す。1 は init で、CLI が daemon と同じ pid の名前空間にいるとは限らない
 */
const killOf = (io: DaemonIo): Kill => {
  const kill = io.daemon?.kill ?? ((pid, signal) => void process.kill(pid, signal));
  return (pid, signal) => {
    if (impossiblePid(pid) || pid === 1) throw new Error(`pid ${pid} にはシグナルを送りません`);
    kill(pid, signal);
  };
};

const selfOf = (io: DaemonIo): ProcessIdentity => (io.daemon?.self ?? ownIdentity)();

/**
 * /proc/<pid>/stat の中身。そのプロセスがない、/proc を読めない、または /proc がこの CLI の pid の名前空間のものでなければ undefined
 * (別の名前空間の /proc では、同じ番号は別のプロセスを指す)
 */
function procStat(io: DaemonIo, pid: number): string | undefined {
  if (io.daemon?.procStat) return io.daemon.procStat(pid);
  if (!selfOf(io).procTrusted) return undefined;
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return undefined;
  }
}

/** プロセスが動いているか。権限がなくて確かめられないものは、動いているとみなす (core の processAlive と同じ)。ゾンビは終わったものとみなす */
function alive(io: DaemonIo, pid: number): boolean {
  try {
    killOf(io)(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  return !isZombieStat(procStat(io, pid));
}

/** daemon.json を書いたプロセスが、この CLI からどう見えるか。決め方の表は @kantoku/daemon の sight にある */
export const sight = (io: DaemonIo, info: DaemonInfo): Sight =>
  sightFrom(
    info,
    selfOf(io),
    (pid) => procStat(io, pid),
    (pid) => alive(io, pid),
  );

/** pid にシグナルを送ってよい見え方か (その daemon のプロセスか、比べるものがない) */
const signalable = (see: Sight) => see.process === "same" || see.process === "unknown";

/**
 * 動いているかどうかを言えない理由。
 * - "boot": 起動 ID が違う daemon で、もういないとは確かめられない。接続しない
 * - "net": 別のネットワークの名前空間の daemon で、プロセスも確かめられない。接続しない
 * - "hidden": ここから見えない daemon が、応答しない
 * - "init": 名前空間の記録がない PID 1 の daemon が、応答しない
 * - "init-here": このコンテナの PID 1 として動いている daemon (開始時刻も同じ) が、応答しないか、接続できない。プロセスはある
 * - "unknown": 応答が、いるともいないとも言えなかった
 */
type Unsure = "boot" | "net" | "hidden" | "init" | "init-here" | "unknown";

type RemoteReason = "other" | "unlisted" | "zone" | "name";

type Located =
  | { kind: "none" }
  | { kind: "aborted" }
  /** pid があり得ない値だったので、ファイルを片付けた (left があれば、片付けられなかった。busy と changed は locate が見直す) */
  | { kind: "invalid"; pid: number; busy?: true; changed?: true; left?: Left }
  /** このマシンを指しているとは確かめられなかった。何も確かめず、ファイルも残す */
  | { kind: "remote"; info: DaemonInfo; reason: RemoteReason }
  /** その daemon はもう動いていなかったので、ファイルを片付けた (left があれば、片付けられなかった) */
  | { kind: "stale"; pid: number; busy?: true; changed?: true; left?: Left }
  /**
   * pid のプロセスが、この CLI から見える。confirmed なら、開始時刻も同じ (その daemon のプロセスと確かめた)。
   * そうでなければ、同じ pid の別のプロセスかもしれない
   */
  | { kind: "alive"; info: DaemonInfo; target: Target; confirmed: boolean }
  /**
   * daemon は応答したが、そのプロセスはこの CLI から見えるものではない (pid が 1、または開始時刻が違う・プロセスがない)。
   * 別の pid の名前空間 (コンテナ) で動いている。シグナルは送れない
   */
  | { kind: "unseen"; info: DaemonInfo; target: Target; url: string }
  /** この CLI から見えるプロセスとしては確かめられず、応答からも、動いていないとは言い切れなかった。ファイルは残す */
  | { kind: "unsure"; info: DaemonInfo; target: Target; why: Unsure }
  /**
   * daemon.json からは「いない」としか言えないのに、daemon.lock を持っている daemon がいる。待っても変わらなかった。
   * pid は、残っている daemon.json のもの (ロックの持ち主とは限らない)
   */
  | { kind: "held"; pid?: number };

/** ロックを持つ daemon がいるのに daemon.json から分からないとき、見直す時間。起動や停止の途中なら、この間に終わる */
const HELD_WAIT_MS = 2_000;

/**
 * daemon が動いているかを調べる。daemon.json から「いない」と言えても、daemon.lock を持つ daemon がいれば、そうは言わない。
 * 起動の途中 (公開の前) や停止の途中 (ファイルを消してからロックを外すまで) なら、すぐに変わるので、しばらく見直す
 */
async function locate(repo: string, io: DaemonIo): Promise<Located> {
  const deadline = performance.now() + (io.daemon?.heldWaitMs ?? HELD_WAIT_MS);
  for (;;) {
    const found = await locateOnce(repo, io);
    if (found.kind !== "none" && found.kind !== "stale" && found.kind !== "invalid") return found;
    const { busy, changed, left } = found.kind === "none" ? {} : found;
    // 自分で消せたのなら、そのときロックを持っていたのは自分で、daemon はいない
    if (found.kind !== "none" && !io.keepStale && !busy && !changed && !left) return found;
    if (!busy && !changed && daemonLockHeld(repo) !== true) {
      // 確かめる直前に、daemon が公開したか、止まり終えたかもしれない。none なら、もう一度だけ読む
      const appeared = found.kind === "none" && (await readInfo(repo)) !== undefined;
      if (!appeared) return found;
    }
    if (io.signal?.aborted) return { kind: "aborted" };
    if (performance.now() >= deadline)
      return { kind: "held", ...(found.kind === "stale" ? { pid: found.pid } : {}) };
    await sleep(POLL_MS);
  }
}

/**
 * daemon.json を読み、その daemon が動いているかを調べる。動いていないと分かったファイルは片付ける。
 * pid のプロセスを daemon のものと確かめられないとき (pid が 1、開始時刻が違う、プロセスがない) は、シグナルは確認も含めて送らず、
 * /api/health の応答で判断する。応答すればファイルは残す (別の pid の名前空間で動いている)。
 * 接続してはいけない相手 (アドレスがこのマシンにない、ネットワークの名前空間が違う) でも、プロセスを確かめられるなら、それだけで判断する
 */
async function locateOnce(repo: string, io: DaemonIo): Promise<Located> {
  const info = await readInfo(repo);
  if (!info) return { kind: "none" };
  // ロックは待たない (locate が見直す)
  const clear = async () => (io.keepStale ? {} : await removeInfo(repo, info, 0));
  if (impossiblePid(info.pid)) return { kind: "invalid", pid: info.pid, ...(await clear()) };
  const stale = async (): Promise<Located> => ({
    kind: "stale",
    pid: info.pid,
    ...(await clear()),
  });
  const { host, see, target } = approach(io, info);
  // アドレスがこのマシンのものでなくても、このマシンで動かした daemon のことがある (VPN や DHCP のアドレスがなくなった)。
  // 起動 ID と pid の名前空間がどちらも記録されていて同じなら、プロセスは確かめられる。接続はしない。
  // "gone" では決めない (ホストの pid の名前空間の番号はどのマシンでも同じなので、ほかのマシンのファイルでも成り立つ)
  const ours = see.here && (see.process === "same" || see.process === "other");
  if (host.kind !== "local" && !((host.kind === "other" || host.kind === "unlisted") && ours)) {
    return { kind: "remote", info, reason: host.kind };
  }
  // マシンが起動し直している。確かめるまでもなく、そのプロセスはもうない
  if (see.process === "gone") return await stale();
  if (info.pid !== 1 && signalable(see) && alive(io, info.pid)) {
    return { kind: "alive", info, target, confirmed: see.process === "same" };
  }
  if (target.noConnect) {
    // 応答では確かめられない。プロセスが見える場所で動いた daemon なら、見えないことが、もういない証拠になる
    if (see.process === "same" && info.pid === 1) return { kind: "unsure", info, target, why: "init-here" };
    if (ours) return await stale();
    return { kind: "unsure", info, target, why: target.noConnect === "boot" ? "boot" : "net" };
  }
  const answer = await probe(target, io);
  if (io.signal?.aborted) return { kind: "aborted" };
  if (typeof answer === "object") return { kind: "unseen", info, target, url: answer.url };
  // 「そこにいない」という応答で止まっていると言えるのは、その daemon がこの CLI と同じ場所で動いていたと分かるときだけ。
  // 見えない場所 (別のコンテナ) の daemon は、届かなくても動いているかもしれない (コンテナの中のループバックで待ち受ける daemon には、外からは届かない)。
  // 名前空間の記録がない PID 1 の daemon も、コンテナの中のものかもしれない
  const here = see.process !== "hidden" && !(info.pid === 1 && see.process !== "other");
  if (answer === "no" && here) return await stale();
  const why: Unsure =
    see.process === "hidden"
      ? "hidden"
      : info.pid === 1 && see.process === "unknown"
        ? "init"
        : info.pid === 1 && see.process === "same"
          ? "init-here"
          : "unknown";
  return { kind: "unsure", info, target, why };
}

const REMOTE_REASON: Record<RemoteReason, (info: DaemonInfo) => string> = {
  other: (info) =>
    `.kantoku/daemon.json は、このマシンではないホスト (${shownHostPort(info)}) の daemon を指しています。pid はこのマシンのものではないので`,
  unlisted: (info) =>
    `このマシンのネットワークインターフェースのアドレスを調べられず、.kantoku/daemon.json の host (${shownHostPort(info)}) がこのマシンのものかを確かめられないので`,
  name: (info) =>
    `.kantoku/daemon.json の host (${shownHostPort(info)}) は IP アドレスではなく、対応していないので`,
  zone: (info) =>
    `.kantoku/daemon.json の host (${shownHostPort(info)}) はゾーン (%) 付きのアドレスで、対応していないので`,
};

const remoteNote = (info: DaemonInfo, reason: RemoteReason) =>
  `${REMOTE_REASON[reason](info)}、接続もシグナルの送信もしません。\n` +
  "  その daemon がもう動いていなければ、.kantoku/daemon.json を消してからやり直してください\n";

const NO_CONNECT: Record<NonNullable<Target["noConnect"]>, (info: DaemonInfo) => string> = {
  boot: () => "マシンの起動 ID がここと違う",
  net: () => "別のネットワークの名前空間で待ち受けている",
  address: (info) => `待ち受けているアドレス (${shownHostPort(info)}) が、いまはこのマシンにない`,
  unlisted: (info) =>
    `このマシンのアドレスを調べられず、待ち受けているアドレス (${shownHostPort(info)}) がこのマシンのものかを確かめられない`,
};

const initSilentNote = (target: Target) =>
  `.kantoku/daemon.json は PID 1 の daemon（コンテナの最初のプロセスとして動かしたもの）を指していますが、${target.url} が応答しません。\n` +
  "  PID 1 のプロセスは確かめないので、動いているかどうかは分かりません。ファイルは残しています。\n" +
  "  もう動いていなければ、.kantoku/daemon.json を消してください（コンテナを再起動したときは、新しい daemon が自分で置き換えます）\n";

/** ロックを持つ daemon がいるのに、daemon.json からは分からないときの説明 */
const heldNote = (pid?: number) =>
  `daemon が .kantoku/daemon.lock をロックしているので、動いているか、起動や停止の途中のようですが、${
    pid === undefined
      ? ".kantoku/daemon.json がないか読み取れない"
      : `.kantoku/daemon.json にあるのは、もういないはずの daemon (pid ${pid}) のものな`
  }ので、どの daemon かを確かめられません。\n` +
  "  何も止めず、何も消していません。少し待っても変わらなければ、sudo fuser .kantoku/daemon.lock などで、\n" +
  "  このファイルを開いているプロセスを探し、daemon であることを確かめてから止めてください\n";

const unsureNote = (found: Extract<Located, { kind: "unsure" }>) => {
  const { info, target } = found;
  switch (found.why) {
    case "init":
      return initSilentNote(target);
    case "init-here":
      return (
        `daemon は、このコンテナの最初のプロセス (PID 1) として動いています（開始時刻が daemon.json と同じです）が、${target.noConnect ? `${NO_CONNECT[target.noConnect](info)}ので、接続しません` : `${target.url} が応答しません`}。\n` +
        `  ${target.noConnect ? "" : "起動の途中か、止まりかけています。"}PID 1 には決してシグナルを送らないので、CLI からは止められません。\n` +
        "  止めるには、コンテナを止めてください。ファイルは残しています\n"
      );
    case "boot":
      return (
        `.kantoku/daemon.json の daemon (pid ${info.pid}) は、マシンの起動 ID がここと違うので、接続しません（別のマシンか、起動 ID を別に見せるコンテナで動いているか、マシンを再起動する前のものです）。\n` +
        `  ここから見える ${target.url} は、その daemon ではないかもしれません（別の相手にトークンを送らないため、確かめません）。\n` +
        "  動いているかどうかは分からないので、何も止めず、ファイルも残しています。\n" +
        "  コンテナで動かしているなら、そのコンテナの中で kantoku を実行してください。\n" +
        "  その daemon を動かしたマシンやコンテナを確かめ、もう動いていなければ .kantoku/daemon.json を消してください\n"
      );
    case "net":
      return (
        `.kantoku/daemon.json の daemon (pid ${info.pid}) は、別のネットワークの名前空間（別のコンテナなど）で起動されたもので、プロセスもここからは確かめられないので、接続しません。\n` +
        `  ここから見える ${target.url} は、その daemon のものではありません（別の相手にトークンを送らないため、確かめません）。\n` +
        "  動いているかどうかは分からないので、何も止めず、ファイルも残しています。\n" +
        "  その daemon を動かしたコンテナが動いているかを確かめ、もう動いていなければ .kantoku/daemon.json を消してください\n"
      );
    case "hidden":
      return (
        `.kantoku/daemon.json の daemon (pid ${info.pid}) は、この CLI からは見えない場所（別のコンテナなど、別の pid の名前空間）で起動されたもので、${target.url} も応答しません。\n` +
        "  届かないだけで動いているかもしれないので、何も止めず、ファイルも残しています。\n" +
        "  その daemon を動かしたコンテナが動いているかを確かめ、もう動いていなければ .kantoku/daemon.json を消してください\n"
      );
    default:
      return (
        `.kantoku/daemon.json の daemon (pid ${info.pid}) は、この CLI から見えるプロセスとしては確かめられず、${target.url} の応答も確かめられませんでした。\n` +
        "  動いているかどうかは分かりません。ファイルは残しています。もう動いていなければ、.kantoku/daemon.json を消してください\n"
      );
  }
};

/** 応答はするが、この CLI からは止められない daemon の説明 */
const unseenNote = (info: DaemonInfo, url: string) =>
  info.pid === 1
    ? `この daemon (${url}) は PID 1（コンテナの最初のプロセス）として動いているので、CLI からは止められません。\n` +
      "  kantoku は、PID 1 には決してシグナルを送りません（取り違えると、ホストやコンテナの init を止めてしまうため）。\n" +
      "  コンテナを止めるか、コンテナの外から daemon のプロセスに SIGTERM を送ってください\n"
    : `この daemon (${url}) は応答していますが、そのプロセス (pid ${info.pid}) をこの CLI からは確かめられないので、CLI からは止められません。\n` +
      `  ここから見える pid ${info.pid} は、別のプロセスかもしれません。daemon は、別のコンテナなど、名前空間の違うところで動いているようです。\n` +
      "  daemon を起動したのと同じところ（コンテナの中など）で kantoku daemon stop を実行するか、そのコンテナを止めてください\n";

/** pid のプロセスはあるが、daemon として応答しないときの説明。confirmed は、開始時刻でその daemon のプロセスと確かめたか */
const silentNote = (info: DaemonInfo, target: Target, confirmed: boolean) =>
  target.noConnect
    ? `daemon は動いています (pid ${info.pid}。プロセスの開始時刻が daemon.json と同じです) が、${NO_CONNECT[target.noConnect](info)}ので、接続しません。\n` +
      "  止めるには kantoku daemon stop を実行してください\n"
    : confirmed
      ? `daemon のプロセス (pid ${info.pid}) はありますが、${target.url} が応答しません。起動の途中か、止まりかけています\n`
      : `pid ${info.pid} のプロセスはありますが、このリポジトリの daemon としては応答しません (${target.url})。\n` +
        "  起動の途中か止まりかけの daemon か、daemon が落ちたあとに同じ pid を別のプロセスが使っているのかもしれません。\n" +
        `  ps -p ${info.pid} でプロセスを確かめ、daemon でなければ .kantoku/daemon.json を消してください\n`;

/** 実行を任せる daemon を探した結果。kind の意味は client.ts の DaemonAccess と同じ */
export type ResolvedDaemon =
  | { kind: "none"; note?: string }
  | { kind: "aborted" }
  | { kind: "unusable"; reason: string }
  /** web は、画面を配信しているか */
  | { kind: "usable"; info: DaemonInfo; url: string; idempotencyKey: boolean; web: boolean };

/**
 * 実行の投入と取り消しを頼む daemon を探す。「動いていない」(none) と言うのは、そう分かったときだけ。
 * 使える (usable) のは、次のすべてを確かめられたとき。
 * - daemon のコマンドが接続してよいと判断し (sight、checkHost)、/api/health が daemon.json と同じ pid を答えた
 * - つなぐ先がループバック。投入の内容とすべてを許すトークンを、暗号化せずに外へ送らない
 * - daemon.json を書いたプロセスがここにはもういない (sight が other) のではない。応答していても、ポートを使い直した別の相手かもしれない
 * - 担当のリポジトリが repo と同じ
 */
export async function resolveDaemon(repo: string, io: DaemonIo): Promise<ResolvedDaemon> {
  let found: Located;
  try {
    found = await locate(repo, io);
    if (found.kind === "none" && (await lstat(daemonFilePath(repo)).catch(() => undefined))) {
      return {
        kind: "unusable",
        reason:
          ".kantoku/daemon.json の中身を、daemon の接続情報として読み取れません。daemon が動いているかどうかは分かりません。\n" +
          "  daemon が動いていなければ、.kantoku/daemon.json を消してください\n",
      };
    }
  } catch (e) {
    if (!(e instanceof DaemonFileError)) throw e;
    return { kind: "unusable", reason: `${e.message}。daemon が動いているかどうかは分かりません\n` };
  }
  switch (found.kind) {
    case "aborted":
      return { kind: "aborted" };
    case "none":
    case "stale":
      return { kind: "none" };
    case "invalid":
      return { kind: "none", ...(io.keepStale ? {} : { note: invalidNote(found.pid, found.left) }) };
    case "remote":
      return { kind: "unusable", reason: remoteNote(found.info, found.reason) };
    case "unsure":
      return { kind: "unusable", reason: unsureNote(found) };
    case "held":
      return { kind: "unusable", reason: heldNote(found.pid) };
    default:
  }
  const { info, target } = found;
  if (target.noConnect) return { kind: "unusable", reason: silentNote(info, target, true) };
  if (!onLoopback(target)) {
    return {
      kind: "unusable",
      reason: `daemon の接続先 (${shownHostPort(info)}) はループバックではないので、実行の投入や取り消し、画面の URL の表示には使いません（トークンとタスクの内容を、暗号化せずに送らないため）\n`,
    };
  }
  const answer = await probe(target, io);
  if (io.signal?.aborted) return { kind: "aborted" };
  if (typeof answer !== "object") {
    return {
      kind: "unusable",
      reason:
        found.kind === "alive"
          ? silentNote(info, target, found.confirmed)
          : `daemon (${target.url}) が応答しなくなりました\n`,
    };
  }
  if (found.kind === "unseen" && sight(io, info).process === "other") {
    return {
      kind: "unusable",
      reason:
        `${answer.url} は応答しますが、.kantoku/daemon.json を書いた daemon のプロセス (pid ${info.pid}) は確かめられません。\n` +
        "  同じポートを別のプロセスが使っているのかもしれないので、すべての操作を許すトークンは送りません。\n" +
        "  kantoku daemon status で確かめてください\n",
    };
  }
  if (answer.body.repo !== repo) {
    return {
      kind: "unusable",
      reason: `.kantoku/daemon.json の daemon (${answer.url}) は、このリポジトリ (${visible(repo)}) ではなく ${visible(String(answer.body.repo))} を担当しています\n`,
    };
  }
  return {
    kind: "usable",
    info,
    url: answer.url,
    idempotencyKey: answer.body.idempotencyKey === true,
    web: answer.body.web === true,
  };
}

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
    const url = await healthy(target, io, budget);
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
 * 動いていないと分かったファイルと、あり得ない pid のファイルは片付ける。
 * startDaemon もロックを取ってから確かめ直すが、接続はせず、host も見ない。応答で分かることと、
 * ほかのマシンのファイルかどうかは、ここでしか確かめないので、その前に必ずこれを通す
 */
async function clearForStart(
  repo: string,
  io: DaemonIo,
  say: (text: string) => void,
): Promise<{ code: number } | undefined> {
  const found = await locate(repo, io);
  const running = (info: DaemonInfo, url: string) => {
    say(`エラー: このリポジトリの daemon はもう動いています (pid ${info.pid}、${url})\n`);
    return { code: 1 };
  };
  switch (found.kind) {
    case "aborted":
      return { code: 130 };
    case "invalid":
    case "stale":
      if (found.left) {
        // 置き換えることもできない
        say(
          `エラー: ${leftNote(found.left)}  前の daemon (pid ${found.pid}) が残したものです。起動しません\n`,
        );
        return { code: 1 };
      }
      if (found.kind === "invalid") say(invalidNote(found.pid));
      return undefined;
    case "held":
      say(`エラー: ${heldNote(found.pid)}  起動しません\n`);
      return { code: 1 };
    case "remote":
      say(`エラー: ${remoteNote(found.info, found.reason)}`);
      return { code: 1 };
    case "unseen":
      return running(found.info, found.url);
    case "unsure":
      say(
        found.why === "init"
          ? `エラー: .kantoku/daemon.json は PID 1 の daemon を指していますが、${found.target.url} が応答しません。\n` +
              "  PID 1 として動いている daemon（おそらくコンテナの中）が、このリポジトリを担当しているかもしれないので、起動しません。\n" +
              "  その daemon がもう動いていなければ、.kantoku/daemon.json を消してから、もう一度起動してください\n"
          : `エラー: ${unsureNote(found)}  ${found.why === "init-here" ? "daemon のプロセスがあるので" : "動いている daemon かもしれないので"}、起動しません\n`,
      );
      return { code: 1 };
    case "alive": {
      if (found.target.noConnect) {
        say(`エラー: ${silentNote(found.info, found.target, found.confirmed)}`);
        return { code: 1 };
      }
      const url = await healthy(found.target, io);
      if (io.signal?.aborted) return { code: 130 };
      if (url) return running(found.info, url);
      // 分かっていることだけを言う。pid が使い回されただけなら、daemon は動いていない
      say(
        `エラー: ${silentNote(found.info, found.target, found.confirmed)}` +
          "  動いている daemon かもしれないので、起動しません\n",
      );
      return { code: 1 };
    }
    default:
      return undefined;
  }
}

/** start の --host が、あとのコマンドでもこのマシンのものと判断されるか。だめなら終了コードを返す */
function checkRequestedHost(
  host: string,
  io: DaemonIo,
  say: (text: string) => void,
): { code: number } | { connect: Connect } {
  const check = checkHost(host, io);
  if (check.kind === "local") return { connect: check.connect };
  say(
    check.kind === "other"
      ? `エラー: --host ${visible(host)} は、このマシンのアドレスではありません（ループバック、0.0.0.0 / ::、このマシンのネットワークインターフェースのアドレスを指定してください）\n`
      : check.kind === "unlisted"
        ? `エラー: このマシンのネットワークインターフェースのアドレスを調べられないので、--host ${visible(host)} がこのマシンのアドレスかを確かめられません。サンドボックスの外で実行するか、ループバックか 0.0.0.0 / :: を指定してください\n`
        : `エラー: --host ${visible(host)} は使えません。ゾーンのない IP アドレスを指定してください\n`,
  );
  return { code: 1 };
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

const invalidNote = (pid: number, left?: Left) =>
  left
    ? `.kantoku/daemon.json の pid (${pid}) は daemon のものではあり得ません。${leftNote(left)}`
    : `.kantoku/daemon.json の pid (${pid}) は daemon のものではあり得ないので、ファイルを片付けました\n`;

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} 秒`;

function isListenError(e: unknown): e is NodeJS.ErrnoException {
  return e instanceof Error && ["listen", "getaddrinfo"].includes((e as NodeJS.ErrnoException).syscall ?? "");
}

export async function daemonStart(repo: string, given: DaemonStartOptions, io: DaemonIo): Promise<number> {
  const opts = given.host?.toLowerCase() === "localhost" ? { ...given, host: "127.0.0.1" } : given;
  return guarded(io, () =>
    opts.foreground ? startForeground(repo, opts, io) : startBackground(repo, opts, io),
  );
}

async function startForeground(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  const say = (text: string) => io.stderr(logLine(text.trimEnd()));
  // 起動の前の確認の間に届いた合図は、呼び出し側が受けて io.signal で伝える。まだ何も始めていないので、そのまま終わる。
  // 起動したあとの停止と同じく終了コード 0 にする (終了コードを決めるのは daemon なので、呼び出し側の処理は外す)
  const interrupted = () => {
    io.releaseSignals?.();
    say("起動の途中で止める合図を受けたので、起動せずに終わります");
    return 0;
  };
  // daemon.json の pid がこのプロセス自身なら、前の代のもの (コンテナを再起動すると、daemon は前と同じ pid になる。
  // PID 1 でも、docker run --init などの下の pid 2 以降でも)。このプロセスはまだ daemon を始めていないので、このプロセスのものではない。
  // ただし、別のコンテナの daemon が、同じ pid で動いていることがある。届くなら応答するので、「そこにいない」と分かったときだけ片付ける。
  // 再起動したコンテナと、届かない別のコンテナの daemon は、daemon.json からは見分けられない (どちらも、別の名前空間の同じ pid で、つながらない)。
  // 別のコンテナの daemon が動いていれば daemon.lock を持っているので、片付けられずに断る (ロックを持たない前の版の daemon だけは見分けられない)。
  // ほかのマシンのアドレスを指すファイルは、下の確認が、ほかのホストのファイルとして断る
  const own = await readInfo(repo);
  const ownHost = own?.pid === process.pid ? checkHost(own.host, io) : undefined;
  const ownSight = own ? sight(io, own) : undefined;
  if (own && ownHost?.kind === "local" && ownSight?.process !== "gone") {
    const ownTarget = targetOf(own, ownHost.connect);
    // 別のネットワークの名前空間で書かれたファイルの相手には、接続しない (トークンを別の相手に送らないため)。
    // そこの daemon には、どのみちここからは届かないので、「そこにいない」と分かったときと同じに扱う。
    // 起動 ID が違うときは、ホストのネットワークを使うコンテナで動いていて、ここから届くことがある。トークンは送れないので、
    // そのポートで誰も待ち受けていないときだけ「そこにいない」とする。誰かがいれば、その daemon かもしれないので片付けない
    // (下の clearForStart が、確かめられない daemon として断る)
    const answer = ownSight?.otherBoot
      ? await listening(ownTarget, io.signal)
      : ownSight?.connect === false
        ? "no"
        : await probe(ownTarget, io);
    if (io.signal?.aborted) return interrupted();
    if (answer === "no") {
      const { busy, changed, left } = await removeInfo(repo, own);
      if (busy || left) {
        // ロックを持つものがいるなら、届かない別のコンテナの、同じ pid の daemon が動いている
        say(`エラー: ${left ? leftNote(left) : new DaemonAlreadyRunningError().message}`);
        return 1;
      }
      // ほかの起動が置き直したファイルは、このあとの確認 (clearForStart) が調べる
      if (!changed)
        say(
          `.kantoku/daemon.json の pid (${process.pid}) はこのプロセス自身なので、前に動いていた daemon が残したものとして片付けました\n`,
        );
    } else if (answer === "unknown") {
      say(
        `エラー: .kantoku/daemon.json の pid (${process.pid}) はこのプロセスと同じですが、その daemon (${ownTarget.url}) の応答を確かめられないので、起動しません。\n` +
          "  同じ pid の daemon が別のコンテナで動いているかもしれません。動いていなければ、.kantoku/daemon.json を消してから、もう一度起動してください\n",
      );
      return 1;
    }
  }
  const requested = checkRequestedHost(opts.host ?? DEFAULT_HOST, io, say);
  if ("code" in requested) return requested.code;
  const cleared = await clearForStart(repo, io, say);
  if (io.signal?.aborted) return interrupted();
  if (cleared) return cleared.code;

  let finish: (code: number, message: string) => void = () => {};
  const finished = new Promise<{ code: number; message: string }>((resolve) => {
    finish = (code, message) => resolve({ code, message });
  });
  const failed = (error: unknown) =>
    error instanceof DaemonFileRemoveError
      ? finish(1, `daemon を止めましたが、${leftNote({ reason: error.reason }).trimEnd()}`)
      : error instanceof RunsNotClosedError
        ? finish(1, `daemon を止めましたが、${error.message}`)
        : finish(1, `daemon の停止に失敗しました: ${visible(String((error as Error)?.message ?? error))}`);

  const starting = startDaemon({
    repo,
    ...(opts.host !== undefined ? { host: opts.host } : {}),
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    ...(opts.maxAgents !== undefined ? { maxAgents: opts.maxAgents } : {}),
    log: (m) => io.stderr(logLine(m)),
  });
  // 止める合図は、起動の途中から daemon が自分で受ける (1 度目で実行を止めて終わり、2 度目でエージェントを強制終了する)。
  // 呼び出し側の処理を外すのは、付け終えてから。処理のない間があると、PID 1 ではシグナルが失われ、それ以外では既定の動作で落ちる
  const release = stopOnSignals(
    starting,
    (signal, result) => {
      if (result.forced) finish(1, `${signal} をもう一度受けたので、エージェントを強制終了して終わります`);
      else if (result.error) failed(result.error);
      else finish(0, `${signal} を受けて daemon を止めました`);
    },
    // エージェントが終わるまで 10 秒ほどかかることがある
    (signal) =>
      io.stdout(
        logLine(
          `${signal} を受けたので、daemon を止めています。動いている実行は中断します（もう一度 Ctrl-C か SIGTERM で強制終了）`,
        ),
      ),
  );
  io.releaseSignals?.();
  let onAbort = () => {};
  try {
    const started = await Promise.race([starting, finished]);
    if ("info" in started) {
      io.stdout(
        logLine(
          `${STARTED}: ${daemonUrl(started.info)}（pid ${started.info.pid}、リポジトリ: ${visible(started.repo)}）`,
        ),
      );
      // シグナルを呼び出し側が受けている場合 (組み込みやテスト) は、中断の合図で止める
      onAbort = () => {
        started.stop().then(() => finish(0, "daemon を止めました"), failed);
      };
      if (io.signal?.aborted) onAbort();
      else io.signal?.addEventListener("abort", onAbort, { once: true });
    }
    const { code, message } = await finished;
    io.stdout(logLine(message));
    return code;
  } catch (e) {
    const known =
      e instanceof DaemonAlreadyRunningError ||
      e instanceof DaemonLockError ||
      e instanceof DaemonFileRemoveError;
    if (!known && !isListenError(e)) throw e;
    // 待ち受けの失敗は、ポートが使われている、アドレスが使えない、など
    io.stderr(logLine(`エラー: ${known ? "" : "待ち受けを始められませんでした: "}${e.message}`));
    return 1;
  } finally {
    release();
    io.signal?.removeEventListener("abort", onAbort);
  }
}

async function startBackground(repo: string, opts: DaemonStartOptions, io: DaemonIo): Promise<number> {
  const say = (text: string) => io.stderr(text);
  const requested = checkRequestedHost(opts.host ?? DEFAULT_HOST, io, say);
  if ("code" in requested) return requested.code;
  const cleared = await clearForStart(repo, io, say);
  if (cleared) return cleared.code;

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
    ...(opts.allowRoot ? ["--allow-root"] : []),
  ];
  const [file, ...args] = command;
  if (!file) throw new Error("daemon を起動するコマンドが空です");

  await mkdir(kantokuDir(repo), { recursive: true });
  await ensureExcluded(repo, ".kantoku/");
  const logFile = daemonLogPath(repo);
  // --repo を使ったときやサブディレクトリからでも見つかるよう、絶対パスで見せる
  const shownLog = visible(logFile);
  const opened = await openLog(logFile);
  if ("error" in opened) {
    io.stderr(`エラー: ログ (${shownLog}) を開けません: ${visible(opened.error)}\n`);
    return 1;
  }
  const log = opened.handle;
  const logStart = opened.size;
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let spawnError: Error | undefined;
  let child: ReturnType<typeof spawn>;
  let exited: Promise<void>;
  let settled = false;
  let unregister: (() => void) | undefined;
  try {
    // 端末を閉じても動き続けるよう、別のセッションで動かす。出力はログのファイルに足していく
    child = spawn(file, args, { cwd: repo, detached: true, stdio: ["ignore", log.fd, log.fd] });
    // 終了と起動の失敗は、ここで (何かを待つ前に) 受けられるようにする。あとから付けると、起動の失敗が受け手のない error になり、
    // すぐに終わったプロセスの終了も取りこぼす
    const spawned = child;
    exited = new Promise<void>((resolve) => {
      spawned.once("exit", (code, signal) => {
        exit = { code, signal };
        resolve();
      });
      spawned.once("error", (e) => {
        spawnError = e;
        resolve();
      });
    });
    // 2 度目の Ctrl-C では、下の killChild が終わるのを待たない。別のセッションなので、止めなければ残る
    unregister = io.holdProcesses?.(() => {
      if (!settled && !exit && !spawnError) spawned.kill("SIGKILL");
    });
  } finally {
    await log.close();
  }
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
    io.stderr(`エラー: ${message}\n${tail ? `${shownLog} の最後:\n${tail.replace(/^/gm, "  ")}\n` : ""}`);
    return 1;
  };

  const deadline = Date.now() + timeoutMs;
  try {
    for (;;) {
      if (spawnError) {
        settled = true;
        return await fail(`daemon を起動できませんでした: ${visible(spawnError.message)}`);
      }
      if (exit) {
        settled = true;
        // 同時に起動したほかの daemon に先を越されたとき。応答したときだけ「動いている」と言う
        const other = await locate(repo, io);
        const url =
          other.kind === "unseen"
            ? other.url
            : other.kind === "alive" && other.info.pid !== pid
              ? await healthy(other.target, io)
              : undefined;
        if (url && (other.kind === "unseen" || other.kind === "alive")) {
          io.stderr(`エラー: このリポジトリの daemon はもう動いています (pid ${other.info.pid}、${url})\n`);
          return 1;
        }
        const how = exit.signal ? `シグナル ${exit.signal}` : `終了コード ${exit.code}`;
        return await fail(`daemon が起動の途中で終わりました（${how}）`);
      }
      if (io.signal?.aborted) {
        await killChild();
        settled = true;
        io.stderr("中断したので、起動しかけた daemon を止めました\n");
        return 130;
      }
      const info = await readInfo(repo);
      const left = deadline - Date.now();
      // 起動したプロセスが書いた daemon.json だけを見る (前の daemon が残したものと取り違えない)。
      // つなぐ先は --host を調べたときの候補にする (あとのコマンドが daemon.json の host から求めるものと同じ)
      const target = info && info.pid === pid ? targetOf(info, requested.connect) : undefined;
      const url = target
        ? await healthy(target, io, Math.max(100, Math.min(HEALTH_TIMEOUT_MS, left)))
        : undefined;
      if (info && url) {
        settled = true;
        // 起動し終えた。ここから中断されても (もう届いていても)、daemon は動いているので、成功として伝える
        io.completed?.();
        // 端末を閉じても、この CLI が終わっても動き続けるようにする
        child.unref();
        // 起動時の警告 (ループバック以外での待ち受け、前の daemon が残した実行の片付けなど) はログにしか出ないので見せる
        // ログにはほかのプロセスの行も入るので、起動した daemon の pid が付いた行だけを選ぶ
        const notes = (await logLinesOf(logFile, logStart, pid, "only")).filter((l) => !l.includes(STARTED));
        if (notes.length) io.stderr(`${notes.join("\n")}\n`);
        io.stdout(`${STARTED}: ${url}（pid ${info.pid}）\nログ: ${shownLog}\n`);
        if (io.signal?.aborted) {
          io.stderr(
            "中断の合図が届きましたが、起動し終えていたので、daemon は動いたままです。止めるには kantoku daemon stop を実行してください\n",
          );
        }
        return 0;
      }
      if (Date.now() >= deadline) {
        await killChild();
        settled = true;
        return await fail(
          `daemon が ${seconds(timeoutMs)}以内に応答しませんでした。起動したプロセス (pid ${pid}) は止めました`,
        );
      }
      await sleep(POLL_MS);
    }
  } finally {
    // 待っている途中で失敗したとき (daemon.json を読めない、など) も、起動したプロセスを残さない。
    // 止めるのは、この CLI が起動して、まだ終わっていない子プロセスだけ (killChild は終わったものには何もしない)
    if (!settled) await killChild();
    unregister?.();
  }
}

export function daemonStop(repo: string, io: DaemonIo): Promise<number> {
  return guarded(io, () => stop(repo, io));
}

/** 止めた daemon が動かしていて、記録が「実行中」のまま残った実行の知らせ。なければ undefined */
function openRuns(repo: string, info: DaemonInfo): string | undefined {
  try {
    // 止めるだけなので、記録を作らず、前の版のものを移行もしない
    const ids = Store.peekRunningRuns(path.join(kantokuDir(repo), "kantoku.db"))
      .filter(({ pid, startedAt, executor = {} }) => {
        if (pid !== info.pid || (executor.pidNs ?? info.pidNs) !== info.pidNs) return false;
        // 開始時刻がなければ、この daemon の起動よりあとに登録されたもの
        return executor.startTime !== undefined && info.startTime !== undefined
          ? executor.startTime === info.startTime
          : Date.parse(startedAt) >= Date.parse(info.startedAt);
      })
      .map((run) => sanitizeLine(run.id));
    if (!ids.length) return undefined;
    return (
      `警告: 次の実行の記録を閉じられず、「実行中」のまま残っています: ${ids.join(", ")}\n` +
      "  次に起動した daemon が、もう動いていないと確かめられれば片付けます。残ったときは、kantoku close <runId> で閉じてください\n"
    );
  } catch (e) {
    return `警告: 「実行中」のまま残った実行がないかを、確かめられませんでした: ${sanitizeLine(e instanceof Error ? e.message : String(e))}\n`;
  }
}

async function stop(repo: string, io: DaemonIo): Promise<number> {
  const kill = killOf(io);
  const verifyDeadline = Date.now() + (io.daemon?.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS);
  const found = await locate(repo, io);
  const held = (pid?: number) => {
    io.stderr(`エラー: ${heldNote(pid)}`);
    return 1;
  };
  const gone = (pid: number, left?: Left) => {
    if (left) {
      io.stderr(`エラー: daemon (pid ${pid}) は動いていませんが、${leftNote(left)}`);
      return 1;
    }
    io.stdout(`daemon は動いていません（pid ${pid} が残した daemon.json を片付けました）\n`);
    return 0;
  };
  switch (found.kind) {
    case "aborted":
      io.stderr("中断しました。シグナルは送っていません\n");
      return 130;
    case "none":
      io.stdout("daemon は動いていません\n");
      return 0;
    case "invalid":
      io.stderr(invalidNote(found.pid, found.left));
      io.stdout("daemon は動いていません\n");
      return found.left ? 1 : 0;
    case "remote":
      io.stderr(`エラー: ${remoteNote(found.info, found.reason)}`);
      return 1;
    case "stale":
      return gone(found.pid, found.left);
    case "held":
      return held(found.pid);
    case "unseen":
      // 応答しても、ここから見える同じ番号の pid は、その daemon ではない。シグナルは送らず、ファイルも残す
      io.stderr(`エラー: ${unseenNote(found.info, found.url)}`);
      return 1;
    case "unsure":
      io.stderr(`エラー: ${unsureNote(found)}`);
      return 1;
    default:
  }
  const { info, target, confirmed } = found;

  if (info.pid === process.pid) {
    io.stderr(`エラー: daemon.json の pid (${info.pid}) はこのプロセス自身なので、シグナルを送りません\n`);
    return 1;
  }

  if (!confirmed) {
    // daemon.json に開始時刻がないので、pid だけでは、daemon が落ちたあとにその pid を使っている別のプロセスと区別できない。
    // このマシンのアドレスで、トークン付きの /api/health がその pid を答えたときだけ、シグナルを送る。
    // 止まりかけ (HTTP を閉じたあと) や起動しかけの daemon は答えないので、終わるか答えるまで少し待つ
    const verified = await waitHealthy(target, io, verifyDeadline, {
      poll: true,
      stillThere: () => alive(io, info.pid),
    });
    if (verified === "aborted") {
      io.stderr(`中断しました。daemon (pid ${info.pid}) にはシグナルを送っていません\n`);
      return 130;
    }
    if (verified === "gone") {
      const { busy, left } = await removeInfo(repo, info);
      if (busy) return held(info.pid);
      return gone(info.pid, left);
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
  }
  // confirmed なら、pid のプロセスの開始時刻が daemon.json と同じなので、応答がなくてもその daemon のプロセスと分かる
  // (止まりかけて HTTP を閉じた daemon にも、2 度目の stop で強制終了の合図を送れる)

  /** まだ、その daemon のプロセスが動いているか */
  // 待っている間に pid が別のプロセスに使われることがある。先に見え方を確かめ、その daemon でなくなっていたら、確認のシグナルも送らない
  const running = () => signalable(sight(io, info)) && alive(io, info.pid);
  try {
    if (signalable(sight(io, info))) kill(info.pid, "SIGTERM");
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
  while (running()) {
    if (io.signal?.aborted) {
      io.stderr(`中断しました。daemon (pid ${info.pid}) はまだ止まっていないかもしれません\n`);
      return 130;
    }
    if (Date.now() >= deadline) {
      io.stderr(
        `エラー: daemon (pid ${info.pid}) が ${seconds(timeoutMs)}以内に終わりませんでした。実行を止めている途中かもしれません。\n` +
          (confirmed
            ? "  もう一度 kantoku daemon stop を実行すると、daemon は動いているエージェントを強制終了して終わります\n"
            : "  もう一度 kantoku daemon stop を実行すると、daemon がまだ応答していれば、動いているエージェントを強制終了して終わります。\n" +
              "  この daemon.json にはプロセスの開始時刻がないので、応答しなくなった daemon には stop はシグナルを送りません。\n" +
              `  その場合は ps -p ${info.pid} で daemon であることを確かめてから、kill ${info.pid} で止めてください\n`),
      );
      return 1;
    }
    await sleep(POLL_MS);
  }
  // 強制終了されたときなど、daemon が自分で消せなかった分を片付ける
  // (ほかがロックを持っているなら、もう次の daemon が起動していて、そちらが置き換える)
  const { left } = await removeInfo(repo, info);
  const open = openRuns(repo, info);
  if (left) {
    io.stderr(`エラー: daemon は止めました (pid ${info.pid}) が、${leftNote(left)}`);
    if (open) io.stderr(open);
    return 1;
  }
  io.stdout(`daemon を止めました (pid ${info.pid})\n`);
  // daemon は止まったので、終了コードは 0 のまま (残った記録を片付けるのは次の起動なので、stop && start を止めない)
  if (open) io.stderr(open);
  return 0;
}

interface Inspected {
  status: DaemonStatus;
  /** status の代わりに見せる説明 */
  text?: string;
  /** 標準エラー出力に出す注意 */
  note?: string;
  /** 状態のあとに見せる説明 (止められない理由) */
  after?: string;
  aborted?: boolean;
}

/** 残りがこれより少なければ、ファイル記述子をほとんど使い切っているとみなす (プロセスを 1 つ起動するのに 7 つほど使う) */
const FEW_DESCRIPTORS = 16;

const descriptorNote = (use: DescriptorUse) =>
  `警告: daemon がファイル記述子をほとんど使い切っています（上限 ${use.limit} のうち ${use.open}）。タスクがエラーになったり、新しい実行を受けられなかったりします\n` +
  "  実行が終わっても減らなければ、kantoku daemon stop と start で起動し直してください（起動し直すまで戻らない分があります）。上限は ulimit -n で上げられます\n";

/** ログの場所の案内。--foreground の daemon は書かないので、ファイルがあるときだけ */
async function logHint(repo: string): Promise<string> {
  const file = daemonLogPath(repo);
  const found = await lstat(file).catch(() => undefined);
  return found?.isFile() ? `  バックグラウンドで起動した daemon のログ: ${visible(file)}\n` : "";
}

async function inspect(repo: string, io: DaemonIo): Promise<Inspected> {
  const found = await locate(repo, io);
  if (found.kind === "aborted") return { status: { running: false }, aborted: true };
  if (found.kind === "invalid")
    return { status: { running: false }, note: invalidNote(found.pid, found.left) };
  if (found.kind === "remote") {
    return {
      status: { running: false, otherHost: hostPort(found.info) },
      text: remoteNote(found.info, found.reason),
    };
  }
  if (found.kind === "none") return { status: { running: false } };
  if (found.kind === "held") {
    return { status: { running: false, unverified: true, locked: true }, text: heldNote(found.pid) };
  }
  if (found.kind === "stale") {
    return { status: { running: false }, ...(found.left ? { note: leftNote(found.left) } : {}) };
  }
  const { info, target } = found;
  if (found.kind === "unsure") {
    return {
      status:
        found.why === "init-here"
          ? {
              // プロセスがあることは確かめられている。応答しないだけ
              running: true,
              responding: false,
              pid: info.pid,
              url: target.url,
              host: info.host,
              port: info.port,
              startedAt: info.startedAt,
              version: info.version,
              activeRuns: [],
              stoppable: false,
            }
          : { running: false, unverified: true, pid: info.pid, url: target.url },
      text: unsureNote(found),
    };
  }
  /** 使い切っていれば、その数。応答していても、実行を受けられなくなっていることがある */
  const few = () => {
    if (found.kind !== "alive") return undefined;
    const use = (io.daemon?.descriptors ?? descriptorUse)(info.pid);
    return use && use.limit - use.open < FEW_DESCRIPTORS ? use : undefined;
  };
  const base = {
    running: true as const,
    pid: info.pid,
    url: target.url,
    host: info.host,
    port: info.port,
    startedAt: info.startedAt,
    version: info.version,
  };
  const url = found.kind === "unseen" ? found.url : await healthy(target, io);
  if (io.signal?.aborted) return { status: { running: false }, aborted: true };
  if (!url) {
    // 開始時刻を確かめていなければ、別のプロセスの数かもしれない
    const use = found.kind === "alive" && found.confirmed ? few() : undefined;
    return {
      status: { ...base, responding: false, activeRuns: [], ...(use ? { lowDescriptors: use } : {}) },
      text:
        (found.kind === "alive" ? silentNote(info, target, found.confirmed) : "") +
        (use ? descriptorNote(use) : "") +
        (await logHint(repo)),
    };
  }
  const use = few();
  const verified = {
    ...base,
    url,
    responding: true as const,
    ...(found.kind === "unseen" ? { stoppable: false as const } : {}),
    ...(use ? { lowDescriptors: use } : {}),
  };
  const note = found.kind === "unseen" ? unseenNote(info, url) : use ? descriptorNote(use) : undefined;
  try {
    // 一覧は新しい順。実行中のものは新しい側にあるので、API の上限まで取れば足りる
    const body = (await (io.daemon?.get ?? daemonGet)(`${url}/api/runs?limit=200`, readTokenOf(info), {
      timeoutMs: HEALTH_TIMEOUT_MS,
      ...(io.signal ? { signal: io.signal } : {}),
    })) as { runs?: RunSummary[] };
    const runs = Array.isArray(body?.runs) ? body.runs : [];
    return {
      status: { ...verified, activeRuns: runs.filter((r) => r.status === "running") },
      ...(note ? { after: note } : {}),
    };
  } catch {
    if (io.signal?.aborted) return { status: { running: false }, aborted: true };
    // /api/health で daemon であることは確かめたので、動いているとは言える。分からないのは実行の一覧だけ
    return {
      status: { ...verified, activeRuns: [], runsUnavailable: true },
      ...(note ? { after: note } : {}),
    };
  }
}

/**
 * daemon の状態を調べる。動いていないと分かった daemon.json と、pid があり得ない daemon.json は片付ける。
 * pid のプロセスを daemon と確かめられないとき (pid が 1、開始時刻が違う、プロセスがない) は、/api/health の応答だけで判断する
 * (応答すれば stoppable: false、どちらとも言えなければ running: false、unverified: true)
 */
export async function getDaemonStatus(repo: string, io?: DaemonIo): Promise<DaemonStatus> {
  return (await inspect(repo, io ?? { stdout: () => {}, stderr: () => {} })).status;
}

/** 動いていて応答すれば 0、そうでなければ 1 */
export function daemonStatus(repo: string, json: boolean, io: DaemonIo): Promise<number> {
  return guarded(io, () => showStatus(repo, json, io));
}

async function showStatus(repo: string, json: boolean, io: DaemonIo): Promise<number> {
  const { status, text, note, after, aborted } = await inspect(repo, io);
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
    `daemon は動いています\n  接続先: ${status.url}\n  pid: ${status.pid}\n  開始: ${visible(status.startedAt)}\n  バージョン: ${visible(status.version)}\n\n`,
  );
  io.stdout(
    status.runsUnavailable
      ? "実行の一覧は取得できませんでした（/api/runs が応答しません）\n"
      : status.activeRuns.length
        ? `実行中の実行:\n${formatRunList(status.activeRuns)}\n`
        : "実行中の実行はありません\n",
  );
  if (after) io.stdout(`\n${after}`);
  return code;
}

import { randomBytes } from "node:crypto";
import { readFileSync, readlinkSync } from "node:fs";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { kantokuDir, processAlive } from "@kantoku/core";

/** .kantoku/daemon.json の中身。CLI はこれを読んで daemon につなぐ */
export interface DaemonInfo {
  pid: number;
  host: string;
  port: number;
  /** すべての操作を許すトークン */
  token: string;
  /** 参照だけを許すトークン。これを入れる前の版が書いた daemon.json にはない */
  readToken?: string;
  startedAt: string;
  /**
   * daemon のプロセスの開始時刻 (/proc/self/stat の starttime。起動からの時間を clock tick で数えたもの)。
   * pid の数字が同じでも、これが違えば別のプロセスと分かる。/proc がない環境 (macOS など) と、これを入れる前の版が書いた daemon.json にはない
   */
  startTime?: string;
  /**
   * daemon の pid の名前空間 (/proc/self/ns/pid のリンク先。"pid:[4026531836]" の形)。
   * これが読む側と違えば、読む側からは daemon のプロセスが見えない (同じ番号の pid は別のプロセス)。ない条件は startTime と同じ
   */
  pidNs?: string;
  /** daemon を起動したときの、マシンの起動ごとの ID (/proc/sys/kernel/random/boot_id)。コンテナごとに違う値を見せる環境もあるので、これだけでは決めない (これが違い、pid の名前空間が同じなら、daemon のプロセスはもうない)。ない条件は startTime と同じ */
  bootId?: string;
  /** daemon のネットワークの名前空間 (/proc/self/ns/net)。これが読む側と違えば、読む側の同じアドレスとポートは daemon のものではない */
  netNs?: string;
  /** daemon の時刻の名前空間 (/proc/self/ns/time)。これが読む側と違えば、開始時刻の数え方が違い、startTime は比べられない */
  timeNs?: string;
  version: string;
}

/** プロセスを見分けるための、そのプロセス自身の情報。読めなかったものは入らない */
export interface ProcessIdentity {
  startTime?: string;
  pidNs?: string;
  bootId?: string;
  netNs?: string;
  timeNs?: string;
  /**
   * /proc が、このプロセスの pid の名前空間のものか (/proc/self がこのプロセスの pid を指すか)。
   * false なら、/proc/<pid> は別の名前空間のプロセスを指すので、ほかのプロセスの確認には使えない
   */
  procTrusted: boolean;
}

function attempt<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** このプロセスの開始時刻・pid の名前空間・マシンの起動 ID。/proc がなければどれも入らない */
export function ownIdentity(): ProcessIdentity {
  const startTime = ownStartTime();
  // /proc/self は、/proc が別の名前空間のものでも、読んでいるプロセス自身を指す。その ns/pid は本当の名前空間
  const pidNs = attempt(() => readlinkSync("/proc/self/ns/pid"));
  const netNs = attempt(() => readlinkSync("/proc/self/ns/net"));
  const timeNs = attempt(() => readlinkSync("/proc/self/ns/time"));
  const bootId = attempt(() => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()) || undefined;
  return {
    ...(startTime !== undefined ? { startTime } : {}),
    ...(pidNs !== undefined ? { pidNs } : {}),
    ...(bootId !== undefined ? { bootId } : {}),
    ...(netNs !== undefined ? { netNs } : {}),
    ...(timeNs !== undefined ? { timeNs } : {}),
    procTrusted: attempt(() => readlinkSync("/proc/self")) === String(process.pid),
  };
}

/** /proc/<pid>/stat の中身から、プロセスの開始時刻 (22 番目の欄) を取り出す。読み取れなければ undefined */
export function parseStartTime(stat: string): string | undefined {
  // 2 番目の欄 (コマンド名) は括弧で囲まれ、空白や括弧を含み得るので、最後の ")" より後ろを数える。その直後が 3 番目の欄
  const close = stat.lastIndexOf(")");
  if (close < 0) return undefined;
  const value = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19];
  return value !== undefined && /^\d+$/.test(value) ? value : undefined;
}

/** このプロセスの開始時刻。/proc がない、または読めなければ undefined */
export function ownStartTime(
  read: () => string = () => readFileSync("/proc/self/stat", "utf8"),
): string | undefined {
  try {
    return parseStartTime(read());
  } catch {
    return undefined;
  }
}

export class DaemonAlreadyRunningError extends Error {
  readonly pid: number;
  constructor(pid: number) {
    super(`このリポジトリの daemon はもう動いています (pid ${pid})`);
    this.name = "DaemonAlreadyRunningError";
    this.pid = pid;
  }
}

export function daemonFilePath(repo: string): string {
  return path.join(kantokuDir(repo), "daemon.json");
}

/** トークンは base64url の文字だけ。改行などが入ったものは HTTP のヘッダーに入れられないので、壊れたファイルとして扱う */
const isToken = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v);

function isDaemonInfo(v: unknown): v is DaemonInfo {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isInteger(o.pid) &&
    typeof o.host === "string" &&
    // 0 や範囲の外のポートは、つなぐ側が別のポート (0 なら既定の 80) に読み替えてしまう
    Number.isInteger(o.port) &&
    (o.port as number) >= 1 &&
    (o.port as number) <= 65535 &&
    isToken(o.token) &&
    (o.readToken === undefined || isToken(o.readToken)) &&
    typeof o.startedAt === "string" &&
    (o.startTime === undefined || typeof o.startTime === "string") &&
    (o.pidNs === undefined || typeof o.pidNs === "string") &&
    (o.bootId === undefined || typeof o.bootId === "string") &&
    (o.netNs === undefined || typeof o.netNs === "string") &&
    (o.timeNs === undefined || typeof o.timeNs === "string") &&
    typeof o.version === "string"
  );
}

/** daemon.json を読む。なければ、または壊れていれば undefined */
export async function readDaemonFile(repo: string): Promise<DaemonInfo | undefined> {
  let text: string;
  try {
    text = await readFile(daemonFilePath(repo), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return isDaemonInfo(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** 動いている daemon の情報。daemon.json がない、壊れている、プロセスがもうなければ undefined */
export async function findRunningDaemon(
  repo: string,
  isAlive: (pid: number) => boolean = processAlive,
): Promise<DaemonInfo | undefined> {
  const info = await readDaemonFile(repo);
  return info && isAlive(info.pid) ? info : undefined;
}

/**
 * daemon.json を 0600 で作る。ほかの daemon が動いていれば DaemonAlreadyRunningError。
 * 前の daemon が落ちて残ったファイル (プロセスがもうない、または壊れている) は置き換える
 */
export async function writeDaemonFile(
  repo: string,
  info: DaemonInfo,
  isAlive: (pid: number) => boolean = processAlive,
): Promise<void> {
  const file = daemonFilePath(repo);
  await mkdir(path.dirname(file), { recursive: true });
  // 中身を書き終えた一時ファイルを link で置く。link は同名のファイルがあれば必ず失敗し、
  // 書きかけのファイルが見えることもないので、2 つの daemon が同時に起動しても置けるのは片方だけ
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    for (let i = 0; i < 3; i++) {
      try {
        await link(tmp, file);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      const existing = await readFile(file, "utf8").catch(() => undefined);
      if (existing === undefined) continue;
      const current = await readDaemonFile(repo);
      if (current && isAlive(current.pid)) throw new DaemonAlreadyRunningError(current.pid);
      // 消す直前に読み直し、別の daemon が置き直していないことを確かめる
      if ((await readFile(file, "utf8").catch(() => undefined)) === existing) {
        await unlink(file).catch(() => {});
      }
    }
    throw new Error(`${file} を作れませんでした。別の daemon が同時に起動していないか確かめてください`);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/** 自分が書いた daemon.json だけを消す */
export async function removeDaemonFile(repo: string, pid = process.pid): Promise<void> {
  const current = await readDaemonFile(repo);
  if (current?.pid === pid) await unlink(daemonFilePath(repo)).catch(() => {});
}

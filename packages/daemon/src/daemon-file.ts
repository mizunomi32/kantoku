import { randomBytes } from "node:crypto";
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
  version: string;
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

function isDaemonInfo(v: unknown): v is DaemonInfo {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    Number.isInteger(o.pid) &&
    typeof o.host === "string" &&
    Number.isInteger(o.port) &&
    typeof o.token === "string" &&
    (o.readToken === undefined || typeof o.readToken === "string") &&
    typeof o.startedAt === "string" &&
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

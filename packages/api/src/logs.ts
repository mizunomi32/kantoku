import { watch } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import {
  attemptLogPath,
  kantokuDir,
  type LogKind,
  type LogState,
  type LogStatus,
  type RunRecord,
} from "@kantoku/core";

/** 1 回に返すログの上限 */
export const MAX_LOG_CHUNK = 1024 * 1024;
/** 追従のときに、ファイルを読み直す間隔 */
export const DEFAULT_LOG_POLL_MS = 500;
/** 追従のときの、読み直しの最短の間隔。書き込みが多くても、読む回数がそれに比例して増えないようにする */
export const MIN_LOG_READ_GAP_MS = 100;

/** 実行 ID とタスク ID に使える形。パスに埋め込むので、.. や / を含むものは受け付けない */
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeId(id: string): boolean {
  return ID.test(id) && !id.includes("..");
}

export function parseLogKind(raw: string | undefined): LogKind | undefined {
  if (raw === undefined) return "agent";
  return raw === "agent" || raw === "verify" ? raw : undefined;
}

/** 0 以上の整数。範囲外や形式違いは undefined */
export function parseNonNegativeInt(raw: string | undefined, fallback: number): number | undefined {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d{1,15}$/.test(raw)) return undefined;
  return Number(raw);
}

/** ログのパスを組み立て、.kantoku/runs の外を指していないことを確かめる */
export function logPath(repo: string, runId: string, taskId: string, attempt: number, kind: LogKind): string {
  const file = attemptLogPath(repo, runId, taskId, attempt, kind);
  const root = path.join(kantokuDir(repo), "runs");
  const rel = path.relative(root, file);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`ログのパスが不正です: ${file}`);
  return file;
}

/**
 * 末尾で途切れた UTF-8 の文字を除いた長さ。
 * 文字の途中で切らないようにし、次に読む位置 (offset) が常に文字の境目になるようにする
 */
export function utf8Boundary(buf: Buffer): number {
  const end = buf.length;
  // 末尾から最大 3 バイト戻って、続きのある先頭バイトを探す
  for (let i = end - 1; i >= Math.max(0, end - 4); i--) {
    const b = buf[i] as number;
    if ((b & 0xc0) === 0x80) continue; // 継続バイト
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
    return i + need <= end ? end : i;
  }
  return end;
}

export interface LogChunk {
  text: string;
  /** 次に読む位置 (バイト) */
  next: number;
  /** ファイルの大きさ (バイト) */
  size: number;
}

/**
 * offset バイト目から最大 limit バイトを読む。ファイルがなければ undefined
 * (置き場を作れず、途中のパスがディレクトリでないときの ENOTDIR も、ファイルがないことに含める)。
 * 読む権限がない (EACCES / EPERM) ときは、ファイルがあるかどうかを確かめられないので、ないことにはせずに投げる。
 * 呼び出し側は内部のエラーとして返す (メッセージにパスは入れない)。
 * 末尾の文字が途中で切れているときは、続きが来るまで次の読み出しに回す。
 * ただし final (もう書き足されない) なら、ファイルの最後まで返す (切れた文字は U+FFFD になる)
 */
export async function readLogChunk(
  file: string,
  offset: number,
  limit = MAX_LOG_CHUNK,
  final = false,
): Promise<LogChunk | undefined> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, "r");
  } catch (e) {
    const { code } = e as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw e;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.min(offset, size);
    const length = Math.min(limit, size - start);
    if (length <= 0) return { text: "", next: start, size };
    const buf = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buf, 0, length, start);
    const atEnd = start + bytesRead >= size;
    const usable = final && atEnd ? bytesRead : utf8Boundary(buf.subarray(0, bytesRead));
    return { text: buf.subarray(0, usable).toString("utf8"), next: start + usable, size };
  } finally {
    await handle.close();
  }
}

/** 試行が終わったか。実行が running でなくなった場合も終わったとみなす */
export function attemptFinished(run: RunRecord | undefined, taskId: string, attempt: number): boolean {
  if (run?.status !== "running") return true;
  const a = run.tasks.find((t) => t.id === taskId)?.attempts.find((x) => x.attempt === attempt);
  return a?.endedAt !== undefined;
}

/**
 * API が返すログの状態。記録にある状態 (complete / incomplete / cut) に、記録がないことを表す unknown を加えたもの。
 * unknown は「分からない」で、完全とは言えない。そのログの書き出しを終えるか、欠けたと分かるまでの間の状態で、
 * 動いている途中の試行でも、エージェントが終わっていれば agent のログには状態が付き、欠けたと分かればその時点で付く。
 * 記録の前に親が落ちた試行と、前の版で動かした試行は unknown のまま (落ちる前に記録した状態は残る)
 */
export type ApiLogState = LogState | "unknown";

export interface ApiLogStatus {
  state: ApiLogState;
  /** complete でも unknown でもないときの理由 */
  reason?: string;
}

/** 試行の記録にあるログの状態。記録がなければ unknown */
export function attemptLogStatus(
  run: RunRecord | undefined,
  taskId: string,
  attempt: number,
  kind: LogKind,
): ApiLogStatus {
  const a = run?.tasks.find((t) => t.id === taskId)?.attempts.find((x) => x.attempt === attempt);
  const status: LogStatus | undefined = kind === "agent" ? a?.agentLog : a?.verifyLog;
  return status ?? { state: "unknown" };
}

/**
 * ファイルの変化か、一定の間隔の早い方で resolve する。
 * fs.watch はディレクトリを見る (ファイルがまだないこともあるため)。届かない環境もあるので、間隔での読み直しも併用する
 */
export function waitForChange(file: string, ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    let watcher: ReturnType<typeof watch> | undefined;
    const done = () => {
      clearTimeout(timer);
      watcher?.close();
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    try {
      watcher = watch(path.dirname(file), (_event, name) => {
        if (!name || name === path.basename(file)) done();
      });
      watcher.on("error", () => {});
    } catch {
      // ディレクトリがまだない、または監視できない。間隔での読み直しに任せる
    }
  });
}

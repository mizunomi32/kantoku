import { access } from "node:fs/promises";
import path from "node:path";
import type { RunRecord, RunSummary } from "@kantoku/core";
import { DEFAULT_REQUEST_TIMEOUT_MS, findDaemon, withTimeout } from "./client.ts";
import type { Io } from "./io.ts";
import { isObject, isRunRecord, isRunSummary } from "./watch.ts";

/** GET /api/runs の limit の上限 (api の MAX_RUN_LIMIT)。超える件数は DB から読む */
const MAX_API_RUNS = 200;

type Get = (path: string) => Promise<unknown>;

/**
 * daemon の API で記録を読む。daemon がない、応答しない、応答の形が違うときは undefined を返し、
 * 呼び出し側が DB を読む。どちらも同じ記録なので、どちらから読んだかは伝えない
 */
async function throughDaemon<T>(
  repo: string,
  io: Io,
  read: (get: Get) => Promise<T | undefined>,
): Promise<T | undefined> {
  // daemon を使っていないリポジトリで、daemon のパッケージを読み込まない
  const exists = await access(path.join(repo, ".kantoku", "daemon.json")).then(
    () => true,
    () => false,
  );
  if (!exists) return undefined;
  const { client } = await findDaemon(repo, io);
  if (!client) return undefined;
  try {
    return await read(async (url) => {
      const signal = withTimeout(io.timing?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, io.signal);
      const res = await client.get(url, { signal });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return undefined;
      }
      return await res.json();
    });
  } catch {
    return undefined;
  }
}

/** 実行の一覧 (新しい順) */
export async function fetchRuns(repo: string, limit: number, io: Io): Promise<RunSummary[] | undefined> {
  if (limit > MAX_API_RUNS) return undefined;
  return throughDaemon(repo, io, (get) => readRuns(get, limit));
}

async function readRuns(get: Get, limit: number): Promise<RunSummary[] | undefined> {
  const body = await get(`/api/runs?limit=${limit}`);
  const runs = isObject(body) ? body.runs : undefined;
  return Array.isArray(runs) && runs.every(isRunSummary) ? runs : undefined;
}

/** 実行の記録。runId を省略すると最新のもの */
export async function fetchRun(
  repo: string,
  runId: string | undefined,
  io: Io,
): Promise<RunRecord | undefined> {
  return throughDaemon(repo, io, async (get) => {
    const id = runId ?? (await readRuns(get, 1))?.[0]?.id;
    if (id === undefined) return undefined;
    const body = await get(`/api/runs/${encodeURIComponent(id)}`);
    const run = isObject(body) ? body.run : undefined;
    return isRunRecord(run) && run.id === id ? run : undefined;
  });
}

import type { AppType } from "@kantoku/api";
import { queryOptions } from "@tanstack/react-query";
import { type ClientResponse, hc } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";
import { isDiff, isObject, isRun, isRunSummary } from "./records.ts";
import { invalidResponse, readJson, timedFetch } from "./request.ts";

/**
 * 型付きの API クライアント。@kantoku/api から import するのは型だけにする (値を import すると Node のコードが入り、
 * ビルドが失敗する)。応答は call で読む。
 * hc は param の値をエンコードせずに URL に入れる。画面の URL などから来た値は、encodeURIComponent してから渡す
 */
export const { api } = hc<AppType>(window.location.origin, { fetch: timedFetch });

/** 応答の型のうち、成功したときの本文 */
type SuccessBody<R> =
  R extends ClientResponse<infer Body, infer Status, "json">
    ? [Extract<Status, SuccessStatusCode>] extends [never]
      ? never
      : Body
    : never;

/**
 * 要求の結果を読む。成功なら型の付いた本文を返し、失敗なら ApiFailure か ConnectionFailure を投げる。
 * 型は daemon の版が同じときの約束でしかないので、画面で使う項目が本当にあるかを isValid で確かめる
 */
export async function call<R extends ClientResponse<unknown>>(
  request: Promise<R>,
  isValid: (body: Record<string, unknown>) => boolean,
): Promise<SuccessBody<R>> {
  const res = (await request) as unknown as Response;
  const body = await readJson(res);
  if (!isObject(body) || !isValid(body)) throw invalidResponse(res.status);
  return body as SuccessBody<R>;
}

/** daemon の情報と、このトークンで許される範囲 (scope) */
export const healthQuery = queryOptions({
  queryKey: ["health"],
  queryFn: ({ signal }) =>
    call(
      api.health.$get({}, { init: { signal } }),
      (h) =>
        typeof h.repo === "string" &&
        typeof h.version === "string" &&
        typeof h.pid === "number" &&
        (h.scope === "full" || h.scope === "read"),
    ),
});

/** 一覧に出す実行の数。API が 1 回に返す上限 */
export const RUN_LIMIT = 200;

/** 実行の一覧。新しいものから RUN_LIMIT 件 */
export const runsQuery = queryOptions({
  queryKey: ["runs"],
  queryFn: ({ signal }) =>
    call(
      api.runs.$get({ query: { limit: String(RUN_LIMIT) } }, { init: { signal } }),
      (b) => Array.isArray(b.runs) && b.runs.every(isRunSummary),
    ),
});

/** 実行の記録から書き出したタスクファイル。登録したあとは変わらない */
export const runConfigQuery = (runId: string) =>
  queryOptions({
    queryKey: ["runs", runId, "config"],
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) =>
      call(
        api.runs[":runId"].config.$get({ param: { runId: encodeURIComponent(runId) } }, { init: { signal } }),
        (b) => typeof b.config === "string",
      ),
  });

/** 1 つの実行の記録 */
export const runQuery = (runId: string) =>
  queryOptions({
    queryKey: ["runs", runId],
    queryFn: ({ signal }) =>
      call(
        api.runs[":runId"].$get({ param: { runId: encodeURIComponent(runId) } }, { init: { signal } }),
        (b) => isRun(b.run),
      ),
  });

/** タスクの変更。同じコミットなら変わらないので、読み直さない (commit が変われば、別のものとして読む) */
export const diffQuery = (runId: string, taskId: string, commit: string) =>
  queryOptions({
    queryKey: ["diff", runId, taskId, commit],
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: ({ signal }) =>
      call(
        api.runs[":runId"].tasks[":taskId"].diff.$get(
          { param: { runId: encodeURIComponent(runId), taskId: encodeURIComponent(taskId) } },
          { init: { signal } },
        ),
        (b) => isDiff(b.diff),
      ),
  });

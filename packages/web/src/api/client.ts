import type { AppType } from "@kantoku/api";
import { queryOptions } from "@tanstack/react-query";
import { type ClientResponse, hc } from "hono/client";
import type { SuccessStatusCode } from "hono/utils/http-status";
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

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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

/** 1 つの実行の記録 */
export const runQuery = (runId: string) =>
  queryOptions({
    queryKey: ["runs", runId],
    queryFn: ({ signal }) =>
      call(
        api.runs[":runId"].$get({ param: { runId: encodeURIComponent(runId) } }, { init: { signal } }),
        ({ run: r }) =>
          isObject(r) &&
          typeof r.id === "string" &&
          typeof r.status === "string" &&
          Array.isArray(r.tasks) &&
          r.tasks.every((t) => isObject(t) && typeof t.id === "string" && Array.isArray(t.attempts)),
      ),
  });

import { createHash, timingSafeEqual } from "node:crypto";
import type { RunRecord, RunSummary } from "@kantoku/core";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { HTTPException } from "hono/http-exception";
import { apiError } from "./errors.ts";

/** 実行の記録のうち、API が読むもの。daemon は core の Store をそのまま渡す */
export interface RunReader {
  listRuns(limit?: number): RunSummary[];
  getRun(runId: string): RunRecord | undefined;
}

/** daemon が API に渡すもの。api は daemon の実装には依存しない */
export interface ApiDeps {
  /** Bearer トークン。daemon の起動ごとに作る */
  token: string;
  store: RunReader;
  /** /api/health で返す daemon の情報 */
  info: { version: string; repo: string; pid: number };
  /** 想定外のエラーを記録する。省略すると console.error */
  logError?: (error: unknown) => void;
}

export const DEFAULT_RUN_LIMIT = 20;
export const MAX_RUN_LIMIT = 200;

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** 長さの違いも漏らさないよう、ハッシュをとってから一定時間で比べる */
export function tokenMatches(expected: string, actual: string): boolean {
  return timingSafeEqual(sha256(expected), sha256(actual));
}

function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_RUN_LIMIT;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= MAX_RUN_LIMIT ? n : undefined;
}

/** API の Hono アプリを作る。サーバーの起動は daemon が行う */
export function createApp(deps: ApiDeps) {
  if (!deps.token) throw new Error("API のトークンが空です");
  const logError = deps.logError ?? ((e: unknown) => console.error(e));
  // 認証を通った要求。これより後で投げられた HTTPException の応答は、そのまま返さない
  const authenticated = new WeakSet<Request>();

  const app = new Hono()
    .basePath("/api")
    // /api/health も含め、すべて認証する。同じマシンの別のユーザーやブラウザからの要求を防ぐため
    .use(
      "*",
      bearerAuth({
        verifyToken: (token) => tokenMatches(deps.token, token),
        noAuthenticationHeader: {
          message: apiError("unauthorized", "Authorization: Bearer <token> を付けてください"),
        },
        invalidAuthenticationHeader: {
          message: apiError("invalid_request", "Authorization ヘッダーの形式が正しくありません"),
        },
        invalidToken: { message: apiError("unauthorized", "トークンが正しくありません") },
      }),
    )
    .use("*", async (c, next) => {
      authenticated.add(c.req.raw);
      await next();
    })
    .get("/health", (c) => c.json({ ok: true as const, ...deps.info }))
    .get("/runs", (c) => {
      const limit = parseLimit(c.req.query("limit"));
      if (limit === undefined) {
        return c.json(
          apiError("invalid_request", `limit は 1 から ${MAX_RUN_LIMIT} までの整数にしてください`),
          400,
        );
      }
      return c.json({ runs: deps.store.listRuns(limit) }, 200);
    })
    .get("/runs/:runId", (c) => {
      const runId = c.req.param("runId");
      const run = deps.store.getRun(runId);
      if (!run) return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
      return c.json({ run }, 200);
    })
    // 親のアプリにマウントされると notFound は引き継がれないので、ルートとして 404 を返す
    .all("*", (c) => c.json(apiError("not_found", `${c.req.method} ${c.req.path} はありません`), 404));

  app.notFound((c) => c.json(apiError("not_found", `${c.req.method} ${c.req.path} はありません`), 404));
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      // 認証より前 (bearerAuth) が作った応答は、そのまま返す。認証のあとで、記録の読み取りや
      // JSON にする途中などで投げられた応答付きの例外は、エラーの形をそろえるため想定外のエラーにする
      if (err.res && !authenticated.has(c.req.raw)) return err.getResponse();
      if (!err.res) return c.json(apiError("http_error", err.message), err.status);
    }
    try {
      logError(err);
    } catch {
      // 記録に失敗しても、利用者には 500 の応答を返す
    }
    return c.json(apiError("internal_error", "サーバーの内部でエラーが起きました"), 500);
  });

  return app;
}

/** CLI や Web UI が hono/client の hc で型付きで呼ぶための型 */
export type AppType = ReturnType<typeof createApp>;

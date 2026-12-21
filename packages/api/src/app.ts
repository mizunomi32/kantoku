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

  // authenticated: 認証を通った要求の印。これより後で投げられた HTTPException は、そのまま返さない
  const app = new Hono<{ Variables: { authenticated: true } }>()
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
      c.set("authenticated", true);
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
    // 認証より前 (bearerAuth) の例外は、その応答を返す。認証のあとで、記録の読み取りや JSON にする
    // 途中などで投げられた例外は、応答の有無にかかわらず想定外のエラーにする (内部の情報を返さず、記録も残す)
    if (err instanceof HTTPException && !c.get("authenticated")) {
      return err.res ? err.getResponse() : c.json(apiError("http_error", err.message), err.status);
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

import { createHash, timingSafeEqual } from "node:crypto";
import type { RunRecord, RunSummary } from "@kantoku/core";
import { Hono } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { apiError } from "./errors.ts";
import {
  attemptFinished,
  DEFAULT_LOG_POLL_MS,
  isSafeId,
  logPath,
  MAX_LOG_CHUNK,
  parseLogKind,
  parseNonNegativeInt,
  readLogChunk,
  waitForChange,
} from "./logs.ts";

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
  /** ログの追従で、ファイルを読み直す間隔 (ミリ秒) */
  logPollMs?: number;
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
    // 試行の生ログ。follow=1 なら SSE で追記分を流し、試行が終わったら event: end を送って閉じる
    .get("/runs/:runId/tasks/:taskId/attempts/:attempt/log", async (c) => {
      const { runId, taskId } = c.req.param();
      const attempt = parseNonNegativeInt(c.req.param("attempt"), 0);
      const kind = parseLogKind(c.req.query("kind"));
      const offset = parseNonNegativeInt(c.req.query("offset"), 0);
      if (!isSafeId(runId) || !isSafeId(taskId)) {
        return c.json(apiError("invalid_request", "実行 ID かタスク ID の形式が正しくありません"), 400);
      }
      if (attempt === undefined || attempt < 1) {
        return c.json(apiError("invalid_request", "試行の番号は 1 以上の整数にしてください"), 400);
      }
      if (kind === undefined) {
        return c.json(apiError("invalid_request", "kind は agent か verify にしてください"), 400);
      }
      if (offset === undefined) {
        return c.json(apiError("invalid_request", "offset は 0 以上の整数にしてください"), 400);
      }
      const run = deps.store.getRun(runId);
      if (!run) return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
      const task = run.tasks.find((t) => t.id === taskId);
      if (!task) return c.json(apiError("task_not_found", `タスク ${taskId} は見つかりません`), 404);
      if (!task.attempts.some((a) => a.attempt === attempt)) {
        return c.json(apiError("attempt_not_found", `試行 ${attempt} は見つかりません`), 404);
      }
      const file = logPath(deps.info.repo, runId, taskId, attempt, kind);

      if (c.req.query("follow") !== "1") {
        const chunk = await readLogChunk(file, offset);
        if (!chunk) return c.json(apiError("log_not_found", "ログはまだありません"), 404);
        c.header("X-Log-Offset", String(chunk.next));
        c.header("X-Log-Size", String(chunk.size));
        return c.text(chunk.text, 200);
      }

      // 再接続のときは Last-Event-ID (送った位置) から続ける
      const resume = parseNonNegativeInt(c.req.header("Last-Event-ID"), offset) ?? offset;
      const pollMs = deps.logPollMs ?? DEFAULT_LOG_POLL_MS;
      return streamSSE(c, async (stream) => {
        const ac = new AbortController();
        stream.onAbort(() => ac.abort());
        let position = resume;
        while (!ac.signal.aborted) {
          // 終わったかどうかは読む前に確かめる。終わっていれば、この読み出しで最後まで送れる
          const finished = attemptFinished(deps.store.getRun(runId), taskId, attempt);
          for (;;) {
            const chunk = await readLogChunk(file, position, MAX_LOG_CHUNK);
            if (!chunk || chunk.next === position) break;
            position = chunk.next;
            await stream.writeSSE({
              event: "log",
              id: String(position),
              data: JSON.stringify({ text: chunk.text, offset: position }),
            });
          }
          if (finished) {
            await stream.writeSSE({ event: "end", data: JSON.stringify({ offset: position }) });
            return;
          }
          await waitForChange(file, pollMs, ac.signal);
        }
      });
    });

  app.notFound((c) => c.json(apiError("not_found", `${c.req.method} ${c.req.path} はありません`), 404));
  app.onError((err, c) => {
    // bearerAuth などが作った応答は、そのまま返す
    if (err instanceof HTTPException) {
      if (err.res) return err.getResponse();
      return c.json(apiError("http_error", err.message), err.status);
    }
    logError(err);
    return c.json(apiError("internal_error", "サーバーの内部でエラーが起きました"), 500);
  });

  return app;
}

/** CLI や Web UI が hono/client の hc で型付きで呼ぶための型 */
export type AppType = ReturnType<typeof createApp>;

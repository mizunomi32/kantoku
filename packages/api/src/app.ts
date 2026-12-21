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
  MIN_LOG_READ_GAP_MS,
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
  /** ログの追従で、ファイルを読み直す間隔 (ミリ秒)。読み直しの最短の間隔 (100ms) より短くすると、そちらもこの値になる (テスト用) */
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
        const final = attemptFinished(run, taskId, attempt);
        const chunk = await readLogChunk(file, offset, MAX_LOG_CHUNK, final);
        if (!chunk) return c.json(apiError("log_not_found", "ログはまだありません"), 404);
        c.header("X-Log-Offset", String(chunk.next));
        c.header("X-Log-Size", String(chunk.size));
        return c.text(chunk.text, 200);
      }

      // 再接続のときは Last-Event-ID (送った位置) から続ける
      const resume = parseNonNegativeInt(c.req.header("Last-Event-ID"), offset) ?? offset;
      const pollMs = deps.logPollMs ?? DEFAULT_LOG_POLL_MS;
      const gapMs = Math.min(MIN_LOG_READ_GAP_MS, pollMs);
      return streamSSE(c, async (stream) => {
        const ac = new AbortController();
        stream.onAbort(() => ac.abort());
        let position = resume;
        try {
          while (!ac.signal.aborted) {
            const started = Date.now();
            // 終わったかどうかは読む前に確かめる。終わっていれば、この読み出しで最後まで送れる
            const finished = attemptFinished(deps.store.getRun(runId), taskId, attempt);
            // この周期で読むのは、最初に読んだときのファイルの末尾まで。そのあとの追記は次の周期で読む
            let cycleEnd: number | undefined;
            while (!ac.signal.aborted) {
              const limit =
                cycleEnd === undefined ? MAX_LOG_CHUNK : Math.min(MAX_LOG_CHUNK, cycleEnd - position);
              if (limit <= 0) break;
              const chunk = await readLogChunk(file, position, limit, finished);
              // 進まなければ読み終わり (末尾より先を指定されたときも、位置を戻さない)
              if (!chunk || chunk.next <= position) break;
              cycleEnd ??= chunk.size;
              position = chunk.next;
              await stream.writeSSE({
                event: "log",
                id: String(position),
                data: JSON.stringify({ text: chunk.text, offset: position }),
              });
            }
            if (ac.signal.aborted) return;
            if (finished) {
              await stream.writeSSE({ event: "end", data: JSON.stringify({ offset: position }) });
              return;
            }
            await waitForChange(file, pollMs, ac.signal);
            const rest = gapMs - (Date.now() - started);
            if (rest > 0 && !ac.signal.aborted) await stream.sleep(rest);
          }
        } catch (e) {
          // 読み出しや記録の読み込みに失敗した。クライアントが繋ぎ直し続けないよう、終わりを伝えて閉じる
          try {
            logError(e);
          } catch {
            // 記録に失敗しても、終わりは伝える
          }
          await stream.writeSSE({
            event: "error",
            data: JSON.stringify(apiError("internal_error", "ログを読めませんでした")),
          });
        }
      });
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

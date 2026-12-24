import { createHash, timingSafeEqual } from "node:crypto";
import path from "node:path";
import {
  type CommitDiff,
  ConfigError,
  commitDiff,
  formatConfig,
  MissingCommitError,
  OddTreeError,
  OversizedCommitError,
  parseConfig,
  type RunConfig,
  type RunRecord,
  type RunSummary,
} from "@kantoku/core";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { bearerAuth } from "hono/bearer-auth";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import type { z } from "zod";
import { apiError } from "./errors.ts";
import {
  attemptFinished,
  attemptLogStatus,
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
import {
  DEFAULT_KEEP_ALIVE_MS,
  type EventFeed,
  eventId,
  type FeedEvent,
  isIdempotencyKey,
  MAX_PENDING_EVENTS,
  MAX_SUBMIT_BYTES,
  parseBody,
  parseLastEventId,
  RerunBody,
  type RunControl,
  rerunDigest,
  SubmitBody,
  submissionDigest,
  submitRejection,
} from "./runs.ts";
import { type StreamLimits, StreamSlots, watchConnection } from "./streams.ts";
import { webFiles } from "./web.ts";

/** 実行の記録のうち、API が読むもの。daemon は core の Store をそのまま渡す */
export interface RunReader {
  listRuns(limit?: number): RunSummary[];
  /** details なら、再実行できるかと、タスクごとのプロンプトと検証コマンドも入れる */
  getRun(runId: string, opts?: { details?: boolean }): RunRecord | undefined;
  /** 記録に残した設定。残していなければ undefined、この版で使えなければ ConfigError を投げる */
  storedConfig(runId: string, repo: string): RunConfig | undefined;
}

/** daemon が API に渡すもの。api は daemon の実装には依存しない */
export interface ApiDeps {
  /** Bearer トークン。すべての操作を許す。daemon の起動ごとに作る */
  token: string;
  /**
   * 参照だけを許す Bearer トークン。GET (と HEAD) のルートだけを通し、ほかは 403 にする (設定を返すルートは、GET でも 403)。
   * 省略するか空文字なら、参照用のトークンは使えない。token と同じ値にはできない
   */
  readToken?: string;
  store: RunReader;
  /** 実行の投入と取り消し */
  runs: RunControl;
  /** 実行のイベントの配信元 */
  events: EventFeed;
  /** /api/health で返す daemon の情報 */
  info: { version: string; repo: string; pid: number };
  /** 想定外のエラーを記録する。省略すると console.error */
  logError?: (error: unknown) => void;
  /** ログの追従で、ファイルを読み直す間隔 (ミリ秒)。読み直しの最短の間隔 (100ms) より短くすると、そちらもこの値になる (テスト用) */
  logPollMs?: number;
  /** SSE (イベントとログの追従) で、接続を保つコメント行を送る間隔 (ミリ秒)。既定は 15 秒 */
  keepAliveMs?: number;
  /** SSE の接続の上限 (全体とトークンの種類ごとの数、受け取らない相手を待つ時間)。数を超えた要求は 429 too_many_streams にする */
  streamLimits?: StreamLimits;
  /** 2 つのコミットの差分を取る。省略すると core の commitDiff (テスト用) */
  diff?: (repo: string, base: string, commit: string, opts: { signal: AbortSignal }) => Promise<CommitDiff>;
  /**
   * すべてを許すトークンの要求と SSE の応答を始めるときに呼ぶ。env は、サーバーが fetch に渡したもの。
   * 接続の数を制限するサーバーが、これらの接続を切らないようにするためのもの
   */
  onImportantRequest?: (env: unknown) => void;
  /**
   * ビルドした画面 (index.html と assets/) の置き場。/api の外で、認証なしで返す。始めに 1 度だけ読む。
   * 省略するか、index.html がなければ、/api の外は 404 にする
   */
  webDir?: string;
}

/**
 * 同時に作る差分の数。1 つで git と数 MB を使うので、少なくする。
 * 参照用のトークンだけでは埋まらないので、すべてを許すトークンの分は残る
 */
const DIFF_SLOTS = { total: 3, read: 2, full: 3 };

/** 書き出したタスクファイルの先頭に付ける、元のファイルとの違い */
const configNote = (
  runId: string,
) => `実行 ${runId} の記録から書き出したタスクファイル。元のファイルとは、次のところが違います。
- 入っているのは、この実行で動かしたタスクだけです（一部だけの再実行なら、ほかのタスクはありません）
- コメントと、項目の並びは残っていません。省いた項目には、動かしたときの値が入っています
- repo は絶対パスです。concurrency は、-j などで替えていれば、替えたあとの値です
- base は、書いてあった名前のままです。動かすと、その名前のいまのコミットから始まります`;

/** トークンで許される範囲。read は参照だけ、full はすべて */
export type TokenScope = "read" | "full";

type AppEnv = { Variables: { authenticated: true; scope: TokenScope } };

/**
 * 参照用のトークンでも呼べるメソッド。ここにないメソッドは、ルートがあってもなくても 403 にする。
 * そのため、GET のルートでは状態を変えない (変える操作は POST などにする)
 */
const READ_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);

/**
 * POST の本文を読んで検証する。hono の validator は JSON として読めない本文で HTTPException を
 * 投げるので使わず、ここで 400 にする。型は validator と同じ形で付け、hc から型付きで呼べるようにする。
 * empty は、本文がないときに使う値
 */
const jsonBody =
  <T>(
    schema: z.ZodType<T>,
    empty?: T,
  ): MiddlewareHandler<AppEnv, string, { in: { json: T }; out: { json: T } }> =>
  async (c, next) => {
    let raw: unknown;
    try {
      const text = await c.req.text();
      raw = text === "" && empty !== undefined ? empty : JSON.parse(text);
    } catch {
      return c.json(apiError("invalid_request", "本文を JSON として読めません"), 400);
    }
    const parsed = parseBody(schema, raw);
    if ("error" in parsed) return c.json(apiError("invalid_request", parsed.error), 400);
    c.req.addValidatedData("json", parsed.data as object);
    return next();
  };

const submitLimit = bodyLimit({
  maxSize: MAX_SUBMIT_BYTES,
  onError: (c) =>
    c.json(apiError("payload_too_large", `本文は ${MAX_SUBMIT_BYTES} バイト以内にしてください`), 413),
});

/**
 * Idempotency-Key を確かめる。
 * 空のヘッダーも「付いていない」とは扱わない (付けたつもりの相手に、二重の登録をさせないため)
 */
const idempotencyKey: MiddlewareHandler<AppEnv> = async (c, next) => {
  const key = c.req.header("Idempotency-Key");
  if (key !== undefined && !isIdempotencyKey(key)) {
    return c.json(
      apiError("invalid_request", "Idempotency-Key は、英数字と - _ の 16〜128 文字にしてください"),
      400,
    );
  }
  return next();
};

/** 登録した結果の応答。投入と再実行で同じ */
async function registered(
  c: Context<AppEnv>,
  register: () => Promise<{ runId: string; replayed?: boolean }>,
) {
  try {
    const { runId, replayed } = await register();
    if (replayed) c.header("Idempotency-Replayed", "true");
    return c.json({ runId }, 202);
  } catch (e) {
    const rejection = submitRejection(e);
    if (!rejection) throw e;
    return c.json(apiError(rejection.code, rejection.message), rejection.status);
  }
}

/** SSE を返すルートを GET 以外で呼ばれたときの説明 */
const SSE_GET_ONLY = "イベントの流れは GET で受け取ってください";

export const DEFAULT_RUN_LIMIT = 20;
export const MAX_RUN_LIMIT = 200;

const sha256 = (s: string) => createHash("sha256").update(s).digest();

/** 長さの違いも漏らさないよう、ハッシュをとってから一定時間で比べる */
export function tokenMatches(expected: string, actual: string): boolean {
  return timingSafeEqual(sha256(expected), sha256(actual));
}

/**
 * 示されたトークンで許される範囲を返す関数を作る。どちらのトークンとも合わなければ undefined。
 * どちらに近かったかを時間から漏らさないよう、片方が合っても、参照用のトークンがなくても、必ず両方と比べる。
 * 参照用のトークンがない (空文字を含む) ときは、比べた結果を使わないので、空のトークンを示されても合わない
 */
export function tokenScopeResolver(
  token: string,
  readToken?: string,
): (presented: string) => TokenScope | undefined {
  if (!token) throw new Error("API のトークンが空です");
  if (readToken === token) throw new Error("参照用のトークンを、すべてを許すトークンと同じ値にはできません");
  const hasRead = readToken !== undefined && readToken !== "";
  const fullHash = sha256(token);
  const readHash = sha256(hasRead ? readToken : "");
  return (presented) => {
    const hash = sha256(presented);
    const full = timingSafeEqual(fullHash, hash);
    const read = timingSafeEqual(readHash, hash);
    if (full) return "full";
    return read && hasRead ? "read" : undefined;
  };
}

function parseLimit(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_RUN_LIMIT;
  if (!/^\d+$/.test(raw)) return undefined;
  const n = Number(raw);
  return n >= 1 && n <= MAX_RUN_LIMIT ? n : undefined;
}

/** API の Hono アプリを作る。サーバーの起動は daemon が行う */
export function createApp(deps: ApiDeps) {
  const scopeOf = tokenScopeResolver(deps.token, deps.readToken);
  const logError = deps.logError ?? ((e: unknown) => console.error(e));
  const keepAliveMs = deps.keepAliveMs ?? DEFAULT_KEEP_ALIVE_MS;
  const slots = new StreamSlots(deps.streamLimits);
  const diffSlots = new StreamSlots(DIFF_SLOTS);
  const diff = deps.diff ?? commitDiff;
  let web: ReturnType<typeof webFiles>;
  try {
    if (deps.webDir !== undefined) web = webFiles(deps.webDir);
  } catch (e) {
    // 画面がなくても API は使えるので、起動は止めない
    logError(new Error("画面のファイルを読めないので、API だけを配信します", { cause: e }));
  }

  /**
   * SSE を始める。SSE のルートは、上限から漏れないよう、必ずこれを使う。
   * 数えた分を返すのは、応答を渡し終えたか、接続が切れたとき。run が終わっても、相手が受け取らなければ
   * 送りきれない分とソケットが残るので、まだ返さない。run が読み出しなどで止まっていても、接続が切れれば返す。
   * 接続を見られないとき (app.request など) だけは、run が終わったときに返す
   */
  const sse = (c: Context<AppEnv>, run: (stream: SSEStreamingApi) => Promise<void>) => {
    const release = slots.acquire(c.get("scope"));
    if (!release) {
      return c.json(
        apiError(
          "too_many_streams",
          "同時に開ける SSE の接続の上限に達しています。ほかの接続が閉じてから、やり直してください",
        ),
        429,
      );
    }
    if (c.get("scope") !== "full") deps.onImportantRequest?.(c.env);
    return streamSSE(c, async (stream) => {
      stream.onAbort(release);
      const running = run(stream);
      // run が onAbort を登録したあとに見始める (もう切れていれば、すぐ中断するため)
      const watched = watchConnection(c.env, slots.stallMs, () => {
        if (!stream.closed) stream.abort();
        release();
      });
      try {
        await running;
      } catch (e) {
        try {
          logError(e);
        } catch {
          // 記録に失敗しても、接続は閉じる
        }
      } finally {
        if (!watched) release();
      }
    });
  };

  // authenticated: 認証を通った要求の印。これより後で投げられた HTTPException は、そのまま返さない
  const app = new Hono<AppEnv>()
    .basePath("/api")
    // /api/health も含め、すべて認証する。同じマシンの別のユーザーやブラウザからの要求を防ぐため
    .use(
      "*",
      bearerAuth({
        verifyToken: (token, c) => {
          const scope = scopeOf(token);
          if (scope === undefined) return false;
          // bearerAuth は、渡す Context にこのアプリの変数の型を付けない
          (c as Context<AppEnv>).set("scope", scope);
          if (scope === "full") deps.onImportantRequest?.(c.env);
          return true;
        },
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
    // 参照用のトークンで呼べるのは、読むだけのメソッドに限る。ルートごとではなくここで決めるので、
    // あとから足した POST などのルートも、何もしなくても断られる
    .use("*", async (c, next) => {
      if (c.get("scope") !== "full" && !READ_METHODS.has(c.req.method)) {
        return c.json(
          apiError(
            "forbidden",
            "このトークンは参照専用です。実行の投入や取り消しなど、状態を変える操作はできません",
          ),
          403,
        );
      }
      await next();
    })
    // scope は、示されたトークンで許される範囲。参照用のトークンにも repo と pid を返す
    // (実行の記録から repo は分かり、pid だけでは何もできないので、隠しても守れるものがない)
    // web は、画面を配信しているか。kantoku web が、開ける URL を表示してよいかを決めるのに使う
    // idempotencyKey は、投入の Idempotency-Key を扱うこと。扱わない前の版には、送り直すと二重に登録される
    .get("/health", (c) =>
      c.json({
        ok: true as const,
        scope: c.get("scope"),
        idempotencyKey: true as const,
        web: web !== undefined,
        ...deps.info,
      }),
    )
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
      const run = deps.store.getRun(runId, { details: true });
      if (!run) return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
      // 止め始めたことは記録に残らないので、動かしている daemon が答える
      if (run.status === "running" && deps.runs.cancelling(runId)) run.cancelling = true;
      return c.json({ run }, 200);
    })
    // 記録に残した設定を、タスクファイルの YAML にして返す。前の実行を元に、新しいタスクファイルを書き始めるためのもの。
    // エージェントの設定や引数には、実行の詳細に出さないものも入るので、GET でも、参照用のトークンでは断る
    .get("/runs/:runId/config", (c) => {
      // 秘密が入っているかもしれないので、ブラウザのキャッシュに残さない
      c.header("cache-control", "no-store");
      if (c.get("scope") !== "full") {
        return c.json(
          apiError(
            "forbidden",
            "このトークンは参照専用です。実行の設定には、エージェントに渡す引数なども入るので、読めません",
          ),
          403,
        );
      }
      const runId = c.req.param("runId");
      if (!deps.store.getRun(runId)) {
        return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
      }
      try {
        const config = deps.store.storedConfig(runId, deps.info.repo);
        if (config) return c.json({ config: formatConfig(config, configNote(runId)) }, 200);
        return c.json(
          apiError(
            "config_unavailable",
            `実行 ${runId} は、設定を記録に残す前の版の kantoku で動かしたものなので、タスクファイルを書き出せません。元のタスクファイルを使ってください`,
          ),
          409,
        );
      } catch (e) {
        if (!(e instanceof ConfigError)) throw e;
        return c.json(
          apiError("config_unavailable", `実行 ${runId} のタスクファイルを書き出せません。${e.message}`),
          409,
        );
      }
    })
    // 実行を投入する。記録を作った時点で実行 ID を返し、実行は裏で進む。
    // Idempotency-Key が前の投入と同じなら、新しく登録せずに前の実行 ID を返す (Idempotency-Replayed: true を付ける)
    .post("/runs", submitLimit, jsonBody(SubmitBody), idempotencyKey, (c) => {
      const body = c.req.valid("json");
      const key = c.req.header("Idempotency-Key");
      const repo = deps.info.repo;
      return registered(c, async () => {
        // タスクファイルの中の相対パス (repo) は、baseDir か、なければ担当リポジトリを基準に解決する。
        // 解決した先が担当と違うリポジトリなら、submit が断る
        let config = parseConfig(body.config, body.baseDir ?? repo);
        if (body.concurrency !== undefined) config = { ...config, concurrency: body.concurrency };
        return deps.runs.submit(config, {
          taskFile: path.resolve(repo, body.taskFile ?? "(api)"),
          ...(key !== undefined ? { submission: { key, digest: submissionDigest(body) } } : {}),
        });
      });
    })
    // 終わった実行を、記録に残した設定でもう一度動かす。元の実行は変えない。応答と Idempotency-Key の扱いは、投入と同じ
    .post("/runs/:runId/rerun", submitLimit, jsonBody<RerunBody>(RerunBody, {}), idempotencyKey, (c) => {
      const runId = c.req.param("runId");
      const body = c.req.valid("json");
      const key = c.req.header("Idempotency-Key");
      return registered(c, () =>
        deps.runs.rerun(runId, {
          ...(body.tasks ? { tasks: body.tasks } : {}),
          ...(key !== undefined ? { submission: { key, digest: rerunDigest(runId, body) } } : {}),
        }),
      );
    })
    // 実行を取り消す。止まるのを待たずに返す。進み具合は /api/events か /api/runs/:runId で見る
    .post("/runs/:runId/cancel", (c) => {
      const runId = c.req.param("runId");
      const run = deps.store.getRun(runId);
      if (!run) return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
      if (deps.runs.cancel(runId)) return c.json({ runId }, 202);
      if (run.status !== "running") {
        return c.json(
          apiError("run_not_running", `実行 ${runId} はすでに終わっています (${run.status})`),
          409,
        );
      }
      // 記録は running だが、この daemon は動かしていない (kantoku run --local など、別のプロセスの実行)
      return c.json(
        apiError(
          "run_not_managed",
          `実行 ${runId} はこの daemon が動かしているものではないので、止められません`,
        ),
        409,
      );
    })
    // 実行のイベントを SSE で流す。id は <起動の印>-<連番>、event はイベントの種類、data はイベントの JSON
    .get("/events", (c) => {
      // hono は HEAD も GET のハンドラーで処理し、本文を読まずに捨てる。流れが閉じられないので、購読が残り続ける
      if (c.req.method !== "GET") return c.json(apiError("method_not_allowed", SSE_GET_ONLY), 405);
      const runId = c.req.query("runId");
      if (runId !== undefined) {
        if (!isSafeId(runId)) {
          return c.json(apiError("invalid_request", "実行 ID の形式が正しくありません"), 400);
        }
        // 動かしているかを先に見る。いまはどちらも同期の呼び出しなので順は結果を変えないが、記録の読み出しが
        // 非同期になったときに、その間に終わった実行を「動かしていない実行中の実行」と見誤らないように
        const managed = deps.runs.manages(runId);
        const run = deps.store.getRun(runId);
        if (!run) return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
        // 別のプロセス (kantoku run --local など) が動かしている実行のイベントは、この daemon には届かない。
        // 受け付けると、完了のイベントをいつまでも待たせることになる
        if (run.status === "running" && !managed) {
          return c.json(
            apiError(
              "run_not_managed",
              `実行 ${runId} はこの daemon が動かしているものではないので、イベントを流せません。状態は GET /api/runs/${runId} で確かめてください`,
            ),
            409,
          );
        }
      }
      const { epoch } = deps.events;
      const lastEventId = parseLastEventId(c.req.header("Last-Event-ID"), epoch);
      const toSSE = (e: FeedEvent) => ({ event: e.type, id: eventId(epoch, e.seq), data: JSON.stringify(e) });
      const mark = (event: "ready" | "reset" | "end", seq: number) => ({
        event,
        id: eventId(epoch, seq),
        data: JSON.stringify({ seq }),
      });
      return sse(c, async (stream) => {
        const wanted = (e: FeedEvent) => runId === undefined || e.runId === runId;
        // 先に購読してから、これまでの分を読む。間に起きたイベントを落とさないため
        let pending: FeedEvent[] = [];
        let overflow = false;
        let wake: (() => void) | undefined;
        // 配信元が閉じた (daemon が止まる)。たまっている分を送ったら、end を送って閉じる
        let ended = false;
        const unsubscribe = deps.events.subscribe(
          (e) => {
            if (!wanted(e)) return;
            if (pending.length >= MAX_PENDING_EVENTS) {
              // 送るのが追いつかない。ためずに捨て、状態を取り直させる
              pending = [];
              overflow = true;
            } else if (!overflow) {
              pending.push(e);
            }
            wake?.();
          },
          () => {
            ended = true;
            wake?.();
          },
        );
        if (deps.events.closed) ended = true;
        const ac = new AbortController();
        stream.onAbort(() => {
          ac.abort();
          wake?.();
        });
        try {
          // ここまでに送った (または、送らないと決めた) 連番。これ以下のイベントは送らない
          let sent = deps.events.lastSeq;
          const reset = async () => {
            sent = deps.events.lastSeq;
            pending = pending.filter((e) => e.seq > sent);
            await stream.writeSSE(mark("reset", sent));
          };
          if (lastEventId === undefined) {
            // 新しい接続。購読が始まったことを伝える。これより後に状態を取れば、以後のイベントと食い違わない
            await stream.writeSSE(mark("ready", sent));
          } else {
            const replay = lastEventId === null ? undefined : deps.events.since(lastEventId);
            if (lastEventId !== null && replay?.complete) {
              sent = lastEventId;
              // 続きが 1 件もなくても、繋がったことはすぐ伝える (何も届かずに切れたときと区別できるように)
              await stream.write(": connected\n\n");
              for (const e of replay.events) {
                if (ac.signal.aborted) return;
                sent = e.seq;
                if (wanted(e)) await stream.writeSSE(toSSE(e));
              }
            } else {
              // 続きがもう残っていない、または前の起動で振った id や読めない id。状態を取り直させる
              await reset();
            }
          }
          while (!ac.signal.aborted) {
            if (overflow) {
              overflow = false;
              await reset();
              continue;
            }
            const batch = pending;
            pending = [];
            for (const e of batch) {
              if (ac.signal.aborted || overflow) break;
              if (e.seq <= sent) continue;
              sent = e.seq;
              await stream.writeSSE(toSSE(e));
            }
            if (ac.signal.aborted || overflow || pending.length) continue;
            if (ended) {
              await stream.writeSSE(mark("end", sent));
              return;
            }
            // 次のイベントか、接続を保つ時間になるまで待つ
            const timedOut = await new Promise<boolean>((resolve) => {
              const timer = setTimeout(() => resolve(true), keepAliveMs);
              wake = () => {
                clearTimeout(timer);
                resolve(false);
              };
            });
            wake = undefined;
            if (timedOut && !ac.signal.aborted) await stream.write(": keep-alive\n\n");
          }
        } finally {
          unsubscribe();
        }
      });
    })
    // タスクの変更。比べるのは、記録にあるコミットだけ。要求から来た値は、記録を探すのにだけ使う
    .get("/runs/:runId/tasks/:taskId/diff", async (c) => {
      const { runId, taskId } = c.req.param();
      const run = deps.store.getRun(runId);
      if (!run) return c.json(apiError("run_not_found", `実行 ${runId} は見つかりません`), 404);
      const task = run.tasks.find((t) => t.id === taskId);
      if (!task) return c.json(apiError("task_not_found", `タスク ${taskId} は見つかりません`), 404);
      if (task.commit === undefined) {
        return c.json(apiError("commit_not_recorded", "このタスクには、コミットの記録がありません"), 404);
      }
      const release = diffSlots.acquire(c.get("scope"));
      if (!release) {
        return c.json(
          apiError("too_many_diffs", "ほかの差分を作っています。少し待ってからやり直してください"),
          429,
        );
      }
      // 応答を渡し終えるまで、1 つ分と数える (受け取らない相手が、応答をいくつも溜めさせられないように)。
      // 途中で接続が切れたら、git も止める
      const ac = new AbortController();
      const held = watchConnection(c.env, diffSlots.stallMs, () => {
        release();
        ac.abort();
      });
      try {
        const result = await diff(deps.info.repo, run.baseCommit, task.commit, { signal: ac.signal });
        return c.json({ diff: result }, 200);
      } catch (e) {
        if (e instanceof MissingCommitError) {
          return c.json(
            apiError(
              "commit_gone",
              "比べるコミットが、リポジトリにもうありません（kantoku clean でブランチを消したあとなど）",
            ),
            410,
          );
        }
        if (e instanceof OversizedCommitError) {
          return c.json(apiError("commit_too_large", e.message), 422);
        }
        if (e instanceof OddTreeError) return c.json(apiError("tree_unreadable", e.message), 422);
        if (ac.signal.aborted) return c.json(apiError("cancelled", "接続が切れたので、やめました"), 503);
        throw e;
      } finally {
        if (!held) release();
      }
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

      const follow = c.req.query("follow") === "1";
      // HEAD で追従を始めると、本文が読まれず、流れが閉じられない (/events と同じ)
      if (follow && c.req.method !== "GET") return c.json(apiError("method_not_allowed", SSE_GET_ONLY), 405);
      if (!follow) {
        const final = attemptFinished(run, taskId, attempt);
        const chunk = await readLogChunk(file, offset, MAX_LOG_CHUNK, final);
        if (!chunk) return c.json(apiError("log_not_found", "ログはまだありません"), 404);
        c.header("X-Log-Offset", String(chunk.next));
        c.header("X-Log-Size", String(chunk.size));
        // 状態は、ファイルを読む前に読んだ記録のもの。complete なら書き出しは終わっているので、
        // このあとに読んだファイルの末尾がログの終わりになる (理由は試行の記録にある)
        c.header("X-Log-State", attemptLogStatus(run, taskId, attempt, kind).state);
        return c.text(chunk.text, 200);
      }

      // 再接続のときは Last-Event-ID (送った位置) から続ける
      const resume = parseNonNegativeInt(c.req.header("Last-Event-ID"), offset) ?? offset;
      const pollMs = deps.logPollMs ?? DEFAULT_LOG_POLL_MS;
      const gapMs = Math.min(MIN_LOG_READ_GAP_MS, pollMs);
      return sse(c, async (stream) => {
        const ac = new AbortController();
        stream.onAbort(() => ac.abort());
        let position = resume;
        let sentAt = performance.now();
        try {
          while (!ac.signal.aborted) {
            const started = Date.now();
            // 終わったかどうかは読む前に確かめる。終わっていれば、この読み出しで最後まで送れる
            const record = deps.store.getRun(runId);
            const finished = attemptFinished(record, taskId, attempt);
            // この周期で読むのは、最初に読んだときのファイルの末尾まで。そのあとの追記は次の周期で読む
            let cycleEnd: number | undefined;
            // この周期の最後の読み出しで、ファイルがなかったか
            let missing = false;
            while (!ac.signal.aborted) {
              const limit =
                cycleEnd === undefined ? MAX_LOG_CHUNK : Math.min(MAX_LOG_CHUNK, cycleEnd - position);
              if (limit <= 0) break;
              const chunk = await readLogChunk(file, position, limit, finished);
              missing = chunk === undefined;
              // 進まなければ読み終わり (末尾より先を指定されたときも、位置を戻さない)
              if (!chunk || chunk.next <= position) break;
              cycleEnd ??= chunk.size;
              position = chunk.next;
              await stream.writeSSE({
                event: "log",
                id: String(position),
                data: JSON.stringify({ text: chunk.text, offset: position }),
              });
              sentAt = performance.now();
            }
            if (ac.signal.aborted) return;
            if (finished) {
              // end は試行の記録が閉じたことだけを表す。ログがそろっているかは state で、
              // ファイルがなかったことは missing で伝える (状態は、最後に読む前に読んだ記録のもの)
              await stream.writeSSE({
                event: "end",
                data: JSON.stringify({
                  offset: position,
                  ...attemptLogStatus(record, taskId, attempt, kind),
                  missing,
                }),
              });
              return;
            }
            // 書き込みのない間も送る。送らないと、相手が黙っていなくなった接続に気づけず、上限の 1 本分がふさがったままになる
            if (performance.now() - sentAt >= keepAliveMs) {
              await stream.write(": keep-alive\n\n");
              sentAt = performance.now();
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

  // /api の下は上のルートがすべて答えるので、ここに来るのは /api の外だけ
  app.notFound(
    (c) => web?.(c) ?? c.json(apiError("not_found", `${c.req.method} ${c.req.path} はありません`), 404),
  );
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

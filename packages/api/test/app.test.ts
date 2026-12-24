import { Store } from "@kantoku/core";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { testClient } from "hono/testing";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createApp, MAX_RUN_LIMIT, tokenMatches } from "../src/app.ts";
import { idle } from "./helpers.ts";

const TOKEN = "test-token_0123456789";
const auth = { Authorization: `Bearer ${TOKEN}` };
const info = { version: "0.1.0", repo: "/repo", pid: 1234 };

let store: Store;
beforeEach(() => {
  store = new Store(":memory:");
  for (const [id, startedAt] of [
    ["run-1", "2026-12-20T10:00:00.000Z"],
    ["run-2", "2026-12-20T11:00:00.000Z"],
  ] as const) {
    store.createRun({
      id,
      repo: "/repo",
      baseRef: "main",
      baseCommit: "abc123",
      taskFile: "/repo/kantoku.yaml",
      concurrency: 2,
      status: "running",
      startedAt,
      tasks: [{ id: "a", agent: "command", status: "pending", branch: `kantoku/${id}/a`, worktree: "/wt/a" }],
    });
  }
});
afterEach(() => store.close());

const app = (logError?: (e: unknown) => void) =>
  createApp({
    ...idle,
    token: TOKEN,
    store,
    info,
    ...(logError ? { logError } : {}),
  });

describe("認証", () => {
  test.each(["/api/health", "/api/runs", "/api/runs/run-1", "/api/nothing"])(
    "トークンがなければ %s は 401",
    async (p) => {
      const res = await app().request(p);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
      expect(await res.json()).toEqual({ error: { code: "unauthorized", message: expect.any(String) } });
    },
  );

  test("トークンが違えば 401", async () => {
    const res = await app().request("/api/health", { headers: { Authorization: "Bearer wrong" } });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
  });

  test("ヘッダーの形式が違えば 400", async () => {
    const res = await app().request("/api/health", { headers: { Authorization: `Basic ${TOKEN}` } });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
  });

  test("tokenMatches は長さが違っても例外を投げない", () => {
    expect(tokenMatches(TOKEN, TOKEN)).toBe(true);
    expect(tokenMatches(TOKEN, "x")).toBe(false);
    expect(tokenMatches(TOKEN, `${TOKEN}x`)).toBe(false);
  });

  test("空のトークンでは作れない", () => {
    expect(() =>
      createApp({
        ...idle,
        token: "",
        store,
        info,
      }),
    ).toThrow();
  });
});

describe("ルート", () => {
  test("GET /api/health は daemon の情報を返す", async () => {
    const res = await app().request("/api/health", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, scope: "full", idempotencyKey: true, web: false, ...info });
  });

  test("GET /api/runs は新しい順の一覧を返し、limit で絞れる", async () => {
    const res = await app().request("/api/runs", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: { id: string }[] };
    expect(body.runs.map((r) => r.id)).toEqual(["run-2", "run-1"]);

    const one = await app().request("/api/runs?limit=1", { headers: auth });
    expect(((await one.json()) as { runs: unknown[] }).runs).toHaveLength(1);
  });

  test.each(["0", "-1", "1.5", "abc", String(MAX_RUN_LIMIT + 1)])("limit=%s は 400", async (limit) => {
    const res = await app().request(`/api/runs?limit=${limit}`, { headers: auth });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
  });

  test("GET /api/runs/:runId は詳細を返し、なければ 404", async () => {
    const res = await app().request("/api/runs/run-1", { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ run: store.getRun("run-1", { details: true }) });

    const missing = await app().request("/api/runs/nope", { headers: auth });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      error: { code: "run_not_found", message: "実行 nope は見つかりません" },
    });
  });

  test("ないパスは 404", async () => {
    const res = await app().request("/api/nothing", { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });

  test("親のアプリにマウントしても、ないパスは JSON の 404", async () => {
    const parent = new Hono().route("/", app());
    const res = await parent.request("/api/nothing", { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
    expect((await parent.request("/api/nothing")).status).toBe(401);
  });

  test("想定外のエラーは 500 にし、記録する", async () => {
    const errors: unknown[] = [];
    const broken = createApp({
      ...idle,
      token: TOKEN,
      info,
      store: {
        storedConfig: () => undefined,
        listRuns: () => {
          throw new Error("db is gone");
        },
        getRun: () => undefined,
      },
      logError: (e) => errors.push(e),
    });
    const res = await broken.request("/api/runs", { headers: auth });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: "internal_error" } });
    expect(errors).toHaveLength(1);
  });

  test("記録の読み取りが応答付きの HTTPException を投げても、決まった形の 500 を返す", async () => {
    const errors: unknown[] = [];
    const broken = createApp({
      ...idle,
      token: TOKEN,
      info,
      store: {
        storedConfig: () => undefined,
        listRuns: () => {
          throw new HTTPException(418, { res: new Response("teapot", { status: 418 }) });
        },
        getRun: () => undefined,
      },
      logError: (e) => errors.push(e),
    });
    const res = await broken.request("/api/runs", { headers: auth });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: "internal_error" } });
    expect(errors).toHaveLength(1);
  });

  test("記録を JSON にする途中で応答付きの HTTPException が投げられても、決まった形の 500 を返す", async () => {
    const errors: unknown[] = [];
    const run = {
      get id(): string {
        throw new HTTPException(418, { res: new Response("teapot", { status: 418 }) });
      },
    };
    const broken = createApp({
      ...idle,
      token: TOKEN,
      info,
      store: { storedConfig: () => undefined, listRuns: () => [], getRun: () => run as never },
      logError: (e) => errors.push(e),
    });
    const res = await broken.request("/api/runs/x", { headers: auth });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: "internal_error" } });
    expect(errors).toHaveLength(1);
  });

  test("記録の読み取りが応答なしの HTTPException を投げても、そのメッセージを返さず 500 にする", async () => {
    const errors: unknown[] = [];
    const broken = createApp({
      ...idle,
      token: TOKEN,
      info,
      store: {
        storedConfig: () => undefined,
        listRuns: () => {
          throw new HTTPException(409, { message: "internal detail" });
        },
        getRun: () => undefined,
      },
      logError: (e) => errors.push(e),
    });
    const res = await broken.request("/api/runs", { headers: auth });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toMatchObject({ error: { code: "internal_error" } });
    expect(JSON.stringify(body)).not.toContain("internal detail");
    expect(errors).toHaveLength(1);
  });

  test("一度認証を通った Request を、無効なトークンに変えて渡しても 401 を返す", async () => {
    const errors: unknown[] = [];
    const a = app((e) => errors.push(e));
    const req = new Request("http://localhost/api/health", { headers: auth });
    expect((await a.request(req)).status).toBe(200);
    req.headers.set("Authorization", "Bearer wrong");
    const res = await a.request(req);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    expect(errors).toHaveLength(0);
  });

  test("エラーの記録が失敗しても 500 の JSON を返す", async () => {
    const broken = createApp({
      ...idle,
      token: TOKEN,
      info,
      store: {
        storedConfig: () => undefined,
        listRuns: () => {
          throw new Error("db is gone");
        },
        getRun: () => undefined,
      },
      logError: () => {
        throw new Error("logger is gone");
      },
    });
    const res = await broken.request("/api/runs", { headers: auth });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { code: "internal_error" } });
  });
});

describe("型付きのクライアント", () => {
  test("hono/client から型付きで呼べる", async () => {
    const client = testClient(app(), undefined, undefined, { headers: auth });
    const res = await client.api.runs[":runId"].$get({ param: { runId: "run-1" } });
    expect(res.status).toBe(200);
    if (res.status === 200) {
      const { run } = await res.json();
      // 型の上でも RunRecord として扱える
      expect(run.tasks[0]?.id).toBe("a");
    }
    const list = await client.api.runs.$get({ query: { limit: "1" } });
    if (list.status === 200) expect((await list.json()).runs).toHaveLength(1);
  });
});

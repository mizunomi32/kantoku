import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptLogPath, Store } from "@kantoku/core";
import { testClient } from "hono/testing";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createApp, tokenScopeResolver } from "../src/app.ts";
import type { RunControl } from "../src/runs.ts";
import { idle, sseReader } from "./helpers.ts";

const TOKEN = "test-token_0123456789";
const READ_TOKEN = "read-token_9876543210";
const full = { Authorization: `Bearer ${TOKEN}` };
const read = { Authorization: `Bearer ${READ_TOKEN}` };
const YAML =
  "tasks:\n  - id: a\n    prompt: やって\n    agent: command\nagents:\n  command:\n    run: echo a\n";
const LOG = "/api/runs/run-1/tasks/a/attempts/1/log";

let repo: string;
let store: Store;
/** 実行の投入・取り消しが呼ばれた記録 */
let calls: string[];
let runs: RunControl;

beforeEach(async () => {
  repo = await realpath(await mkdtemp(path.join(tmpdir(), "kantoku-read-token-")));
  store = new Store(":memory:");
  store.createRun({
    id: "run-1",
    repo,
    baseRef: "main",
    baseCommit: "abc",
    taskFile: "k.yaml",
    concurrency: 1,
    status: "running",
    startedAt: "2026-12-20T10:00:00.000Z",
    tasks: [{ id: "a", agent: "command", status: "running", branch: "b", worktree: "w" }],
  });
  store.startAttempt("run-1", "a", 1, "2026-12-20T10:00:01.000Z");
  store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:00:02.000Z" });
  const file = attemptLogPath(repo, "run-1", "a", 1, "agent");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "hello\n");
  calls = [];
  runs = {
    submit: async () => {
      calls.push("submit");
      return { runId: "run-new" };
    },
    rerun: async (runId) => {
      calls.push(`rerun ${runId}`);
      return { runId: "run-new" };
    },
    cancel: (runId) => {
      calls.push(`cancel ${runId}`);
      return true;
    },
    manages: () => true,
    cancelling: () => false,
  };
});
afterEach(async () => {
  store.close();
  await rm(repo, { recursive: true, force: true });
});

const info = () => ({ version: "0.1.0", repo, pid: 1234 });
/** 引数を省くと参照用のトークンを付ける。{ readToken: undefined } なら付けない */
const app = (tokens: { readToken: string | undefined } = { readToken: READ_TOKEN }) =>
  createApp({
    ...idle,
    runs,
    token: TOKEN,
    ...(tokens.readToken === undefined ? {} : { readToken: tokens.readToken }),
    store,
    info: info(),
    logPollMs: 20,
  });

const submit = (headers: Record<string, string>, target = app()) =>
  target.request("/api/runs", {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ config: YAML }),
  });

const forbidden = {
  error: { code: "forbidden", message: expect.stringContaining("参照専用") },
};

describe("参照用のトークン", () => {
  test("GET /api/health は scope: read と daemon の情報を返す", async () => {
    const res = await app().request("/api/health", { headers: read });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      scope: "read",
      idempotencyKey: true,
      web: false,
      ...info(),
    });
  });

  test("すべてを許すトークンの GET /api/health は scope: full", async () => {
    const res = await app().request("/api/health", { headers: full });
    expect(await res.json()).toEqual({
      ok: true,
      scope: "full",
      idempotencyKey: true,
      web: false,
      ...info(),
    });
  });

  test("実行の一覧と詳細を読める", async () => {
    const list = await app().request("/api/runs", { headers: read });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { runs: { id: string }[] }).runs.map((r) => r.id)).toEqual(["run-1"]);

    const one = await app().request("/api/runs/run-1", { headers: read });
    expect(one.status).toBe(200);
    expect(await one.json()).toEqual({ run: store.getRun("run-1", { details: true }) });
  });

  test("記録に残した設定は、読むだけでも断る", async () => {
    for (const method of ["GET", "HEAD"]) {
      const res = await app().request("/api/runs/run-1/config", { method, headers: read });
      expect(res.status).toBe(403);
      if (method === "GET") expect(await res.json()).toEqual(forbidden);
    }
  });

  test("試行のログを読める", async () => {
    const res = await app().request(LOG, { headers: read });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("hello\n");
  });

  test("試行のログを follow=1 で追える", async () => {
    const res = await app().request(`${LOG}?follow=1`, { headers: read });
    expect(res.status).toBe(200);
    const sse = sseReader(res);
    expect(await sse.nextEvent()).toMatchObject({ event: "log", data: expect.stringContaining("hello") });
    expect(await sse.nextEvent()).toMatchObject({ event: "end" });
  });

  test("イベントを購読できる", async () => {
    for (const q of ["", "?runId=run-1"]) {
      const res = await app().request(`/api/events${q}`, { headers: read });
      expect(res.status).toBe(200);
      const sse = sseReader(res);
      expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
      await sse.cancel();
    }
  });

  test("HEAD も通す", async () => {
    const res = await app().request("/api/runs", { method: "HEAD", headers: read });
    expect(res.status).toBe(200);
  });

  test("POST /api/runs は 403 で、実行を投入しない", async () => {
    const res = await submit(read);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(forbidden);
    expect(calls).toEqual([]);
  });

  test("POST /api/runs/:runId/cancel は 403 で、実行を取り消さない", async () => {
    const res = await app().request("/api/runs/run-1/cancel", { method: "POST", headers: read });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual(forbidden);
    expect(calls).toEqual([]);
  });

  test("GET 以外で登録されたルートは、どれも 403", async () => {
    // ルートの一覧から調べるので、あとから足した書き込みのルートもここで確かめられる
    const target = app();
    const writes = target.routes.filter((r) => r.method !== "GET");
    expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual(
      expect.arrayContaining([
        "POST /api/runs",
        "POST /api/runs/:runId/rerun",
        "POST /api/runs/:runId/cancel",
      ]),
    );
    for (const route of writes) {
      // app.all で登録したルート (ミドルウェアも ALL として並ぶ) は、どのメソッドでも呼べるので POST で確かめる
      const method = route.method === "ALL" ? "POST" : route.method;
      const path = route.path.replaceAll(/:[A-Za-z]+/g, "run-1").replaceAll("*", "x");
      const res = await target.request(path, { method, headers: read });
      expect(res.status, `${route.method} ${route.path}`).toBe(403);
    }
    expect(calls).toEqual([]);
  });

  test.each(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"])(
    "ルートのないパスでも、%s は 403",
    async (method) => {
      const res = await app().request("/api/nothing", { method, headers: read });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(forbidden);
    },
  );

  test("ないパスの GET は 404", async () => {
    const res = await app().request("/api/nothing", { headers: read });
    expect(res.status).toBe(404);
  });

  test("hc の型付きクライアントから呼んでも 403", async () => {
    const client = testClient(app(), undefined, undefined, { headers: read });
    const health = await client.api.health.$get();
    expect((await health.json()).scope).toBe("read");
    const res = await client.api.runs.$post({ json: { config: YAML } });
    expect(res.status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("すべてを許すトークン", () => {
  test("参照用のトークンがあっても、投入と取り消しができる", async () => {
    const res = await submit(full);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ runId: "run-new" });
    const cancel = await app().request("/api/runs/run-1/cancel", { method: "POST", headers: full });
    expect(cancel.status).toBe(202);
    expect(calls).toEqual(["submit", "cancel run-1"]);
  });
});

describe("トークンの照合", () => {
  test.each(["GET", "POST"])("どちらのトークンとも違えば、%s は 401", async (method) => {
    for (const token of ["wrong", `${READ_TOKEN}x`, READ_TOKEN.slice(0, -1), `${TOKEN}x`]) {
      const res = await app().request("/api/runs", { method, headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ error: { code: "unauthorized" } });
    }
    expect(calls).toEqual([]);
  });

  test("トークンがなければ、POST も 401 (403 ではない)", async () => {
    const res = await app().request("/api/runs", { method: "POST" });
    expect(res.status).toBe(401);
  });

  test.each([undefined, ""])(
    "参照用のトークンが %j なら、すべてを許すトークンだけが通る",
    async (readToken) => {
      const target = app({ readToken });
      expect((await target.request("/api/health", { headers: full })).status).toBe(200);
      expect((await submit(full, target)).status).toBe(202);
      expect((await target.request("/api/health", { headers: read })).status).toBe(401);
      // 空のトークンは、ヘッダーの形式として断る (設定のない参照用のトークンとは合わない)
      for (const header of ["Bearer ", "Bearer"]) {
        const res = await target.request("/api/health", { headers: { Authorization: header } });
        expect(res.status).toBe(400);
      }
    },
  );

  test("tokenScopeResolver は、合ったトークンの範囲を返す", () => {
    const scopeOf = tokenScopeResolver(TOKEN, READ_TOKEN);
    expect(scopeOf(TOKEN)).toBe("full");
    expect(scopeOf(READ_TOKEN)).toBe("read");
    expect(scopeOf("x")).toBeUndefined();
    expect(scopeOf("")).toBeUndefined();
    expect(scopeOf(`${READ_TOKEN}x`)).toBeUndefined();
  });

  test.each([undefined, ""])(
    "tokenScopeResolver は、参照用のトークンが %j なら空のトークンと合わない",
    (readToken) => {
      const scopeOf = tokenScopeResolver(TOKEN, readToken);
      expect(scopeOf("")).toBeUndefined();
      expect(scopeOf(READ_TOKEN)).toBeUndefined();
      expect(scopeOf(TOKEN)).toBe("full");
    },
  );

  test("2 つのトークンを同じ値にはできない", () => {
    expect(() => tokenScopeResolver(TOKEN, TOKEN)).toThrow();
    expect(() => createApp({ ...idle, token: TOKEN, readToken: TOKEN, store, info: info() })).toThrow();
  });

  test("すべてを許すトークンが空なら作れない", () => {
    expect(() => tokenScopeResolver("", READ_TOKEN)).toThrow();
  });
});

import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type CommitDiff, Store } from "@kantoku/core";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { type ApiDeps, createApp } from "../src/app.ts";
import { idle } from "./helpers.ts";

const full = { Authorization: "Bearer test-token_0123456789" };
const read = { Authorization: "Bearer read-token_9876543210" };
const URL_A = "/api/runs/run-1/tasks/a/diff";

let repo: string;
let store: Store;
let base: string;
let head: string;
let errors: unknown[];
const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();

const record = (id: string, baseCommit: string, commit?: string) => {
  store.createRun({
    id,
    repo,
    baseRef: "main",
    baseCommit,
    taskFile: "k.yaml",
    concurrency: 1,
    status: "running",
    startedAt: "2026-12-20T10:00:00.000Z",
    tasks: [{ id: "a", agent: "command", status: "running", branch: "b", worktree: "w" }],
  });
  if (commit !== undefined) store.updateTask(id, "a", { commit });
};

beforeEach(async () => {
  repo = await realpath(await mkdtemp(path.join(tmpdir(), "kantoku-api-diff-")));
  git("init", "-q");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("commit", "-qm", "base", "--allow-empty");
  base = git("rev-parse", "HEAD");
  await writeFile(path.join(repo, "a.txt"), "hello\n");
  git("add", ".");
  git("commit", "-qm", "head");
  head = git("rev-parse", "HEAD");
  store = new Store(":memory:");
  errors = [];
  record("run-1", base, head);
});
afterEach(async () => {
  store.close();
  await rm(repo, { recursive: true, force: true });
});

const app = (over: Partial<ApiDeps> = {}) =>
  createApp({
    ...idle,
    token: "test-token_0123456789",
    readToken: "read-token_9876543210",
    store,
    info: { version: "0.1.0", repo, pid: 1 },
    logError: (e) => errors.push(e),
    ...over,
  });
const body = async (res: Response) => (await res.json()) as { diff?: CommitDiff; error?: { code: string } };
const code = async (res: Response) => [res.status, (await body(res)).error?.code];

test("記録にあるコミットの差分を、参照用のトークンにも返す", async () => {
  for (const headers of [full, read]) {
    const res = await app().request(URL_A, { headers });
    expect(res.status).toBe(200);
    expect((await body(res)).diff).toMatchObject({
      base,
      commit: head,
      totalFiles: 1,
      files: [{ path: "a.txt", status: "added", lines: ["@@ -0,0 +1 @@", "+hello"] }],
    });
  }
  expect((await app().request(URL_A)).status).toBe(401);
});

test("実行・タスク・コミットの記録がないことと、コミットが消えたことを、区別して返す", async () => {
  record("run-2", base);
  record("run-3", base, "1".repeat(40));
  record("run-4", "1".repeat(40), head);
  const large = execFileSync("git", ["commit-tree", `${base}^{tree}`, "-p", base], {
    cwd: repo,
    input: "m".repeat(2 * 1024 * 1024),
    encoding: "utf8",
  }).trim();
  record("run-5", base, large);
  const get = async (url: string) => code(await app().request(url, { headers: read }));
  expect(await get("/api/runs/nope/tasks/a/diff")).toEqual([404, "run_not_found"]);
  expect(await get("/api/runs/run-1/tasks/nope/diff")).toEqual([404, "task_not_found"]);
  expect(await get("/api/runs/run-2/tasks/a/diff")).toEqual([404, "commit_not_recorded"]);
  expect(await get("/api/runs/run-3/tasks/a/diff")).toEqual([410, "commit_gone"]);
  expect(await get("/api/runs/run-4/tasks/a/diff")).toEqual([410, "commit_gone"]);
  expect(await get("/api/runs/run-5/tasks/a/diff")).toEqual([422, "commit_too_large"]);
  const odd = execFileSync("git", ["hash-object", "-t", "tree", "-w", "--stdin", "--literally"], {
    cwd: repo,
    input: "100600 broken",
    encoding: "utf8",
  }).trim();
  record("run-6", base, git("commit-tree", odd, "-m", "x"));
  expect(await get("/api/runs/run-6/tasks/a/diff")).toEqual([422, "tree_unreadable"]);
  expect(errors).toEqual([]);
});

test("要求から来た値は、git に渡さない", async () => {
  const diff = vi.fn(async (): Promise<CommitDiff> => ({ base, commit: head, files: [], totalFiles: 0 }));
  const evil = encodeURIComponent("--output=/tmp/x");
  const it = app({ diff });
  expect((await it.request(`/api/runs/run-1/tasks/${evil}/diff`, { headers: full })).status).toBe(404);
  expect((await it.request(`/api/runs/${evil}/tasks/a/diff`, { headers: full })).status).toBe(404);
  expect(diff).not.toHaveBeenCalled();
  await it.request(`${URL_A}?base=${evil}&commit=${evil}`, { headers: full });
  expect(diff.mock.calls).toEqual([[repo, base, head, expect.anything()]]);
});

test("同時に作る数には上限があり、参照用のトークンだけでは埋まらない。失敗しても、空きは戻る", async () => {
  const waiting: ((ok: boolean) => void)[] = [];
  const it = app({
    diff: () =>
      new Promise((resolve, reject) => {
        waiting.push((ok) =>
          ok ? resolve({ base, commit: head, files: [], totalFiles: 0 }) : reject(new Error("壊れた")),
        );
      }),
  });
  const get = async (headers: Record<string, string>) => it.request(URL_A, { headers });
  const reads = [get(read), get(read)];
  expect(await code(await get(read))).toEqual([429, "too_many_diffs"]);
  const own = get(full);
  expect(await code(await get(full))).toEqual([429, "too_many_diffs"]);
  await vi.waitFor(() => expect(waiting).toHaveLength(3));
  waiting.forEach((settle, i) => {
    settle(i > 0);
  });
  expect((await Promise.all([...reads, own])).map((r) => r.status)).toEqual([500, 200, 200]);
  const again = get(read);
  await vi.waitFor(() => expect(waiting).toHaveLength(4));
  waiting[3]?.(true);
  expect((await again).status).toBe(200);
});

test("応答を受け取り終えるまで 1 つ分と数え、相手が切れたら git を止める", async () => {
  const signals: AbortSignal[] = [];
  let finish = false;
  const it = app({
    diff: async (_repo, _base, _commit, { signal }) => {
      signals.push(signal);
      if (!finish)
        await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      return { base, commit: head, files: [], totalFiles: 0 };
    },
  });
  /** @hono/node-server が渡す、応答の接続の代わり */
  const connection = () => {
    const socket = Object.assign(new EventEmitter(), { destroyed: false, setTimeout: () => {} });
    return { incoming: { socket }, outgoing: Object.assign(new EventEmitter(), { destroyed: false }) };
  };
  const get = (env: object) => it.request(URL_A, { headers: read }, env);
  // 作っている途中で切れる。参照用の上限 (2) より多く繰り返しても、空きがなくならない
  for (let i = 0; i < 4; i++) {
    const env = connection();
    const res = get(env);
    await vi.waitFor(() => expect(signals).toHaveLength(i + 1));
    env.outgoing.emit("close");
    expect((await res).status).toBe(503);
  }
  expect(errors).toEqual([]);
  // 作り終えても、渡し終えるまでは空かない
  finish = true;
  const slow = [connection(), connection()];
  for (const env of slow) expect((await get(env)).status).toBe(200);
  expect((await get(connection())).status).toBe(429);
  slow[0]?.outgoing.emit("close");
  expect((await get(connection())).status).toBe(200);
});

import { appendFileSync } from "node:fs";
import fsPromises, { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { attemptLogPath, Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { isSafeId, readLogChunk, utf8Boundary } from "../src/logs.ts";
import { idle } from "./helpers.ts";

const TOKEN = "test-token_0123456789";
const auth = { Authorization: `Bearer ${TOKEN}` };

let repo: string;
let store: Store;

beforeEach(async () => {
  repo = await realpath(await mkdtemp(path.join(tmpdir(), "kantoku-logs-")));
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
});
afterEach(async () => {
  store.close();
  await rm(repo, { recursive: true, force: true });
});

const app = () =>
  createApp({
    ...idle,
    token: TOKEN,
    store,
    info: { version: "0", repo, pid: 1 },
    logPollMs: 50,
  });

async function writeLog(text: string, kind: "agent" | "verify" = "agent") {
  const file = attemptLogPath(repo, "run-1", "a", 1, kind);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
  return file;
}

const url = (q = "", attempt = "1", taskId = "a", runId = "run-1") =>
  `/api/runs/${runId}/tasks/${taskId}/attempts/${attempt}/log${q}`;

describe("GET .../log", () => {
  test("offset から末尾までを返し、次の位置をヘッダーで返す", async () => {
    await writeLog("hello\nworld\n");
    const res = await app().request(url(), { headers: auth });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toBe("hello\nworld\n");
    expect(res.headers.get("x-log-offset")).toBe("12");
    expect(res.headers.get("x-log-size")).toBe("12");

    const rest = await app().request(url("?offset=6"), { headers: auth });
    expect(await rest.text()).toBe("world\n");
    // 末尾より先を指定しても、空で末尾の位置を返す
    const past = await app().request(url("?offset=100"), { headers: auth });
    expect(await past.text()).toBe("");
    expect(past.headers.get("x-log-offset")).toBe("12");
  });

  test("stream-json の行はそのまま返す", async () => {
    const line = `${JSON.stringify({ type: "assistant", message: { text: "やあ" } })}\n`;
    await writeLog(line);
    expect(await (await app().request(url(), { headers: auth })).text()).toBe(line);
  });

  test("kind=verify で検証のログを読む", async () => {
    await writeLog("agent\n");
    await writeLog("verify\n", "verify");
    expect(await (await app().request(url("?kind=verify"), { headers: auth })).text()).toBe("verify\n");
  });

  test("存在しない実行・タスク・試行・ログは 404", async () => {
    await writeLog("x");
    const cases: [string, string][] = [
      [url("", "1", "a", "nope"), "run_not_found"],
      [url("", "1", "nope"), "task_not_found"],
      [url("", "2"), "attempt_not_found"],
      [url("?kind=verify"), "log_not_found"],
    ];
    for (const [u, code] of cases) {
      const res = await app().request(u, { headers: auth });
      expect(res.status, u).toBe(404);
      expect(await res.json()).toMatchObject({ error: { code } });
    }
  });

  test.each([
    url("", "1", "a", "run..1"),
    url("", "1", "..%2F..%2Fetc"),
    url("", "1", "a.."),
    url("", "0"),
    url("", "x"),
    url("?kind=other"),
    url("?offset=-1"),
    url("?offset=abc"),
  ])("不正な指定は 400: %s", async (u) => {
    const res = await app().request(u, { headers: auth });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
  });

  test("パスの .. は URL の段階で解決され、ログの外には届かない", async () => {
    const res = await app().request("/api/runs/../tasks/a/attempts/1/log", { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "not_found" } });
  });

  test("トークンがなければ 401", async () => {
    expect((await app().request(url())).status).toBe(401);
  });
});

/** SSE の応答を読み、event: end が来るまでのメッセージを返す */
async function readSse(res: Response, onMessage?: (m: { event: string; data: string; id?: string }) => void) {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const messages: { event: string; data: string; id?: string }[] = [];
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return messages;
    buf += decoder.decode(value, { stream: true });
    let i = buf.indexOf("\n\n");
    while (i >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const m: { event: string; data: string; id?: string } = { event: "message", data: "" };
      for (const line of block.split("\n")) {
        if (line.startsWith("event: ")) m.event = line.slice(7);
        else if (line.startsWith("data: ")) m.data += line.slice(6);
        else if (line.startsWith("id: ")) m.id = line.slice(4);
      }
      messages.push(m);
      onMessage?.(m);
      if (m.event === "end") {
        await reader.cancel();
        return messages;
      }
      i = buf.indexOf("\n\n");
    }
  }
}

describe("GET .../log?follow=1", () => {
  test("HEAD では追従を始めない", async () => {
    await writeLog("abc");
    const res = await app().request(url("?follow=1"), { method: "HEAD", headers: auth });
    expect(res.status).toBe(405);
  });

  test("追記分を流し、試行が終わったら end を送って閉じる", async () => {
    const file = await writeLog("one\n");
    const res = await app().request(url("?follow=1"), { headers: auth });
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);

    let appended = false;
    const messages = await readSse(res, (m) => {
      if (m.event === "log" && !appended) {
        appended = true;
        void (async () => {
          await appendFile(file, "two\n");
          await new Promise((r) => setTimeout(r, 150));
          await appendFile(file, "three\n");
          store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
        })();
      }
    });
    const logs = messages.filter((m) => m.event === "log").map((m) => JSON.parse(m.data) as { text: string });
    expect(logs.map((l) => l.text).join("")).toBe("one\ntwo\nthree\n");
    // 試行は閉じたが、ログの状態は記録されていない (unknown)。ファイルはある
    expect(messages.at(-1)?.event).toBe("end");
    expect(JSON.parse(messages.at(-1)?.data ?? "")).toEqual({ offset: 14, state: "unknown", missing: false });
    // id は次に読む位置。再接続のときに Last-Event-ID として送る
    expect(messages.filter((m) => m.event === "log").at(-1)?.id).toBe("14");
  });

  test("Last-Event-ID の位置から続け、終わった試行はすぐ end になる", async () => {
    await writeLog("one\ntwo\n");
    store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    const res = await app().request(url("?follow=1"), { headers: { ...auth, "Last-Event-ID": "4" } });
    const messages = await readSse(res);
    expect(messages.map((m) => m.event)).toEqual(["log", "end"]);
    expect(JSON.parse(messages[0]?.data ?? "")).toEqual({ text: "two\n", offset: 8 });
  });

  test("ログがまだなくても待ち、できたら流す", async () => {
    const res = await app().request(url("?kind=verify&follow=1"), { headers: auth });
    setTimeout(async () => {
      await writeLog("checked\n", "verify");
      store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    }, 100);
    const messages = await readSse(res);
    expect(messages.map((m) => m.event)).toEqual(["log", "end"]);
  });
});

describe("ログの状態", () => {
  const ended = "2026-12-20T10:01:00.000Z";
  const endOf = async (q: string) => {
    const messages = await readSse(await app().request(url(q), { headers: auth }));
    expect(messages.at(-1)?.event).toBe("end");
    return JSON.parse(messages.at(-1)?.data ?? "") as Record<string, unknown>;
  };

  test("試行の JSON に、エージェントと検証のログの状態が入る", async () => {
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "incomplete", reason: "ENOSPC: no space left on device" },
      verifyLog: { state: "complete" },
      endedAt: ended,
    });
    const res = await app().request("/api/runs/run-1", { headers: auth });
    const body = (await res.json()) as { run: { tasks: { attempts: unknown[] }[] } };
    expect(body.run.tasks[0]?.attempts[0]).toMatchObject({
      agentLog: { state: "incomplete", reason: "ENOSPC: no space left on device" },
      verifyLog: { state: "complete" },
    });
  });

  test("通常の取得は、完全・欠けたかもしれない・途中まで・分からないを X-Log-State で区別する", async () => {
    await writeLog("agent\n");
    await writeLog("verify\n", "verify");
    const state = async (q = "") => {
      const res = await app().request(url(q), { headers: auth });
      expect(res.status).toBe(200);
      return res.headers.get("x-log-state");
    };
    // 書き出しを終える前は、分からない
    expect(await state()).toBe("unknown");
    expect(await state("?kind=verify")).toBe("unknown");

    store.updateAttempt("run-1", "a", 1, { agentLog: { state: "complete" } });
    expect(await state()).toBe("complete");
    // 種類ごとに別々に返す
    expect(await state("?kind=verify")).toBe("unknown");

    store.updateAttempt("run-1", "a", 1, { verifyLog: { state: "incomplete", reason: "EIO" } });
    expect(await state("?kind=verify")).toBe("incomplete");
    // 書き込みの失敗のあとで読むのも打ち切ったら、cut に上がる
    store.updateAttempt("run-1", "a", 1, {
      verifyLog: { state: "cut", reason: "子が残った" },
      endedAt: ended,
    });
    expect(await state("?kind=verify")).toBe("cut");
    expect(await state()).toBe("complete");
  });

  test("試行が閉じていても、状態の記録がなければ complete とは返さない", async () => {
    // 途中で親が落ちた試行や、状態を記録する前の版で動かした試行
    await writeLog("agent\n");
    store.closeRun("run-1", ended);
    const res = await app().request(url(), { headers: auth });
    expect(res.headers.get("x-log-state")).toBe("unknown");
    expect(await endOf("?follow=1")).toEqual({ offset: 6, state: "unknown", missing: false });
  });

  test("追従の end に、ログの状態と理由が入る", async () => {
    await writeLog("agent\n");
    await writeLog("verify\n", "verify");
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "incomplete", reason: "ENOSPC: no space left on device" },
      verifyLog: { state: "complete" },
      endedAt: ended,
    });
    expect(await endOf("?follow=1")).toEqual({
      offset: 6,
      state: "incomplete",
      reason: "ENOSPC: no space left on device",
      missing: false,
    });
    expect(await endOf("?kind=verify&follow=1")).toEqual({ offset: 7, state: "complete", missing: false });
  });

  test("追従の end で、途中まで (cut) を書き込みの失敗 (incomplete) と区別できる", async () => {
    await writeLog("agent\n");
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "cut", reason: "子が残った" },
      endedAt: ended,
    });
    expect(await endOf("?follow=1")).toEqual({
      offset: 6,
      state: "cut",
      reason: "子が残った",
      missing: false,
    });
  });

  test("追従している間に記録された状態も、end に入る", async () => {
    const file = await writeLog("one\n");
    const res = await app().request(url("?follow=1"), { headers: auth });
    let marked = false;
    const messages = await readSse(res, (m) => {
      if (m.event !== "log" || marked) return;
      marked = true;
      void (async () => {
        store.updateAttempt("run-1", "a", 1, { agentLog: { state: "incomplete", reason: "EIO" } });
        await appendFile(file, "two\n");
        store.updateAttempt("run-1", "a", 1, { agentLog: { state: "complete" }, endedAt: ended });
      })();
    });
    expect(JSON.parse(messages.at(-1)?.data ?? "")).toEqual({
      offset: 8,
      state: "incomplete",
      reason: "EIO",
      missing: false,
    });
  });

  test("ログのファイルがない試行の追従は、end でファイルがないことを伝える", async () => {
    // エージェントのログは開けなかった。検証は動かしていない
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "incomplete", reason: "EACCES: permission denied" },
      endedAt: ended,
    });
    const messages = await readSse(await app().request(url("?follow=1"), { headers: auth }));
    expect(messages.map((m) => m.event)).toEqual(["end"]);
    expect(JSON.parse(messages[0]?.data ?? "")).toEqual({
      offset: 0,
      state: "incomplete",
      reason: "EACCES: permission denied",
      missing: true,
    });
    expect(await endOf("?kind=verify&follow=1")).toEqual({ offset: 0, state: "unknown", missing: true });
    // 通常の取得は、これまでどおり log_not_found
    const res = await app().request(url(), { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "log_not_found" } });
  });

  test("ログの置き場を作れなかった試行も、ファイルがないものとして答える", async () => {
    // 実行のディレクトリの場所にファイルがあると、ログを開くときのエラーは ENOENT ではなく ENOTDIR になる
    const runDir = path.dirname(path.dirname(attemptLogPath(repo, "run-1", "a", 1, "agent")));
    await rm(runDir, { recursive: true, force: true });
    await mkdir(path.dirname(runDir), { recursive: true });
    await writeFile(runDir, "");
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "incomplete", reason: "ENOTDIR: not a directory" },
      endedAt: ended,
    });
    const res = await app().request(url(), { headers: auth });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "log_not_found" } });
    expect(await endOf("?follow=1")).toEqual({
      offset: 0,
      state: "incomplete",
      reason: "ENOTDIR: not a directory",
      missing: true,
    });
  });

  test("追従の途中でファイルが消えたときも、end でファイルがないことを伝える", async () => {
    const file = await writeLog("one\n");
    const res = await app().request(url("?follow=1"), { headers: auth });
    let removed = false;
    const messages = await readSse(res, (m) => {
      if (m.event !== "log" || removed) return;
      removed = true;
      void (async () => {
        await rm(file);
        store.updateAttempt("run-1", "a", 1, { agentLog: { state: "complete" }, endedAt: ended });
      })();
    });
    expect(JSON.parse(messages.at(-1)?.data ?? "")).toEqual({ offset: 4, state: "complete", missing: true });
  });
});

describe("途中で切れた文字", () => {
  // エージェントが文字の途中で止められると、ログの最後が文字の途中で終わることがある
  const partial = Buffer.concat([Buffer.from("done\n"), Buffer.from("あ").subarray(0, 2)]);

  test("試行の途中なら続きを待ち、終わっていれば最後まで返す", async () => {
    const file = attemptLogPath(repo, "run-1", "a", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, partial);

    const running = await app().request(url(), { headers: auth });
    expect(await running.text()).toBe("done\n");
    expect(running.headers.get("x-log-offset")).toBe("5");

    store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    const ended = await app().request(url("?offset=5"), { headers: auth });
    expect(await ended.text()).toBe("\uFFFD");
    expect(ended.headers.get("x-log-offset")).toBe("7");
    expect(ended.headers.get("x-log-size")).toBe("7");
  });

  test("追従でも、end の前に最後まで送る", async () => {
    const file = attemptLogPath(repo, "run-1", "a", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, partial);
    store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    const messages = await readSse(await app().request(url("?follow=1"), { headers: auth }));
    expect(messages.at(-1)?.event).toBe("end");
    expect(JSON.parse(messages.at(-1)?.data ?? "")).toMatchObject({ offset: 7 });
  });
});

describe("ログを読む権限がないとき", () => {
  // テストは root で動くこともあり、権限を外しても読めてしまうので、開く処理を差し替えて EACCES を起こす
  const denied = (file: string) =>
    Object.assign(new Error(`EACCES: permission denied, open '${file}'`), { code: "EACCES", path: file });
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  const denyLogs = () => {
    const real = fsPromises.open;
    spy = vi
      .spyOn(fsPromises, "open")
      .mockImplementation(((file: string, ...rest: unknown[]) =>
        String(file).endsWith(".log")
          ? Promise.reject(denied(String(file)))
          : (real as (...a: unknown[]) => unknown)(file, ...rest)) as typeof fsPromises.open);
    // 名前付きで取り込んだ側 (logs.ts の open) にも差し替えを届ける
    syncBuiltinESMExports();
  };
  afterEach(() => {
    spy?.mockRestore();
    spy = undefined;
    syncBuiltinESMExports();
  });
  const guarded = (errors: unknown[]) =>
    createApp({
      ...idle,
      token: TOKEN,
      store,
      info: { version: "0", repo, pid: 1 },
      logPollMs: 50,
      logError: (e) => errors.push(e),
    });

  test("通常の取得は、ないことにはせず 500 を返し、応答にパスを入れない", async () => {
    // ログの失敗を記録した試行でも、ファイルがあるかどうかは確かめられないので log_not_found にはしない
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "incomplete", reason: "EACCES: permission denied" },
      endedAt: "2026-12-20T10:01:00.000Z",
    });
    denyLogs();
    const errors: unknown[] = [];
    const res = await guarded(errors).request(url(), { headers: auth });
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ error: { code: "internal_error" } });
    expect(body).not.toContain(repo);
    expect(body).not.toContain("EACCES");
    // 理由は daemon の側に残す
    expect(errors).toHaveLength(1);
    expect((errors[0] as NodeJS.ErrnoException).code).toBe("EACCES");
  });

  test("追従は、missing の end にはせず event: error を送って閉じ、応答にパスを入れない", async () => {
    store.updateAttempt("run-1", "a", 1, {
      agentLog: { state: "incomplete", reason: "EACCES: permission denied" },
      endedAt: "2026-12-20T10:01:00.000Z",
    });
    denyLogs();
    const errors: unknown[] = [];
    const res = await guarded(errors).request(url("?follow=1"), { headers: auth });
    const text = await res.text();
    expect(text).toContain("event: error");
    expect(text).toContain("internal_error");
    expect(text).not.toContain("event: end");
    expect(text).not.toContain(repo);
    expect(text).not.toContain("EACCES");
    expect(errors).toHaveLength(1);
  });
});

describe("追従のエラーと範囲外の位置", () => {
  test("読み出しに失敗したら、記録して event: error を送って閉じる", async () => {
    await writeLog("x\n");
    const errors: unknown[] = [];
    let calls = 0;
    const flaky = {
      storedConfig: () => undefined,
      listRuns: () => [],
      getRun: (id: string) => {
        // ルートでの確認は通し、追従の中で失敗させる
        if (++calls > 1) throw new Error("database is locked");
        return store.getRun(id);
      },
    };
    const broken = createApp({
      ...idle,
      token: TOKEN,
      store: flaky,
      info: { version: "0", repo, pid: 1 },
      logPollMs: 50,
      logError: (e) => errors.push(e),
    });
    const res = await broken.request(url("?follow=1"), { headers: auth });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text).toContain("event: error");
    expect(text).toContain("internal_error");
    expect(errors).toHaveLength(1);
  });

  test("1 回の読み直しでは、そのときの末尾までを送り、あとの追記は次の読み直しで送る", async () => {
    const file = await writeLog("0");
    let cycles = 0;
    const counting = {
      storedConfig: () => undefined,
      listRuns: () => [],
      getRun: (id: string) => {
        cycles++;
        return store.getRun(id);
      },
    };
    const counted = createApp({
      ...idle,
      token: TOKEN,
      store: counting,
      info: { version: "0", repo, pid: 1 },
      logPollMs: 50,
    });
    const res = await counted.request(url("?follow=1"), { headers: auth });
    cycles = 0; // ルートでの確認の分は数えない
    let logs = 0;
    const messages = await readSse(res, (m) => {
      if (m.event !== "log") return;
      logs++;
      // 送られたらすぐに書き足す。同じ読み直しの中では読まれないはず
      if (logs < 5) appendFileSync(file, String(logs));
      else store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    });
    expect(
      messages
        .filter((m) => m.event === "log")
        .map((m) => JSON.parse(m.data).text)
        .join(""),
    ).toBe("01234");
    expect(cycles).toBeGreaterThanOrEqual(logs);
  });

  test("記録 (logError) も失敗したときも、event: error を送って閉じる", async () => {
    await writeLog("x\n");
    let calls = 0;
    const flaky = {
      storedConfig: () => undefined,
      listRuns: () => [],
      getRun: (id: string) => {
        if (++calls > 1) throw new Error("database is locked");
        return store.getRun(id);
      },
    };
    const broken = createApp({
      ...idle,
      token: TOKEN,
      store: flaky,
      info: { version: "0", repo, pid: 1 },
      logPollMs: 50,
      logError: () => {
        throw new Error("log is gone");
      },
    });
    const messages = await readSse(await broken.request(url("?follow=1"), { headers: auth }));
    expect(messages.map((m) => m.event)).toEqual(["error"]);
    expect(messages[0]?.data).toContain("internal_error");
  });

  test("末尾より先を指定しても、位置を戻すイベントは送らない", async () => {
    await writeLog("abc");
    store.updateAttempt("run-1", "a", 1, { endedAt: "2026-12-20T10:01:00.000Z" });
    const messages = await readSse(await app().request(url("?follow=1&offset=100"), { headers: auth }));
    expect(messages.map((m) => m.event)).toEqual(["end"]);
  });
});

describe("ログの読み出し", () => {
  test("UTF-8 の文字の途中では切らない", async () => {
    const buf = Buffer.from("aあ", "utf8"); // a + 3 バイト
    expect(utf8Boundary(buf)).toBe(4);
    expect(utf8Boundary(buf.subarray(0, 3))).toBe(1);
    expect(utf8Boundary(buf.subarray(0, 2))).toBe(1);
    expect(utf8Boundary(Buffer.from("😀", "utf8").subarray(0, 3))).toBe(0);

    const file = await writeLog("aあい");
    const first = await readLogChunk(file, 0, 3);
    expect(first).toEqual({ text: "a", next: 1, size: 7 });
    const second = await readLogChunk(file, 1, 6);
    expect(second).toEqual({ text: "あい", next: 7, size: 7 });
  });

  test("上限を超える分は次の読み出しに回す", async () => {
    const file = await writeLog("x".repeat(10));
    expect(await readLogChunk(file, 0, 4)).toEqual({ text: "xxxx", next: 4, size: 10 });
    expect(await readLogChunk(path.join(repo, "nope.log"), 0)).toBeUndefined();
  });

  test("ID に使えるのは英数字と . _ -", () => {
    expect(isSafeId("20261220-101010-abcd")).toBe(true);
    expect(isSafeId("task.v2_x")).toBe(true);
    for (const bad of ["", "..", "a..b", ".hidden", "a/b", "a\\b", "-x"])
      expect(isSafeId(bad), bad).toBe(false);
  });
});

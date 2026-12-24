import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import { connect, type Socket } from "node:net";
import path from "node:path";
import { attemptLogPath } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sseReader } from "../../api/test/helpers.ts";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { initRepo } from "./helpers.ts";

let repo: string;
let daemon: Daemon;
let auth: Record<string, string>;

beforeEach(async () => {
  repo = await initRepo();
  daemon = await startDaemon({ repo, killGraceMs: 200, log: () => {} });
  auth = { Authorization: `Bearer ${daemon.info.token}` };
});
afterEach(async () => {
  await daemon.stop();
});

const yaml = (run: string, extra = "") =>
  `${extra}tasks:\n  - id: a\n    prompt: やって\n    agent: command\n    retries: 0\nagents:\n  command:\n    run: ${JSON.stringify(run)}\n`;

const submit = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${daemon.url}/api/runs`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

async function events(q = "", headers: Record<string, string> = {}) {
  const res = await fetch(`${daemon.url}/api/events${q}`, { headers: { ...auth, ...headers } });
  expect(res.status).toBe(200);
  return sseReader(res);
}

/** run.finished まで読んで、イベントの種類を返す */
async function untilFinished(sse: ReturnType<typeof sseReader>, runId: string) {
  const seen: { event: string; id: string; data: Record<string, unknown> }[] = [];
  for (;;) {
    const message = await sse.nextEvent();
    if (!message) throw new Error("run.finished の前に閉じられました");
    if (message.event === "ready" || message.event === "reset") continue;
    const data = JSON.parse(message.data ?? "{}") as Record<string, unknown>;
    seen.push({ event: message.event ?? "", id: message.id ?? "", data });
    if (message.event === "run.finished" && data.runId === runId) return seen;
  }
}

describe("再実行", () => {
  const KEY = "rerun-key-0123456789";
  const rerun = (runId: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    fetch(`${daemon.url}/api/runs/${runId}/rerun`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  const idOf = async (res: Response) => ((await res.json()) as { runId: string }).runId;
  const codeOf = async (res: Response) => [
    res.status,
    ((await res.json()) as { error: { code: string } }).error.code,
  ];
  const finished = (runId: string) =>
    vi.waitFor(() => expect(daemon.store.getRun(runId)?.status).not.toBe("running"), { timeout: 10_000 });

  test("終わった実行を動かし直し、参照用のトークンでは断る", async () => {
    const first = await idOf(await submit({ config: yaml("echo a > a.txt") }));
    await finished(first);
    const read = { Authorization: `Bearer ${daemon.info.readToken}` };
    expect(await codeOf(await rerun(first, {}, read))).toEqual([403, "forbidden"]);
    expect(await codeOf(await rerun("nope"))).toEqual([404, "run_not_found"]);
    expect(await codeOf(await rerun(first, { tasks: ["nope"] }))).toEqual([400, "unknown_task"]);
    expect(daemon.store.listRuns()).toHaveLength(1);

    const again = await idOf(await rerun(first, { tasks: ["a"] }));
    await finished(again);
    const res = await fetch(`${daemon.url}/api/runs/${again}`, { headers: read });
    const { run } = (await res.json()) as { run: Record<string, unknown> };
    expect(run).toMatchObject({
      id: again,
      rerunOf: first,
      rerunnable: true,
      tasks: [{ id: "a", status: "passed", prompt: "やって" }],
    });
    // 残した設定そのものは出さない
    expect(JSON.stringify(run)).not.toContain("echo a > a.txt");
  });

  test("動いている実行は 409", async () => {
    const running = await idOf(await submit({ config: yaml("exec sleep 30") }));
    expect(await codeOf(await rerun(running))).toEqual([409, "run_not_finished"]);
  });

  test("同じキーでは 1 つだけ動かし、元の実行を再実行できなくなっていても、前の実行 ID を返す", async () => {
    const first = await idOf(await submit({ config: yaml("echo a > a.txt") }));
    await finished(first);
    const key = { "Idempotency-Key": KEY };
    const both = await Promise.all([rerun(first, {}, key), rerun(first, {}, key)]);
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    const [one, two] = await Promise.all(both.map(idOf));
    expect(two).toBe(one);
    daemon.store.db.prepare("DELETE FROM run_configs WHERE run_id = ?").run(first);
    const replayed = await rerun(first, {}, key);
    expect(replayed.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await idOf(replayed)).toBe(one);
    expect(daemon.store.listRuns()).toHaveLength(2);
  });

  test("再実行に使ったキーを、投入や、違う再実行に使い回せない。逆も同じ", async () => {
    const config = yaml("echo a > a.txt");
    const submitKey = { "Idempotency-Key": "submit-key-0123456789" };
    const first = await idOf(await submit({ config }, submitKey));
    await finished(first);
    const key = { "Idempotency-Key": KEY };
    const again = await idOf(await rerun(first, {}, key));
    await finished(again);
    for (const res of [
      await submit({ config }, key),
      await rerun(again, {}, key),
      await rerun(first, { tasks: ["a"] }, key),
      await rerun(first, {}, submitKey),
    ]) {
      expect(await codeOf(res)).toEqual([422, "idempotency_key_reused"]);
    }
    expect(daemon.store.listRuns()).toHaveLength(2);
  });
});

describe("daemon の API", () => {
  test("投入した実行のイベントが、run.finished まで SSE で届く", async () => {
    const sse = await events();
    expect(await sse.nextEvent()).toMatchObject({ event: "ready" });

    const res = await submit({ config: yaml("echo a > a.txt"), taskFile: "k.yaml" });
    expect(res.status).toBe(202);
    const { runId } = (await res.json()) as { runId: string };

    const seen = await untilFinished(sse, runId);
    expect(seen.map((e) => e.event)).toEqual([
      "run.started",
      "task.attempt",
      "task.finished",
      "run.finished",
    ]);
    expect(seen.at(-1)?.data).toMatchObject({ runId, status: "completed" });
    // id は、起動の印と連番 (data の seq と同じ)
    expect(seen.map((e) => e.id)).toEqual(seen.map((e) => `${daemon.hub.epoch}-${e.data.seq}`));
    await sse.cancel();

    const run = await (await fetch(`${daemon.url}/api/runs/${runId}`, { headers: auth })).json();
    expect(run).toMatchObject({ run: { id: runId, status: "completed", taskFile: `${repo}/k.yaml` } });
  });

  test("同じ Idempotency-Key で送り直すと、daemon を再起動したあとでも前の実行 ID を返し、違う内容は断る", async () => {
    const key = { "Idempotency-Key": "0b0e7a52-6d0c-4d43-8a57-0c8f3a3c2f10" };
    const body = { config: yaml("echo a > a.txt"), taskFile: "k.yaml" };
    // 2 つ同時に届いても、登録は 1 つ
    const both = await Promise.all([submit(body, key), submit(body, key)]);
    expect(both.map((r) => r.status)).toEqual([202, 202]);
    const ids = await Promise.all(both.map(async (r) => ((await r.json()) as { runId: string }).runId));
    expect(ids[0]).toBe(ids[1]);
    expect(both.filter((r) => r.headers.get("Idempotency-Replayed") === "true")).toHaveLength(1);
    await daemon.manager.wait(ids[0] ?? "");

    await daemon.stop();
    daemon = await startDaemon({ repo, killGraceMs: 200, log: () => {} });
    auth = { Authorization: `Bearer ${daemon.info.token}` };
    const again = await submit(body, key);
    expect(again.status).toBe(202);
    expect(again.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await again.json()).toEqual({ runId: ids[0] });

    const different = await submit({ ...body, config: yaml("echo b > b.txt") }, key);
    expect(different.status).toBe(422);
    expect(await different.json()).toMatchObject({
      error: { code: "idempotency_key_reused", message: expect.stringContaining(ids[0] ?? "") },
    });
    expect(daemon.store.listRuns()).toHaveLength(1);
  });

  test("動いている実行を runId で購読でき、run.finished まで届く", async () => {
    const res = await submit({ config: yaml("sleep 0.3") });
    const { runId } = (await res.json()) as { runId: string };
    // 動いている間に購読する (この daemon が動かしていない実行は 409 で断るので、動かしている実行は通ることを確かめる)
    const sse = await events(`?runId=${runId}`);
    expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
    expect(daemon.manager.active()).toContain(runId);
    const seen = await untilFinished(sse, runId);
    expect(seen.at(-1)?.data).toMatchObject({ runId, status: "completed" });
    await sse.cancel();
  });

  test("切断のあと、Last-Event-ID で続きから受け取れる", async () => {
    const first = await events();
    await first.nextEvent();
    const { runId } = (await (await submit({ config: yaml("echo a > a.txt") })).json()) as { runId: string };
    const started = await first.nextEvent();
    expect(started).toMatchObject({ event: "run.started" });
    await first.cancel();
    await daemon.manager.wait(runId);

    const second = await events(`?runId=${runId}`, { "Last-Event-ID": started?.id ?? "" });
    const rest = await untilFinished(second, runId);
    expect(rest.map((e) => e.event)).toEqual(["task.attempt", "task.finished", "run.finished"]);
    await second.cancel();
  });

  test("取り消すと 202 で、実行は interrupted で終わる。終わったあとは 409", async () => {
    const sse = await events();
    await sse.nextEvent();
    const { runId } = (await (await submit({ config: yaml("exec sleep 30") })).json()) as { runId: string };
    // エージェントが動き始めてから取り消す
    for (;;) {
      const message = await sse.nextEvent();
      if (!message) throw new Error("task.attempt の前に閉じられました");
      if (message.event === "task.attempt") break;
    }
    const cancel = () => fetch(`${daemon.url}/api/runs/${runId}/cancel`, { method: "POST", headers: auth });
    const detail = async () => {
      const res = await fetch(`${daemon.url}/api/runs/${runId}`, { headers: auth });
      return ((await res.json()) as { run: object }).run;
    };
    expect(await detail()).not.toHaveProperty("cancelling");
    const res = await cancel();
    expect(res.status).toBe(202);
    const seen = await untilFinished(sse, runId);
    // ほかの画面も、タスクが止まる前に知ることができる
    expect(seen.map((e) => e.event)).toEqual(["run.cancelling", "task.finished", "run.finished"]);
    expect(seen.at(-1)?.data).toMatchObject({ status: "interrupted" });
    expect(await detail()).not.toHaveProperty("cancelling");
    await sse.cancel();
    await daemon.manager.wait(runId);

    const again = await cancel();
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: { code: "run_not_running" } });
  });

  test("参照用のトークンでは、イベントとログを読めるが、投入と取り消しはできない", async () => {
    const read = { Authorization: `Bearer ${daemon.info.readToken}` };
    const health = await fetch(`${daemon.url}/api/health`, { headers: read });
    expect(await health.json()).toMatchObject({ ok: true, scope: "read", repo });

    // 投入は断られ、実行は作られない
    const refused = await fetch(`${daemon.url}/api/runs`, {
      method: "POST",
      headers: { ...read, "Content-Type": "application/json" },
      body: JSON.stringify({ config: yaml("echo a > a.txt") }),
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: { code: "forbidden" } });
    expect(daemon.store.listRuns()).toEqual([]);

    // すべてを許すトークンで投入した実行を、参照用のトークンで見る
    const res = await fetch(`${daemon.url}/api/events`, { headers: read });
    expect(res.status).toBe(200);
    const sse = sseReader(res);
    expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
    const { runId } = (await (await submit({ config: yaml("echo hello; exec sleep 30") })).json()) as {
      runId: string;
    };
    for (;;) {
      const message = await sse.nextEvent();
      if (!message) throw new Error("task.attempt の前に閉じられました");
      if (message.event === "task.attempt") break;
    }

    // 取り消しは断られ、実行は動き続ける
    const cancel = (headers: Record<string, string>) =>
      fetch(`${daemon.url}/api/runs/${runId}/cancel`, { method: "POST", headers });
    const denied = await cancel(read);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { code: "forbidden" } });
    expect(daemon.manager.active()).toContain(runId);

    const list = await fetch(`${daemon.url}/api/runs`, { headers: read });
    expect(await list.json()).toMatchObject({ runs: [{ id: runId, status: "running" }] });

    // ログを追う。エージェントの出力が届く
    const log = await fetch(`${daemon.url}/api/runs/${runId}/tasks/a/attempts/1/log?follow=1`, {
      headers: read,
    });
    expect(log.status).toBe(200);
    const logSse = sseReader(log);
    const first = await logSse.nextEvent();
    expect(first).toMatchObject({ event: "log" });
    expect(JSON.parse(first?.data ?? "{}")).toMatchObject({ text: expect.stringContaining("hello") });

    expect((await cancel(auth)).status).toBe(202);
    const seen = await untilFinished(sse, runId);
    expect(seen.at(-1)?.data).toMatchObject({ runId, status: "interrupted" });
    await sse.cancel();
    await logSse.cancel();
    await daemon.manager.wait(runId);

    const plain = await fetch(`${daemon.url}/api/runs/${runId}/tasks/a/attempts/1/log`, { headers: read });
    expect(plain.status).toBe(200);
    expect(await plain.text()).toContain("hello");
    const run = await fetch(`${daemon.url}/api/runs/${runId}`, { headers: read });
    expect(await run.json()).toMatchObject({ run: { id: runId, status: "interrupted" } });
  });

  test("タスクファイルが正しくなければ 400 で、実行を作らない", async () => {
    const res = await submit({ config: "tasks: []\n" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_config" } });
    expect(daemon.store.listRuns()).toEqual([]);
  });

  test("ベースのコミットがなければ 400 で、実行を作らない", async () => {
    const res = await submit({ config: yaml("echo a", "base: no-such-branch\n") });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_config" } });
    expect(daemon.store.listRuns()).toEqual([]);
  });

  test("担当と違うリポジトリのタスクファイルは 400", async () => {
    const other = await initRepo();
    const res = await submit({ config: yaml("echo a", `repo: ${JSON.stringify(other)}\n`) });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "repo_mismatch" } });
  });

  test("停止を始めた daemon は 503 で断る", async () => {
    // 動いている実行があると、停止はその終わりを待つ。その間に投入する
    const { runId } = (await (await submit({ config: yaml("exec sleep 30") })).json()) as { runId: string };
    const stopping = daemon.manager.shutdown();
    const res = await submit({ config: yaml("echo a") });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: "daemon_stopping" } });
    await stopping;
    expect(daemon.store.getRun(runId)?.status).toBe("interrupted");
  });

  /** 混んだマシンでも待ちきれるように、長めにする */
  const WAIT = { timeout: 10_000 };

  test("SSE の上限は、本物の接続がどう切れても戻る (応答の前、読まずに、途中で)", async () => {
    await daemon.stop();
    daemon = await startDaemon({ repo, log: () => {}, streamLimits: { total: 2, read: 1 } });
    const { port, readToken } = daemon.info;
    const headers = { Authorization: `Bearer ${readToken}` };
    const get = () => fetch(`${daemon.url}/api/events`, { headers });
    const raw = `GET /api/events HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${readToken}\r\n\r\n`;
    for (const how of ["応答の前", "FIN", "RST"]) {
      const socket = connect(port, "127.0.0.1");
      socket.on("error", () => {});
      await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
      if (how === "応答の前") {
        socket.write(raw, () => socket.destroy());
        await new Promise((resolve) => socket.once("close", resolve));
      } else {
        const answered = new Promise((resolve) => socket.once("data", resolve));
        socket.write(raw);
        await answered;
        expect((await get()).status).toBe(429);
        if (how === "FIN") socket.destroy();
        else socket.resetAndDestroy();
      }
      const res = await vi.waitFor(async () => {
        const again = await get();
        expect(again.status, how).toBe(200);
        return again;
      }, WAIT);
      await res.body?.cancel();
      await vi.waitFor(() => expect(daemon.hub.subscriberCount).toBe(0), WAIT);
    }
  });

  /** 上限を付けて daemon を起動し直す */
  async function limited(streamLimits: { total: number; read: number; stallMs?: number }) {
    await daemon.stop();
    daemon = await startDaemon({ repo, log: () => {}, streamLimits });
    const { port, readToken } = daemon.info;
    const status = async () => {
      const res = await fetch(`${daemon.url}/api/events`, {
        headers: { Authorization: `Bearer ${readToken}` },
      });
      await res.body?.cancel();
      return res.status;
    };
    return {
      status,
      freed: () => vi.waitFor(async () => expect(await status()).toBe(200), { timeout: 10_000 }),
      request: (route: string) =>
        `GET ${route} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${readToken}\r\n\r\n`,
      open: async () => {
        const socket = connect(port, "127.0.0.1");
        socket.on("error", () => {});
        sockets.push(socket);
        await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
        return socket;
      },
    };
  }
  const sockets: Socket[] = [];
  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
  });

  /** 終わった試行のログを text にして、その追従のパスを返す。追従は、1 回で全部を渡して終わる */
  async function finishedLog(text: string): Promise<string> {
    const { runId } = (await (await submit({ config: yaml("true") })).json()) as { runId: string };
    await vi.waitFor(() => expect(daemon.store.getRun(runId)?.status).toBe("completed"), {
      timeout: 10_000,
    });
    await writeFile(attemptLogPath(repo, runId, "a", 1, "agent"), text);
    return `/api/runs/${runId}/tasks/a/attempts/1/log?follow=1`;
  }
  /** JSON では 6 倍 (\\u0001) の約 6 MB になり、読まない相手との間のバッファーには収まらない */
  const LARGE = "\u0001".repeat(1024 * 1024);

  /** 応答の始まりだけを受け取って、読むのをやめる */
  async function stall(socket: Socket, request: string) {
    const first = new Promise<string>((resolve) => {
      socket.once("data", (data) => {
        socket.pause();
        resolve(String(data));
      });
    });
    socket.write(request);
    expect(await first).toContain(" 200 ");
  }

  test("全部を渡し終えた追従でも、相手が受け取るまでは数えたままにし、受け取れば戻す", async () => {
    const route = await finishedLog(LARGE);
    const { open, request, status, freed } = await limited({ total: 2, read: 1 });
    const socket = await open();
    await stall(socket, request(route));
    // 渡し終えたら戻してしまう実装なら、この間に 200 になる
    const until = performance.now() + 1000;
    while (performance.now() < until) {
      expect(await status()).toBe(429);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    socket.resume();
    await freed();
    expect(socket.destroyed).toBe(false);
  });

  test("まったく受け取らない相手は、決めた時間で切って、数えた分を戻す", async () => {
    const route = await finishedLog(LARGE);
    const { open, request, freed } = await limited({ total: 2, read: 1, stallMs: 100 });
    const socket = await open();
    await stall(socket, request(route));
    await freed();
    // 切られているので、残りを読んでも、応答の終わりまでは届かない
    let rest = "";
    socket.on("data", (data) => {
      rest = (rest + data).slice(-100);
    });
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    socket.resume();
    await closed;
    expect(rest).not.toContain("event: end");
  });

  test("送るものがなくて静かなだけの接続は、その時間が過ぎても切らない", async () => {
    await limited({ total: 2, read: 1, stallMs: 20 });
    auth = { Authorization: `Bearer ${daemon.info.token}` };
    const sse = await events();
    expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
    await new Promise((resolve) => setTimeout(resolve, 300));
    daemon.hub.publish({ type: "task.verifying", runId: "r", at: "x", taskId: "a", attempt: 1 });
    expect(await sse.nextEvent()).toMatchObject({ event: "task.verifying" });
    await sse.cancel();
  });

  test("1 つの接続でまとめて頼んだ (パイプライン) 分も、接続が切れれば、待っていたものを含めて戻す", async () => {
    const { open, request, status } = await limited({ total: 4, read: 3 });
    const socket = await open();
    socket.write(request("/api/events").repeat(3));
    await vi.waitFor(() => expect(daemon.hub.subscriberCount).toBe(3), { timeout: 10_000 });
    expect(await status()).toBe(429);
    socket.destroy();
    await vi.waitFor(() => expect(daemon.hub.subscriberCount).toBe(0), { timeout: 10_000 });
    // 3 本とも戻っていれば、もう一度 3 本を同時に開ける
    const again = await Promise.all(
      [0, 1, 2].map(() =>
        fetch(`${daemon.url}/api/events`, { headers: { Authorization: `Bearer ${daemon.info.readToken}` } }),
      ),
    );
    expect(again.map((res) => res.status)).toEqual([200, 200, 200]);
    await Promise.all(again.map((res) => res.body?.cancel()));
  });

  test("同じ接続を使い回しても、1 回につき 1 本だけ数えて戻す", async () => {
    const route = await finishedLog("one\n");
    const { open, request, status, freed } = await limited({ total: 2, read: 1 });
    const socket = await open();
    let received = "";
    socket.on("data", (data) => {
      received += data;
    });
    // 上限は 1 本なので、前の分が戻っていなければ 429 になる
    for (let i = 0; i < 5; i++) {
      received = "";
      socket.write(request(route));
      await vi.waitFor(() => expect(received).toMatch(/\r\n0\r\n\r\n$|too_many_streams/), {
        timeout: 10_000,
      });
      expect(received).toContain("event: end");
    }
    await stall(socket, request("/api/events"));
    expect(await status()).toBe(429);
    socket.destroy();
    await freed();
  });

  describe("ふつうの接続の上限", () => {
    /** 切れたことを closed で見られる接続を開く */
    async function connection(request?: string) {
      const socket = connect(daemon.info.port, "127.0.0.1");
      sockets.push(socket);
      const state = { socket, received: "", closed: false };
      socket.on("error", () => {});
      // 切れたら、起きないことを待ち続けずに先へ進み、確認で失敗させる
      const closed = new Promise<void>((resolve) => {
        socket.on("close", () => {
          state.closed = true;
          resolve();
        });
      });
      await Promise.race([closed, new Promise<void>((resolve) => socket.once("connect", () => resolve()))]);
      if (request !== undefined) {
        // 応答の始まりだけを受け取って、読むのをやめる
        const answered = new Promise<void>((resolve) => {
          socket.once("data", (data) => {
            socket.pause();
            state.received = String(data);
            resolve();
          });
          socket.write(request);
        });
        await Promise.race([closed, answered]);
        expect(state.received).toContain(" 200 ");
      }
      return state;
    }
    type Connection = Awaited<ReturnType<typeof connection>>;
    /** 1 MiB の応答を続けて頼む。合わせると、読まない相手との間のバッファーには収まらない */
    const PIPELINED = 20;
    const get = (route: string, token: string) =>
      `GET ${route} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n\r\n`.repeat(PIPELINED);
    async function restart(options: {
      maxConnections?: number;
      connectionTimeoutMs?: number;
      webDir?: string;
    }) {
      await daemon.stop();
      daemon = await startDaemon({ repo, killGraceMs: 200, log: () => {}, ...options });
      auth = { Authorization: `Bearer ${daemon.info.token}` };
    }

    test("上限を超えると古いものから切り、すべてを許すトークンの操作はいつでも届く", async () => {
      const route = (await finishedLog(LARGE)).replace("?follow=1", "");
      await restart({ maxConnections: 4 });
      const { runId } = (await (await submit({ config: yaml("exec sleep 30") })).json()) as {
        runId: string;
      };
      // 参照用のトークンで応答を読まない接続と、トークンを示さない接続を、上限より多く溜める
      const unread: Connection[] = [];
      for (let i = 0; i < 6; i++) unread.push(await connection(get(route, daemon.info.readToken ?? "")));
      const silent: Connection[] = [];
      for (let i = 0; i < 6; i++) silent.push(await connection());
      const cancelled = await fetch(`${daemon.url}/api/runs/${runId}/cancel`, {
        method: "POST",
        headers: auth,
      });
      expect(cancelled.status).toBe(202);
      // 読むのをやめた側でも、溜まった分を読めば切れたことが分かる
      for (const { socket } of unread) socket.resume();
      const open = () => [...unread, ...silent].filter((c) => !c.closed).length;
      await vi.waitFor(() => expect(open()).toBeLessThanOrEqual(4), { timeout: 10_000 });
      // 切れたことが伝わる順番は決まっていない
      await vi.waitFor(() => expect(unread.every((c) => c.closed)).toBe(true), { timeout: 10_000 });
    });

    test("すべてを許すトークンの応答の途中と、SSE の接続は、上限を超えても切らない", async () => {
      const route = (await finishedLog(LARGE)).replace("?follow=1", "");
      await restart({ maxConnections: 3 });
      const full = await connection(get(route, daemon.info.token));
      const sse = await events("", { Authorization: `Bearer ${daemon.info.readToken}` });
      expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
      const silent: Connection[] = [];
      for (let i = 0; i < 8; i++) silent.push(await connection());
      await vi.waitFor(() => expect(silent.filter((c) => c.closed)).toHaveLength(7), { timeout: 10_000 });
      daemon.hub.publish({ type: "task.verifying", runId: "r", at: "x", taskId: "a", attempt: 1 });
      expect(await sse.nextEvent()).toMatchObject({ event: "task.verifying" });
      await sse.cancel();
      // 残りも最後まで届く
      full.socket.resume();
      await vi.waitFor(() => expect(full.socket.bytesRead).toBeGreaterThan(PIPELINED * LARGE.length), {
        timeout: 10_000,
      });
    });

    test("先に開いた接続でも、使っていれば、使っていないものから切る", async () => {
      await restart({ maxConnections: 2 });
      const used = await connection();
      const idle = await connection();
      const health = `GET /api/health HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${daemon.info.readToken}\r\n\r\n`;
      const answered = new Promise((resolve) => used.socket.once("data", resolve));
      used.socket.write(health);
      expect(String(await answered)).toContain(" 200 ");
      await connection();
      await vi.waitFor(() => expect(idle.closed || used.closed).toBe(true), { timeout: 10_000 });
      expect(used.closed).toBe(false);
    });

    test("画面のたくさんのファイルを、ブラウザと同じ 6 本の接続で受け取れる。パスで置き場の外には出られない", async () => {
      const webDir = path.join(repo, "ui");
      await mkdir(path.join(webDir, "assets"), { recursive: true });
      await writeFile(path.join(webDir, "index.html"), "INDEX");
      const names = Array.from({ length: 40 }, (_, i) => `/assets/f${i}-abc.js`);
      for (const name of names) await writeFile(path.join(webDir, name), name.repeat(5000));
      await restart({ maxConnections: 8, webDir });
      // 流れ続ける接続を開いたまま (画面が開いているとき) でも読める
      const sse = await events();
      expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
      const agent = new http.Agent({ keepAlive: true, maxSockets: 6 });
      const load = (route: string) =>
        new Promise<string>((resolve, reject) => {
          // http.get の path は、URL と違って正規化されずに、そのまま送られる
          http
            .get({ host: "127.0.0.1", port: daemon.info.port, path: route, agent }, (res) => {
              let text = "";
              res.setEncoding("utf8");
              res.on("data", (part) => {
                text += part;
              });
              res.on("end", () => resolve(text));
              res.on("error", reject);
            })
            .on("error", reject);
        });
      try {
        expect(await load("/")).toBe("INDEX");
        expect(await Promise.all(names.map(load))).toEqual(names.map((name) => name.repeat(5000)));
        for (const route of ["/../README.md", "/assets/../../README.md", "/..%2fREADME.md", "//README.md"]) {
          expect(await load(route)).not.toContain("# test");
        }
      } finally {
        agent.destroy();
        await sse.cancel();
      }
    });

    test("ふつうの応答を受け取らない相手は、決めた時間で切る", async () => {
      const route = (await finishedLog(LARGE)).replace("?follow=1", "");
      await restart({ connectionTimeoutMs: 500 });
      // 読むのをやめた側からは切れたことが見えないので、サーバーの側のソケットを見る
      const served: Socket[] = [];
      const onRequest = (message: unknown) => served.push((message as { socket: Socket }).socket);
      subscribe("http.server.request.start", onRequest);
      try {
        await connection(get(route, daemon.info.readToken ?? ""));
        expect(served.length).toBeGreaterThan(0);
        await vi.waitFor(() => expect(served[0]?.destroyed).toBe(true), { timeout: 10_000 });
      } finally {
        unsubscribe("http.server.request.start", onRequest);
      }
    });
  });

  test("daemon を止めると、止めた実行の run.finished まで送ってから end を送り、接続を閉じる", async () => {
    const sse = await events();
    await sse.nextEvent();
    const { runId } = (await (await submit({ config: yaml("exec sleep 30") })).json()) as { runId: string };
    for (;;) {
      const message = await sse.nextEvent();
      if (!message) throw new Error("task.attempt の前に閉じられました");
      if (message.event === "task.attempt") break;
    }
    const stopped = daemon.stop();
    const seen = await untilFinished(sse, runId);
    expect(seen.at(-1)?.data).toMatchObject({ status: "interrupted" });
    expect(await sse.nextEvent()).toMatchObject({ event: "end" });
    expect(await sse.next()).toBeUndefined();
    await stopped;
    expect(daemon.hub.subscriberCount).toBe(0);
  });

  test("end まで送り終えた接続は、猶予を待たずに閉じる", async () => {
    const sse = await events();
    await sse.nextEvent();
    const started = Date.now();
    const stopped = daemon.stop();
    expect(await sse.nextEvent()).toMatchObject({ event: "end" });
    await stopped;
    // 猶予は 1 秒。送り終えた接続が残っていても、それを待たない
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("読まれずに書き込みが止まった接続は、猶予のあとで切って止まる", async () => {
    const res = await fetch(`${daemon.url}/api/events`, { headers: auth });
    expect(res.status).toBe(200);
    // 本文を読まないまま、ソケットのバッファーに収まらない量 (約 90 MB) を流す。
    // 送る側は同じ文字列を指すイベントをためるだけなので、メモリーは使わない
    const reason = "x".repeat(100_000);
    for (let i = 0; i < 900; i++) {
      daemon.hub.publish({
        type: "task.retry",
        runId: "r",
        at: new Date().toISOString(),
        taskId: "a",
        attempt: 1,
        reason,
      });
    }
    const started = Date.now();
    await daemon.stop();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(900);
    expect(elapsed).toBeLessThan(5000);
    expect(daemon.hub.subscriberCount).toBe(0);
    await res.body?.cancel().catch(() => {});
  });
});

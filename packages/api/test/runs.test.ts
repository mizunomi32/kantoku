import {
  type OrchestratorEvent,
  parseConfig,
  RerunError,
  type RerunErrorCode,
  type RunConfig,
  Store,
  type Submission,
} from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EventHub } from "../../daemon/src/events.ts";
import { createApp } from "../src/app.ts";
import {
  MAX_PENDING_EVENTS,
  MAX_SUBMIT_BYTES,
  type RunControl,
  rerunDigest,
  submissionDigest,
} from "../src/runs.ts";
import { sseReader } from "./helpers.ts";

const TOKEN = "test-token_0123456789";
const auth = { Authorization: `Bearer ${TOKEN}` };
const json = { ...auth, "Content-Type": "application/json" };
const info = { version: "0.1.0", repo: "/repo", pid: 1234 };
const YAML =
  "tasks:\n  - id: a\n    prompt: やって\n    agent: command\nagents:\n  command:\n    run: echo a\n";

let store: Store;
let hub: EventHub;
let submitted: { config: RunConfig; taskFile: string; submission?: Submission }[];
let runs: RunControl;
let reruns: { runId: string; tasks?: string[]; submission?: Submission }[];
const active = new Set<string>();
const cancelling = new Set<string>();

function addRun(id: string, status: "running" | "completed" = "running", config?: RunConfig) {
  store.createRun({
    id,
    repo: "/repo",
    baseRef: "main",
    baseCommit: "abc123",
    taskFile: "/repo/kantoku.yaml",
    concurrency: 2,
    status: "running",
    startedAt: "2026-12-20T10:00:00.000Z",
    tasks: [{ id: "a", agent: "command", status: "pending", branch: `kantoku/${id}/a`, worktree: "/wt/a" }],
    ...(config ? { config } : {}),
  });
  if (status !== "running") store.closeRun(id, "2026-12-20T10:01:00.000Z");
}

beforeEach(() => {
  store = new Store(":memory:");
  hub = new EventHub(5);
  submitted = [];
  reruns = [];
  active.clear();
  cancelling.clear();
  runs = {
    submit: async (config, opts) => {
      submitted.push({ config, ...opts });
      return { runId: "run-new" };
    },
    rerun: async (runId, opts) => {
      reruns.push({ runId, ...opts });
      return { runId: "run-again" };
    },
    cancel: (runId) => active.delete(runId),
    manages: (runId) => active.has(runId),
    cancelling: (runId) => cancelling.has(runId),
  };
});
afterEach(() => store.close());

const app = (extra: { keepAliveMs?: number; logError?: (e: unknown) => void } = {}) =>
  createApp({ token: TOKEN, store, info, runs, events: hub, ...extra });

const post = (body: unknown, headers: Record<string, string> = json) =>
  app().request("/api/runs", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

/** いまの daemon (hub) が振る SSE の ID */
const id = (seq: number) => `${hub.epoch}-${seq}`;

const event = (runId: string, n = 0): OrchestratorEvent => ({
  type: "task.attempt",
  runId,
  at: "2026-12-20T10:00:00.000Z",
  taskId: "a",
  attempt: n,
  agent: "command",
});

describe("POST /api/runs", () => {
  test("YAML を検証して投入し、202 と実行 ID を返す", async () => {
    const res = await post({ config: YAML });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ runId: "run-new" });
    expect(submitted).toHaveLength(1);
    // 相対パスは担当リポジトリを基準に解決する
    expect(submitted[0]?.config).toMatchObject({ repo: "/repo", base: "HEAD", concurrency: 3 });
    expect(submitted[0]?.config.tasks.map((t) => t.id)).toEqual(["a"]);
    expect(submitted[0]?.taskFile).toBe("/repo/(api)");
  });

  test("taskFile は担当リポジトリを基準にし、concurrency は上書きする", async () => {
    const res = await post({ config: YAML, taskFile: "plans/k.yaml", concurrency: 7 });
    expect(res.status).toBe(202);
    expect(submitted[0]?.taskFile).toBe("/repo/plans/k.yaml");
    expect(submitted[0]?.config.concurrency).toBe(7);
  });

  test("Idempotency-Key は、内容のハッシュと一緒に渡す。付けなければ渡さない", async () => {
    const key = "A-valid_key-0123";
    expect((await post({ config: YAML }, { ...json, "Idempotency-Key": key })).status).toBe(202);
    expect((await post({ config: YAML })).status).toBe(202);
    expect(submitted[0]?.submission).toEqual({ key, digest: submissionDigest({ config: YAML }) });
    expect(submitted[1]).not.toHaveProperty("submission");
  });

  test("内容のハッシュは、どの項目が違っても変わる", () => {
    const digests = [
      { config: YAML },
      { config: `${YAML} ` },
      { config: YAML, taskFile: "a.yaml" },
      { config: YAML, taskFile: "b.yaml" },
      { config: YAML, concurrency: 2 },
      { config: YAML, concurrency: 3 },
    ].map(submissionDigest);
    expect(new Set(digests).size).toBe(digests.length);
  });

  test.each([
    ["空", ""],
    ["15 文字", "a".repeat(15)],
    ["129 文字", "a".repeat(129)],
    ["使えない文字", "0123456789abcdef!"],
    ["2 つつながった形", "0123456789abcdef, 0123456789abcdef"],
  ])("Idempotency-Key の形が正しくなければ 400 で、投入しない (%s)", async (_name, key) => {
    const res = await post({ config: YAML }, { ...json, "Idempotency-Key": key });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: "invalid_request", message: expect.stringContaining("Idempotency-Key") },
    });
    expect(submitted).toHaveLength(0);
  });

  test("トークンがなければ 401 で、投入しない", async () => {
    const res = await post({ config: YAML }, { "Content-Type": "application/json" });
    expect(res.status).toBe(401);
    expect(submitted).toHaveLength(0);
  });

  test.each([
    ["JSON でない", "{not json"],
    ["config がない", {}],
    ["config が文字列でない", { config: 1 }],
    ["知らないキーがある", { config: YAML, extra: true }],
    ["concurrency が範囲外", { config: YAML, concurrency: 0 }],
    ["本文が配列", [YAML]],
  ])("本文が正しくなければ 400 invalid_request (%s)", async (_name, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(submitted).toHaveLength(0);
  });

  test("タスクファイルの検証エラーは 400 で、ConfigError の文言をそのまま返す", async () => {
    const res = await post({ config: "tasks: []\n" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("invalid_config");
    expect(body.error.message).toContain("タスクファイルの内容が正しくありません");
    expect(body.error.message).toContain("tasks に 1 件以上のタスクを指定してください");
    expect(submitted).toHaveLength(0);
  });

  test("YAML として読めなければ 400 invalid_config", async () => {
    const res = await post({ config: "tasks: [\n" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_config" } });
  });

  test("本文が大きすぎれば 413", async () => {
    const res = await post({ config: "x".repeat(MAX_SUBMIT_BYTES) });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ error: { code: "payload_too_large" } });
    expect(submitted).toHaveLength(0);
  });

  test.each([
    ["DaemonClosedError", 503, "daemon_stopping"],
    ["RepoMismatchError", 400, "repo_mismatch"],
    ["GitError", 400, "invalid_config"],
  ])("submit の %s は %i %s で理由を返す", async (name, status, code) => {
    runs.submit = async () => {
      throw Object.assign(new Error("理由"), { name });
    };
    const res = await post({ config: YAML });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: "理由" } });
  });

  test("submit の想定外のエラーは 500 で、中身を返さずに記録する", async () => {
    const logError = vi.fn();
    runs.submit = async () => {
      throw new Error("secret detail");
    };
    const res = await app({ logError }).request("/api/runs", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ config: YAML }),
    });
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("secret");
    expect(logError).toHaveBeenCalledOnce();
  });
});

describe("POST /api/runs/:runId/rerun", () => {
  const KEY = "0123456789abcdef";
  const rerun = (body?: unknown, headers: Record<string, string> = {}) =>
    app().request("/api/runs/run-1/rerun", {
      method: "POST",
      headers: { ...json, ...headers },
      ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });

  test("本文を省くか tasks がなければ全部、あればそのタスクを頼み、202 と新しい実行 ID を返す", async () => {
    for (const res of [await rerun(), await rerun({}), await rerun({ tasks: ["a"] })]) {
      expect(res.status).toBe(202);
      expect(await res.json()).toEqual({ runId: "run-again" });
    }
    expect(reruns).toEqual([{ runId: "run-1" }, { runId: "run-1" }, { runId: "run-1", tasks: ["a"] }]);
  });

  test.each([
    ["空の tasks", { tasks: [] }],
    ["null の tasks", { tasks: null }],
    ["書き間違えたキー", { task: ["a"] }],
    ["文字列でない ID", { tasks: [1] }],
    ["配列の本文", []],
    ["JSON でない本文", "{"],
  ])("%s は 400 で、何も動かさない", async (_, body) => {
    const res = await rerun(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "invalid_request" } });
    expect(reruns).toEqual([]);
  });

  test("Idempotency-Key を、内容のハッシュと一緒に渡す。形が正しくなければ 400", async () => {
    await rerun({ tasks: ["a"] }, { "Idempotency-Key": KEY });
    expect(reruns[0]?.submission).toEqual({ key: KEY, digest: rerunDigest("run-1", { tasks: ["a"] }) });
    for (const key of ["", "short"]) {
      expect((await rerun({}, { "Idempotency-Key": key })).status).toBe(400);
    }
    expect(reruns).toHaveLength(1);
  });

  test("内容のハッシュは、元の実行とタスクで変わり、ID の順と重なりでは変わらない", () => {
    const digests = [
      rerunDigest("run-1", {}),
      rerunDigest("run-2", {}),
      rerunDigest("run-1", { tasks: ["a"] }),
      rerunDigest("run-1", { tasks: ["a", "b"] }),
      submissionDigest({ config: "rerun", taskFile: "run-1" }),
    ];
    expect(new Set(digests).size).toBe(digests.length);
    expect(rerunDigest("run-1", { tasks: ["b", "a", "b"] })).toBe(digests[3]);
  });

  test.each<[RerunErrorCode, number]>([
    ["run_not_found", 404],
    ["run_not_finished", 409],
    ["rerun_unavailable", 409],
    ["unknown_task", 400],
    ["base_not_found", 409],
  ])("できない理由 %s は %i で、code と文をそのまま返す", async (code, status) => {
    runs.rerun = () => Promise.reject(new RerunError(code, "理由"));
    const res = await rerun();
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ error: { code, message: "理由" } });
  });
});

describe("GET /api/runs/:runId/config", () => {
  const get = async (runId: string) => {
    const res = await app().request(`/api/runs/${runId}/config`, { headers: auth });
    expect(res.headers.get("cache-control")).toBe("no-store");
    return { status: res.status, body: (await res.json()) as { config: string; error?: object } };
  };

  test("残した設定を YAML で返す。そのまま投入すると、同じ設定で動く", async () => {
    // concurrency は -j で替えたあとの値、repo は解決したあとのパス
    const config = { ...parseConfig(YAML, "/repo"), concurrency: 7 };
    addRun("run-1", "completed", config);
    const { status, body } = await get("run-1");
    expect(status).toBe(200);
    expect(body.config).toMatch(
      /^# 実行 run-1 の記録から.*この実行で動かしたタスクだけ.*コメント.*-j.*\n\nrepo: \/repo\n/s,
    );
    await post({ config: body.config });
    expect(submitted[0]?.config).toEqual(store.storedConfig("run-1", "/repo"));
    expect(submitted[0]?.config).toMatchObject({ concurrency: 7, tasks: [{ id: "a", prompt: "やって" }] });
  });

  test("ない実行は 404、設定を残していない版の実行は 409 で、code を分ける", async () => {
    expect(await get("none")).toMatchObject({ status: 404, body: { error: { code: "run_not_found" } } });
    addRun("old", "completed");
    expect(await get("old")).toMatchObject({
      status: 409,
      body: { error: { code: "config_unavailable", message: expect.stringContaining("前の版") } },
    });
  });

  test("残した設定がこの版で使えないか大きすぎれば、理由を付けて 409 にする", async () => {
    const config = parseConfig(YAML, "/repo");
    const [task] = config.tasks;
    if (!task) throw new Error("タスクがない");
    addRun("big", "completed", { ...config, tasks: [{ ...task, prompt: "x".repeat(MAX_SUBMIT_BYTES) }] });
    expect(await get("big")).toMatchObject({
      status: 409,
      body: { error: { code: "config_unavailable", message: expect.stringContaining("大きすぎて") } },
    });
  });
});

describe("POST /api/runs/:runId/cancel", () => {
  test("止めている途中の実行の詳細にだけ、cancelling を付ける", async () => {
    addRun("stopping");
    addRun("going");
    addRun("done", "completed");
    cancelling.add("stopping").add("done");
    const get = async (runId: string) => {
      const res = await app().request(`/api/runs/${runId}`, { headers: auth });
      return ((await res.json()) as { run: object }).run;
    };
    expect(await get("stopping")).toMatchObject({ status: "running", cancelling: true });
    expect(await get("going")).not.toHaveProperty("cancelling");
    expect(await get("done")).not.toHaveProperty("cancelling");
  });

  const cancel = (runId: string) =>
    app().request(`/api/runs/${runId}/cancel`, { method: "POST", headers: auth });

  test("動いている実行は止めて 202", async () => {
    addRun("run-1");
    active.add("run-1");
    const res = await cancel("run-1");
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ runId: "run-1" });
    expect(active.has("run-1")).toBe(false);
  });

  test("終わっている実行は 409 run_not_running", async () => {
    addRun("run-1", "completed");
    const res = await cancel("run-1");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "run_not_running" } });
  });

  test("記録は running でも、この daemon が動かしていなければ 409 run_not_managed", async () => {
    addRun("run-1");
    const res = await cancel("run-1");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "run_not_managed" } });
  });

  test("なければ 404", async () => {
    const res = await cancel("nothing");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "run_not_found" } });
  });
});

describe("GET /api/events", () => {
  const open = async (q = "", headers: Record<string, string> = {}, extra: { keepAliveMs?: number } = {}) => {
    const res = await app(extra).request(`/api/events${q}`, { headers: { ...auth, ...headers } });
    return { res, sse: sseReader(res) };
  };

  test("ready のあと、イベントを id=<起動の印>-<連番> / event=種類 / data=JSON で流す", async () => {
    hub.publish(event("run-1"));
    const { res, sse } = await open();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/^text\/event-stream/);
    // これまでの分は送らない。ready の seq より後のイベントだけが届く
    expect(await sse.nextEvent()).toEqual({ event: "ready", id: id(1), data: JSON.stringify({ seq: 1 }) });
    const sent = hub.publish(event("run-1", 2));
    const message = await sse.nextEvent();
    expect(message).toMatchObject({ event: "task.attempt", id: id(2) });
    expect(JSON.parse(message?.data ?? "")).toEqual(sent);
    await sse.cancel();
  });

  test("runId を指定すると、その実行のイベントだけを流す", async () => {
    addRun("run-1");
    active.add("run-1");
    const { sse } = await open("?runId=run-1");
    await sse.nextEvent();
    hub.publish(event("run-2"));
    hub.publish(event("run-1"));
    expect(await sse.nextEvent()).toMatchObject({ id: id(2) });
    await sse.cancel();
  });

  test("HEAD では購読を始めない", async () => {
    const res = await app().request("/api/events", { method: "HEAD", headers: auth });
    expect(res.status).toBe(405);
    expect(hub.subscriberCount).toBe(0);
  });

  test("この daemon が動かしていない実行中の実行は 409 run_not_managed (イベントが届かないので)", async () => {
    // 別のプロセス (kantoku run など) が動かしている実行。完了のイベントはこの daemon に届かない
    addRun("run-1");
    const res = await app().request("/api/events?runId=run-1", { headers: auth });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "run_not_managed" } });
    expect(hub.subscriberCount).toBe(0);
  });

  test("終わっている実行は、動かしていなくても購読できる", async () => {
    addRun("run-1", "completed");
    const { res, sse } = await open("?runId=run-1");
    expect(res.status).toBe(200);
    expect((await sse.nextEvent())?.event).toBe("ready");
    await sse.cancel();
  });

  test("runId の形式が正しくなければ 400、なければ 404", async () => {
    const bad = await app().request("/api/events?runId=a..b", { headers: auth });
    expect(bad.status).toBe(400);
    const missing = await app().request("/api/events?runId=nothing", { headers: auth });
    expect(missing.status).toBe(404);
    expect(hub.subscriberCount).toBe(0);
  });

  test("Last-Event-ID があれば、その続きから送る", async () => {
    for (let i = 1; i <= 3; i++) hub.publish(event("run-1", i));
    const { sse } = await open("", { "Last-Event-ID": id(1) });
    expect(await sse.nextEvent()).toMatchObject({ event: "task.attempt", id: id(2) });
    expect(await sse.nextEvent()).toMatchObject({ event: "task.attempt", id: id(3) });
    hub.publish(event("run-1", 4));
    expect(await sse.nextEvent()).toMatchObject({ id: id(4) });
    await sse.cancel();
  });

  test("Last-Event-ID の続きがなくても、繋がったことをコメント行ですぐ伝える", async () => {
    hub.publish(event("run-1", 1));
    const { sse } = await open("", { "Last-Event-ID": id(1) });
    expect(await sse.next()).toEqual({ comment: "connected" });
    await sse.cancel();
  });

  test("Last-Event-ID: 0 なら、最初のイベントから送る。最初の分が消えていれば reset", async () => {
    hub.publish(event("run-1", 1));
    const { sse } = await open("", { "Last-Event-ID": "0" });
    expect(await sse.nextEvent()).toMatchObject({ event: "task.attempt", id: id(1) });
    await sse.cancel();

    // 残すのは 5 件。6 件目で 1 が消える
    for (let i = 2; i <= 6; i++) hub.publish(event("run-1", i));
    const later = await open("", { "Last-Event-ID": "0" });
    expect(await later.sse.nextEvent()).toMatchObject({ event: "reset", id: id(6) });
    await later.sse.cancel();
  });

  test("配信元が閉じたら、たまっている分を送ってから end を送って閉じる", async () => {
    const { sse } = await open();
    await sse.nextEvent();
    hub.publish(event("run-1", 1));
    hub.publish(event("run-1", 2));
    hub.close();
    expect(await sse.nextEvent()).toMatchObject({ id: id(1) });
    expect(await sse.nextEvent()).toMatchObject({ id: id(2) });
    expect(await sse.nextEvent()).toEqual({ event: "end", id: id(2), data: JSON.stringify({ seq: 2 }) });
    expect(await sse.next()).toBeUndefined();
    expect(hub.subscriberCount).toBe(0);
  });

  test("閉じたあとの配信元に繋ぐと、すぐ end を送って閉じる", async () => {
    hub.publish(event("run-1", 1));
    hub.close();
    const { sse } = await open();
    expect(await sse.nextEvent()).toMatchObject({ event: "ready" });
    expect(await sse.nextEvent()).toMatchObject({ event: "end", id: id(1) });
    expect(await sse.next()).toBeUndefined();
    expect(hub.subscriberCount).toBe(0);
  });

  test("続きを runId で絞っても、連番は進める", async () => {
    addRun("run-1");
    active.add("run-1");
    hub.publish(event("run-1", 1));
    hub.publish(event("run-2", 2));
    hub.publish(event("run-1", 3));
    const { sse } = await open("?runId=run-1", { "Last-Event-ID": id(1) });
    expect(await sse.nextEvent()).toMatchObject({ event: "task.attempt", id: id(3) });
    await sse.cancel();
  });

  test.each([
    ["バッファから消えている", () => id(1)],
    ["daemon の連番より大きい", () => id(999)],
    // 連番だけなら続きを送れてしまう。前の daemon の続きとして送ると、新しい daemon の最初の分が抜ける
    ["前の daemon が振った ID (daemon が再起動した)", () => "0123456789ab-5"],
    ["起動の印がない", () => "5"],
    ["形式が違う", () => "abc"],
  ])("続きを送れなければ reset を送り、以後のイベントを流す (%s)", async (_name, lastEventId) => {
    // 残すのは 5 件。7 件流すと 1 と 2 が消える
    for (let i = 1; i <= 7; i++) hub.publish(event("run-1", i));
    const { sse } = await open("", { "Last-Event-ID": lastEventId() });
    expect(await sse.nextEvent()).toEqual({ event: "reset", id: id(7), data: JSON.stringify({ seq: 7 }) });
    hub.publish(event("run-1", 8));
    expect(await sse.nextEvent()).toMatchObject({ event: "task.attempt", id: id(8) });
    await sse.cancel();
  });

  test("一定時間ごとにコメント行を送る", async () => {
    const { sse } = await open("", {}, { keepAliveMs: 20 });
    await sse.nextEvent();
    expect(await sse.next()).toEqual({ comment: "keep-alive" });
    expect(await sse.next()).toEqual({ comment: "keep-alive" });
    await sse.cancel();
  });

  test("切断されたら購読を外す", async () => {
    const { sse } = await open();
    await sse.nextEvent();
    expect(hub.subscriberCount).toBe(1);
    await sse.cancel();
    await vi.waitFor(() => expect(hub.subscriberCount).toBe(0));
  });

  test("読むのが追いつかない接続には、ためずに reset を送る", async () => {
    const { sse } = await open();
    await sse.nextEvent();
    // 少し流して、読まれないまま書き込みが止まるのを待つ
    for (let i = 1; i <= 20; i++) hub.publish(event("run-1", i));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 書き込みが止まっている間に、上限を超える数を流す
    const total = 20 + MAX_PENDING_EVENTS + 500;
    for (let i = 21; i <= total; i++) hub.publish(event("run-1", i));

    const seen: string[] = [];
    let reset: { seq: number } | undefined;
    for (;;) {
      const message = await sse.nextEvent();
      if (!message) throw new Error("閉じられました");
      if (message.event === "reset") {
        reset = JSON.parse(message.data ?? "") as { seq: number };
        break;
      }
      seen.push(message.id ?? "");
    }
    // 止まる前に送り始めていた分は、順番どおりに届く。ためていた残りは捨てられる
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.length).toBeLessThanOrEqual(20);
    expect(seen).toEqual(seen.map((_, i) => id(i + 1)));
    expect(reset).toEqual({ seq: total });
    // reset のあとは、その続きが届く
    hub.publish(event("run-1", 0));
    expect(await sse.nextEvent()).toMatchObject({ id: id(total + 1) });
    await sse.cancel();
  });
});

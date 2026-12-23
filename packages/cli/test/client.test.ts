import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  directFetch,
  findDaemon,
  IdleTimeoutError,
  isLoopbackHost,
  readApiError,
  readSse,
  type SseMessage,
} from "../src/client.ts";
import type { DaemonHooks } from "../src/daemon.ts";
import type { Io } from "../src/io.ts";
import {
  cliWith,
  FAKE_READ_TOKEN,
  FAKE_TOKEN,
  fakeDaemon,
  fakeSse,
  initRepo,
  openStore,
  seedRun,
  tempDir,
} from "./helpers.ts";

const io = (fetchImpl: typeof fetch): Io => ({
  cwd: "/",
  stdout: () => {},
  stderr: () => {},
  fetch: fetchImpl,
});

describe("isLoopbackHost", () => {
  test.each(["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]", "0:0:0:0:0:0:0:1"])(
    "%s はこのマシンの中",
    (host) => {
      expect(isLoopbackHost(host)).toBe(true);
    },
  );

  test.each([
    "0.0.0.0",
    "192.168.0.1",
    "10.0.0.1",
    "128.0.0.1",
    "example.com",
    "localhost.example.com",
    "127.0.0.1.example.com",
    "127.1",
    "::",
    "::ffff:127.0.0.1",
    "fe80::1",
    "127.0.0.1:80@example.com",
    "",
  ])("%s はこのマシンの外として扱う", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe("directFetch", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
  async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  test("ヘッダーを付けて GET を送り、状態・ヘッダー・本文を fetch と同じ形で返す", async () => {
    const seen: (string | undefined)[] = [];
    const origin = await serve((req, res) => {
      seen.push(req.method, req.url, req.headers.authorization, req.headers["last-event-id"] as string);
      res.writeHead(409, { "Content-Type": "application/json", "X-Log-Offset": "12" });
      res.end(JSON.stringify({ error: { code: "run_not_managed", message: "だめ" } }));
    });
    const res = await directFetch(`${origin}/api/events?runId=r`, {
      headers: { Authorization: "Bearer t", "Last-Event-ID": "e-1" },
    });
    expect(seen).toEqual(["GET", "/api/events?runId=r", "Bearer t", "e-1"]);
    expect(res.status).toBe(409);
    expect(res.ok).toBe(false);
    expect(res.headers.get("x-log-offset")).toBe("12");
    expect(await readApiError(res)).toEqual({ status: 409, code: "run_not_managed", message: "だめ" });
  });

  test("流れてくる本文を順に読める。中断すると読み出しが失敗する", async () => {
    const origin = await serve((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("event: ready\ndata: {}\n\n");
    });
    const controller = new AbortController();
    const res = await directFetch(`${origin}/api/events`, { signal: controller.signal });
    const stream = readSse(res);
    expect((await stream.next()).value).toEqual({ event: "ready", data: "{}" });
    const pending = stream.next();
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  test("転送には従わない。http 以外や、応答しない相手には失敗する", async () => {
    let calls = 0;
    const origin = await serve((_req, res) => {
      calls++;
      res.writeHead(302, { Location: "http://example.invalid/steal" });
      res.end();
    });
    const res = await directFetch(`${origin}/api/health`);
    expect(res.status).toBe(302);
    expect(calls).toBe(1);
    await expect(directFetch("https://127.0.0.1:1/api/health")).rejects.toThrow("http 以外には接続しません");
    await expect(directFetch("file:///etc/passwd")).rejects.toThrow("http 以外には接続しません");
    await expect(directFetch("http://127.0.0.1:1/api/health")).rejects.toThrow();
  });
});

describe("findDaemon", () => {
  test("daemon.json があり、/api/health が応答すれば使う。トークンは Authorization にだけ入れる", async () => {
    const repo = await tempDir("client");
    const daemon = await fakeDaemon(repo, () => Response.json({ ok: 1 }));
    const found = await findDaemon(repo, io(daemon.fetch));
    expect(found.note).toBeUndefined();
    expect(found.client?.origin).toBe("http://127.0.0.1:4310");
    expect(JSON.stringify(found)).not.toContain(FAKE_TOKEN);
    await found.client?.get("/api/runs?limit=1", { headers: { "Last-Event-ID": "e-1" } });
    expect(daemon.requests).toEqual([
      { path: "/api/health", lastEventId: null, authorization: `Bearer ${FAKE_TOKEN}` },
      { path: "/api/runs?limit=1", lastEventId: "e-1", authorization: `Bearer ${FAKE_TOKEN}` },
    ]);
  });

  test("daemon.json に参照用のトークンがあれば、どの要求にもそれだけを使い、すべての操作を許すトークンは送らない", async () => {
    const repo = await tempDir("client");
    const daemon = await fakeDaemon(repo, () => Response.json({ ok: 1 }), "127.0.0.1", FAKE_READ_TOKEN);
    const found = await findDaemon(repo, io(daemon.fetch));
    expect(found.client).toBeDefined();
    await found.client?.get("/api/runs?limit=1");
    await found.client?.get("/api/events?runId=r1", { headers: { "Last-Event-ID": "e-1" } });
    expect(daemon.requests.map((r) => r.authorization)).toEqual([
      `Bearer ${FAKE_READ_TOKEN}`,
      `Bearer ${FAKE_READ_TOKEN}`,
      `Bearer ${FAKE_READ_TOKEN}`,
    ]);
    expect(JSON.stringify(daemon.requests)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(found)).not.toContain(FAKE_READ_TOKEN);
  });

  test("参照用のトークンが空文字の daemon.json は壊れたものとして扱い、すべてを許すトークンも送らない", async () => {
    const repo = await tempDir("client");
    const daemon = await fakeDaemon(repo, () => Response.json({ ok: 1 }));
    const file = path.join(repo, ".kantoku", "daemon.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), readToken: "" }));
    expect((await findDaemon(repo, io(daemon.fetch))).client).toBeUndefined();
    expect(daemon.requests).toEqual([]);
  });

  test("IPv6 のループバックは [] で囲んで繋ぐ。転送には従わない", async () => {
    const repo = await tempDir("client");
    await fakeDaemon(repo, () => undefined, "::1");
    const seen: { url: string; redirect: RequestInit["redirect"] }[] = [];
    const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push({ url: String(input), redirect: init?.redirect });
      return Promise.resolve(Response.json({ ok: true, repo }));
    }) as typeof fetch;
    expect((await findDaemon(repo, io(fetchImpl))).client?.origin).toBe("http://[::1]:4310");
    expect(seen).toEqual([{ url: "http://[::1]:4310/api/health", redirect: "error" }]);
  });

  test.each<[string, (repo: string) => Response | Promise<Response>]>([
    [
      "トークンが違う (401)",
      () => Response.json({ error: { code: "unauthorized", message: "x" } }, { status: 401 }),
    ],
    ["JSON でない応答", () => new Response("<html>", { status: 200 })],
    ["ok でない応答", (repo) => Response.json({ ok: false, repo })],
    ["接続できない", () => Promise.reject(new TypeError("fetch failed"))],
  ])("%s ときは、何も言わずに使わない", async (_name, respond) => {
    const repo = await tempDir("client");
    await fakeDaemon(repo, () => undefined);
    const fetchImpl = (() => Promise.resolve(respond(repo))) as typeof fetch;
    expect(await findDaemon(repo, io(fetchImpl))).toEqual({});
  });

  test("daemon.json がない、壊れている、ポートがおかしいときは、接続しない", async () => {
    const calls: string[] = [];
    const fetchImpl = ((input: Parameters<typeof fetch>[0]) => {
      calls.push(String(input));
      return Promise.reject(new Error("呼ばれないはず"));
    }) as typeof fetch;
    const repo = await tempDir("client");
    expect(await findDaemon(repo, io(fetchImpl))).toEqual({});
    await mkdir(path.join(repo, ".kantoku"));
    const file = path.join(repo, ".kantoku", "daemon.json");
    await writeFile(file, "{ 壊れた");
    expect(await findDaemon(repo, io(fetchImpl))).toEqual({});
    const info = { pid: 1, host: "127.0.0.1", port: 70000, token: "t", startedAt: "x", version: "0" };
    await writeFile(file, JSON.stringify(info));
    expect(await findDaemon(repo, io(fetchImpl))).toEqual({});
    await writeFile(file, JSON.stringify({ ...info, port: 4310, token: "" }));
    expect(await findDaemon(repo, io(fetchImpl))).toEqual({});
    expect(calls).toEqual([]);
  });

  test("別のリポジトリを担当している daemon は使わない", async () => {
    const repo = await tempDir("client");
    await fakeDaemon(repo, () => undefined);
    const fetchImpl = (() => Promise.resolve(Response.json({ ok: true, repo: "/other" }))) as typeof fetch;
    expect(await findDaemon(repo, io(fetchImpl))).toEqual({
      note: "daemon.json の daemon は別のリポジトリ（/other）を担当しているので使いません。記録とログを直接読みます",
    });
  });

  test("応答しない daemon は、決めた時間で待つのをやめる", async () => {
    const repo = await tempDir("client");
    await fakeDaemon(repo, () => undefined);
    const hang = ((_input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as typeof fetch;
    const started = Date.now();
    expect(await findDaemon(repo, { ...io(hang), timing: { healthTimeoutMs: 20 } })).toEqual({});
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("findDaemon がつなぐ相手", () => {
  /** daemon.json の一部を over に替えて探し、送った要求の宛先と、伝えたことを返す */
  async function lookup(over: Record<string, unknown>, daemon: DaemonHooks = {}) {
    const repo = await tempDir("client");
    await fakeDaemon(repo, () => undefined, "127.0.0.1", FAKE_READ_TOKEN);
    const file = path.join(repo, ".kantoku", "daemon.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), ...over }));
    const written = await readFile(file, "utf8");
    const urls: string[] = [];
    const fetchImpl = ((input: Parameters<typeof fetch>[0]) => {
      urls.push(String(input));
      return Promise.resolve(Response.json({ ok: true, repo }));
    }) as typeof fetch;
    const { client, note } = await findDaemon(repo, { ...io(fetchImpl), daemon });
    // 見るだけなので、つながなくてもファイルは片付けない
    expect(await readFile(file, "utf8")).toBe(written);
    return { origin: client?.origin, urls, note };
  }
  const BOTH = { interfaces: () => ["127.0.0.1", "::1", "192.168.0.1"] };

  test.each([
    ["127.0.0.1", "http://127.0.0.1:4310"],
    ["127.9.9.9", "http://127.9.9.9:4310"],
    ["::1", "http://[::1]:4310"],
    // すべてのアドレスで待ち受ける daemon には、同じ系統のループバックで繋ぐ
    ["0.0.0.0", "http://127.0.0.1:4310"],
    ["::", "http://[::1]:4310"],
    ["0:0:0:0:0:0:0:0", "http://[::1]:4310"],
  ])("%s には %s で繋ぐ", async (host, origin) => {
    expect(await lookup({ host }, BOTH)).toEqual({
      origin,
      urls: [`${origin}/api/health`],
      note: undefined,
    });
  });

  test.each([
    // このマシンのアドレスでも、ループバックでなければ繋がない
    "192.168.0.1",
    "10.0.0.1",
    "0.0.0.1",
    "example.com",
    // 名前は、daemon が待ち受けているのとは別のアドレスになり得る (127.0.0.1 と ::1)
    "localhost",
    "fe80::1",
    "::1%lo",
    "",
  ])("「%s」には繋がない", async (host) => {
    const found = await lookup({ host }, BOTH);
    expect(found).toMatchObject({ origin: undefined, urls: [] });
    expect(found.note).toContain("ここからはつなぎません");
  });

  const here = { pidNs: "pid:[1]", bootId: "b", netNs: "net:[1]", timeNs: "time:[1]" };
  const self = () => ({ ...here, procTrusted: true });
  const NET =
    "daemon.json の daemon は、別のネットワークの名前空間（別のコンテナなど）で待ち受けているので、ここからはつなぎません。記録とログを直接読みます";

  const BOOT =
    "daemon.json の daemon は、マシンの起動 ID がここと違う（別のマシンか別のコンテナ、または再起動の前のもの）ので、ここからはつなぎません。記録とログを直接読みます";

  test("::1 がこのマシンになければ、:: で待ち受ける daemon には 127.0.0.1 で繋ぐ", async () => {
    const found = await lookup({ host: "::" }, { interfaces: () => ["127.0.0.1"] });
    expect(found).toMatchObject({ origin: "http://127.0.0.1:4310", note: undefined });
  });

  // サンドボックスなどで netlink のソケットを作れないと、os.networkInterfaces は例外を投げる
  test.each([
    ["127.0.0.1", "http://127.0.0.1:4310"],
    ["0.0.0.0", "http://127.0.0.1:4310"],
    ["::", "http://[::1]:4310"],
    ["192.168.0.1", undefined],
  ])("このマシンのアドレスの一覧を読めなくても、失敗しない (%s)", async (host, origin) => {
    const interfaces = () => {
      throw new Error("uv_interface_addresses returned EPERM");
    };
    expect(await lookup({ host }, { interfaces })).toMatchObject({
      origin,
      urls: origin ? [`${origin}/api/health`] : [],
    });
  });

  test("ネットワークの名前空間が違っても、もういないと分かる daemon のことは伝えない", async () => {
    const over = { ...here, startTime: "1", netNs: "net:[2]" };
    expect(await lookup(over, { self, procStat: () => undefined })).toEqual({
      origin: undefined,
      urls: [],
      note: undefined,
    });
  });

  test.each<[string, Record<string, unknown>, string | undefined]>([
    ["ネットワークの名前空間だけが違う", { ...here, startTime: "1", netNs: "net:[2]" }, NET],
    ["ネットワークと pid の名前空間が違う", { ...here, pidNs: "pid:[2]", netNs: "net:[2]" }, NET],
    ["ネットワークの名前空間しか記録がなく、違う", { netNs: "net:[2]" }, NET],
    // 参照用のトークンがない前の版のファイルなら、送るのはすべての操作を許すトークンになる
    ["参照用のトークンがなく、ネットワークの名前空間が違う", { netNs: "net:[2]", readToken: undefined }, NET],
    ["起動 ID と pid の名前空間が違う", { ...here, pidNs: "pid:[2]", bootId: "other" }, BOOT],
    ["起動 ID だけが違う", { ...here, bootId: "other", startTime: "1" }, BOOT],
    ["参照用のトークンがなく、起動 ID が違う", { ...here, bootId: "other", readToken: undefined }, BOOT],
    ["マシンが起動し直している", { ...here, bootId: "old", startTime: "2" }, undefined],
    ["pid があり得ない", { pid: 0 }, undefined],
  ])("%s daemon には、トークンを送らない", async (_name, over, note) => {
    // 開始時刻 (22 番目の欄) が 1 のプロセス
    const procStat = () => `4242 (node) S ${"0 ".repeat(18)}1 0`;
    expect(await lookup(over, { self, procStat })).toEqual({ origin: undefined, urls: [], note });
  });

  test.each<[string, Record<string, unknown>]>([
    ["名前空間がどれも同じ", { ...here, startTime: "1" }],
    ["pid の名前空間だけが違う (ホストのネットワークを使うコンテナ)", { ...here, pidNs: "pid:[2]" }],
    ["名前空間を記録しない前の版", {}],
  ])("%s daemon には、これまでどおり繋ぐ", async (_name, over) => {
    const found = await lookup(over, { self, procStat: () => undefined });
    expect(found).toMatchObject({ origin: "http://127.0.0.1:4310", note: undefined });
  });

  test("status・list・logs -f は、別のネットワークの名前空間の daemon にはつながず、記録とログを読む", async () => {
    const repo = await initRepo();
    const daemon = await fakeDaemon(repo, () => undefined);
    const file = path.join(repo, ".kantoku", "daemon.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), netNs: "net:[2]" }));
    const store = openStore(repo);
    seedRun(store, repo, "r1", [{ id: "a" }]);
    const at = "2026-12-20T10:00:01.000Z";
    const log = path.join(repo, ".kantoku", "runs", "r1", "a", "attempt-1.agent.log");
    await mkdir(path.dirname(log), { recursive: true });
    await writeFile(log, "ログの中身\n");
    store.startAttempt("r1", "a", 1, at);
    store.updateAttempt("r1", "a", 1, { endedAt: at });
    store.updateTask("r1", "a", { status: "passed" });
    const io = { fetch: daemon.fetch, daemon: { self } };

    const status = await cliWith(io, repo, "status");
    expect(status).toMatchObject({ code: 0, stderr: "" });
    expect(status.stdout).toContain("実行 r1");
    const list = await cliWith(io, repo, "list");
    expect(list).toMatchObject({ code: 0, stderr: "" });
    expect(list.stdout).toContain("r1");
    const logs = await cliWith(io, repo, "logs", "a", "-f");
    expect(logs).toEqual({ code: 0, stdout: "ログの中身\n", stderr: `${NET}\n` });
    expect(daemon.requests).toEqual([]);
  });
});

describe("readSse", () => {
  const collect = async (chunks: (string | Uint8Array)[]) => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (const chunk of chunks) c.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        c.close();
      },
    });
    const out: SseMessage[] = [];
    for await (const m of readSse(new Response(body))) out.push(m);
    return out;
  };

  test("イベントを 1 件ずつ読む。コメント行は飛ばし、id はその 1 件に付いていたものだけを返す", async () => {
    expect(
      await collect([
        'event: ready\nid: e-0\ndata: {"seq":0}\n\n: keep-alive\n\nevent: task.attempt\ndata: {"a":1}\n\ndata: 1\ndata: 2\n\n',
      ]),
    ).toEqual([
      { event: "ready", id: "e-0", data: '{"seq":0}' },
      { event: "task.attempt", data: '{"a":1}' },
      { event: "message", data: "1\n2" },
    ]);
  });

  test("どこで区切られて届いても同じ結果になる（文字の途中、CRLF の途中でも）", async () => {
    const text = 'event: log\r\nid: 12\r\ndata: {"text":"あいう"}\r\n\r\nevent: end\r\ndata:{}\r\n\r\n';
    const bytes = new TextEncoder().encode(text);
    const expected = [
      { event: "log", id: "12", data: '{"text":"あいう"}' },
      { event: "end", data: "{}" },
    ];
    expect(await collect([text])).toEqual(expected);
    for (let size = 1; size <= 5; size++) {
      const chunks: Uint8Array[] = [];
      for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
      expect(await collect(chunks)).toEqual(expected);
    }
  });

  test("最後まで届かなかったイベントは返さない", async () => {
    expect(await collect(['event: ready\ndata: {}\n\nevent: run.finished\ndata: {"sta'])).toEqual([
      { event: "ready", data: "{}" },
    ]);
  });
});

describe("readSse の待ち時間", () => {
  test("決めた時間のあいだ何も届かなければ IdleTimeoutError。コメント行でも、届けば待ち直す", async () => {
    const sse = fakeSse();
    const stream = readSse(sse.response, 60);
    sse.send("ready", {}, "e-0");
    expect((await stream.next()).value).toEqual({ event: "ready", id: "e-0", data: "{}" });
    const started = Date.now();
    const pending = stream.next();
    const keepAlive = setInterval(() => sse.comment(), 15);
    await new Promise((r) => setTimeout(r, 150));
    clearInterval(keepAlive);
    await expect(pending).rejects.toBeInstanceOf(IdleTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });
});

describe("readApiError", () => {
  test("API のエラーの形を読む。読めなければ状態コードだけにする", async () => {
    expect(
      await readApiError(
        Response.json({ error: { code: "run_not_managed", message: "だめ" } }, { status: 409 }),
      ),
    ).toEqual({ status: 409, code: "run_not_managed", message: "だめ" });
    expect(await readApiError(new Response("Bad Gateway", { status: 502 }))).toEqual({
      status: 502,
      code: "http_502",
      message: "HTTP 502",
    });
  });
});

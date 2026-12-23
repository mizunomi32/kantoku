import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  connectHost,
  directFetch,
  findDaemon,
  IdleTimeoutError,
  isLoopbackHost,
  readApiError,
  readSse,
  type SseMessage,
} from "../src/client.ts";
import type { Io } from "../src/io.ts";
import { FAKE_READ_TOKEN, FAKE_TOKEN, fakeDaemon, fakeSse, tempDir } from "./helpers.ts";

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

describe("connectHost", () => {
  test.each([
    ["127.0.0.1", "127.0.0.1"],
    ["127.9.9.9", "127.9.9.9"],
    ["LocalHost", "localhost"],
    ["::1", "::1"],
    ["[::1]", "::1"],
    // すべてのアドレスで待ち受ける daemon には、同じ系統のループバックで繋ぐ
    ["0.0.0.0", "127.0.0.1"],
    ["::", "::1"],
    ["[::]", "::1"],
    ["0:0:0:0:0:0:0:0", "::1"],
  ])("%s には %s で繋ぐ", (host, expected) => {
    expect(connectHost(host)).toBe(expected);
  });

  test.each(["192.168.0.1", "10.0.0.1", "0.0.0.1", "example.com", "::ffff:0.0.0.0", "fe80::1", ""])(
    "%s には繋がない",
    (host) => {
      expect(connectHost(host)).toBeUndefined();
    },
  );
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

  test("参照用のトークンが空文字（使えない）なら、これまでのトークンを使う", async () => {
    const repo = await tempDir("client");
    const daemon = await fakeDaemon(repo, () => Response.json({ ok: 1 }));
    const file = path.join(repo, ".kantoku", "daemon.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), readToken: "" }));
    expect((await findDaemon(repo, io(daemon.fetch))).client).toBeDefined();
    expect(daemon.requests.map((r) => r.authorization)).toEqual([`Bearer ${FAKE_TOKEN}`]);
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

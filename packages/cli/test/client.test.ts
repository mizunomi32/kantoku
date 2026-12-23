import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { findDaemon, isLoopbackHost, readApiError, readSse, type SseMessage } from "../src/client.ts";
import type { Io } from "../src/io.ts";
import { FAKE_TOKEN, fakeDaemon, tempDir } from "./helpers.ts";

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

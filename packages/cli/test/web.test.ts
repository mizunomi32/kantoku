import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type Daemon, daemonFilePath, startDaemon } from "@kantoku/daemon";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { cli, cliWith, initRepo, tempDir } from "./helpers.ts";

let repo: string;
let daemon: Daemon | undefined;
beforeEach(async () => {
  repo = await initRepo();
});
afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

async function start(opts: { built?: boolean; host?: string } = {}) {
  const webDir = await tempDir("web");
  if (opts.built !== false) await writeFile(path.join(webDir, "index.html"), "<!doctype html>UI");
  daemon = await startDaemon({ repo, webDir, log: () => {}, ...(opts.host ? { host: opts.host } : {}) });
  return daemon;
}

/** daemon.json の一部を書き換えて run を動かし、後始末の stop のために元に戻す */
async function withInfo(change: Record<string, unknown>, run: () => Promise<void>) {
  const file = daemonFilePath(repo);
  const text = await readFile(file, "utf8");
  await writeFile(file, JSON.stringify({ ...JSON.parse(text), ...change }));
  try {
    await run();
  } finally {
    await writeFile(file, text);
  }
}

test("画面を開く URL だけを標準出力に出し、そのトークンでできることを警告する", async () => {
  const { url, info } = await start();
  const res = await cli(repo, "web");
  expect(res).toMatchObject({ code: 0, stdout: `${url}/#token=${info.token}\n` });
  expect(res.stderr).toContain("任意のコマンドを実行できます");
  expect(res.stderr).toContain("--read");
  expect(res.stderr).not.toContain(info.token);
  expect(await (await fetch(res.stdout.trim())).text()).toContain("UI");
});

test("--read は、参照用のトークンの URL を出す。すべてを許すトークンは出さない", async () => {
  const { url, info } = await start();
  const res = await cli(repo, "web", "--read");
  expect(res).toMatchObject({ code: 0, stdout: `${url}/#token=${info.readToken}\n` });
  expect(res.stdout + res.stderr).not.toContain(info.token);
  expect(res.stderr).not.toContain("任意のコマンド");
});

test("参照用のトークンがない前の版の daemon では、--read で、すべてを許すトークンを代わりに出さない", async () => {
  const { info } = await start();
  await withInfo({ readToken: undefined }, async () => {
    const res = await cli(repo, "web", "--read");
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).toContain("参照用のトークンがありません");
    expect(res.stderr).not.toContain(info.token);
  });
});

test("すべてのアドレスで待ち受ける daemon でも、ループバックの URL を出す", async () => {
  const { info } = await start({ host: "0.0.0.0" });
  const res = await cli(repo, "web");
  expect(res.stdout).toBe(`http://127.0.0.1:${info.port}/#token=${info.token}\n`);
});

test("daemon が動いていなければ、起動のしかたを伝えて 1 で終わる", async () => {
  const res = await cli(repo, "web");
  expect(res).toMatchObject({ code: 1, stdout: "" });
  expect(res.stderr).toContain("kantoku daemon start");
});

test("画面がビルドされていなければ、URL を出さずにそう伝える", async () => {
  const { info } = await start({ built: false });
  const res = await cli(repo, "web");
  expect(res).toMatchObject({ code: 1, stdout: "" });
  expect(res.stderr).toContain("画面を配信していません");
  expect(res.stderr).not.toContain(info.token);
});

test("ループバックではないアドレスの daemon には、つながず、URL も出さない", async () => {
  await mkdir(path.join(repo, ".kantoku"));
  const token = "t".repeat(43);
  await writeFile(
    daemonFilePath(repo),
    JSON.stringify({ pid: process.pid, host: "10.1.2.3", port: 4310, token, startedAt: "x", version: "0" }),
  );
  const get = vi.fn();
  const res = await cliWith({ daemon: { interfaces: () => ["10.1.2.3"], get } }, repo, "web");
  expect(res).toMatchObject({ code: 1, stdout: "" });
  expect(res.stderr).toContain("ループバックではない");
  expect(res.stderr).not.toContain(token);
  expect(get).not.toHaveBeenCalled();
});

test("daemon.json を書いたプロセスがもういないのに応答する相手の URL は出さない", async () => {
  const { info } = await start();
  if (info.startTime === undefined) return; // /proc のない環境では見分けられない
  await withInfo({ startTime: "1" }, async () => {
    const res = await cli(repo, "web");
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).not.toContain(info.token);
  });
});

test("余分な引数は断る", async () => {
  expect((await cli(repo, "web", "x")).stderr).toContain("余分な引数があります: x");
});

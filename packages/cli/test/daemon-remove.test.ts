import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { type DaemonInfo, daemonFilePath } from "@kantoku/daemon";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveDaemon } from "../src/daemon.ts";
import { cli, cliWith, initRepo, startCli } from "./helpers.ts";

// daemon.json を消せないファイルシステム (読み取り専用など)。テストは root で動くことがあり、権限では消せなくできない
vi.mock("node:fs/promises", async (importOriginal) => {
  const mod = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...mod,
    unlink: async (file: string) => {
      if (path.basename(file) !== "daemon.json") return await mod.unlink(file);
      throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
    },
  };
});

let repo: string;
let child: ChildProcess | undefined;
beforeEach(async () => {
  repo = await initRepo();
  await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
});
afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
  child = undefined;
});

const CANNOT = ".kantoku/daemon.json を消せませんでした (EROFS)";

async function put(pid: number, port = 1): Promise<DaemonInfo> {
  const info = { pid, host: "127.0.0.1", port, token: "t", startedAt: "", version: "0" };
  await writeFile(daemonFilePath(repo), JSON.stringify(info));
  return info;
}
const raw = async () => JSON.parse(await readFile(daemonFilePath(repo), "utf8")) as DaemonInfo;
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

test("残った daemon.json を消せなければ、stop は片付けたと言わず、終了コード 1 で終わる", async () => {
  const info = await put(deadPid());
  const res = await cli(repo, "daemon", "stop");
  expect(res).toMatchObject({ code: 1, stdout: "" });
  expect(res.stderr).toContain(`daemon (pid ${info.pid}) は動いていませんが、${CANNOT}`);
  expect(await raw()).toEqual(info);
});

test("pid があり得ない daemon.json も、消せなければ片付けたと言わない", async () => {
  await put(0);
  const res = await cli(repo, "daemon", "stop");
  expect(res.code).toBe(1);
  expect(res.stderr).toContain(CANNOT);
  expect(res.stderr).not.toContain("片付けました");
});

test("status は動いていないと答えたうえで、消せなかったことを伝える (--json の出力は変えない)", async () => {
  await put(deadPid());
  const res = await cli(repo, "daemon", "status", "--json");
  expect(res.code).toBe(1);
  expect(JSON.parse(res.stdout)).toEqual({ running: false });
  expect(res.stderr).toContain(CANNOT);
  // run などが手元で実行する妨げにはしない
  const io = { stdout: () => {}, stderr: () => {} };
  expect(await resolveDaemon(repo, io)).toEqual({ kind: "none" });
});

test.each([[[]], [["--foreground"]]])(
  "start %j は、消せない理由を伝えて、起動せずに終わる",
  async (flags) => {
    const info = await put(deadPid());
    let spawned = false;
    const onSpawn = (pid: number) => {
      spawned = true;
      process.kill(pid, "SIGKILL");
    };
    const res = await cliWith({ daemon: { onSpawn } }, repo, "daemon", "start", ...flags);
    expect(spawned).toBe(false);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(CANNOT);
    expect(res.stderr).toContain("起動しません");
    expect(await raw()).toEqual(info);
  },
);

test("stop で daemon を止めたあとに消せなければ、止めたことと、残ったことの両方を伝える", async () => {
  const spawned = spawn(
    process.execPath,
    [
      "-e",
      `const server = require("node:http").createServer((_req, res) => {
         res.setHeader("content-type", "application/json");
         res.end(JSON.stringify({ ok: true, pid: process.pid }));
       });
       server.listen(0, "127.0.0.1", () => console.log(server.address().port));
       process.on("SIGTERM", () => process.exit(0));`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  child = spawned;
  const [port] = (await once(spawned.stdout, "data")) as [Buffer];
  const info = await put(spawned.pid as number, Number(port.toString()));
  const res = await cli(repo, "daemon", "stop");
  expect(res).toMatchObject({ code: 1, stdout: "" });
  expect(res.stderr).toContain(`daemon は止めました (pid ${info.pid}) が、${CANNOT}`);
});

test("--foreground の daemon は、止まるときに消せなければ、そう伝えて終了コード 1 で終わる", async () => {
  const controller = new AbortController();
  const running = startCli(repo, ["daemon", "start", "--foreground"], {
    signal: controller.signal,
    // 起動し終えたら止める
    stdout: (s) => {
      if (s.includes("daemon を起動しました")) setImmediate(() => controller.abort());
    },
  });
  const res = await running.done;
  expect(res.code).toBe(1);
  expect(res.stdout).toContain(`daemon を止めましたが、${CANNOT}`);
  expect((await raw()).pid).toBe(process.pid);
});

import { once } from "node:events";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { chmod, mkdir, readFile, rename, stat, symlink, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import path from "node:path";

import { Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Daemon, RunsNotClosedError, startDaemon, stopOnSignals, WEB_DIR } from "../src/daemon.ts";
import {
  DaemonAlreadyRunningError,
  daemonFilePath,
  ownIdentity,
  ownStartTime,
  parseStartTime,
  readDaemonFile,
  writeDaemonFile,
} from "../src/daemon-file.ts";
import { config, deadPid, initRepo, task } from "./helpers.ts";

/** リンクの先。なければ undefined (古いカーネルには時刻の名前空間がない) */
function attemptLink(file: string): string | undefined {
  try {
    return readlinkSync(file);
  } catch {
    return undefined;
  }
}

let repo: string;
const daemons: Daemon[] = [];
const logs: string[] = [];

async function start(extra: { maxAgents?: number; port?: number } = {}) {
  const d = await startDaemon({ repo, killGraceMs: 200, log: (m) => logs.push(m), ...extra });
  daemons.push(d);
  return d;
}

/** 前の daemon が落ちて running のまま残った実行を記録する */
function seedOrphan(id = "orphan", pid = deadPid()) {
  const store = Store.forRepo(repo);
  store.createRun({
    id,
    repo,
    baseRef: "HEAD",
    baseCommit: "abc",
    taskFile: "k.yaml",
    concurrency: 1,
    status: "running",
    startedAt: "2026-12-20T10:00:00.000Z",
    pid,
    tasks: [{ id: "a", agent: "command", status: "running", branch: "b", worktree: "w" }],
  });
  store.close();
}

beforeEach(async () => {
  repo = await initRepo();
  logs.length = 0;
});
afterEach(async () => {
  await Promise.allSettled(daemons.splice(0).map((d) => d.stop()));
});

describe("startDaemon", () => {
  test.skipIf(process.platform !== "linux")(
    "ファイル記述子の上限が、同時に動かすエージェントの数に対して低すぎれば、起動のときに警告する",
    async () => {
      await (await start({ maxAgents: 1 })).stop();
      expect(logs.join()).not.toContain("記述子");
      await start({ maxAgents: 1_000_000_000 });
      expect(logs.join()).toContain("警告: 開けるファイル記述子の上限");
      expect(logs.join()).toContain("(16000000064 以上を勧めます)");
    },
  );

  test("127.0.0.1 の空いているポートで API を開き、接続情報を 0600 で書く", async () => {
    const d = await start();
    const info = await readDaemonFile(repo);
    expect(info).toEqual(d.info);
    expect(info).toMatchObject({ pid: process.pid, host: "127.0.0.1", version: expect.any(String) });
    expect(info?.port).toBeGreaterThan(0);
    expect(info?.token.length).toBeGreaterThanOrEqual(40);
    expect((await stat(daemonFilePath(repo))).mode & 0o777).toBe(0o600);

    const auth = { Authorization: `Bearer ${d.info.token}` };
    const health = await fetch(`${d.url}/api/health`, { headers: auth });
    expect(await health.json()).toEqual({
      ok: true,
      scope: "full",
      idempotencyKey: true,
      web: existsSync(path.join(WEB_DIR, "index.html")),
      version: d.info.version,
      repo,
      pid: process.pid,
    });
    expect((await fetch(`${d.url}/api/health`)).status).toBe(401);
  });

  test("接続情報が最初に作る .kantoku/ は、本人だけが入れる", async () => {
    const before = process.umask(0o022);
    try {
      await writeDaemonFile(repo, { pid: 1, host: "h", port: 1, token: "t", startedAt: "s", version: "v" });
    } finally {
      process.umask(before);
    }
    expect((await stat(path.dirname(daemonFilePath(repo)))).mode & 0o777).toBe(0o700);
  });

  test("ほかの利用者が入れる .kantoku/ なら、直すコマンドを知らせ、権限は変えない", async () => {
    const dir = path.dirname(daemonFilePath(repo));
    await (await start()).stop();
    // 自分で作った .kantoku/ と、グループだけで共有しているものは、知らせない
    await chmod(dir, 0o2770);
    await (await start()).stop();
    expect(logs.join("\n")).not.toContain("chmod");
    await chmod(dir, 0o755);
    await start();
    expect(logs.join("\n")).toContain(`chmod 700 '${dir}'`);
    expect((await stat(dir)).mode & 0o777).toBe(0o755);
  });

  test("ほかの利用者が入れることは、.kantoku がリンクなら、その先を見て知らせる", async () => {
    const dir = path.dirname(daemonFilePath(repo));
    const target = path.join(repo, "elsewhere");
    await mkdir(target, { mode: 0o700 });
    await symlink(target, dir);
    await (await start()).stop();
    expect(logs.join("\n")).not.toContain("chmod");
    await chmod(target, 0o755);
    await start();
    expect(logs.join("\n")).toContain("chmod 700");
  });

  test.each([
    ["it's $(x)", (dir: string) => `chmod 700 '${dir.replace("'", "'\\''")}'`],
    ["a\u001b[2Jb", () => "リポジトリの最上位で chmod 700 .kantoku"],
  ])("直すコマンドは、リポジトリのパス (%j) をそのまま貼り付けても安全な形で出す", async (name, expected) => {
    const moved = path.join(path.dirname(repo), `${path.basename(repo)} ${name}`);
    await rename(repo, moved);
    repo = moved;
    const dir = path.dirname(daemonFilePath(repo));
    await mkdir(dir);
    await chmod(dir, 0o755);
    await start();
    const said = logs.find((m) => m.includes("chmod"));
    expect(said?.endsWith(`: ${expected(dir)}`)).toBe(true);
  });

  test("接続情報には、別々に作った 2 つのトークンが入る", async () => {
    const d = await start();
    const written = JSON.parse(await readFile(daemonFilePath(repo), "utf8")) as Record<string, unknown>;
    expect(written.token).toBe(d.info.token);
    expect(written.readToken).toBe(d.info.readToken);
    expect(d.info.readToken?.length).toBeGreaterThanOrEqual(40);
    expect(d.info.readToken).not.toBe(d.info.token);
    // 片方がもう片方を含む形 (前や後ろに文字を足しただけなど) でもない
    expect(d.info.readToken).not.toContain(d.info.token);
    expect(d.info.token).not.toContain(d.info.readToken);

    const health = await fetch(`${d.url}/api/health`, {
      headers: { Authorization: `Bearer ${d.info.readToken}` },
    });
    expect(await health.json()).toMatchObject({ ok: true, scope: "read" });
  });

  test("起動のたびに、どちらのトークンも変わる", async () => {
    const first = await start();
    const before = { ...first.info };
    await first.stop();
    const second = await start();
    expect(second.info.token).not.toBe(before.token);
    expect(second.info.readToken).not.toBe(before.readToken);
  });

  test("readToken のない前の版の daemon.json も読める", async () => {
    const old = { pid: process.pid, host: "127.0.0.1", port: 1, token: "x", startedAt: "", version: "0" };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(old));
    expect(await readDaemonFile(repo)).toEqual(old);
    expect((await readDaemonFile(repo))?.readToken).toBeUndefined();
  });

  test("readToken が文字列でない daemon.json は、壊れたものとして扱う", async () => {
    const broken = { pid: 1, host: "h", port: 1, token: "x", readToken: 5, startedAt: "", version: "0" };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(broken));
    expect(await readDaemonFile(repo)).toBeUndefined();
  });

  test.each([0, 65536, -1, 1.5])("port が %d の daemon.json は、壊れたものとして扱う", async (port) => {
    const broken = { pid: process.pid, host: "127.0.0.1", port, token: "x", startedAt: "", version: "0" };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(broken));
    expect(await readDaemonFile(repo)).toBeUndefined();
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...broken, port: 65535 }));
    expect((await readDaemonFile(repo))?.port).toBe(65535);
  });

  test.skipIf(process.platform !== "linux")(
    "daemon.json に、プロセスの開始時刻 (/proc の starttime) を残す",
    async () => {
      const d = await start();
      const own = parseStartTime(readFileSync("/proc/self/stat", "utf8"));
      expect(own).toMatch(/^\d+$/);
      expect(d.info.startTime).toBe(own);
      expect((await readDaemonFile(repo))?.startTime).toBe(own);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "daemon.json に、pid の名前空間とマシンの起動 ID を残す",
    async () => {
      const d = await start();
      expect(d.info.pidNs).toBe(readlinkSync("/proc/self/ns/pid"));
      expect(d.info.pidNs).toMatch(/^pid:\[\d+\]$/);
      expect(d.info.bootId).toBe(readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
      expect(d.info.netNs).toBe(readlinkSync("/proc/self/ns/net"));
      expect(d.info.timeNs).toBe(attemptLink("/proc/self/ns/time"));
      expect(await readDaemonFile(repo)).toEqual(d.info);
      expect(ownIdentity()).toMatchObject({ pidNs: d.info.pidNs, bootId: d.info.bootId, procTrusted: true });
    },
  );

  test.each(["pidNs", "bootId", "netNs", "timeNs"])(
    "%s が文字列でない daemon.json は、壊れたものとして扱う",
    async (key) => {
      const old = { pid: process.pid, host: "127.0.0.1", port: 1, token: "x", startedAt: "", version: "0" };
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
      await writeFile(daemonFilePath(repo), JSON.stringify({ ...old, [key]: 5 }));
      expect(await readDaemonFile(repo)).toBeUndefined();
      await writeFile(daemonFilePath(repo), JSON.stringify({ ...old, [key]: "x" }));
      expect(await readDaemonFile(repo)).toMatchObject({ [key]: "x" });
    },
  );

  test.each(["a\nb", "a b", "", "é"])(
    "トークンが base64url の文字だけでない (%j) daemon.json は、壊れたものとして扱う",
    async (bad) => {
      const ok = {
        pid: process.pid,
        host: "127.0.0.1",
        port: 1,
        token: "aZ0_-",
        startedAt: "",
        version: "0",
      };
      await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
      await writeFile(daemonFilePath(repo), JSON.stringify(ok));
      expect(await readDaemonFile(repo)).toEqual(ok);
      await writeFile(daemonFilePath(repo), JSON.stringify({ ...ok, token: bad }));
      expect(await readDaemonFile(repo)).toBeUndefined();
      await writeFile(daemonFilePath(repo), JSON.stringify({ ...ok, readToken: bad }));
      expect(await readDaemonFile(repo)).toBeUndefined();
    },
  );

  test("開始時刻は、コマンド名に空白や括弧があっても 22 番目の欄から読む", () => {
    const rest = "S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 20 21";
    expect(parseStartTime(`42 (node) ${rest}`)).toBe("987654");
    expect(parseStartTime(`42 (a) b (c d)) ${rest}`)).toBe("987654");
    expect(parseStartTime("42 (node) S 1 2")).toBeUndefined();
    expect(parseStartTime("")).toBeUndefined();
    // /proc がない、または読めないときは、開始時刻なしにする
    expect(
      ownStartTime(() => {
        throw new Error("ENOENT");
      }),
    ).toBeUndefined();
  });

  test("startTime のない daemon.json も読める。文字列でなければ壊れたものとして扱う", async () => {
    const old = { pid: process.pid, host: "127.0.0.1", port: 1, token: "x", startedAt: "", version: "0" };
    await mkdir(path.dirname(daemonFilePath(repo)), { recursive: true });
    await writeFile(daemonFilePath(repo), JSON.stringify(old));
    expect(await readDaemonFile(repo)).toEqual(old);
    await writeFile(daemonFilePath(repo), JSON.stringify({ ...old, startTime: 5 }));
    expect(await readDaemonFile(repo)).toBeUndefined();
  });

  test("投入した実行を API から読める", async () => {
    const d = await start();
    const { runId } = await d.manager.submit(config(repo, [task("a", "echo a > a.txt")]), {
      taskFile: "k.yaml",
    });
    await d.manager.wait(runId);
    const res = await fetch(`${d.url}/api/runs/${runId}`, {
      headers: { Authorization: `Bearer ${d.info.token}` },
    });
    expect(await res.json()).toMatchObject({ run: { id: runId, status: "completed" } });
    expect(d.hub.since(0).events.map((e) => e.type)).toContain("task.finished");
  });

  test("同じリポジトリで 2 つ目は起動しない", async () => {
    const first = await start();
    await expect(start()).rejects.toThrow(DaemonAlreadyRunningError);
    // 1 つ目はそのまま使える
    expect(await readDaemonFile(repo)).toEqual(first.info);
    const res = await fetch(`${first.url}/api/health`, {
      headers: { Authorization: `Bearer ${first.info.token}` },
    });
    expect(res.status).toBe(200);
  });

  test("落ちた daemon の daemon.json は置き換える", async () => {
    await start().then((d) => d.stop());
    const stale = { pid: deadPid(), host: "127.0.0.1", port: 1, token: "x", startedAt: "", version: "0" };
    await writeFile(daemonFilePath(repo), JSON.stringify(stale));
    const d = await start();
    expect((await readDaemonFile(repo))?.pid).toBe(process.pid);
    expect(d.info.port).not.toBe(1);
  });

  test("起動時に、前の daemon が残した実行を interrupted にする", async () => {
    seedOrphan();

    const d = await start();
    expect(d.store.getRun("orphan")).toMatchObject({ status: "interrupted" });
    expect(logs.join("\n")).toContain("orphan");
  });

  test("実行の ID やエラーの文の改行で、daemon の案内の行を装えない", async () => {
    const fake = "\n  動いていなければ、偽の案内";
    seedOrphan(`gone${fake}`);
    seedOrphan(`doubtful${fake}`, 1);
    const d = await start();
    const { reportError } = d.manager as unknown as { reportError: (id: string, e: unknown) => void };
    reportError.call(d.manager, `failed${fake}`, new Error(`だめ${fake}`));
    vi.spyOn(d.store, "listRuns").mockImplementation(() => {
      throw new Error(`壊れた${fake}`);
    });
    const res = await fetch(`${d.url}/api/runs`, { headers: { Authorization: `Bearer ${d.info.token}` } });
    expect(res.status).toBe(500);
    const text = [...logs, new RunsNotClosedError([`left${fake}`]).message].join("\n");
    for (const word of ["gone", "doubtful", "failed", "だめ", "left"]) {
      expect(text).toContain(`${word}\\n  動いていなければ、偽の案内`);
    }
    expect(text).toContain("壊れた\n        動いていなければ、偽の案内");
    expect(text).not.toMatch(/^ {0,3}動いていなければ、偽の案内/m);
  });

  test("起動時の片付けは、この daemon のプロセスが動かしている実行には触れない", async () => {
    // 同じプロセスで runTasks などを使っていれば、起動の前から動いている実行がありうる
    seedOrphan("mine", process.pid);
    seedOrphan();
    const d = await start();
    expect(d.store.getRun("mine")).toMatchObject({ status: "running" });
    expect(d.store.getRun("orphan")).toMatchObject({ status: "interrupted" });
  });

  test("待ち受けに失敗したら、前の daemon が残した実行を書き換えない", async () => {
    seedOrphan();
    // ポートを先に使っておき、待ち受けを失敗させる
    const blocker = createServer();
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    try {
      await expect(start({ port: (blocker.address() as AddressInfo).port })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      blocker.close();
      await once(blocker, "close");
    }
    expect(await readDaemonFile(repo)).toBeUndefined();
    const store = Store.forRepo(repo);
    try {
      const run = store.getRun("orphan");
      expect(run).toMatchObject({ status: "running" });
      expect(run?.endedAt).toBeUndefined();
      expect(run?.tasks[0]?.status).toBe("running");
    } finally {
      store.close();
    }
    expect(logs.join("\n")).not.toContain("orphan");

    // 起動できた daemon が片付ける
    const d = await start();
    expect(d.store.getRun("orphan")).toMatchObject({
      status: "interrupted",
      recoveredAt: expect.any(String),
    });
  });

  test("公開したあとの復旧に失敗したら、サーバーを閉じて daemon.json を消す", async () => {
    let port = 0;
    const recover = vi.spyOn(Store.prototype, "recoverInterrupted").mockImplementation(() => {
      // この時点で daemon.json は公開されている
      port = JSON.parse(readFileSync(daemonFilePath(repo), "utf8")).port;
      throw new Error("db broken");
    });
    try {
      await expect(start()).rejects.toThrow("db broken");
    } finally {
      recover.mockRestore();
    }
    expect(port).toBeGreaterThan(0);
    expect(await readDaemonFile(repo)).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    // 残骸がないので、次は起動できる
    await start();
  });

  test("stop は動いている実行を interrupted にし、daemon.json を消してポートを閉じる", async () => {
    const d = await start();
    const { runId } = await d.manager.submit(config(repo, [task("long", "sleep 30")]), {
      taskFile: "k.yaml",
    });
    await new Promise((r) => setTimeout(r, 300));
    const store = Store.forRepo(repo);
    try {
      await d.stop();
      expect(store.getRun(runId)?.status).toBe("interrupted");
    } finally {
      store.close();
    }
    expect(await readDaemonFile(repo)).toBeUndefined();
    await expect(fetch(`${d.url}/api/health`)).rejects.toThrow();
    await d.stop();
  });

  test("SIGTERM で止まる", async () => {
    const d = await start();
    const stopped = new Promise<[NodeJS.Signals, { forced: boolean }]>((resolve) => {
      const off = stopOnSignals(d, (signal, result) => {
        off();
        resolve([signal, result]);
      });
    });
    process.emit("SIGTERM", "SIGTERM");
    expect(await stopped).toEqual(["SIGTERM", { forced: false }]);
    expect(await readDaemonFile(repo)).toBeUndefined();
  });

  test("止め始めたことを伝えられなくても、止める", async () => {
    const d = await start();
    const stopped = new Promise<{ forced: boolean }>((resolve) => {
      const off = stopOnSignals(
        d,
        (_s, result) => {
          off();
          resolve(result);
        },
        () => {
          throw new Error("書けない");
        },
      );
    });
    process.emit("SIGTERM", "SIGTERM");
    expect(await stopped).toEqual({ forced: false });
    expect(await readDaemonFile(repo)).toBeUndefined();
  });

  test("止めている間にもう一度シグナルが来たら、強制的に止める", async () => {
    const d = await start();
    let release = () => {};
    d.manager.shutdown = () => new Promise<void>((r) => (release = r));
    const results: { forced: boolean }[] = [];
    const began: string[] = [];
    const off = stopOnSignals(
      d,
      (_s, result) => results.push(result),
      (signal) => began.push(signal),
    );
    try {
      process.emit("SIGINT", "SIGINT");
      expect(began).toEqual(["SIGINT"]);
      // 端末を閉じたときの SIGHUP は、急いで止めたいという意味ではない
      process.emit("SIGHUP", "SIGHUP");
      expect(results).toEqual([]);
      process.emit("SIGINT", "SIGINT");
      expect(began).toEqual(["SIGINT"]);
      expect(results).toEqual([{ forced: true }]);
    } finally {
      off();
      release();
    }
  });

  test("実行の停止に失敗しても、サーバーを閉じて daemon.json を消す", async () => {
    const d = await start();
    d.manager.shutdown = () => Promise.reject(new Error("stuck"));
    await expect(d.stop()).rejects.toThrow("stuck");
    expect(await readDaemonFile(repo)).toBeUndefined();
    await expect(fetch(`${d.url}/api/health`)).rejects.toThrow();
  });

  test("同時に書こうとしても、daemon.json を置けるのは 1 つだけ", async () => {
    const infos = Array.from({ length: 8 }, (_, i) => ({
      pid: 1000 + i,
      host: "127.0.0.1",
      port: 1,
      token: "t",
      startedAt: "",
      version: "0",
    }));
    const results = await Promise.allSettled(infos.map((info) => writeDaemonFile(repo, info)));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const winner = infos[results.findIndex((r) => r.status === "fulfilled")];
    expect(await readDaemonFile(repo)).toEqual(winner);
    for (const r of results) {
      if (r.status === "rejected") expect(r.reason).toBeInstanceOf(DaemonAlreadyRunningError);
    }
  });

  test("maxAgents は 1 以上の整数", async () => {
    await expect(start({ maxAgents: 0 })).rejects.toThrow(RangeError);
  });
});

describe("実行中のまま残る記録", () => {
  const breakRuns = (store: Store) =>
    store.db.exec(`CREATE TRIGGER no_close BEFORE UPDATE OF status ON runs
                   BEGIN SELECT RAISE(ABORT, 'disk full'); END`);

  test("閉じられなかった実行の取り消しとイベントを 409 にせず、stop はその実行を伝える。次の daemon が片付ける", async () => {
    const d = await start();
    breakRuns(d.store);
    const { runId } = await d.manager.submit(config(repo, [task("a", "true")]), { taskFile: "k.yaml" });
    await d.manager.wait(runId);

    const headers = { authorization: `Bearer ${d.info.token}` };
    const cancel = await fetch(`${d.url}/api/runs/${runId}/cancel`, { method: "POST", headers });
    expect(cancel.status).toBe(202);
    const controller = new AbortController();
    const stream = await fetch(`${d.url}/api/events?runId=${runId}`, { headers, signal: controller.signal });
    expect(stream.status).toBe(200);
    controller.abort();

    await expect(d.stop()).rejects.toThrow(runId);
    await expect(d.stop()).rejects.toBeInstanceOf(RunsNotClosedError);
    // 伝えるのは、ほかをすべて止めたあと
    expect(await readDaemonFile(repo)).toBeUndefined();
    await expect(fetch(`${d.url}/api/health`)).rejects.toThrow();

    const store = Store.forRepo(repo);
    store.db.exec("DROP TRIGGER no_close");
    // このテストでは、止めた daemon のプロセスがまだ動いているので、終わったものにする
    store.db.prepare("UPDATE runs SET pid = ? WHERE id = ?").run(deadPid(), runId);
    store.close();
    const next = await start();
    expect(next.store.getRun(runId)?.status).toBe("interrupted");
  });

  test.skipIf(process.platform !== "linux")(
    "動かす実行に、プロセスを見分ける値と、持っている daemon.lock を記録する",
    async () => {
      const d = await start();
      const { runId } = await d.manager.submit(config(repo, [task("a", "true")]), { taskFile: "k.yaml" });
      await d.manager.wait(runId);
      const { dev, ino } = await stat(path.join(repo, ".kantoku", "daemon.lock"), { bigint: true });
      const { startTime, pidNs, bootId, timeNs } = ownIdentity();
      expect(d.store.getRun(runId)?.executor).toMatchObject({
        startTime,
        pidNs,
        bootId,
        daemonLock: `${dev}:${ino}`,
      });
      // daemon.json にも同じ値が入る。kantoku close は、これで、その daemon の実行かを見分ける
      expect(d.info).toMatchObject({ startTime, pidNs, bootId, timeNs });
      expect(d.store.getRun(runId)?.executor?.timeNs).toBe(timeNs);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "起動すると、再起動したコンテナの前の daemon (PID 1) の実行を片付ける。別のコンテナの実行は残して知らせる",
    async () => {
      const first = await start();
      await first.stop();
      const { dev, ino } = await stat(path.join(repo, ".kantoku", "daemon.lock"), { bigint: true });
      seedOrphan("before", 1);
      seedOrphan("elsewhere", 1);
      const store = Store.forRepo(repo);
      const mark = store.db.prepare(
        "UPDATE runs SET pid_start_time = '1', pid_ns = 'pid:[2]', boot_id = ?, daemon_lock = ? WHERE id = ?",
      );
      mark.run(ownIdentity().bootId ?? null, `${dev}:${ino}`, "before");
      mark.run(ownIdentity().bootId ?? null, `${dev}:0`, "elsewhere");
      store.close();
      const d = await start();
      expect(d.store.getRun("before")?.status).toBe("interrupted");
      expect(d.store.getRun("elsewhere")?.status).toBe("running");
      const notice = logs.find((m) => m.includes("確かめられない実行が残っています: elsewhere\n"));
      expect(notice).toContain("kantoku close");
    },
  );

  test.skipIf(process.platform !== "linux")(
    "起動すると、マシンの再起動の前に、同じ pid・同じ開始時刻で動いていた daemon の実行を片付ける",
    async () => {
      await (await start()).stop();
      const { dev, ino } = await stat(path.join(repo, ".kantoku", "daemon.lock"), { bigint: true });
      const own = ownIdentity();
      const store = Store.forRepo(repo);
      for (const [id, lock] of [
        ["before", `${dev}:${ino}`],
        // このプロセスの中で、daemon とは別に動いているかもしれない
        ["unlocked", null],
      ] as const) {
        seedOrphan(id, process.pid);
        store.db
          .prepare(
            "UPDATE runs SET pid_start_time = ?, pid_ns = ?, boot_id = 'old', time_ns = ?, daemon_lock = ? WHERE id = ?",
          )
          .run(own.startTime ?? null, own.pidNs ?? null, own.timeNs ?? null, lock, id);
      }
      store.close();
      const d = await start();
      expect(d.store.getRun("before")?.status).toBe("interrupted");
      expect(d.store.getRun("unlocked")?.status).toBe("running");
    },
  );
});

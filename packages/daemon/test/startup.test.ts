import { Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Daemon, startDaemon } from "../src/daemon.ts";
import { type DaemonInfo, readDaemonFile } from "../src/daemon-file.ts";
import { RunManager } from "../src/manager.ts";
import { deadPid, initRepo } from "./helpers.ts";

/** daemon.json を書いたあと、起動処理を先に進めずに待たせる。ふだんは一瞬の、公開から復旧までの間を広げる */
const gate = vi.hoisted(() => ({ wait: Promise.resolve() }));
vi.mock("../src/daemon-file.ts", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../src/daemon-file.ts")>();
  return {
    ...mod,
    writeDaemonFile: async (...args: Parameters<typeof mod.writeDaemonFile>) => {
      await mod.writeDaemonFile(...args);
      await gate.wait;
    },
  };
});

let repo: string;
let release: () => void;
let starting: Promise<Daemon> | undefined;

beforeEach(async () => {
  repo = await initRepo();
  gate.wait = new Promise((r) => {
    release = r;
  });
});
afterEach(async () => {
  release();
  await starting?.then(
    (d) => d.stop(),
    () => {},
  );
  starting = undefined;
});

/** daemon.json が公開され、復旧はまだの状態まで進める */
async function published(): Promise<{ info: DaemonInfo; url: string; auth: Record<string, string> }> {
  starting = startDaemon({ repo, killGraceMs: 200, log: () => {} });
  starting.catch(() => {});
  return await vi.waitFor(async () => {
    const info = await readDaemonFile(repo);
    if (!info) throw new Error("daemon.json がまだない");
    return {
      info,
      url: `http://127.0.0.1:${info.port}`,
      auth: { Authorization: `Bearer ${info.token}` },
    };
  });
}

/** ms だけ待っても p が決着しないこと */
async function pending(p: Promise<unknown>, ms = 150): Promise<boolean> {
  const timer = new Promise((r) => setTimeout(r, ms, "pending"));
  return (await Promise.race([p.then(String, String), timer])) === "pending";
}

describe("公開してから復旧が終わるまで", () => {
  test("API は応答を待たせ、復旧が終わった状態を返す", async () => {
    const store = Store.forRepo(repo);
    store.createRun({
      id: "orphan",
      repo,
      baseRef: "HEAD",
      baseCommit: "abc",
      taskFile: "k.yaml",
      concurrency: 1,
      status: "running",
      startedAt: "2026-12-20T10:00:00.000Z",
      pid: deadPid(),
      tasks: [{ id: "a", agent: "command", status: "running", branch: "b", worktree: "w" }],
    });
    store.close();

    const { url, auth } = await published();
    const res = fetch(`${url}/api/runs/orphan`, { headers: auth });
    expect(await pending(res)).toBe(true);
    release();
    expect(await (await res).json()).toMatchObject({ run: { status: "interrupted" } });
  });

  test("復旧に失敗したら、待たせていた投入を受け付けない", async () => {
    const recover = vi.spyOn(Store.prototype, "recoverInterrupted").mockImplementation(() => {
      throw new Error("db broken");
    });
    // 実行の記録 (createRun) は投入のあとで遅れて行われるので、投入そのものを見る
    const submit = vi.spyOn(RunManager.prototype, "submit");
    try {
      const { url, auth } = await published();
      const res = fetch(`${url}/api/runs`, {
        method: "POST",
        headers: { ...auth, "content-type": "application/json" },
        // 起動に成功していれば受け付けられる本文
        body: JSON.stringify({
          config: "agents: { command: { run: 'true' } }\ntasks: [{ id: a, prompt: x, agent: command }]\n",
        }),
      }).then(
        async (r) => ({ status: r.status, body: await r.json() }),
        () => "切断",
      );
      expect(await pending(res)).toBe(true);
      release();
      await expect(starting).rejects.toThrow("db broken");
      const answer = await res;
      if (answer !== "切断") {
        expect(answer).toEqual({
          status: 503,
          body: { error: { code: "daemon_start_failed", message: expect.any(String) } },
        });
      }
      expect(submit).not.toHaveBeenCalled();
    } finally {
      recover.mockRestore();
      submit.mockRestore();
    }
  });
});

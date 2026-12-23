import { readFile } from "node:fs/promises";
import path from "node:path";
import { type OrchestratorEvent, Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DaemonClosedError, RepoMismatchError, RunManager, SubmissionConflictError } from "../src/manager.ts";
import { config, initRepo, maxConcurrent, q, task, tempDir } from "./helpers.ts";

let repo: string;
let shared: string;
let store: Store;
let events: OrchestratorEvent[];
let manager: RunManager;

function newManager(maxAgents = 3) {
  return new RunManager({ repo, store, maxAgents, killGraceMs: 200, onEvent: (e) => events.push(e) });
}

beforeEach(async () => {
  repo = await initRepo();
  shared = await tempDir("shared");
  store = Store.forRepo(repo);
  events = [];
  manager = newManager();
});
afterEach(async () => {
  await manager.shutdown();
  store.close();
});

describe("RunManager", () => {
  test("同じ印の投入は、同時に来ても 1 つだけ登録し、どちらにも同じ実行 ID を返す", async () => {
    const submission = { key: "k".repeat(16), digest: "d1" };
    const submit = (digest = "d1") =>
      manager.submit(config(repo, [task("a", "echo a >> a.txt")]), {
        taskFile: "k.yaml",
        submission: { ...submission, digest },
      });
    const first = submit();
    const second = submit();
    // 登録している途中でも、違う内容は断る
    await expect(submit("d2")).rejects.toBeInstanceOf(SubmissionConflictError);
    const { runId } = await first;
    expect(await second).toEqual({ runId, replayed: true });
    await manager.wait(runId);
    // 終わったあとも、停止を始めたあとも、前の実行 ID を返す
    expect(await submit()).toEqual({ runId, replayed: true });
    await manager.shutdown();
    expect(await submit()).toEqual({ runId, replayed: true });
    await expect(submit("d2")).rejects.toBeInstanceOf(SubmissionConflictError);
    expect(store.listRuns()).toHaveLength(1);
    expect(events.filter((e) => e.type === "run.started")).toHaveLength(1);
  });

  test("登録に失敗した印は残らず、同じ印でもう一度投入できる", async () => {
    const submission = { key: "k".repeat(16), digest: "d1" };
    const bad = { ...config(repo, [task("a", "echo a > a.txt")]), base: "no-such-branch" };
    await expect(manager.submit(bad, { taskFile: "k.yaml", submission })).rejects.toThrow();
    const again = await manager.submit(config(repo, [task("a", "echo a > a.txt")]), {
      taskFile: "k.yaml",
      submission,
    });
    expect(again.replayed).toBeUndefined();
    await manager.wait(again.runId);
  });

  test("別の接続が先に同じ印で登録していたら、その実行 ID を返して何も動かさない", async () => {
    const submission = { key: "k".repeat(16), digest: "d1" };
    const other = Store.forRepo(repo);
    const elsewhere = new RunManager({ repo, store: other, killGraceMs: 200 });
    try {
      // 確認 (findSubmission) と登録の間に、ほかの登録が済んだときと同じにする
      const { runId } = await elsewhere.submit(config(repo, [task("a", "echo a > a.txt")]), {
        taskFile: "k.yaml",
        submission,
      });
      await elsewhere.wait(runId);
      const find = store.findSubmission.bind(store);
      let calls = 0;
      store.findSubmission = (key) => (++calls === 1 ? undefined : find(key));
      expect(
        await manager.submit(config(repo, [task("a", "echo a > a.txt")]), { taskFile: "k.yaml", submission }),
      ).toEqual({ runId, replayed: true });
      expect(events).toEqual([]);
      expect(store.listRuns()).toHaveLength(1);
    } finally {
      await elsewhere.shutdown();
      other.close();
    }
  });

  test("登録の途中を待っている同じ印の投入も、ほかの接続が先に登録していたら、その実行 ID を受け取る", async () => {
    const submission = { key: "k".repeat(16), digest: "d1" };
    const cfg = config(repo, [task("a", "echo a > a.txt")]);
    const other = Store.forRepo(repo);
    const elsewhere = new RunManager({ repo, store: other, killGraceMs: 200 });
    try {
      const { runId } = await elsewhere.submit(cfg, { taskFile: "k.yaml", submission });
      await elsewhere.wait(runId);
      const find = store.findSubmission.bind(store);
      const race = (digest: string) => {
        let calls = 0;
        store.findSubmission = (key) => (++calls === 1 ? undefined : find(key));
        const submit = () =>
          manager.submit(cfg, { taskFile: "k.yaml", submission: { ...submission, digest } });
        return Promise.allSettled([submit(), submit()]);
      };
      const same = { status: "fulfilled", value: { runId, replayed: true } };
      expect(await race("d1")).toEqual([same, same]);
      // 内容が違えば、待っていたほうも同じく断る
      const conflict = { status: "rejected", reason: expect.any(SubmissionConflictError) };
      expect(await race("d2")).toEqual([conflict, conflict]);
      expect(store.listRuns()).toHaveLength(1);
    } finally {
      await elsewhere.shutdown();
      other.close();
    }
  });

  test("submit は実行 ID をすぐ返し、裏で動かす", async () => {
    const { runId } = await manager.submit(config(repo, [task("a", "sleep 0.5; echo a > a.txt")]), {
      taskFile: "kantoku.yaml",
    });
    expect(manager.active()).toEqual([runId]);
    expect(store.getRun(runId)?.status).toBe("running");

    const record = await manager.wait(runId);
    expect(record?.tasks[0]?.status).toBe("passed");
    expect(manager.active()).toEqual([]);
    expect(events.every((e) => e.runId === runId)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "run.finished", status: "completed" });
  });

  test("実行をまたいで、同時に動くエージェントの数を maxAgents までにする", async () => {
    manager = newManager(1);
    const log = path.join(shared, "log");
    const agent = `echo start >> ${q(log)}; sleep 0.3; echo end >> ${q(log)}; echo x > x.txt`;
    const runs = await Promise.all(
      ["r1", "r2"].map((runId) =>
        manager.submit(config(repo, [task("a", agent), task("b", agent)]), { taskFile: "k.yaml", runId }),
      ),
    );
    expect(manager.active().sort()).toEqual(["r1", "r2"]);
    const records = await Promise.all(runs.map((r) => manager.wait(r.runId)));
    expect(records.flatMap((r) => r?.tasks.map((t) => t.status))).toEqual([
      "passed",
      "passed",
      "passed",
      "passed",
    ]);
    expect(maxConcurrent(await readFile(log, "utf8"))).toBe(1);
  });

  test("cancel で実行を止める。動いていない実行は false", async () => {
    const { runId } = await manager.submit(config(repo, [task("long", "sleep 30")]), { taskFile: "k.yaml" });
    await new Promise((r) => setTimeout(r, 300));
    expect(manager.cancel(runId)).toBe(true);
    const record = await manager.wait(runId);
    expect(record?.status).toBe("interrupted");
    expect(record?.tasks[0]?.status).toBe("interrupted");
    expect(manager.cancel(runId)).toBe(false);
    expect(manager.cancel("nope")).toBe(false);
  });

  test("shutdown は動いている実行を止めて待ち、以後の submit を断る", async () => {
    const { runId } = await manager.submit(config(repo, [task("long", "sleep 30")]), { taskFile: "k.yaml" });
    await new Promise((r) => setTimeout(r, 300));
    await manager.shutdown();
    expect(store.getRun(runId)?.status).toBe("interrupted");
    expect(manager.active()).toEqual([]);
    await expect(manager.submit(config(repo, [task("a", "true")]), { taskFile: "k.yaml" })).rejects.toThrow(
      DaemonClosedError,
    );
  });

  test("登録の途中で shutdown しても、running のまま残る実行はない", async () => {
    for (const delay of [0, 1, 5, 20]) {
      const m = newManager();
      const runId = `late-${delay}`;
      const submitting = m.submit(config(repo, [task("long", "sleep 30")]), { taskFile: "k.yaml", runId });
      await new Promise((r) => setTimeout(r, delay));
      await m.shutdown();
      // 登録の前に止まれば断り、登録の後なら試行せずに interrupted にする
      const result = await submitting.then(
        () => "accepted",
        (e: unknown) => (e instanceof DaemonClosedError ? "rejected" : e),
      );
      expect(["accepted", "rejected"]).toContain(result);
      const record = store.getRun(runId);
      if (result === "accepted") expect(record?.status).toBe("interrupted");
      else expect(record).toBeUndefined();
      expect(m.active()).toEqual([]);
    }
    expect(store.listRuns().filter((r) => r.status === "running")).toEqual([]);
  });

  test("イベントの通知が失敗しても実行は続き、失敗はその実行のエラーとして伝える", async () => {
    await manager.shutdown();
    const errors: [string, unknown][] = [];
    manager = new RunManager({
      repo,
      store,
      killGraceMs: 200,
      onEvent: () => {
        throw new Error("hub is gone");
      },
      onError: (runId, e) => errors.push([runId, e]),
    });
    const { runId } = await manager.submit(config(repo, [task("a", "echo a > a.txt")]), {
      taskFile: "kantoku.yaml",
    });
    const record = await manager.wait(runId);
    expect(record?.tasks[0]?.status).toBe("passed");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.every(([id, e]) => id === runId && (e as Error).message === "hub is gone")).toBe(true);
  });

  test("run.started を受けた購読者から cancel でき、active() にも出ている", async () => {
    await manager.shutdown();
    const seen: { cancelled?: boolean; active?: string[]; waited?: Promise<unknown> } = {};
    manager = new RunManager({
      repo,
      store,
      killGraceMs: 200,
      onEvent: (e) => {
        if (e.type !== "run.started") return;
        seen.active = manager.active();
        seen.waited = manager.wait(e.runId);
        seen.cancelled = manager.cancel(e.runId);
      },
    });
    const { runId } = await manager.submit(config(repo, [task("a", "sleep 5; echo a > a.txt")]), {
      taskFile: "kantoku.yaml",
    });
    const record = await manager.wait(runId);
    expect(seen).toMatchObject({ active: [runId], cancelled: true });
    // 開始の通知から呼んだ wait も、実行の終わりを待つ
    expect(await seen.waited).toEqual(record);
    expect(record?.status).toBe("interrupted");
  });

  test("onError が投げても、失敗した実行を閉じ、shutdown はほかの実行を待つ", async () => {
    await manager.shutdown();
    // 実行 bad の claimRun だけ失敗させ、その executeRun を拒否させる
    const failing = Object.create(store) as Store;
    failing.claimRun = (runId: string, at: string) => {
      if (runId === "bad") throw new Error("db is locked");
      return store.claimRun(runId, at);
    };
    const events: OrchestratorEvent[] = [];
    manager = new RunManager({
      repo,
      store: failing,
      killGraceMs: 200,
      onEvent: async (e) => {
        events.push(e);
        throw new Error("hub is gone");
      },
      // 同期で投げるものと、非同期で拒否するものを交互に返す
      onError: (() => {
        let n = 0;
        return () => {
          if (n++ % 2 === 0) throw new Error("log is gone");
          return Promise.reject(new Error("log is gone (async)"));
        };
      })(),
    });
    const good = await manager.submit(config(repo, [task("a", "sleep 5; echo a > a.txt")]), {
      taskFile: "kantoku.yaml",
      runId: "good",
    });
    const { runId } = await manager.submit(config(repo, [task("a", "true")]), {
      taskFile: "kantoku.yaml",
      runId: "bad",
    });
    await expect(manager.wait(runId)).resolves.toBeUndefined();
    // good は 5 秒かかるので、shutdown を呼ぶ時点ではまだ動いている
    expect(manager.active()).toEqual([good.runId]);
    let goodDone = false;
    void manager.wait(good.runId).then(() => {
      goodDone = true;
    });
    await expect(manager.shutdown()).resolves.toBeUndefined();
    // shutdown は、失敗した実行のあとも、もう 1 つの実行を止めて終わるまで待つ
    expect(goodDone).toBe(true);
    expect(manager.active()).toEqual([]);
    expect(store.getRun(good.runId)?.status).toBe("interrupted");
    expect(store.getRun(runId)?.status).toBe("interrupted");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "run.finished", runId, status: "interrupted" }),
    );
  });

  test("照合したリポジトリで実行し、config.repo を解決し直さない", async () => {
    const other = await initRepo();
    const cfg = config(repo, [task("a", "echo a > a.txt")]);
    // 1 回目の読み出し (照合) だけ担当のリポジトリを返し、以後は別のリポジトリを返す
    let reads = 0;
    Object.defineProperty(cfg, "repo", { get: () => (reads++ === 0 ? repo : other), enumerable: true });
    const { runId } = await manager.submit(cfg, { taskFile: "kantoku.yaml" });
    const record = await manager.wait(runId);
    expect(record?.repo).toBe(repo);
    expect(record?.tasks[0]?.status).toBe("passed");
  });

  test("担当と違うリポジトリの実行は受け付けない", async () => {
    const other = await initRepo();
    await expect(manager.submit(config(other, [task("a", "true")]), { taskFile: "k.yaml" })).rejects.toThrow(
      RepoMismatchError,
    );
    expect(store.listRuns()).toEqual([]);
  });
});

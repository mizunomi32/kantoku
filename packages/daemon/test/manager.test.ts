import { readFile } from "node:fs/promises";
import path from "node:path";
import { type OrchestratorEvent, Store } from "@kantoku/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DaemonClosedError, RepoMismatchError, RunManager, SubmissionConflictError } from "../src/manager.ts";
import { config, initRepo, maxConcurrent, q, task, tempDir } from "./helpers.ts";

let repo: string;
let shared: string;
let store: Store;
let events: OrchestratorEvent[];
let manager: RunManager;

/** run.cancelling が届いたときに、詳細でも止めている途中と分かるか */
let cancellingSeen: boolean[];
function record(e: OrchestratorEvent) {
  events.push(e);
  if (e.type === "run.cancelling") cancellingSeen.push(manager.cancelling(e.runId));
}

function newManager(maxAgents = 3) {
  return new RunManager({ repo, store, maxAgents, killGraceMs: 200, onEvent: record });
}

beforeEach(async () => {
  repo = await initRepo();
  shared = await tempDir("shared");
  store = Store.forRepo(repo);
  events = [];
  cancellingSeen = [];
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
    expect(manager.cancelling(runId)).toBe(false);
    expect(manager.cancel(runId)).toBe(true);
    // エージェントが止まるのを待たずに分かる。続けて頼んでも、知らせるのは 1 度だけ
    expect(manager.cancelling(runId)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "run.cancelling", runId });
    expect(manager.cancel(runId)).toBe(true);
    const record = await manager.wait(runId);
    expect(record?.status).toBe("interrupted");
    expect(manager.cancelling(runId)).toBe(false);
    expect(events.filter((e) => e.type === "run.cancelling")).toHaveLength(1);
    expect(cancellingSeen).toEqual([true]);
    expect(events.at(-1)?.type).toBe("run.finished");
    expect(record?.tasks[0]?.status).toBe("interrupted");
    expect(manager.cancel(runId)).toBe(false);
    expect(manager.cancel("nope")).toBe(false);
  });

  test("shutdown は動いている実行を止めて待ち、以後の submit を断る", async () => {
    const { runId } = await manager.submit(config(repo, [task("long", "sleep 30")]), { taskFile: "k.yaml" });
    await new Promise((r) => setTimeout(r, 300));
    const stopped = manager.shutdown();
    await vi.waitFor(() => expect(manager.cancelling(runId)).toBe(true), { interval: 1 });
    await stopped;
    expect(events.filter((e) => e.type === "run.cancelling")).toMatchObject([{ runId }]);
    expect(cancellingSeen).toEqual([true]);
    expect(store.getRun(runId)?.status).toBe("interrupted");
    expect(manager.active()).toEqual([]);
    await expect(manager.submit(config(repo, [task("a", "true")]), { taskFile: "k.yaml" })).rejects.toThrow(
      DaemonClosedError,
    );
  });

  test("登録している間に停止が始まった実行も、始まりのあとに、止めていることを 1 度だけ知らせる", async () => {
    const createRun = store.createRun.bind(store);
    let stopped: Promise<void> | undefined;
    vi.spyOn(store, "createRun").mockImplementation((...args) => {
      createRun(...args);
      stopped = manager.shutdown();
    });
    const { runId } = await manager.submit(config(repo, [task("a", "sleep 30")]), { taskFile: "k.yaml" });
    await stopped;
    expect(events.map((e) => e.type)).toEqual([
      "run.started",
      "run.cancelling",
      "task.finished",
      "run.finished",
    ]);
    expect(cancellingSeen).toEqual([true]);
    expect(store.getRun(runId)?.status).toBe("interrupted");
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

describe("記録を閉じられなかった実行", () => {
  /** 実行の記録を書き換えられないようにする (ディスクの不足や、長く続くロックの代わり) */
  const breakRuns = () =>
    store.db.exec(`CREATE TRIGGER no_close BEFORE UPDATE OF status ON runs
                   BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  const repair = () => store.db.exec("DROP TRIGGER no_close");
  const cancellingOf = (runId: string) =>
    events.filter((e) => e.type === "run.cancelling" && e.runId === runId);
  const finishedOf = (runId: string) => events.filter((e) => e.type === "run.finished" && e.runId === runId);

  async function leave(recloseMs = 3_600_000) {
    manager = new RunManager({ repo, store, killGraceMs: 200, onEvent: record, recloseMs });
    breakRuns();
    const { runId } = await manager.submit(config(repo, [task("a", "echo a > a.txt")]), {
      taskFile: "k.yaml",
    });
    await manager.wait(runId);
    expect(store.getRun(runId)?.status).toBe("running");
    return runId;
  }

  test("この daemon の実行として扱い続け、取り消しを求めると閉じ直す", async () => {
    const runId = await leave();
    expect(manager.active()).toEqual([]);
    expect(manager.manages(runId)).toBe(true);
    expect(manager.cancelling(runId)).toBe(false);
    // まだ書けなくても、「この daemon の実行ではない」とは答えない
    expect(manager.cancel(runId)).toBe(true);
    expect(manager.cancelling(runId)).toBe(true);
    expect(manager.unclosed()).toEqual([runId]);
    expect(finishedOf(runId)).toEqual([]);
    expect(cancellingOf(runId)).toHaveLength(1);
    expect(cancellingSeen).toEqual([true]);

    repair();
    expect(manager.cancel(runId)).toBe(true);
    expect(store.getRun(runId)).toMatchObject({ status: "interrupted", recoveredAt: expect.any(String) });
    expect(finishedOf(runId)).toMatchObject([{ status: "interrupted" }]);
    // 続けて頼んでも、知らせるのは 1 度だけ
    expect(cancellingOf(runId)).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("run.finished");
    expect(manager.manages(runId)).toBe(false);
    expect(manager.cancel(runId)).toBe(false);
  });

  test("書けるようになれば、何もしなくても閉じる", async () => {
    const runId = await leave(5);
    repair();
    await vi.waitFor(() => expect(store.getRun(runId)?.status).toBe("interrupted"), { timeout: 10_000 });
    expect(manager.unclosed()).toEqual([]);
    expect(finishedOf(runId)).toHaveLength(1);
  });

  test("同じ ID で登録し直された実行は閉じず、閉じ直しもやめる", async () => {
    const runId = await leave();
    repair();
    const run = store.getRun(runId);
    if (!run) throw new Error("no run");
    store.db.prepare("DELETE FROM runs WHERE id = ?").run(runId);
    store.createRun({ ...run, startedAt: "2030-01-01T00:00:00.000Z" });
    expect(manager.cancel(runId)).toBe(true);
    expect(store.getRun(runId)?.status).toBe("running");
    expect(manager.unclosed()).toEqual([]);
    expect(finishedOf(runId)).toEqual([]);
  });

  test("ほかが閉じていたら (kantoku close)、その状態で終わりを伝える", async () => {
    const runId = await leave();
    repair();
    store.closeRun(runId, "2026-12-20T12:00:00.000Z");
    manager.cancel(runId);
    expect(store.getRun(runId)?.endedAt).toBe("2026-12-20T12:00:00.000Z");
    expect(finishedOf(runId)).toMatchObject([{ status: "interrupted" }]);
    expect(manager.unclosed()).toEqual([]);
  });

  test("shutdown は、閉じられれば閉じる。閉じられなくても終わり、残った実行が分かる", async () => {
    const runId = await leave(5);
    await manager.shutdown();
    expect(manager.unclosed()).toEqual([runId]);
    repair();
    await manager.shutdown();
    expect(manager.unclosed()).toEqual([]);
    expect(store.getRun(runId)?.status).toBe("interrupted");
  });

  test("閉じ直すときは、ほかの接続のロックを待たない。停止のときに待つのは 1 度だけ", async () => {
    const first = await leave();
    const { runId: second } = await manager.submit(config(repo, [task("a", "true")]), { taskFile: "k.yaml" });
    await manager.wait(second);
    const close = vi.spyOn(store, "closeRun");
    const waits = () => close.mock.calls.splice(0).map(([, , opts]) => opts?.wait !== false);
    manager.cancel(first);
    expect(waits()).toEqual([false, false]);
    await manager.shutdown();
    expect(waits()).toEqual([true, false]);
    expect(manager.unclosed()).toEqual([first, second]);
  });

  test("閉じ直す間隔を、上限まで倍に延ばす。閉じられたら最初に戻し、停止したらやめる", async () => {
    /** 閉じ直しのタイマーだけを、テストから動かす (ほかのタイマーの時間とは重ならない値にする) */
    const DELAYS = [7001, 14_002, 28_004, 30_000];
    const timers: { delay: number; run: () => void; handle: NodeJS.Timeout }[] = [];
    const real = globalThis.setTimeout;
    const set = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      delay: number,
      ...args: unknown[]
    ) => {
      if (!DELAYS.includes(delay)) return real(() => (run as (...a: unknown[]) => void)(...args), delay);
      const handle = real(() => {}, 0);
      timers.push({ delay, run, handle });
      return handle;
    }) as typeof setTimeout);
    const clear = vi.spyOn(globalThis, "clearTimeout");
    try {
      const runId = await leave(7001);
      for (let i = 0; i < 4; i++) timers.at(-1)?.run();
      expect(timers.map((t) => t.delay)).toEqual([...DELAYS, 30_000]);
      repair();
      timers.at(-1)?.run();
      expect(store.getRun(runId)?.status).toBe("interrupted");
      expect(timers).toHaveLength(5);

      breakRuns();
      const again = await manager.submit(config(repo, [task("a", "true")]), { taskFile: "k.yaml" });
      await manager.wait(again.runId);
      expect(timers.at(-1)?.delay).toBe(7001);
      await manager.shutdown();
      expect(clear).toHaveBeenCalledWith(timers.at(-1)?.handle);
      // 止めたあとは、もう予約しない
      manager.cancel(again.runId);
      expect(timers).toHaveLength(6);
    } finally {
      set.mockRestore();
      clear.mockRestore();
    }
  });
});

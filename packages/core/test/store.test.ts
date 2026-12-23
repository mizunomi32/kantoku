import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  MAX_LOG_REASON_CHARS,
  MIGRATIONS,
  normalizeLogReason,
  PID_SPAWNING,
  Store,
  type Submission,
  SubmissionExistsError,
} from "../src/store.ts";
import { tempDir } from "./helpers.ts";

const stores: Store[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function open(file = ":memory:"): Store {
  const s = new Store(file);
  stores.push(s);
  return s;
}

function seed(
  store: Store,
  id = "run-1",
  startedAt = "2026-12-20T10:00:00.000Z",
  pid?: number,
  submission?: Submission,
) {
  store.createRun(
    {
      ...(pid !== undefined ? { pid } : {}),
      id,
      repo: "/repo",
      baseRef: "main",
      baseCommit: "abc123",
      taskFile: "/repo/kantoku.yaml",
      concurrency: 2,
      status: "running",
      startedAt,
      tasks: [
        {
          id: "b-task",
          agent: "codex",
          status: "pending",
          branch: `kantoku/${id}/b-task`,
          worktree: "/wt/b",
        },
        {
          id: "a-task",
          agent: "claude",
          status: "pending",
          branch: `kantoku/${id}/a-task`,
          worktree: "/wt/a",
        },
      ],
    },
    submission,
  );
}

describe("Store", () => {
  test("実行とタスクを登録し、タスクは登録した順に返す", () => {
    const store = open();
    seed(store);
    expect(store.getRun("run-1")).toEqual({
      id: "run-1",
      repo: "/repo",
      baseRef: "main",
      baseCommit: "abc123",
      taskFile: "/repo/kantoku.yaml",
      concurrency: 2,
      status: "running",
      startedAt: "2026-12-20T10:00:00.000Z",
      tasks: [
        {
          id: "b-task",
          agent: "codex",
          status: "pending",
          branch: "kantoku/run-1/b-task",
          worktree: "/wt/b",
          created: false,
          attempts: [],
        },
        {
          id: "a-task",
          agent: "claude",
          status: "pending",
          branch: "kantoku/run-1/a-task",
          worktree: "/wt/a",
          created: false,
          attempts: [],
        },
      ],
    });
    expect(store.getRun("no-such-run")).toBeUndefined();
  });

  test("検証が終了コードなしで終わった試行と、検証しなかった試行を区別する", () => {
    const store = open();
    seed(store);
    store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:00:01.000Z");
    store.startAttempt("run-1", "a-task", 2, "2026-12-20T10:00:02.000Z");
    store.updateAttempt("run-1", "a-task", 1, { verifyExitCode: null });
    store.updateAttempt("run-1", "a-task", 2, { agentExitCode: 0 });
    const [first, second] = store.getRun("run-1")?.tasks.find((t) => t.id === "a-task")?.attempts ?? [];
    expect(first).toHaveProperty("verifyExitCode", null);
    expect(second).not.toHaveProperty("verifyExitCode");
  });

  test("worktree を作ったことと、最後のコミットを記録する", () => {
    const store = open();
    seed(store);
    store.updateTask("run-1", "a-task", { created: true, commit: "deadbeef" });
    expect(store.getRun("run-1")?.tasks.find((t) => t.id === "a-task")).toMatchObject({
      created: true,
      commit: "deadbeef",
    });
  });

  test("タスクと試行の状態を更新する", () => {
    const store = open();
    seed(store);
    store.updateTask("run-1", "a-task", { status: "running" });
    store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:00:01.000Z");
    store.updateAttempt("run-1", "a-task", 1, {
      endedAt: "2026-12-20T10:01:00.000Z",
      agentExitCode: 0,
      timedOut: false,
      verifyExitCode: 1,
      costUsd: 0.25,
      sessionId: "s-1",
      summary: "やりました",
    });
    store.startAttempt("run-1", "a-task", 2, "2026-12-20T10:01:01.000Z");
    store.updateAttempt("run-1", "a-task", 2, { agentExitCode: null, timedOut: true, error: "時間切れ" });
    store.updateTask("run-1", "a-task", {
      status: "timeout",
      diff: { files: 2, insertions: 10, deletions: 3, commits: 1 },
      error: "時間切れ",
    });
    store.finishRun("run-1", "completed", "2026-12-20T10:05:00.000Z");

    const run = store.getRun("run-1");
    expect(run?.status).toBe("completed");
    expect(run?.endedAt).toBe("2026-12-20T10:05:00.000Z");
    const task = run?.tasks.find((t) => t.id === "a-task");
    expect(task).toMatchObject({
      status: "timeout",
      diff: { files: 2, insertions: 10, deletions: 3, commits: 1 },
      error: "時間切れ",
    });
    expect(task?.attempts).toEqual([
      {
        attempt: 1,
        startedAt: "2026-12-20T10:00:01.000Z",
        endedAt: "2026-12-20T10:01:00.000Z",
        agentExitCode: 0,
        timedOut: false,
        verifyExitCode: 1,
        costUsd: 0.25,
        sessionId: "s-1",
        summary: "やりました",
      },
      {
        attempt: 2,
        startedAt: "2026-12-20T10:01:01.000Z",
        // 閉じ損ねた試行は finishRun が閉じる
        endedAt: "2026-12-20T10:05:00.000Z",
        agentExitCode: null,
        timedOut: true,
        error: "時間切れ",
      },
    ]);
    // 別のタスクには影響しない
    expect(run?.tasks.find((t) => t.id === "b-task")).toMatchObject({ status: "pending", attempts: [] });
  });

  test("エラーは null で消せる", () => {
    const store = open();
    seed(store);
    store.updateTask("run-1", "a-task", { error: "一時的なエラー" });
    store.updateTask("run-1", "a-task", { error: null });
    expect(store.getRun("run-1")?.tasks[1]?.error).toBeUndefined();
  });

  test("実行の一覧を新しい順に返し、成功したタスクを数える", () => {
    const store = open();
    seed(store, "run-old", "2026-12-19T10:00:00.000Z");
    seed(store, "run-new", "2026-12-20T10:00:00.000Z");
    store.updateTask("run-new", "a-task", { status: "passed" });
    expect(store.listRuns()).toEqual([
      {
        id: "run-new",
        taskFile: "/repo/kantoku.yaml",
        status: "running",
        startedAt: "2026-12-20T10:00:00.000Z",
        taskCount: 2,
        passedCount: 1,
      },
      {
        id: "run-old",
        taskFile: "/repo/kantoku.yaml",
        status: "running",
        startedAt: "2026-12-19T10:00:00.000Z",
        taskCount: 2,
        passedCount: 0,
      },
    ]);
    expect(store.listRuns(1)).toHaveLength(1);
    expect(store.latestRunId()).toBe("run-new");
    expect(open().latestRunId()).toBeUndefined();
  });

  test("同じ実行 ID は登録できず、途中まで書き込まれることもない", () => {
    const store = open();
    seed(store);
    expect(() => seed(store)).toThrow();
    expect(store.listRuns()).toHaveLength(1);
  });

  test("ファイルに保存し、開き直しても読める。スキーマのバージョンを記録する", async () => {
    const dir = await tempDir("store");
    const file = path.join(dir, "nested", "kantoku.db");
    const first = new Store(file);
    seed(first);
    first.close();

    const second = open(file);
    expect(second.getRun("run-1")?.tasks).toHaveLength(2);

    const raw = new DatabaseSync(file);
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    expect(raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    raw.close();
  });

  test("実行しているプロセスの ID を記録する", () => {
    const store = open();
    seed(store, "run-1", undefined, 4321);
    expect(store.getRun("run-1")?.pid).toBe(4321);
  });

  test("closeRun は running の実行だけを閉じる", () => {
    const store = open();
    seed(store);
    store.updateTask("run-1", "a-task", { status: "passed" });
    store.startAttempt("run-1", "b-task", 1, "2026-12-20T10:01:00.000Z");
    expect(store.closeRun("run-1", "2026-12-20T11:00:00.000Z")).toBe(true);
    const run = store.getRun("run-1");
    expect(run).toMatchObject({ status: "interrupted", endedAt: "2026-12-20T11:00:00.000Z" });
    expect(run?.tasks.map((t) => t.status)).toEqual(["interrupted", "passed"]);
    expect(run?.tasks[0]?.attempts[0]?.endedAt).toBe("2026-12-20T11:00:00.000Z");
    expect(store.closeRun("run-1", "2026-12-20T12:00:00.000Z")).toBe(false);
    expect(store.getRun("run-1")?.endedAt).toBe("2026-12-20T11:00:00.000Z");
  });

  describe("recoverInterrupted", () => {
    const endedAt = "2026-12-20T12:00:00.000Z";

    test("片付けた実行には recoveredAt を入れる。自分で閉じた実行や終わった実行には入れない", () => {
      const store = open();
      seed(store, "dead", "2026-12-20T10:00:00.000Z", 111);
      seed(store, "closed", "2026-12-20T10:00:00.000Z", 222);
      seed(store, "done", "2026-12-20T10:00:00.000Z", 222);
      store.closeRun("closed", "2026-12-20T11:00:00.000Z");
      store.finishRun("done", "completed", "2026-12-20T11:00:00.000Z");

      expect(
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        ),
      ).toEqual(["dead"]);
      expect(store.getRun("dead")).toMatchObject({ status: "interrupted", recoveredAt: endedAt });
      expect(store.getRun("closed")).toMatchObject({ status: "interrupted" });
      expect(store.getRun("closed")?.recoveredAt).toBeUndefined();
      expect(store.getRun("done")?.recoveredAt).toBeUndefined();
    });

    test("途中で失敗したら、どの実行も片付けない", () => {
      const store = open();
      seed(store, "first", "2026-12-20T10:00:00.000Z", 111);
      seed(store, "second", "2026-12-20T10:00:00.000Z", 111);
      store.db.exec(`
        CREATE TRIGGER fail_second BEFORE UPDATE ON runs WHEN OLD.id = 'second'
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `);
      const recover = () =>
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        );
      expect(recover).toThrow("disk full");
      expect(store.getRun("first")?.status).toBe("running");
      // 書けるようになれば、すべてまとめて片付け、すべて返す
      store.db.exec("DROP TRIGGER fail_second");
      expect(recover().sort()).toEqual(["first", "second"]);
    });

    test("ディスクが足りずに失敗したら、元のエラーを投げ、どの実行も片付けない", () => {
      const store = open();
      for (let i = 0; i < 300; i++) seed(store, `run-${i}`, "2026-12-20T10:00:00.000Z", 111);
      // これ以上ファイルを大きくできないようにして、SQLITE_FULL を起こす
      const { page_count: pages } = store.db.prepare("PRAGMA page_count").get() as { page_count: number };
      store.db.exec(`PRAGMA max_page_count = ${pages}`);

      let error: unknown;
      try {
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        );
      } catch (e) {
        error = e;
      }
      expect(error).toMatchObject({ errcode: 13, message: "database or disk is full" });
      expect(store.db.isTransaction).toBe(false);
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'").get()).toEqual({
        n: 300,
      });
    });

    test("プロセスがもう動いていない実行と、その終わっていないタスク・試行を interrupted にする", () => {
      const store = open();
      seed(store, "dead", "2026-12-20T10:00:00.000Z", 111);
      store.updateTask("dead", "a-task", { status: "passed" });
      store.updateTask("dead", "b-task", { status: "verifying" });
      store.startAttempt("dead", "b-task", 1, "2026-12-20T10:01:00.000Z");
      seed(store, "alive", "2026-12-20T10:00:00.000Z", 222);
      seed(store, "no-pid");
      seed(store, "done", "2026-12-20T09:00:00.000Z", 111);
      store.finishRun("done", "completed", "2026-12-20T09:30:00.000Z");

      expect(
        store.recoverInterrupted(
          endedAt,
          (pid) => pid === 222,
          () => false,
        ),
      ).toEqual(["dead"]);

      const dead = store.getRun("dead");
      expect(dead).toMatchObject({ status: "interrupted", endedAt });
      expect(dead?.tasks.map((t) => [t.id, t.status])).toEqual([
        ["b-task", "interrupted"],
        ["a-task", "passed"],
      ]);
      expect(dead?.tasks[0]?.attempts[0]?.endedAt).toBe(endedAt);
      // pid のない実行、動いているプロセスの実行、終わった実行には触れない
      expect(store.getRun("no-pid")?.status).toBe("running");
      expect(store.getRun("alive")).toMatchObject({ status: "running" });
      expect(store.getRun("alive")?.endedAt).toBeUndefined();
      expect(store.getRun("done")).toMatchObject({
        status: "completed",
        endedAt: "2026-12-20T09:30:00.000Z",
      });
      // 2 回目は何もしない
      expect(
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        ),
      ).toEqual(["alive"]);
      expect(
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        ),
      ).toEqual([]);
    });

    test("終わっていない試行のプロセスグループが残っている実行は片付けない", () => {
      const store = open();
      seed(store, "orphan", "2026-12-20T10:00:00.000Z", 111);
      store.startAttempt("orphan", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.updateAttempt("orphan", "a-task", 1, { pid: 333 });
      seed(store, "finished-child", "2026-12-20T10:00:00.000Z", 111);
      store.startAttempt("finished-child", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.updateAttempt("finished-child", "a-task", 1, { pid: 333, endedAt: "2026-12-20T10:02:00.000Z" });

      expect(store.getRun("orphan")?.tasks.find((t) => t.id === "a-task")?.attempts[0]?.pid).toBe(333);
      // 終わった試行の pid は見ない
      expect(
        store.recoverInterrupted(
          endedAt,
          () => false,
          (pgid) => pgid === 333,
        ),
      ).toEqual(["finished-child"]);
      expect(store.getRun("orphan")?.status).toBe("running");
      // 子もいなくなれば片付ける
      expect(
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        ),
      ).toEqual(["orphan"]);

      // 起動しかけ (pid を書く前に親が落ちた) の試行がある実行も片付けない
      seed(store, "spawning", "2026-12-20T10:00:00.000Z", 111);
      store.startAttempt("spawning", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.updateAttempt("spawning", "a-task", 1, { pid: PID_SPAWNING });
      expect(
        store.recoverInterrupted(
          endedAt,
          () => false,
          () => false,
        ),
      ).toEqual([]);
    });

    test("getRun は、読んでいる途中にほかの接続が書き込んでも、ある時点の記録を返す", async () => {
      const file = path.join(await tempDir("snapshot"), "kantoku.db");
      const writer = open(file);
      seed(writer, "r", "2026-12-20T10:00:00.000Z", 111);
      // runs の行を読んだ直後に、ほかの接続が開始権を取ってタスクを進める
      class Interleaved extends Store {
        protected override afterRunRowRead(): void {
          if (!writer.claimRun("r", endedAt)) return;
          writer.updateTask("r", "a-task", { status: "running" });
        }
      }
      const reader = new Interleaved(file);
      stores.push(reader);
      const before = reader.getRun("r");
      // 読み取りは開始前の状態でそろっている (claimedAt なし・タスクは pending)
      expect(before?.claimedAt).toBeUndefined();
      expect(before?.tasks.map((t) => t.status)).toEqual(["pending", "pending"]);
      // 書き込みは済んでいて、次に読めば開始後の状態でそろう
      const after = reader.getRun("r");
      expect(after?.claimedAt).toBe(endedAt);
      expect(after?.tasks.find((t) => t.id === "a-task")?.status).toBe("running");
    });

    test("claimRun は、running の実行に 1 度だけ成功する", () => {
      const store = open();
      seed(store, "r", "2026-12-20T10:00:00.000Z", 111);
      expect(store.claimRun("r", endedAt)).toBe(true);
      expect(store.claimRun("r", endedAt)).toBe(false);
      seed(store, "done", "2026-12-20T10:00:00.000Z", 111);
      store.finishRun("done", "completed", endedAt);
      expect(store.claimRun("done", endedAt)).toBe(false);
      expect(store.claimRun("missing", endedAt)).toBe(false);
    });

    test("finishRun は、閉じ損ねた試行もあわせて閉じる", () => {
      const store = open();
      seed(store, "r", "2026-12-20T10:00:00.000Z", 111);
      store.startAttempt("r", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.finishRun("r", "completed", endedAt);
      expect(store.getRun("r")?.tasks.find((t) => t.id === "a-task")?.attempts[0]?.endedAt).toBe(endedAt);
    });

    test("closeOpenAttempts は、そのタスクの終わっていない試行だけを閉じる", () => {
      const store = open();
      seed(store, "r", "2026-12-20T10:00:00.000Z", 111);
      store.startAttempt("r", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.startAttempt("r", "b-task", 1, "2026-12-20T10:01:00.000Z");
      store.closeOpenAttempts("r", "a-task", endedAt);
      const run = store.getRun("r");
      expect(run?.tasks.find((t) => t.id === "a-task")?.attempts[0]?.endedAt).toBe(endedAt);
      expect(run?.tasks.find((t) => t.id === "b-task")?.attempts[0]?.endedAt).toBeUndefined();
    });

    test("既定では、このプロセスの実行を動いているとみなす", () => {
      const store = open();
      seed(store, "mine", undefined, process.pid);
      expect(store.recoverInterrupted(endedAt)).toEqual([]);
    });
  });

  test("別の接続が書き込んでいる間も読め、書き込みはロックが外れるまで待つ", async () => {
    const dir = await tempDir("store");
    const file = path.join(dir, "kantoku.db");
    const store = open(file);
    seed(store);

    // 別のプロセスが書き込みのロックを 500ms 持つ
    const script = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      db.exec("UPDATE runs SET concurrency = 9");
      process.stdout.write("locked\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      db.exec("COMMIT");
      db.close();
    `;
    const child = spawn(process.execPath, ["-e", script, file], { stdio: ["ignore", "pipe", "inherit"] });
    await once(child.stdout, "data");

    // 書き込み中でも、確定済みの内容を読める
    expect(store.getRun("run-1")?.concurrency).toBe(2);
    // 書き込みは busy_timeout の間待って、成功する
    const started = Date.now();
    store.updateTask("run-1", "a-task", { status: "running" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    expect(store.getRun("run-1")).toMatchObject({ concurrency: 9 });
    const [code] = await once(child, "exit");
    expect(code).toBe(0);
  });

  test("投入の印を実行と一緒に記録し、同じ key の 2 つ目は何も書かずに断る。別の接続からでも同じ", async () => {
    const file = path.join(await tempDir("store"), "kantoku.db");
    const store = open(file);
    const at = "2026-12-20T10:00:00.000Z";
    seed(store, "run-1", at, undefined, { key: "key-a", digest: "d1" });
    expect(store.findSubmission("key-a")).toEqual({ runId: "run-1", digest: "d1" });
    expect(store.findSubmission("key-b")).toBeUndefined();
    // 記録としては見せない
    expect(JSON.stringify(store.getRun("run-1"))).not.toContain("key-a");

    const other = open(file);
    let error: unknown;
    try {
      seed(other, "run-2", at, undefined, { key: "key-a", digest: "d2" });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(SubmissionExistsError);
    expect(error).toMatchObject({ runId: "run-1", digest: "d1" });
    expect(store.listRuns().map((r) => r.id)).toEqual(["run-1"]);

    // 印のない実行は、いくつでも登録できる
    seed(other, "run-3");
    seed(other, "run-4");
    expect(store.listRuns()).toHaveLength(3);
  });

  test("版 5 の DB を開くと投入の印の列を足し、前からある実行はそのまま読める", async () => {
    const file = path.join(await tempDir("store"), "kantoku.db");
    const raw = new DatabaseSync(file);
    for (const sql of MIGRATIONS.slice(0, 5)) raw.exec(sql);
    raw.exec("PRAGMA user_version = 5");
    raw.exec(`
      INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at)
      VALUES ('old-1', '/repo', 'main', 'abc', 'k.yaml', 1, 'completed', '2026-12-20T09:00:00.000Z'),
             ('old-2', '/repo', 'main', 'abc', 'k.yaml', 1, 'completed', '2026-12-20T09:10:00.000Z');
    `);
    raw.close();
    const store = open(file);
    expect(store.listRuns().map((r) => r.id)).toEqual(["old-2", "old-1"]);
    seed(store, "run-1", "2026-12-20T10:00:00.000Z", undefined, { key: "key-a", digest: "d1" });
    expect(store.findSubmission("key-a")?.runId).toBe("run-1");
  });

  test("getRun は、読み取りの途中でトランザクションが終わっていても、元のエラーを投げる", async () => {
    class BrokenRead extends Store {
      protected override afterRunRowRead(): void {
        // I/O エラーなどで、SQLite が自分でトランザクションを終わらせたのと同じ状態にする
        this.db.exec("ROLLBACK");
        throw new Error("読み取りの失敗");
      }
    }
    const file = path.join(await tempDir("store"), "kantoku.db");
    seed(open(file), "run", "2026-12-20T10:00:00.000Z", 111);
    const store = new BrokenRead(file);
    try {
      expect(() => store.getRun("run")).toThrow("読み取りの失敗");
    } finally {
      store.close();
    }
  });

  describe("getRun の COMMIT が失敗するとき", () => {
    const failCommit = (store: Store) => {
      const exec = store.db.exec.bind(store.db);
      return vi.spyOn(store.db, "exec").mockImplementation((sql) => {
        if (sql === "COMMIT") throw new Error("COMMIT の失敗");
        exec(sql);
      });
    };

    test("読み取りも失敗していれば、読み取りのエラーを投げる", () => {
      class BrokenRead extends Store {
        protected override afterRunRowRead(): void {
          throw new Error("読み取りの失敗");
        }
      }
      const store = new BrokenRead(":memory:");
      stores.push(store);
      seed(store, "run");
      failCommit(store);
      expect(() => store.getRun("run")).toThrow("読み取りの失敗");
      expect(store.db.isTransaction).toBe(false);
    });

    test("COMMIT のエラーを投げ、トランザクションを残さない (次の操作ができる)", () => {
      const store = open();
      seed(store, "run");
      const spy = failCommit(store);
      expect(() => store.getRun("run")).toThrow("COMMIT の失敗");
      expect(store.db.isTransaction).toBe(false);
      spy.mockRestore();
      expect(store.getRun("run")?.id).toBe("run");
    });
  });

  test("新しい DB で別のプロセスが書き込みのロックを持っていても、外れるまで待って開く", async () => {
    const dir = await tempDir("store");
    const file = path.join(dir, "kantoku.db");
    // まだ WAL でない空の DB で、別のプロセスが書き込みのロックを 500ms 持つ
    // (2 つのプロセスが同時に WAL へ切り替えるときに、先に進んだほうが持つのと同じロック)
    const script = `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(process.argv[1]);
      db.exec("BEGIN IMMEDIATE");
      process.stdout.write("locked\\n");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
      db.exec("COMMIT");
      db.close();
    `;
    const child = spawn(process.execPath, ["-e", script, file], { stdio: ["ignore", "pipe", "inherit"] });
    const exited = once(child, "exit");
    await once(child.stdout, "data");

    const store = open(file);
    expect(store.db.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    expect(store.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    expect((await exited)[0]).toBe(0);
  });

  test("WAL への切り替えは、途中でロックの種類が変わっても 5 秒を上限にし、終わったら busy_timeout を 5 秒にする", () => {
    // 時計を差し替え、実際には待たずに確かめる。別の接続が、4.5 秒までは IMMEDIATE (すぐに SQLITE_BUSY)、
    // そのあとは until まで EXCLUSIVE (busy_timeout まで待つ) のロックを持っているものとして振る舞う
    const openLocked = (until: number) => {
      let clock = 0;
      const exec = DatabaseSync.prototype.exec;
      const spies = [
        vi.spyOn(performance, "now").mockImplementation(() => clock),
        vi.spyOn(Atomics, "wait").mockImplementation((_array, _index, _value, ms) => {
          clock += ms ?? 0;
          return "timed-out";
        }),
        vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
          if (sql.includes("journal_mode") && clock < until) {
            const { timeout } = this.prepare("PRAGMA busy_timeout").get() as { timeout: number };
            if (clock >= 4500) clock = Math.min(clock + timeout, until);
            if (clock < until) throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          exec.call(this, sql);
        }),
      ];
      try {
        return { store: open(), elapsed: clock };
      } catch (error) {
        return { error, elapsed: clock };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };

    const locked = openLocked(Number.POSITIVE_INFINITY);
    expect(locked.error).toMatchObject({ message: "database is locked" });
    expect(locked.elapsed).toBeGreaterThanOrEqual(5000);
    expect(locked.elapsed).toBeLessThan(5100);

    // 期限の前にロックが外れれば開ける
    const { store } = openLocked(4900);
    expect(store?.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  });

  test("開く途中で失敗したら、DB を閉じて元のエラーを投げる", async () => {
    const file = path.join(await tempDir("store"), "kantoku.db");
    // 版は 0 なのにテーブルがあるので、移行に失敗する
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE runs (id TEXT)");
    raw.close();

    const exec = vi.spyOn(DatabaseSync.prototype, "exec");
    try {
      expect(() => new Store(file)).toThrow("table runs already exists");
      expect((exec.mock.contexts[0] as DatabaseSync).isOpen).toBe(false);
    } finally {
      exec.mockRestore();
    }
  });

  test("ROLLBACK そのものが失敗しても、元のエラーを投げる", () => {
    const store = open();
    seed(store);
    const real = store.db.exec.bind(store.db);
    const exec = vi.spyOn(store.db, "exec").mockImplementation((sql) => {
      if (sql === "ROLLBACK") throw new Error("ROLLBACK の失敗");
      real(sql);
    });
    try {
      // 同じ ID の実行は登録できない
      expect(() => seed(store)).toThrow("UNIQUE constraint failed: runs.id");
      expect(exec).toHaveBeenCalledWith("ROLLBACK");
    } finally {
      exec.mockRestore();
    }
  });

  test("版 3 の DB を開くと recovered_at を足し、前からある実行はそのまま読める", async () => {
    const dir = await tempDir("store");
    const file = path.join(dir, "kantoku.db");
    const raw = new DatabaseSync(file);
    for (const sql of MIGRATIONS.slice(0, 3)) raw.exec(sql);
    raw.exec("PRAGMA user_version = 3");
    raw.exec(`
      INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at, ended_at, pid)
      VALUES ('old-done', '/repo', 'main', 'abc', 'k.yaml', 1, 'interrupted', '2026-12-20T09:00:00.000Z', '2026-12-20T09:30:00.000Z', 111),
             ('old-running', '/repo', 'main', 'abc', 'k.yaml', 1, 'running', '2026-12-20T10:00:00.000Z', NULL, 111);
    `);
    raw.close();

    const store = open(file);
    expect(store.db.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    // 前の版が interrupted にした実行には印がない (前の版と同じ扱いのまま)
    const old = store.getRun("old-done");
    expect(old).toMatchObject({ status: "interrupted", pid: 111 });
    expect(old?.recoveredAt).toBeUndefined();
    // 移行したあとに片付けた実行には印が付く
    const endedAt = "2026-12-20T12:00:00.000Z";
    expect(
      store.recoverInterrupted(
        endedAt,
        () => false,
        () => false,
      ),
    ).toEqual(["old-running"]);
    expect(store.getRun("old-running")?.recoveredAt).toBe(endedAt);
  });

  test("版 6 の DB を開くと unstopped を足し、前からある試行は「残っていない」と同じに読む", async () => {
    const file = path.join(await tempDir("store"), "kantoku.db");
    const raw = new DatabaseSync(file);
    for (const sql of MIGRATIONS.slice(0, 6)) raw.exec(sql);
    raw.exec("PRAGMA user_version = 6");
    raw.exec(`
      INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at)
      VALUES ('old', '/repo', 'main', 'abc', 'k.yaml', 1, 'completed', '2026-12-20T09:00:00.000Z');
      INSERT INTO tasks (run_id, id, position, agent, status, branch, worktree)
      VALUES ('old', 'a', 0, 'command', 'error', 'b', '/w');
      INSERT INTO attempts (run_id, task_id, attempt, started_at, pid) VALUES ('old', 'a', 1, 'x', 111);
    `);
    raw.close();
    const store = open(file);
    const attempt = () => store.getRun("old")?.tasks[0]?.attempts[0];
    expect(attempt()).toEqual({ attempt: 1, startedAt: "x", pid: 111, agentExitCode: null });
    store.updateAttempt("old", "a", 1, { unstopped: "止められません" });
    expect(attempt()?.unstopped).toBe("止められません");
  });

  test("版 9 の DB を開くと off_branch を足し、前からあるタスクは「分からない」に読む", async () => {
    const file = path.join(await tempDir("store"), "kantoku.db");
    const raw = new DatabaseSync(file);
    for (const sql of MIGRATIONS.slice(0, 9)) raw.exec(sql);
    raw.exec("PRAGMA user_version = 9");
    raw.exec(`
      INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at)
      VALUES ('old', '/repo', 'main', 'abc', 'k.yaml', 1, 'completed', '2026-12-20T09:00:00.000Z');
      INSERT INTO tasks (run_id, id, position, agent, status, branch, worktree, commit_sha)
      VALUES ('old', 'a', 0, 'command', 'error', 'b', '/w', 'c1');
    `);
    raw.close();
    const store = open(file);
    const task = () => store.getRun("old")?.tasks[0];
    expect(task()).toMatchObject({ commit: "c1" });
    expect(task()).not.toHaveProperty("offBranch");
    store.updateTask("old", "a", { commit: "c2", offBranch: true });
    expect(task()).toMatchObject({ commit: "c2", offBranch: true });
    store.updateTask("old", "a", { commit: "c3", offBranch: false });
    expect(task()).not.toHaveProperty("offBranch");
  });

  test("古い DB を複数のプロセスが同時に開いても、移行は 1 度だけ行う", async () => {
    const dir = await tempDir("store");
    const file = path.join(dir, "kantoku.db");
    // 版 1 の DB を作る (最初の移行だけを当てたもの)
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA journal_mode = WAL");
    raw.exec(MIGRATIONS[0] as string);
    raw.exec("PRAGMA user_version = 1");
    raw.close();

    const storeUrl = new URL("../src/store.ts", import.meta.url).href;
    const script = `
      const { Store } = await import(${JSON.stringify(storeUrl)});
      const until = Number(process.argv[2]);
      while (Date.now() < until) {}
      new Store(process.argv[1]).close();
    `;
    const until = String(Date.now() + 500);
    const children = Array.from({ length: 4 }, () =>
      spawn(process.execPath, ["--input-type=module", "-e", script, file, until], {
        stdio: ["ignore", "ignore", "pipe"],
      }),
    );
    const results = await Promise.all(
      children.map(async (child) => {
        let stderr = "";
        child.stderr.on("data", (d) => {
          stderr += d;
        });
        const [code] = await once(child, "exit");
        return { code, stderr };
      }),
    );
    expect(results).toEqual(results.map(() => ({ code: 0, stderr: "" })));
    const check = new DatabaseSync(file);
    expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
    check.close();
  });

  describe("ログの状態", () => {
    const attempt = (store: Store, task = "a-task") =>
      store.getRun("run-1")?.tasks.find((t) => t.id === task)?.attempts[0];

    test("記録するまでは無く (分からない)、エージェントと検証を別々に記録する", () => {
      const store = open();
      seed(store);
      store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:01:00.000Z");
      expect(attempt(store)).not.toHaveProperty("agentLog");
      expect(attempt(store)).not.toHaveProperty("verifyLog");

      store.updateAttempt("run-1", "a-task", 1, { agentLog: { state: "complete" } });
      expect(attempt(store)?.agentLog).toEqual({ state: "complete" });
      expect(attempt(store)).not.toHaveProperty("verifyLog");

      store.updateAttempt("run-1", "a-task", 1, {
        verifyLog: { state: "incomplete", reason: "ENOSPC: no space left on device" },
        verifyExitCode: 0,
      });
      expect(attempt(store)).toMatchObject({
        agentLog: { state: "complete" },
        verifyLog: { state: "incomplete", reason: "ENOSPC: no space left on device" },
        verifyExitCode: 0,
      });
    });

    test("悪い方の状態を残す (complete < incomplete < cut)。cut は incomplete で隠さず、complete で失敗を消さない", () => {
      const store = open();
      seed(store);
      store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:01:00.000Z");
      const set = (agentLog: { state: "complete" | "incomplete" | "cut"; reason?: string }) => {
        store.updateAttempt("run-1", "a-task", 1, { agentLog });
        return attempt(store)?.agentLog;
      };
      expect(set({ state: "complete" })).toEqual({ state: "complete" });
      expect(set({ state: "incomplete", reason: "EIO" })).toEqual({ state: "incomplete", reason: "EIO" });
      expect(set({ state: "complete" })).toEqual({ state: "incomplete", reason: "EIO" });
      // incomplete のあとの cut は、cut に上がる
      expect(set({ state: "cut", reason: "子が残った" })).toEqual({ state: "cut", reason: "子が残った" });
      // cut のあとの incomplete や complete では、cut のままにする
      expect(set({ state: "incomplete", reason: "ENOSPC" })).toEqual({ state: "cut", reason: "子が残った" });
      expect(set({ state: "complete" })).toEqual({ state: "cut", reason: "子が残った" });
      // 同じ cut なら、新しい理由 (重なった原因をそろえたもの) に替える
      expect(set({ state: "cut", reason: "子が残った（ログの書き込みにも失敗しました: ENOSPC）" })).toEqual({
        state: "cut",
        reason: "子が残った（ログの書き込みにも失敗しました: ENOSPC）",
      });
      // 検証のログには及ばない
      expect(attempt(store)).not.toHaveProperty("verifyLog");
    });

    test("理由の NUL は替えて記録し、NUL のところで切れない", () => {
      const store = open();
      seed(store);
      store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.updateAttempt("run-1", "a-task", 1, { agentLog: { state: "incomplete", reason: "前\0後" } });
      expect(attempt(store)?.agentLog).toEqual({ state: "incomplete", reason: "前\uFFFD後" });
    });

    test("長すぎる理由は上限で切り、切ったことが分かる印を付ける", () => {
      const store = open();
      seed(store);
      store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.updateAttempt("run-1", "a-task", 1, {
        agentLog: { state: "incomplete", reason: "あ".repeat(MAX_LOG_REASON_CHARS + 1) },
        verifyLog: { state: "cut", reason: "い".repeat(MAX_LOG_REASON_CHARS) },
      });
      expect(attempt(store)?.agentLog?.reason).toBe(`${"あ".repeat(MAX_LOG_REASON_CHARS)}…（以下略）`);
      // ちょうど上限なら切らない
      expect(attempt(store)?.verifyLog?.reason).toBe("い".repeat(MAX_LOG_REASON_CHARS));
      // サロゲートペアの途中では切らない
      const cut = normalizeLogReason("🙂".repeat(MAX_LOG_REASON_CHARS + 1)) as string;
      expect(cut).toBe(`${"🙂".repeat(MAX_LOG_REASON_CHARS)}…（以下略）`);
    });

    test("空の理由は記録せず、理由なしにする", () => {
      const store = open();
      seed(store);
      store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.updateAttempt("run-1", "a-task", 1, { agentLog: { state: "incomplete", reason: "" } });
      expect(attempt(store)?.agentLog).toEqual({ state: "incomplete" });
      expect(store.db.prepare("SELECT agent_log_reason AS r FROM attempts").get()).toEqual({ r: null });
    });

    test("版 3 の DB を移行しても行は残り、前からある試行のログの状態は「分からない」のままにする", async () => {
      const dir = await tempDir("store");
      const file = path.join(dir, "kantoku.db");
      // 版 3 の DB を作り、その版の列だけで実行・タスク・試行を入れる
      const raw = new DatabaseSync(file);
      for (const sql of MIGRATIONS.slice(0, 3)) raw.exec(sql);
      raw.exec("PRAGMA user_version = 3");
      raw.exec(`
        INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at, ended_at, pid, claimed_at)
          VALUES ('old-run', '/repo', 'main', 'abc123', '/repo/k.yaml', 1, 'completed', '2026-12-01T10:00:00.000Z', '2026-12-01T11:00:00.000Z', 42, '2026-12-01T10:00:01.000Z');
        INSERT INTO tasks (run_id, id, position, agent, status, branch, worktree, created, commit_sha, error)
          VALUES ('old-run', 't', 0, 'claude', 'error', 'kantoku/old-run/t', '/wt/t', 1, 'def456', 'ログを書き込めません: ENOSPC');
        INSERT INTO attempts (run_id, task_id, attempt, started_at, ended_at, agent_exit_code, timed_out, verify_exit_code, verify_ran, cost_usd, session_id, summary, error, pid)
          VALUES ('old-run', 't', 1, '2026-12-01T10:00:02.000Z', '2026-12-01T10:30:00.000Z', 0, 0, 1, 1, 0.5, 'sess', '要約', NULL, 77),
                 ('old-run', 't', 2, '2026-12-01T10:30:01.000Z', '2026-12-01T11:00:00.000Z', NULL, 0, NULL, 0, NULL, NULL, NULL, 'ログを書き込めません: ENOSPC', 78);
      `);
      raw.close();

      const store = open(file);
      const run = store.getRun("old-run");
      expect(run).toMatchObject({ status: "completed", pid: 42, claimedAt: "2026-12-01T10:00:01.000Z" });
      const task = run?.tasks[0];
      expect(task).toMatchObject({ status: "error", created: true, commit: "def456" });
      expect(task?.attempts).toEqual([
        {
          attempt: 1,
          startedAt: "2026-12-01T10:00:02.000Z",
          endedAt: "2026-12-01T10:30:00.000Z",
          agentExitCode: 0,
          timedOut: false,
          verifyExitCode: 1,
          costUsd: 0.5,
          sessionId: "sess",
          summary: "要約",
          pid: 77,
        },
        {
          attempt: 2,
          startedAt: "2026-12-01T10:30:01.000Z",
          endedAt: "2026-12-01T11:00:00.000Z",
          agentExitCode: null,
          timedOut: false,
          error: "ログを書き込めません: ENOSPC",
          pid: 78,
        },
      ]);
      // 移行したあとは、前からある試行にも記録できる
      store.updateAttempt("old-run", "t", 2, { agentLog: { state: "incomplete", reason: "ENOSPC" } });
      expect(store.getRun("old-run")?.tasks[0]?.attempts[1]?.agentLog).toEqual({
        state: "incomplete",
        reason: "ENOSPC",
      });
      const check = new DatabaseSync(file);
      expect(check.prepare("PRAGMA user_version").get()).toEqual({ user_version: MIGRATIONS.length });
      check.close();
    });

    test("知らない値が入っていても complete とは読まない", () => {
      const store = open();
      seed(store);
      store.startAttempt("run-1", "a-task", 1, "2026-12-20T10:01:00.000Z");
      store.db.exec("UPDATE attempts SET agent_log_state = 'truncated', verify_log_state = ''");
      expect(attempt(store)).not.toHaveProperty("agentLog");
      expect(attempt(store)).not.toHaveProperty("verifyLog");
    });
  });

  test("forRepo はリポジトリの .kantoku/kantoku.db を使う", async () => {
    const dir = await tempDir("store");
    const store = Store.forRepo(dir);
    stores.push(store);
    expect(store.file).toBe(path.join(dir, ".kantoku", "kantoku.db"));
  });
});

describe("動かしているプロセスの記録", () => {
  const endedAt = "2026-12-20T12:00:00.000Z";
  const startedAt = "2026-12-20T10:00:00.000Z";
  const self = { startTime: "900", pidNs: "pid:[1]", bootId: "boot", timeNs: "time:[1]", procTrusted: true };
  const executor = { startTime: "100", pidNs: "pid:[1]", bootId: "boot", timeNs: "time:[1]" };
  const statOf = (pid: number, startTime: string) =>
    `${pid} (node) S ${Array(18).fill("0").join(" ")} ${startTime} 0`;

  function seedWith(store: Store, id: string, pid: number, mark: object = executor, group?: number) {
    seed(store, id, startedAt, pid);
    const run = store.getRun(id);
    if (!run) throw new Error("no run");
    store.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
    store.createRun({ ...run, executor: mark });
    if (group !== undefined) {
      store.startAttempt(id, "a-task", 1, startedAt);
      store.db.prepare("UPDATE attempts SET pid = ? WHERE run_id = ?").run(group, id);
    }
  }
  const recover = (store: Store, view: object = {}) =>
    store.recoverInterrupted(
      endedAt,
      () => true,
      () => true,
      // どの pid にも、開始時刻 900 のプロセスがいる
      { self, procStat: (pid: number) => statOf(pid, "900"), ...view },
    );

  test("登録した値を、そのまま返す", () => {
    const store = open();
    seedWith(store, "run-1", 1, { ...executor, daemonLock: "8:42" });
    expect(store.getRun("run-1")?.executor).toEqual({ ...executor, daemonLock: "8:42" });
  });

  test("同じ pid (再起動したコンテナの PID 1) と使い回された pid の、前の代の実行を片付ける", () => {
    const store = open();
    seedWith(store, "first", 1, executor, 30);
    seedWith(store, "reused", 50);
    // 親は終わっていても、同じ名前空間にエージェントのグループが残っている
    seedWith(store, "child", 50, executor, 60);
    seedWith(store, "mine", 70, { ...executor, startTime: "900" });
    expect(recover(store).sort()).toEqual(["first", "reused"]);
    expect(store.getRun("reused")).toMatchObject({ status: "interrupted", recoveredAt: endedAt });
    // コンテナごと終わっているので、残ったプロセスを疑う印は入れない
    expect(store.getRun("first")).toMatchObject({ status: "interrupted", endedAt });
    expect(store.getRun("first")?.recoveredAt).toBeUndefined();
  });

  test("別のコンテナで動いているかもしれない実行は、pid がここになくても片付けない", () => {
    const store = open();
    const elsewhere = { ...executor, pidNs: "pid:[2]" };
    seedWith(store, "other", 50, elsewhere);
    seedWith(store, "other-1", 1, { ...elsewhere, daemonLock: "8:42" });
    const none = { procStat: () => undefined, isAlive: () => false };
    expect(recover(store, none)).toEqual([]);
    expect(recover(store, { ...none, heldLock: "8:43" })).toEqual([]);
    // その daemon が持っていたロックを取れたなら、その daemon のコンテナは終わっている
    expect(recover(store, { ...none, heldLock: "8:42" })).toEqual(["other-1"]);
  });

  test("調べてから閉じるまでに登録し直された実行は、同じ ID でも片付けない", () => {
    const store = open();
    seed(store, "run-1", startedAt, 50);
    const isAlive = () => {
      store.db.prepare("DELETE FROM runs WHERE id = 'run-1'").run();
      seed(store, "run-1", "2026-12-20T11:00:00.000Z", 51);
      return false;
    };
    expect(store.recoverInterrupted(endedAt, isAlive, () => false)).toEqual([]);
    expect(store.getRun("run-1")).toMatchObject({ status: "running", pid: 51 });
  });

  test("前の版の DB を開くと、値のない実行はそのまま残り、pid の有無だけで片付ける", async () => {
    const file = path.join(await tempDir("db"), "kantoku.db");
    const raw = new DatabaseSync(file);
    for (const sql of MIGRATIONS.slice(0, 7)) raw.exec(sql);
    raw.exec("PRAGMA user_version = 7");
    raw.exec(`INSERT INTO runs (id, repo, base_ref, base_commit, task_file, concurrency, status, started_at, pid)
              VALUES ('old', '/repo', 'main', 'abc', 'k.yaml', 1, 'running', '${startedAt}', 50)`);
    raw.close();
    const store = open(file);
    expect(store.getRun("old")).toMatchObject({ pid: 50 });
    expect(store.getRun("old")?.executor).toBeUndefined();
    expect(recover(store)).toEqual([]);
    expect(recover(store, { isAlive: () => false })).toEqual(["old"]);
  });
});

describe("closeRun の照合", () => {
  const at = "2026-12-20T12:00:00.000Z";
  const startedAt = "2026-12-20T10:00:00.000Z";
  const expected = { startedAt, pid: 50, claimed: true };

  test.each([
    ["登録した時刻", { ...expected, startedAt: "2026-12-20T09:00:00.000Z" }],
    ["pid", { ...expected, pid: 51 }],
    ["動かし始められたか", { ...expected, claimed: false }],
  ])("%s が違えば閉じない", (_, expect_) => {
    const store = open();
    seed(store, "run-1", startedAt, 50);
    store.claimRun("run-1", at);
    expect(store.closeRun("run-1", at, { expect: expect_ })).toBe(false);
    expect(store.getRun("run-1")?.status).toBe("running");
    expect(store.closeRun("run-1", at, { expect: expected })).toBe(true);
  });

  test("止まったことを確かめていない説明は、起動した (しかけた) 終わっていない試行だけに入れ、前の説明を残す", () => {
    const store = open();
    seed(store, "run-1", startedAt, 50);
    for (const attempt of [1, 2, 3, 4]) store.startAttempt("run-1", "a-task", attempt, startedAt);
    store.db.exec(`
      UPDATE attempts SET pid = 60, ended_at = '${at}' WHERE attempt = 1;
      UPDATE attempts SET pid = 61 WHERE attempt = 2;
      UPDATE attempts SET pid = ${PID_SPAWNING}, unstopped = '前から' WHERE attempt = 3;
    `);
    store.closeRun("run-1", at, { recovered: true, unstopped: "未確認" });
    const run = store.getRun("run-1");
    expect(run?.recoveredAt).toBe(at);
    expect(run?.tasks.find((t) => t.id === "a-task")?.attempts.map((a) => a.unstopped)).toEqual([
      undefined,
      "未確認",
      "前から",
      undefined,
    ]);
  });

  test("待たない指定なら、ほかの接続がロックしていてもすぐに失敗し、そのあとの書き込みは待つ設定に戻る", async () => {
    const file = path.join(await tempDir("db"), "kantoku.db");
    const store = open(file);
    seed(store, "run-1", startedAt, 50);
    const other = open(file);
    other.db.exec("BEGIN IMMEDIATE");
    const exec = vi.spyOn(store.db, "exec");
    expect(() => store.closeRun("run-1", at, { wait: false })).toThrow(/locked/);
    expect(exec.mock.calls[0]).toEqual(["PRAGMA busy_timeout = 0"]);
    expect(store.db.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
    other.db.exec("ROLLBACK");
    expect(store.closeRun("run-1", at, { wait: false })).toBe(true);
  });
});

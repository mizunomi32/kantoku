import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { Store } from "../src/store.ts";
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

function seed(store: Store, id = "run-1", startedAt = "2026-12-20T10:00:00.000Z") {
  store.createRun({
    id,
    repo: "/repo",
    baseRef: "main",
    baseCommit: "abc123",
    taskFile: "/repo/kantoku.yaml",
    concurrency: 2,
    status: "running",
    startedAt,
    tasks: [
      { id: "b-task", agent: "codex", status: "pending", branch: `kantoku/${id}/b-task`, worktree: "/wt/b" },
      { id: "a-task", agent: "claude", status: "pending", branch: `kantoku/${id}/a-task`, worktree: "/wt/a" },
    ],
  });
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
        status: "running",
        startedAt: "2026-12-20T10:00:00.000Z",
        taskCount: 2,
        passedCount: 1,
      },
      {
        id: "run-old",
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
    expect(raw.prepare("PRAGMA user_version").get()).toEqual({ user_version: 2 });
    expect(raw.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
    raw.close();
  });

  test("forRepo はリポジトリの .kantoku/kantoku.db を使う", async () => {
    const dir = await tempDir("store");
    const store = Store.forRepo(dir);
    stores.push(store);
    expect(store.file).toBe(path.join(dir, ".kantoku", "kantoku.db"));
  });
});

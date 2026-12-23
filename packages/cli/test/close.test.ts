import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ownExecutorMark, PID_SPAWNING } from "@kantoku/core";
import { startDaemon } from "@kantoku/daemon";
import { beforeEach, describe, expect, test } from "vitest";
import { cli, deadPid, git, initRepo, openStore, seedRun, tempDir } from "./helpers.ts";

const RUN = "20261221-100000-left";
let repo: string;
beforeEach(async () => {
  repo = await initRepo();
});

/** 実行中のまま残った実行。mark は、動かしていたプロセスを見分ける値 */
function seed(pid: number | null, mark: { startTime?: string; pidNs?: string; bootId?: string } = {}) {
  const store = openStore(repo);
  seedRun(store, repo, RUN, [{ id: "a" }]);
  store.db
    .prepare("UPDATE runs SET pid = ?, pid_start_time = ?, pid_ns = ?, boot_id = ?")
    .run(pid, mark.startTime ?? null, mark.pidNs ?? null, mark.bootId ?? null);
}
/** 終わっていない試行を、プロセスグループ pgid で足す */
function attempt(pgid: number) {
  const store = openStore(repo);
  store.startAttempt(RUN, "a", 1, "2026-12-20T10:01:00.000Z");
  store.db.prepare("UPDATE attempts SET pid = ?").run(pgid);
}
function record() {
  const store = openStore(repo);
  const run = store.getRun(RUN);
  if (!run) throw new Error("no run");
  return run;
}

describe("kantoku close", () => {
  test("動かしていたプロセスがもういない実行を、daemon なしで中断として閉じる", async () => {
    seed(deadPid());
    attempt(deadPid());
    const res = await cli(repo, "close", RUN);
    expect(res).toMatchObject({ code: 0, stderr: "" });
    expect(res.stdout).toContain(`実行 ${RUN} の記録を、中断として閉じました`);
    const run = record();
    expect(run).toMatchObject({ status: "interrupted", recoveredAt: expect.any(String) });
    expect(run.tasks[0]).toMatchObject({ status: "interrupted" });
    expect(run.tasks[0]?.attempts[0]?.endedAt).toBeDefined();
    // 残っていないことを確かめたので、clean を止める説明は入れない
    expect(run.tasks[0]?.attempts[0]?.unstopped).toBeUndefined();

    const again = await cli(repo, "close", RUN);
    expect(again.code).toBe(1);
    expect(again.stderr).toContain("すでに終わっています（中断）");
    expect(record().endedAt).toBe(run.endedAt);
  });

  test("動いていると分かっている実行は、--force でも閉じない", async () => {
    seed(process.pid, ownExecutorMark());
    // /proc のない環境では、動いているとまでは分からない
    if (ownExecutorMark().startTime === undefined) return;
    for (const args of [[], ["--force"]]) {
      const res = await cli(repo, "close", RUN, ...args);
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("まだ動いているので、閉じません");
      expect(res.stderr).toContain(`kantoku cancel ${RUN}`);
      expect(record().status).toBe("running");
    }
  });

  test("動いている daemon の pid なら、見分ける値がなくても閉じない。daemon より前に登録された実行は別", async () => {
    const daemon = await startDaemon({ repo, log: () => {} });
    try {
      seed(process.pid);
      const setStart = (at: string) => daemon.store.db.prepare("UPDATE runs SET started_at = ?").run(at);
      setStart(new Date(Date.parse(daemon.info.startedAt) + 1).toISOString());
      const res = await cli(repo, "close", RUN, "--force");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("まだ動いているので、閉じません");
      setStart(new Date(Date.parse(daemon.info.startedAt) - 1).toISOString());
      expect((await cli(repo, "close", RUN, "--force")).code).toBe(0);
    } finally {
      await daemon.stop();
    }
  });

  test.each([
    ["pid の記録がない", () => seed(null), "プロセスの記録がない"],
    ["同じ番号のプロセスがある", () => seed(process.pid), `pid ${process.pid}`],
    ["PID 1", () => seed(1), "pid 1"],
    [
      "別のコンテナ",
      () => seed(deadPid(), { ...ownExecutorMark(), startTime: "1", pidNs: "pid:[2]" }),
      "見えない場所",
    ],
    [
      "起動しかけの試行",
      () => {
        seed(deadPid());
        attempt(PID_SPAWNING);
      },
      "起動しようとしたところで記録が止まっていて",
    ],
  ])("確かめられないこと (%s) があれば伝えて断り、--force なら閉じる", async (_, prepare, reason) => {
    prepare();
    const res = await cli(repo, "close", RUN);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(reason);
    expect(res.stderr).toContain("--force");
    expect(record().status).toBe("running");

    const forced = await cli(repo, "close", RUN, "--force");
    expect(forced.code).toBe(0);
    expect(forced.stderr).toContain(reason);
    expect(record()).toMatchObject({ status: "interrupted", recoveredAt: expect.any(String) });
  });

  test("残っていそうなエージェントがいるまま閉じると、試行に残し、clean が worktree を消さない理由になる", async () => {
    seed(deadPid());
    // このテストのプロセスグループの代わりに、起動しかけの印を使う (実在するグループに頼らない)
    attempt(PID_SPAWNING);
    await cli(repo, "close", RUN, "--force");
    expect(record().tasks[0]?.attempts[0]?.unstopped).toContain("確かめられませんでした");
  });

  test("記録を書けなければ、そう伝えて何も変えない", async () => {
    seed(deadPid());
    const store = openStore(repo);
    store.db.exec(`CREATE TRIGGER no_close BEFORE UPDATE OF status ON runs
                   BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const res = await cli(repo, "close", RUN);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("記録を書き込めないので");
    expect(res.stderr).toContain("disk full");
    expect(record().status).toBe("running");
  });

  test("ない実行と、ID のない呼び出しは失敗する", async () => {
    expect((await cli(repo, "close", "nope")).code).toBe(1);
    expect((await cli(repo, "close")).stderr).toContain("kantoku close <runId>");
  });
});

describe("worktree を作ってから記録するまでに落ちた実行", () => {
  /** created を記録する直前に、動かしているプロセスが落ちる */
  async function crash(): Promise<string> {
    const script = path.join(await tempDir("crash"), "crash.mts");
    const core = (name: string) =>
      JSON.stringify(fileURLToPath(new URL(`../../core/src/${name}.ts`, import.meta.url)));
    await writeFile(
      script,
      `import { runTasks } from ${core("orchestrator")};
import { Store } from ${core("store")};
class Crashing extends Store {
  updateTask(run, task, patch) {
    if (patch.created) process.kill(process.pid, "SIGKILL");
    super.updateTask(run, task, patch);
  }
}
const repo = ${JSON.stringify(repo)};
const store = new Crashing(repo + "/.kantoku/kantoku.db");
const task = { id: "a", prompt: "p", agent: "command", retries: 0, dependsOn: [], verify: [],
  agents: { command: { run: "true" } } };
await runTasks({ version: 1, repo, base: "HEAD", concurrency: 1, tasks: [task] },
  { taskFile: "k.yaml", runId: ${JSON.stringify(RUN)}, store });
`,
    );
    const child = spawnSync(process.execPath, [script], { encoding: "utf8" });
    expect(child).toMatchObject({ signal: "SIGKILL", stderr: "" });
    return path.join(repo, ".kantoku", "worktrees", RUN, "a");
  }
  const branch = `kantoku/${RUN}/a`;
  const branches = () => git(repo, ["branch", "--list", branch]);

  test("kantoku が作ったものだと確かめて、clean で片付ける", async () => {
    const worktree = await crash();
    expect(existsSync(worktree)).toBe(true);
    expect(record().tasks[0]?.created).toBe(false);
    expect((await cli(repo, "close", RUN)).code).toBe(0);

    // 変更があれば、ほかの worktree と同じに残す
    await writeFile(path.join(worktree, "work.txt"), "work");
    const kept = await cli(repo, "clean", RUN, "--delete-branches");
    expect(kept.code).toBe(1);
    expect(existsSync(path.join(worktree, "work.txt"))).toBe(true);

    const res = await cli(repo, "clean", RUN, "--delete-branches", "--force");
    expect(res.code).toBe(0);
    expect(existsSync(worktree)).toBe(false);
    expect(await branches()).toBe("");
  });

  test("ブランチだけが残ったときも片付ける", async () => {
    const worktree = await crash();
    await git(repo, ["worktree", "remove", worktree]);
    await cli(repo, "close", RUN);
    const res = await cli(repo, "clean", RUN, "--delete-branches");
    expect(res.stdout).toContain(`ブランチを削除: ${branch}`);
    expect(await branches()).toBe("");
  });

  test("同じ名前でも、ほかの人が作ったブランチと worktree は、--force でも消さない", async () => {
    const worktree = await crash();
    await cli(repo, "close", RUN);
    // 残ったものを片付けた人が、同じ名前と場所で自分のものを作った
    await git(repo, ["worktree", "remove", worktree]);
    await git(repo, ["branch", "-D", branch]);
    await git(repo, ["worktree", "add", "-q", "-b", branch, worktree]);
    const res = await cli(repo, "clean", RUN, "--delete-branches", "--force");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("kantoku が作ったものだと確かめられないので残します");
    expect(existsSync(worktree)).toBe(true);
    expect(await branches()).not.toBe("");
  });

  test("途中までしか片付けなくても、次の clean で続きから片付ける", async () => {
    await crash();
    await cli(repo, "close", RUN);
    expect((await cli(repo, "clean", RUN)).code).toBe(0);
    expect(record().tasks[0]).toMatchObject({ created: true });
    // 印がなくなっても、kantoku のものと確かめたことは記録にある
    await git(repo, ["reflog", "expire", "--expire=all", `refs/heads/${branch}`]);
    expect((await cli(repo, "clean", RUN, "--delete-branches")).code).toBe(0);
    expect(await branches()).toBe("");
  });

  test("印が消えていれば、ブランチも残したことを伝える", async () => {
    const worktree = await crash();
    await cli(repo, "close", RUN);
    await git(repo, ["reflog", "expire", "--expire=all", `refs/heads/${branch}`]);
    const both = await cli(repo, "clean", RUN, "--delete-branches", "--force");
    expect(both.code).toBe(1);
    expect(both.stderr).toContain(`確かめられないので残します: .kantoku/worktrees/${RUN}/a、${branch}（`);
    await git(repo, ["worktree", "remove", worktree]);
    const alone = await cli(repo, "clean", RUN, "--delete-branches", "--force");
    expect(alone.code).toBe(1);
    expect(alone.stderr).toContain(`確かめられないので残します: ${branch}（`);
    expect(await branches()).not.toBe("");
  });

  test.skipIf(!existsSync("/proc/self/stat"))(
    "動いている実行のものは、まだ作っている途中かもしれないので、--force でも残す",
    async () => {
      const worktree = await crash();
      const mark = ownExecutorMark();
      openStore(repo)
        .db.prepare("UPDATE runs SET pid = ?, pid_start_time = ?, pid_ns = ?, boot_id = ?")
        .run(process.pid, mark.startTime ?? null, mark.pidNs ?? null, mark.bootId ?? null);
      const res = await cli(repo, "clean", RUN, "--delete-branches", "--force");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("まだ作っている途中かもしれないので残します");
      expect(existsSync(worktree)).toBe(true);
      expect(await branches()).not.toBe("");
      expect(record().tasks[0]).toMatchObject({ created: false, creationMark: expect.any(String) });
    },
  );

  test("その場所の worktree が、ほかのブランチのものなら消さない", async () => {
    const worktree = await crash();
    await cli(repo, "close", RUN);
    await git(repo, ["worktree", "remove", worktree]);
    await git(repo, ["worktree", "add", "-q", "-b", "mine", worktree]);
    const res = await cli(repo, "clean", RUN, "--delete-branches", "--force");
    expect(res.code).toBe(1);
    expect(existsSync(worktree)).toBe(true);
    expect(await branches()).not.toBe("");
  });

  test("ブランチは kantoku のものでも、その場所にほかの人のものがあれば消さない", async () => {
    const worktree = await crash();
    await cli(repo, "close", RUN);
    await git(repo, ["worktree", "remove", worktree]);
    await git(repo, ["worktree", "add", "-q", "--detach", worktree]);
    const res = await cli(repo, "clean", RUN, "--delete-branches", "--force");
    expect(res.code).toBe(1);
    expect(existsSync(worktree)).toBe(true);
    expect(await branches()).not.toBe("");
  });
});

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { TaskBranch } from "../src/branch.ts";
import type { TaskSpec } from "../src/config.ts";
import { git } from "../src/git.ts";
import { type OrchestratorEvent, runTasks, worktreePath } from "../src/orchestrator.ts";
import { initRepo, tempDir } from "./helpers.ts";

const BRANCH = "kantoku/run-1/a";
const REF = `refs/heads/${BRANCH}`;

let repo: string;
let shared: string;
beforeEach(async () => {
  repo = await initRepo();
  shared = await tempDir("shared");
});

const q = (p: string) => `'${p.replaceAll("'", `'\\''`)}'`;
const worktree = () => worktreePath(repo, "run-1", "a");
const rev = (ref: string) => git(repo, ["rev-parse", "--verify", ref]);
const headRef = () => git(worktree(), ["symbolic-ref", "HEAD"]);
const files = async (ref: string) =>
  (await git(repo, ["ls-tree", "--name-only", ref])).split("\n").filter((f) => f !== "README.md");
/** シェルの断片。name のファイルを作ってコミットする */
const commit = (name: string) => `echo ${name} > ${name}; git add ${name}; git commit -qm ${name}`;
/** いまの HEAD を shared の name に書き出す */
const note = (name: string) => `git rev-parse HEAD > ${q(path.join(shared, name))}`;
const noted = async (name: string) => (await readFile(path.join(shared, name), "utf8")).trim();

/** シェルコマンドをエージェントとして、タスク a だけを動かす */
async function run(agent: string, extra: Partial<TaskSpec> = {}, onEvent?: (e: OrchestratorEvent) => void) {
  const record = await runTasks(
    {
      repo,
      base: "HEAD",
      concurrency: 1,
      tasks: [
        {
          id: "a",
          prompt: "a",
          agent: "command",
          retries: 0,
          timeoutMinutes: 1,
          agentOptions: { claude: {}, codex: {}, command: { run: `set -e; ${agent}` } },
          ...extra,
        },
      ],
    },
    { taskFile: "k.yaml", runId: "run-1", killGraceMs: 200, ...(onEvent ? { onEvent } : {}) },
  );
  const t = record.tasks[0];
  if (!t) throw new Error("タスクの記録がない");
  return t;
}

describe("HEAD がタスクのブランチより先にあれば、ブランチを進めて HEAD を戻す", () => {
  test.each([
    ["ブランチのない HEAD でコミットした", `git checkout -q --detach; ${commit("x")}; echo y > y`],
    ["ブランチのない HEAD で、コミットせずに終えた", "git checkout -q --detach; echo x > x; echo y > y"],
    [
      "reflog を残さない設定",
      `git config core.logAllRefUpdates false; git checkout -q --detach; ${commit("x")}; echo y > y`,
    ],
    ["新しいブランチに移った", `${commit("x")}; git checkout -q -b feature; echo y > y`],
  ])("%s", async (_, agent) => {
    const main = await rev("main");
    const t = await run(agent, { verify: "test -f x && test -f y" });
    expect(t).toMatchObject({ status: "passed", diff: { files: 2 } });
    expect(t.error).toBeUndefined();
    expect(await files(BRANCH)).toEqual(["x", "y"]);
    expect(t.commit).toBe(await rev(BRANCH));
    expect(await headRef()).toBe(REF);
    expect(await git(worktree(), ["status", "--porcelain"])).toBe("");
    expect(await rev("main")).toBe(main);
  });

  test("エージェントの作ったブランチは、kantoku のコミットでは動かさない", async () => {
    const t = await run(`git checkout -q -b feature; ${commit("x")}; ${note("x")}; echo y > y`);
    expect(t).toMatchObject({ status: "passed", diff: { files: 2, commits: 2 } });
    expect(await rev("feature")).toBe(await noted("x"));
    expect(await files(BRANCH)).toEqual(["x", "y"]);
  });

  test("検証がブランチのない HEAD にしたコミットも、ブランチに入れて数える", async () => {
    const t = await run("echo x > x", { verify: `git checkout -q --detach; ${commit("y")}` });
    expect(t).toMatchObject({ status: "passed", diff: { files: 2, commits: 2 } });
    expect(await files(BRANCH)).toEqual(["x", "y"]);
    expect(t.commit).toBe(await rev(BRANCH));
  });

  test("再試行の前に戻すので、次の試行はブランチの上で動き、差分には前の試行の分も入る", async () => {
    const t = await run(`git symbolic-ref HEAD >> ${q(path.join(shared, "heads"))}; echo line >> x`, {
      verify: `git checkout -q --detach; if [ -f y ]; then exit 0; fi; ${commit("y")}; exit 1`,
      retries: 1,
    });
    expect(t).toMatchObject({ status: "passed", diff: { files: 2, commits: 3 } });
    expect(t.attempts).toHaveLength(2);
    expect(await readFile(path.join(shared, "heads"), "utf8")).toBe(`${REF}\n${REF}\n`);
    expect(await files(BRANCH)).toEqual(["x", "y"]);
  });
});

describe("進められなければ、何も動かさずに、作業のある場所を伝える", () => {
  test("枝分かれしたブランチのない HEAD は、変更をその場にコミットして残す", async () => {
    const t = await run(
      `${commit("x")}; ${note("x")}; git checkout -q --detach HEAD~1; ${commit("y")}; echo z > z`,
      { verify: "true", retries: 1 },
    );
    const head = await git(worktree(), ["rev-parse", "HEAD"]);
    expect(t).toMatchObject({ status: "error", diff: { files: 2, commits: 2 }, commit: head });
    expect(t.error).toContain("枝分かれした");
    expect(t.error).toContain(head.slice(0, 12));
    expect(await files(head)).toEqual(["y", "z"]);
    expect(await rev(BRANCH)).toBe(await noted("x"));
    // 検証も再試行もしない
    expect(t.attempts).toHaveLength(1);
    expect(t.attempts[0]).not.toHaveProperty("verifyExitCode");
  });

  test("枝分かれしたほかのブランチには、コミットしない", async () => {
    await git(repo, ["branch", "other"]);
    const other = await rev("other");
    const t = await run(`${commit("x")}; ${note("x")}; git checkout -q other; echo z > z`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await noted("x") });
    expect(t.error).toMatch(
      /より前の、ブランチ other のコミット .*コミットしていない変更があれば、worktree に/,
    );
    expect(await rev("other")).toBe(other);
    expect(await rev(BRANCH)).toBe(await noted("x"));
    expect(await git(worktree(), ["status", "--porcelain"])).toBe("?? z");
  });

  test("ブランチを巻き戻す代わりに、前のコミットへ HEAD を移した", async () => {
    const t = await run(`${commit("x")}; ${note("x")}; git checkout -q --detach HEAD~1`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await noted("x") });
    expect(t.error).toContain("より前の");
    expect(await rev(BRANCH)).toBe(await noted("x"));
  });

  test("ブランチの名前を変えた", async () => {
    const t = await run(`${commit("x")}; git branch -m feature; echo y > y`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev("feature") });
    expect(t.error).toMatch(/がなくなっています.*ブランチ feature のコミット/);
    await expect(rev(REF)).rejects.toThrow();
    expect(await files("feature")).toEqual(["x"]);
  });

  test("HEAD の指すブランチが消された", async () => {
    const t = await run(
      `${commit("x")}; ${note("x")}; git checkout -q --detach; git branch -qD ${BRANCH}; git symbolic-ref HEAD ${REF}; echo y > y`,
    );
    expect(t).toMatchObject({ status: "error", diff: { files: 1, commits: 1 }, commit: await noted("x") });
    expect(t.error).toContain("消されているため");
    expect(t.error).toContain((await noted("x")).slice(0, 12));
    await expect(rev(REF)).rejects.toThrow();
  });

  test("まだコミットのないブランチに移った", async () => {
    const t = await run(`${commit("x")}; ${note("x")}; git checkout -q --orphan fresh; echo y > y`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await noted("x") });
    expect(t.error).toContain("まだコミットのないブランチ fresh");
    await expect(rev("refs/heads/fresh")).rejects.toThrow();
    expect(await rev(BRANCH)).toBe(await noted("x"));
  });

  test("rebase の途中で終わったら、途中のものをコミットしない", async () => {
    const t = await run(
      `echo x > f; git add f; git commit -qm x; ${note("x")}; git checkout -q --detach HEAD~1; echo y > f; git add f; git commit -qm y; ${note("y")}; git checkout -q ${BRANCH}; git rebase "$(cat ${q(path.join(shared, "y"))})" || true`,
    );
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await noted("x") });
    expect(t.error).toMatch(/^rebase の途中のまま/);
    expect(await rev(BRANCH)).toBe(await noted("x"));
    expect(await git(worktree(), ["rev-parse", "HEAD"])).toBe(await noted("y"));
  });

  test("cherry-pick の手順が残っている", async () => {
    const t = await run(
      `echo x > f; git add f; git commit -qm x; git checkout -q -b pick HEAD~1; echo y > f; git add f; git commit -qm y; ${commit("z")}; git checkout -q ${BRANCH}; git cherry-pick pick~1 pick || true; echo xy > f`,
    );
    expect(t.status).toBe("error");
    expect(t.error).toMatch(/^cherry-pick か revert の途中/);
    expect(await files(BRANCH)).toEqual(["f"]);
  });

  test("worktree の .git がなくなっていても、利用者のブランチにコミットしない", async () => {
    await writeFile(path.join(repo, "README.md"), "# 利用者の変更\n");
    const main = await rev("main");
    const t = await run(`${commit("x")}; echo y > y; rm .git`, { verify: "true" });
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev(BRANCH) });
    expect(t.error).toContain(".git がなくなったか");
    expect(await rev("main")).toBe(main);
    expect(await git(repo, ["status", "--porcelain"])).toBe(" M README.md");
    expect(existsSync(path.join(worktree(), "y"))).toBe(true);
  });

  test("タスクのブランチをほかのブランチの別名に変えられても、そのブランチを動かさない", async () => {
    const main = await rev("main");
    const t = await run(`git checkout -q --detach; git symbolic-ref ${REF} refs/heads/main; ${commit("x")}`);
    expect(t.status).toBe("error");
    expect(t.error).toContain("別名");
    expect(await rev("main")).toBe(main);
  });

  test("時間切れなどの理由は、作業の場所より先に書く", async () => {
    // どこまで進んだところで止められるかによらないよう、エージェントが動く前に HEAD を移しておく
    const t = await run("sleep 30", { timeoutMinutes: 0.01 }, (e) => {
      if (e.type !== "task.attempt") return;
      expect(spawnSync("git", ["checkout", "-q", "--orphan", "fresh"], { cwd: worktree() }).status).toBe(0);
    });
    expect(t.status).toBe("timeout");
    expect(t.error).toMatch(/^0\.01 分以内に終わりませんでした。HEAD が、まだコミットのないブランチ fresh/);
  });
});

describe("ほかの worktree が使っているブランチは動かさない", () => {
  test.each([
    [
      "ブランチを進めない",
      `git checkout -q --detach; git worktree add -q "$OTHER" ${BRANCH}; ${commit("x")}`,
    ],
    ["自動コミットもしない", `git worktree add -q --force "$OTHER" ${BRANCH}; echo x > x`],
    [
      "bisect の途中でも進めない",
      `git checkout -q --detach; git worktree add -q "$OTHER" ${BRANCH}; (cd "$OTHER"; git bisect start -q; git checkout -q --detach); ${commit("x")}`,
    ],
  ])("%s", async (_, agent) => {
    const base = await rev("main");
    const t = await run(`OTHER=${q(path.join(shared, "wt"))}; ${agent}`);
    expect(t.status).toBe("error");
    expect(t.error).toContain("ほかの worktree");
    expect(await rev(BRANCH)).toBe(base);
    expect(existsSync(path.join(worktree(), "x"))).toBe(true);
  });

  test("動かす必要がなければ検証に進み、検証のあとに動かす必要が出たら止める", async () => {
    const other = q(path.join(shared, "wt"));
    const t = await run(`${commit("x")}; git worktree add -q --force ${other} ${BRANCH}`, {
      verify: "echo y > y",
    });
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev(BRANCH) });
    expect(t.error).toContain("ほかの worktree");
    expect(t.attempts[0]?.verifyExitCode).toBe(0);
    expect(await files(BRANCH)).toEqual(["x"]);
  });
});

describe("検証がエージェントの作業を外したら、合格にしない", () => {
  test.each([
    ["ブランチを巻き戻した", "git reset -q --hard HEAD~1; echo y > y", "ブランチから外れました"],
    ["前のコミットへ移った", "git checkout -q --detach HEAD~1", "より前の"],
    ["ほかのブランチを作り直して移った", `git checkout -q -b side HEAD~1; ${commit("y")}`, "枝分かれした"],
  ])("%s", async (_, verify, reason) => {
    const t = await run(`${commit("x")}; ${note("x")}`, { verify, retries: 1 });
    // 記録に残すのは、エージェントの作業のあるコミットと、その差分
    expect(t).toMatchObject({ status: "error", diff: { files: 1, commits: 1 }, commit: await noted("x") });
    expect(t.error).toContain(reason);
    expect(t.attempts).toHaveLength(1);
  });

  test("不合格なら、不合格の理由に続けて書き、再試行しない", async () => {
    const t = await run(commit("x"), { verify: "git reset -q --hard HEAD~1; exit 1", retries: 1 });
    expect(t).toMatchObject({ status: "failed", diff: { files: 1 } });
    expect(t.error).toMatch(/^検証コマンドが終了コード 1 で失敗しました。検証コマンドがタスクのブランチ/);
    expect(t.attempts).toHaveLength(1);
  });
});

test("変更のない merge の途中なら、コミットして終える", async () => {
  await git(repo, ["checkout", "-q", "-b", "side"]);
  await git(repo, ["commit", "-q", "--allow-empty", "-m", "side"]);
  await git(repo, ["checkout", "-q", "main"]);
  const t = await run(`${commit("x")}; git merge -q --no-commit -s ours side`);
  expect(t).toMatchObject({ status: "passed", diff: { files: 1 } });
  expect(await git(repo, ["merge-base", "side", BRANCH])).toBe(await rev("side"));
});

describe("確かめている間に、ほかのプロセスが動かしたとき", () => {
  /** ブランチを進めてよいか確かめた直後 (先頭を読んだあと、進める前) に、fn を割り込ませる */
  const interrupt = (fn: () => Promise<unknown>) => {
    const target = TaskBranch.prototype as unknown as { checkUnused: () => Promise<void> };
    vi.spyOn(target, "checkUnused").mockImplementationOnce(async () => {
      await fn();
    });
  };

  test("ブランチが動いていたら、進めずに失敗し、どちらのコミットも残す", async () => {
    await git(repo, ["checkout", "-q", "-b", "side"]);
    await git(repo, ["commit", "-q", "--allow-empty", "-m", "side"]);
    await git(repo, ["checkout", "-q", "main"]);
    const side = await rev("side");
    interrupt(() => git(repo, ["update-ref", REF, side]));
    const t = await run(`git checkout -q --detach; ${commit("x")}; ${note("x")}`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await noted("x") });
    expect(t.error).toContain("進められませんでした");
    expect(await rev(BRANCH)).toBe(side);
    expect(await git(worktree(), ["rev-parse", "HEAD"])).toBe(await noted("x"));
  });

  test("ブランチのない HEAD に続けてコミットされていたら、そのコミットの場所を伝える", async () => {
    let late = "";
    interrupt(async () => {
      await git(worktree(), ["commit", "-q", "--allow-empty", "-m", "late"]);
      late = await git(worktree(), ["rev-parse", "HEAD"]);
    });
    const t = await run(`git checkout -q --detach; ${commit("x")}`);
    expect(t).toMatchObject({ status: "error", commit: late });
    expect(t.error).toContain(late.slice(0, 12));
  });
});

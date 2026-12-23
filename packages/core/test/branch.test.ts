import { spawnSync } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { chmod, readdir, readFile, symlink, writeFile } from "node:fs/promises";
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

  test("cherry-pick がぶつかって止まり、手順が残っていれば、衝突の印の入ったファイルをコミットしない", async () => {
    const t = await run(
      `echo x > f; git add f; git commit -qm x; ${note("x")}; git checkout -q -b pick HEAD~1; echo y > f; git add f; git commit -qm y; ${commit("z")}; git checkout -q ${BRANCH}; git cherry-pick pick~1 pick || true`,
    );
    expect(t).toMatchObject({ status: "error", diff: { files: 1, commits: 1 }, commit: await noted("x") });
    expect(t.error).toMatch(
      /^cherry-pick か revert の途中で止まっていて、まだ行っていない手順 \([0-9a-f]+\)/,
    );
    expect(await rev(BRANCH)).toBe(await noted("x"));
    expect(await readFile(path.join(worktree(), "f"), "utf8")).toContain("<<<<<<<");
  });

  test.each([
    ["worktree", `W=$PWD; cd ${"$MAIN"}; git worktree remove --force "$W"`],
    ["worktree の登録", 'rm -rf "$(git rev-parse --git-dir)"'],
  ])("%s がなくなっても、ブランチに残っているコミットと差分を記録する", async (_, agent) => {
    const t = await run(`MAIN=${q(repo)}; ${commit("x")}; ${note("x")}; ${agent}`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1, commits: 1 }, commit: await noted("x") });
    expect(t.error).toContain(
      `コミット ${(await noted("x")).slice(0, 12)} までの作業は、タスクのブランチ ${BRANCH} に残っています`,
    );
  });

  test("worktree の .git がなくなっていても、利用者のブランチにコミットしない", async () => {
    await writeFile(path.join(repo, "README.md"), "# 利用者の変更\n");
    const main = await rev("main");
    const t = await run(`${commit("x")}; echo y > y; rm .git`, { verify: "true" });
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev(BRANCH) });
    expect(t.error).toContain(".git がありません");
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

  test("タスクのブランチが別名に変えられていても、worktree の HEAD にある作業と差分を記録する", async () => {
    const t = await run(
      `git checkout -q --detach; ${commit("x")}; ${note("x")}; git symbolic-ref ${REF} refs/heads/main`,
    );
    expect(t).toMatchObject({ status: "error", diff: { files: 1, commits: 1 }, commit: await noted("x") });
    expect(t.error).toContain((await noted("x")).slice(0, 12));
  });

  test("作業のコミットが分からなければ、ベースを作業として記録しない", async () => {
    const t = await run(
      `${commit("x")}; git checkout -q --detach; git branch -qD ${BRANCH}; git symbolic-ref HEAD ${REF}; rm -r "$(git rev-parse --git-dir)/logs"`,
    );
    expect(t.status).toBe("error");
    expect(t.commit).toBeUndefined();
    expect(t.diff).toBeUndefined();
    expect(t.error).toContain("特定できません");
  });

  test.each([
    [".git をなくした", "echo x > x; rm .git"],
    ["別のリポジトリに替えた", "echo x > x; rm .git; git init -q .; git add -A; git commit -qm x"],
    ["索引をロックしたままにした", 'echo x > x; touch "$(git rev-parse --git-dir)/index.lock"'],
  ])("%sとき、ベースのコミットを作業として記録せず、変更が worktree にあると伝える", async (_, agent) => {
    const t = await run(agent);
    expect(t.status).toBe("error");
    expect(t.commit).toBeUndefined();
    expect(t.diff).toBeUndefined();
    expect(t.error).toContain("タスクのブランチにコミットした作業はありません");
    expect(t.error).toContain(`コミットしていない変更があれば、worktree ${worktree()} に残っています`);
    expect(t.error).not.toContain((await rev("main")).slice(0, 12));
    expect(await readFile(path.join(worktree(), "x"), "utf8")).toBe("x\n");
  });

  test("前の試行のコミットをエージェントが捨てていたら、コミットに失敗しても、それを作業として記録しない", async () => {
    const first = `test -e ${q(path.join(shared, "x"))} || { ${commit("x")}; ${note("x")}; exit 0; }`;
    const t = await run(
      `${first}; git reset -q --hard HEAD~1; echo y > y; touch "$(git rev-parse --git-dir)/index.lock"`,
      { retries: 1, verify: "false" },
    );
    expect(t).toMatchObject({ status: "error", attempts: [{ attempt: 1 }, { attempt: 2 }] });
    expect(t.commit).toBeUndefined();
    expect(t.diff).toBeUndefined();
    expect(t.offBranch).toBeUndefined();
    expect(t.error).toContain("タスクのブランチにコミットした作業はありません");
    expect(t.error).toContain(`コミットしていない変更があれば、worktree ${worktree()} に残っています`);
  });

  test("検証がブランチをベースまで巻き戻し、コミットにも失敗したら、エージェントのコミットを記録して伝える", async () => {
    const t = await run(`${commit("x")}; ${note("x")}`, {
      verify: 'git reset -q --hard HEAD~1; echo y > y; touch "$(git rev-parse --git-dir)/index.lock"',
    });
    const x = await noted("x");
    expect(t).toMatchObject({ status: "error", commit: x, offBranch: true, diff: { files: 1 } });
    expect(t.error).toContain(
      `コミット ${x.slice(0, 12)} までの作業は、タスクのブランチ ${BRANCH} から外れています`,
    );
  });

  test("変更をコミットできず、検証の前にも作業がなければ、ベースのコミットを記録しない", async () => {
    const t = await run("true", { verify: "echo x > x; rm .git" });
    expect(t.status).toBe("error");
    expect(t.commit).toBeUndefined();
    expect(t.error).toContain("worktree ");
  });

  test("コミットした作業があれば、.git がなくなっても、残りの変更が worktree にあると伝える", async () => {
    const t = await run(`${commit("x")}; ${note("x")}; echo y > y; rm .git`);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await noted("x") });
    expect(t.error).toContain(`コミットしていない変更があれば、worktree ${worktree()} に残っています`);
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

describe("reflog の最後が HEAD と違うときは、索引を見て、置いていかれたかを決める", () => {
  /** ref を、ほかの worktree で change をコミットしたものに動かす */
  const outside = (change: string, ref = REF) =>
    `git worktree add -q --detach ../other; (cd ../other; ${change}; git add -A; git commit -qm outside; git update-ref ${ref} HEAD)`;
  /** worktree の HEAD の reflog の最後を、object にする */
  const logged = (object: string) =>
    `L=$(git rev-parse --git-path logs/HEAD); echo "$(git rev-parse HEAD) ${object} t <t@e> 0 +0000" >> "$L"`;
  const GONE = "1".repeat(40);

  test.each([
    ["git restore で合わせ直した", `${outside("echo x > x")}; git restore -s HEAD -SW .`],
    [
      "git read-tree で合わせ直した",
      `${outside("echo x > x; git rm -q README.md")}; git read-tree -u --reset HEAD`,
    ],
    [
      "コミットが reflog に残らなかった",
      `L=$(git rev-parse --git-path logs/HEAD); cp "$L" ../log; ${commit("x")}; cp ../log "$L"; rm ../log`,
    ],
    [
      "reflog を古いところまで消して、gc もした",
      `echo old > x; git add x; git commit -qm old; echo x > x; git commit -q -a --amend -m x; git reflog expire --expire-unreachable=now --all; git gc -q --prune=now`,
    ],
    ["reflog の最後のコミットが、もうない", `${commit("x")}; ${logged(GONE)}`],
  ])("%sのなら、続きをコミットする", async (_, agent) => {
    const t = await run(`${agent}; echo y > y`);
    expect(t.error).toBeUndefined();
    expect(t.status).toBe("passed");
    expect(await files(BRANCH)).toEqual(["x", "y"]);
  });

  test.each([
    ["足した", "echo x > x", "x"],
    ["消した", "rm README.md", "README.md"],
    ["書き換えた", "echo x > README.md", "README.md"],
    ["実行できるようにした", "chmod +x README.md", "README.md"],
  ])("ほかの worktree で%sファイルが索引に入っていなければ、取り消さない", async (_, change, name) => {
    const t = await run(`${outside(`echo z > z; ${change}`)}; git restore -s HEAD -SW z; echo y > y`);
    expect(t.status).toBe("error");
    expect(t.error).toContain(`前のコミット ${(await rev("main")).slice(0, 12)} のままのファイル (${name})`);
    expect(t.commit).toBe(await rev(BRANCH));
    expect(await git(repo, ["log", "--format=%s", "-1", BRANCH])).toBe("outside");
    expect(existsSync(path.join(worktree(), "y"))).toBe(true);
  });

  test("前のコミットを読めず、索引も HEAD と違えば、確かめられないと伝えてコミットしない", async () => {
    const t = await run(`${commit("x")}; ${logged(GONE)}; echo y > y; git add y`);
    expect(t.status).toBe("error");
    expect(t.error).toContain("合っているかを確かめられない");
    expect(await files(BRANCH)).toEqual(["x"]);
  });

  test.each([
    ["続きの作業があっても", "; echo y > y"],
    ["ほかに作業がなくても", ""],
  ])("HEAD のある別のブランチが動かされていたら、%s、取り消すコミットをしない", async (_, more) => {
    const t = await run(`git checkout -q -b feature; ${outside("echo x > x", "refs/heads/feature")}${more}`);
    expect(t).toMatchObject({ status: "error", commit: await rev("feature"), diff: { files: 1 } });
    expect(t.error).toContain("のままのファイル (x)");
    expect(await rev(BRANCH)).toBe(await rev("main"));
    expect(await files("feature")).toEqual(["x"]);
  });
});

describe("記録したコミットが、終わったときにタスクのブランチになかったかを記録する", () => {
  test.each([
    ["不合格でも、ブランチにある", commit("x"), { verify: "false" }, "failed", undefined],
    ["検証がブランチを巻き戻した", commit("x"), { verify: "git reset -q --hard HEAD~1" }, "error", true],
    [
      "不合格で、巻き戻してもいた",
      commit("x"),
      { verify: "git reset -q --hard HEAD~1; false" },
      "failed",
      true,
    ],
    [
      "ブランチには残っていて、HEAD だけ前に移った",
      `${commit("x")}; git checkout -q --detach HEAD~1`,
      {},
      "error",
      undefined,
    ],
    ["作業がない", "exit 3", {}, "error", undefined],
  ])("%s", async (_, agent, extra, status, offBranch) => {
    const t = await run(agent, extra);
    expect(t.status).toBe(status);
    expect(t.commit).toBeDefined();
    expect(t.offBranch).toBe(offBranch);
  });
});

describe("やめたか、手で終えた cherry-pick の記録だけが残っていても、エラーにしない", () => {
  beforeEach(async () => {
    for (const name of ["side", "side2", "side3"]) {
      await git(repo, ["checkout", "-q", "-b", name, "main"]);
      await writeFile(path.join(repo, name), `${name}\n`);
      await git(repo, ["add", name]);
      await git(repo, ["commit", "-q", "-m", name]);
    }
    await git(repo, ["checkout", "-q", "main"]);
  });
  const own = "echo q > side; git add side; git commit -qm q";

  test.each([
    [
      "reset --hard でやめた",
      `${own}; git cherry-pick side side2 || git reset -q --hard; ${commit("x")}`,
      "side x",
    ],
    [
      "残りを手で行った",
      `${own}; git cherry-pick side side2 || { echo r > side; git add side; git commit -qm res; git cherry-pick side2; }`,
      "side side2",
    ],
    [
      "最後の手順が空で止まった",
      `git cherry-pick side side2; git cherry-pick side3 side || true`,
      "side side2 side3",
    ],
    [
      "空で止まり、残りの手順の変更ももう入っている",
      `git cherry-pick side side2; git cherry-pick side2 side || true`,
      "side side2",
    ],
  ])("%s", async (_, agent, expected) => {
    const t = await run(agent, { verify: "true" });
    expect(t.error).toBeUndefined();
    expect(t.status).toBe("passed");
    expect((await files(BRANCH)).join(" ")).toBe(expected);
    // 記録が残ったままの場合を試している
    expect(existsSync(path.join(repo, ".git", "worktrees", "a", "sequencer"))).toBe(true);
  });
});

describe("ほかの worktree が使っているブランチは動かさない", () => {
  test("ほかの worktree の rebase や bisect が、調べている間に終わっても、失敗にしない", async () => {
    // あるのに読むと ENOENT になるもの (指す先のないリンク) で、確かめてから読むまでに消えたのと同じ様子を作る
    const other = path.join(shared, "wt");
    await git(repo, ["worktree", "add", "-q", "--detach", other]);
    const admin = await git(other, ["rev-parse", "--absolute-git-dir"]);
    await symlink("gone", path.join(admin, "BISECT_START"));
    const t = await run("echo x > x");
    expect(t.error).toBeUndefined();
    expect(t.status).toBe("passed");
  });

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

test("検証がブランチを巻き戻したことは、.git/info/grafts で履歴を差し替えても見落とさない", async () => {
  const t = await run(commit("x"), {
    verify: `X=$(git rev-parse HEAD); git reset -q --hard HEAD~1; ${commit("y")}; echo "$(git rev-parse HEAD) $X" > "$(git rev-parse --git-common-dir)/info/grafts"`,
  });
  expect(t.status).toBe("error");
  expect(t.error).toContain("ブランチから外れました");
});

describe("利用者の作業ツリーに触れない", () => {
  let before: { main: string; index: Buffer };
  beforeEach(async () => {
    await writeFile(path.join(repo, "README.md"), "# 利用者の変更\n");
    await writeFile(path.join(repo, "wip"), "wip\n");
    await git(repo, ["status"]);
    before = { main: await rev("main"), index: await readFile(path.join(repo, ".git", "index")) };
  });
  const expectUntouched = async () => {
    expect(await git(repo, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    expect(await rev("main")).toBe(before.main);
    expect((await readFile(path.join(repo, ".git", "index"))).equals(before.index)).toBe(true);
    expect(await git(repo, ["status", "--porcelain"])).toBe(" M README.md\n?? wip");
  };

  test.each([
    ["HEAD を戻す前", `git checkout -q --detach; ${commit("x")}`, ["x"]],
    ["コミットする前", "echo x > x", ["x"]],
  ])("残ったプロセスが、%sに worktree の .git を消しても", async (_, agent, saved) => {
    const proto = TaskBranch.prototype as unknown as { checkIdentity: () => Promise<void> };
    const real = proto.checkIdentity;
    vi.spyOn(proto, "checkIdentity").mockImplementationOnce(async function (this: typeof proto) {
      await real.call(this);
      rmSync(path.join(worktree(), ".git"));
    });
    const t = await run(agent, { verify: `touch ${q(path.join(shared, "verified"))}` });
    await expectUntouched();
    expect(await files(BRANCH)).toEqual(saved);
    // .git のない worktree で検証を動かすと、その git は利用者のリポジトリを動かしてしまう
    expect(t.status).toBe("error");
    expect(existsSync(path.join(shared, "verified"))).toBe(false);
  });

  test("worktree の core.worktree で利用者の作業ツリーを指しても、worktree のファイルをコミットする", async () => {
    const t = await run(
      `echo x > x; git config extensions.worktreeConfig true; git config --worktree core.worktree ${q(repo)}`,
    );
    expect(t).toMatchObject({ status: "passed", diff: { files: 1 } });
    expect(await files(BRANCH)).toEqual(["x"]);
    await expectUntouched();
  });

  test("worktree の索引を利用者の索引へのリンクに替えても、書き換えない", async () => {
    // 中身は同じで日時だけが違うと、git status は、ついでに索引を書き直そうとする
    const t = await run(
      `touch -d 2001-01-01 ${q(path.join(repo, "README.md"))} README.md; echo x > x; D=$(git rev-parse --git-dir); rm "$D/index"; ln -s ${q(path.join(repo, ".git", "index"))} "$D/index"`,
    );
    await expectUntouched();
    expect(t.status).toBe("error");
    expect(t.error).toContain("リンクに替わっています");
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

describe("merge がぶつかったまま終わったとき", () => {
  const doc = "説明:\n<<<<<<< HEAD\nこちら\n=======\nあちら\n>>>>>>> side\n";
  /** f を main と side で別々に変えておき、エージェントに side を merge させてぶつける */
  const merge = async (
    after: string,
    versions: (string | Buffer)[] = ["base\n", "main\n", "side\n"],
    {
      name = "f",
      before = "",
      by = "git merge -q side",
      ...extra
    }: Partial<TaskSpec> & { name?: string | Buffer; before?: string; by?: string } = {},
  ) => {
    const [base, main, side] = versions as [string, string, string];
    const file = Buffer.concat([Buffer.from(`${repo}/`), Buffer.from(name)]);
    const put = async (text: string | Buffer) => {
      await writeFile(file, text);
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-q", "-m", "f"]);
    };
    await put(base);
    await git(repo, ["checkout", "-q", "-b", "side"]);
    await put(side);
    await git(repo, ["checkout", "-q", "main"]);
    await put(main);
    // 競合はそのまま残っているので、merge するのは最初の試行だけ
    const once = `if [ ! -e ${q(path.join(shared, "merged"))} ]; then touch ${q(path.join(shared, "merged"))}; ${before} ! ${by} >&2; fi`;
    return run(`${once}; ${after}`, extra);
  };
  const unmerged = () => git(worktree(), ["ls-files", "-u"]);

  test.each([
    ["そのまま", "true"],
    ["印の一部だけを消した", "sed -i '/^<<<<<<</d; /^=======/d' f"],
    ["改行を CRLF に替えた", "sed -i 's/$/\\r/' f"],
  ])("競合の印が残っていれば、解決済みにせず、コミットしない (%s)", async (_, after) => {
    const t = await merge(after);
    expect(t.status).toBe("error");
    expect(t.error).toContain("解決していない競合の印 (<<<<<<< など) が残っているファイル (f)");
    // worktree の場所は 1 度だけ伝え、必要な行だったときの直し方も伝える
    expect(t.error?.split(worktree())).toHaveLength(2);
    expect(t.error).toContain("git add で解決済みに");
    expect(await rev(BRANCH)).toBe(await rev("main"));
    // 索引も、競合したままにしておく (add -A は、解決済みにしてしまう)
    expect(await unmerged()).not.toBe("");
  });

  test("解決していれば、git add していなくてもコミットして終える", async () => {
    expect(await merge("echo both > f")).toMatchObject({ status: "passed" });
    expect(await git(repo, ["show", `${BRANCH}:f`])).toBe("both");
    expect(await git(repo, ["merge-base", "side", BRANCH])).toBe(await rev("side"));
  });

  test.each([
    "git merge -q --squash side",
    "git cherry-pick -n side",
    "git diff main~1 side | git apply --3way",
  ])("相手の版を指す参照が残らない操作 (%s) でも、相手の版にもとからある行は印とみなさない", async (by) => {
    const theirs = "side\n<<<<<<< doc\n";
    const t = await merge("printf 'both\\n<<<<<<< doc\\n' > f", ["base\n", "main\n", theirs], { by });
    expect(t).toMatchObject({ status: "passed" });
    expect(await git(repo, ["show", `${BRANCH}:f`])).toBe("both\n<<<<<<< doc");
  });

  test("git が警告やトレースを stderr に書いても、解決していればコミットする", async () => {
    vi.stubEnv("GIT_TRACE", "1");
    try {
      expect(await merge("echo both > f")).toMatchObject({ status: "passed" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("索引を分ける設定でも、確かめるのに使った索引のファイルを残さない", async () => {
    // 本物の索引も分けておく。その分は、エージェントが終わる前からある
    const before = "git config core.splitIndex true; git update-index --split-index;";
    const list = path.join(shared, "list");
    const t = await merge(`ls "$(git rev-parse --absolute-git-dir)" > ${q(list)}`, undefined, { before });
    expect(t.status).toBe("error");
    const had = (await readFile(list, "utf8")).split("\n");
    expect(had.some((name) => name.startsWith("sharedindex."))).toBe(true);
    const now = await readdir(await git(worktree(), ["rev-parse", "--absolute-git-dir"]));
    expect(now.filter((name) => /^(sharedindex|kantoku-index)/.test(name) && !had.includes(name))).toEqual(
      [],
    );
  });

  describe("sparse-checkout の範囲の外でぶつかったとき", () => {
    const before = "git sparse-checkout set --no-cone /only/;";

    test("残った競合は、競合として伝える", async () => {
      const t = await merge("true", undefined, { before });
      expect(t.status).toBe("error");
      expect(t.error).toContain("解決していない競合の印");
    });

    test("解決していれば、範囲の外に書いたファイルごとコミットし、置いていないファイルは消さない", async () => {
      const t = await merge("echo both > f; echo new > g", undefined, { before });
      expect(t).toMatchObject({ status: "passed" });
      expect(existsSync(path.join(worktree(), "README.md"))).toBe(false);
      expect(await git(repo, ["ls-tree", "--name-only", BRANCH])).toBe("README.md\nf\ng");
    });
  });

  test("エージェントが失敗していたら、競合が残っていてもやり直させず、両方の理由を試行に残す", async () => {
    const t = await merge("exit 3", undefined, { retries: 1 });
    expect(t.status).toBe("error");
    expect(t.attempts).toHaveLength(1);
    for (const error of [t.error, t.attempts[0]?.error]) {
      expect(error).toContain("エージェントが終了コード 3 で終了しました");
      expect(error).toContain("解決していない競合の印");
    }
  });

  test("ファイルを消して解決してもよい", async () => {
    expect(await merge("rm f")).toMatchObject({ status: "passed" });
    expect(await files(BRANCH)).toEqual([]);
  });

  test("印と同じ形の行が、もとからファイルの中身なら断らない", async () => {
    const versions = [`base\n${doc}`, `main\n${doc}`, `side\n${doc}`];
    const resolve = "sed -i '1,5{/^[<=>]\\{7\\}/d}' f";
    expect(await merge(resolve, versions)).toMatchObject({ status: "passed" });
    expect(await git(repo, ["show", `${BRANCH}:f`])).toBe(`main\nside\n${doc}`.trimEnd());
  });

  test("印とまったく同じ行がもとからあっても、増えていれば残った印とみなす", async () => {
    const t = await merge("true", [`base\n${doc}`, `main\n${doc}`, `side\n${doc}`]);
    expect(t.status).toBe("error");
    expect(t.error).toContain("解決していない競合の印");
  });

  test.each([
    ["検証がある", { verify: "grep -qx both f" }],
    ["検証がない", {}],
  ])("再試行が残っていれば、競合をそのままにして、そのことを伝えてやり直させる (%s)", async (_, extra) => {
    const prompt = path.join(shared, "prompt");
    const saw = path.join(shared, "saw");
    // 2 回目は、残った競合を見てから解決する
    const resolve = `if [ -e ${q(prompt)} ]; then git ls-files -u > ${q(saw)}; grep -c '^<<<<<<<' f >> ${q(saw)}; echo both > f; fi; printf %s "$KANTOKU_PROMPT" > ${q(prompt)}`;
    const t = await merge(resolve, undefined, { retries: 1, ...extra });
    expect(t.status).toBe("passed");
    expect(t.attempts).toHaveLength(2);
    expect(t.attempts[0]?.error).toContain("解決していない競合の印");
    expect(t.attempts[0]?.endedAt).toBeTruthy();
    expect(await readFile(saw, "utf8")).toMatch(/ 1\tf\n.* 2\tf\n.* 3\tf\n1\n$/);
    expect(await readFile(prompt, "utf8")).toContain("競合を解決してください");
    expect(await git(repo, ["merge-base", "side", BRANCH])).toBe(await rev("side"));
  });

  test("再試行しても競合が残っていれば、検証せずに error で終える", async () => {
    const verified = path.join(shared, "verified");
    const t = await merge("true", undefined, { retries: 1, verify: `touch ${q(verified)}` });
    expect(t).toMatchObject({ status: "error" });
    expect(t.error).toContain("解決していない競合の印");
    expect(t.attempts).toHaveLength(2);
    expect(existsSync(verified)).toBe(false);
  });

  test("名前の変更どうしがぶつかり、印が索引の版にも入っていても、コミットしない", async () => {
    const lines = Array.from({ length: 20 }, (_, i) => `${i}\n`);
    const put = async (name: string) => {
      await writeFile(path.join(repo, name), lines.with(10, `${name}\n`).join(""));
      if (name !== "f") await git(repo, ["rm", "-q", "f"]);
      await git(repo, ["add", "-A"]);
      await git(repo, ["commit", "-q", "-m", name]);
    };
    await put("f");
    await git(repo, ["checkout", "-q", "-b", "side"]);
    await put("theirs");
    await git(repo, ["checkout", "-q", "main"]);
    await put("ours");
    const t = await run("! git merge -q side >&2");
    // 索引の「競合する前の版」に、印の入った merge の結果が入っている
    expect(await git(worktree(), ["show", ":2:ours"])).toContain("<<<<<<< ");
    expect(t.status).toBe("error");
    expect(t.error).toContain("解決していない競合の印");
    expect(await rev(BRANCH)).toBe(await rev("main"));
  });

  describe.each([
    ["置いてある", ""],
    ["sparse-checkout の範囲の外で、置かれていない", "git sparse-checkout set --no-cone /only/;"],
  ])("UTF-16 で置くファイル (.gitattributes は%s)", (_name, before) => {
    const utf16 = (text: string) => Buffer.from(text, "utf16le");
    const versions = [utf16("base\n"), utf16("main\n"), utf16("side\n")];
    beforeEach(() => writeFile(path.join(repo, ".gitattributes"), "f working-tree-encoding=UTF-16LE\n"));

    test("残った印にも気づく", async () => {
      const t = await merge("true", versions, { before });
      expect(t.status).toBe("error");
      expect(t.error).toContain("解決していない競合の印");
      expect(await git(repo, ["ls-files", "--", ".gitattributes"])).toBe(".gitattributes");
    });

    test("解決していればコミットし、.gitattributes は消さない", async () => {
      const t = await merge("printf 'both\\n' | iconv -f UTF-8 -t UTF-16LE > f", versions, { before });
      expect(t.status).toBe("passed");
      expect(await git(repo, ["show", `${BRANCH}:f`])).toBe("both");
      expect(await git(repo, ["ls-tree", "--name-only", BRANCH])).toBe(".gitattributes\nREADME.md\nf");
    });
  });

  test.skipIf(process.platform !== "linux")("名前が UTF-8 でないファイルに残った印にも気づく", async () => {
    const t = await merge("true", undefined, { name: Buffer.from([0x61, 0xe9]) });
    expect(t.status).toBe("error");
    expect(t.error).toContain("解決していない競合の印");
  });

  test("置くときに中身を変えるフィルターがあっても、もとからの行は印とみなさない", async () => {
    // worktree では印と同じ形の行が、リポジトリでは「x doc」になる
    await git(repo, ["config", "filter.doc.clean", "sed 's/^<<<<<<< doc/x doc/'"]);
    await git(repo, ["config", "filter.doc.smudge", "sed 's/^x doc/<<<<<<< doc/'"]);
    await writeFile(path.join(repo, ".gitattributes"), "f filter=doc\n");
    const versions = ["base", "main", "side"].map((v) => `${v}\n<<<<<<< doc\n`);
    const t = await merge("printf 'both\\n<<<<<<< doc\\n' > f", versions);
    expect(t.status).toBe("passed");
    expect(await git(repo, ["show", `${BRANCH}:f`])).toBe("both\nx doc");
  });

  test("64 MiB を超えるファイルに残った印も、競合として伝える", async () => {
    const big = Buffer.alloc(65 * 1024 * 1024, `${"0".repeat(1023)}\n`);
    const version = (first: string) => Buffer.concat([Buffer.from(first), big]);
    // Git は大きなファイルの中身を merge しないことがあるので、印は自分で書く
    const t = await merge(
      "{ printf '<<<<<<< HEAD\\n'; cat f; } > g; mv g f",
      ["base\n", "main\n", "side\n"].map(version),
    );
    expect(t.status).toBe("error");
    expect(t.error).toContain("解決していない競合の印");
  }, 60_000);

  test("ぶつかっていないファイルの印は、中身として扱う", async () => {
    const t = await merge(`echo both > f; printf %s ${q(doc)} > doc.md`);
    expect(t.status).toBe("passed");
    expect(await files(BRANCH)).toEqual(["doc.md", "f"]);
  });
});

describe("submodule の中を変えたとき", () => {
  const init = "git -c protocol.file.allow=always submodule --quiet update --init";
  const LEFT = "submodule (sub) の中に、コミットしていない変更が残っています";
  /** sub を submodule に持たせる。prepare で、sub にするリポジトリを変えておける */
  const addSub = async (prepare?: (sub: string) => Promise<unknown>) => {
    const sub = await initRepo();
    await prepare?.(sub);
    await git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub"]);
    await git(repo, ["commit", "-qm", "add sub"]);
  };

  test("その中だけなら、コミットできない理由を書いてエラーにする", async () => {
    await addSub();
    const t = await run(`${init}; echo changed > sub/README.md`);
    expect(t.status).toBe("error");
    expect(t.error).toContain(LEFT);
  });

  test.each([
    ["追跡しているファイル", "README.md"],
    ["新しいファイル", "new"],
  ])("ほかの変更もあれば、それはコミットして、検証も再試行もせずにエラーにする (%s)", async (_, name) => {
    await addSub();
    const verified = path.join(shared, "verified");
    const t = await run(`${init}; echo a > a; echo changed > sub/${name}`, {
      verify: `touch ${q(verified)}`,
      retries: 1,
    });
    expect(t.status).toBe("error");
    expect(t.error).toContain(LEFT);
    expect(t.error).toContain(worktree());
    expect(t.attempts).toHaveLength(1);
    expect(existsSync(verified)).toBe(false);
    expect(await git(repo, ["show", `${BRANCH}:a`])).toBe("a");
  });

  test("リンクの先を変えたことも、先のファイルの中身が元のリンクと同じ形でも、見落とさない", async () => {
    await addSub(async (sub) => {
      await symlink("a", path.join(sub, "l"));
      await writeFile(path.join(sub, "t"), "a");
      await git(sub, ["add", "-A"]);
      await git(sub, ["commit", "-qm", "link"]);
    });
    const t = await run(`${init}; ln -sfn t sub/l`);
    expect(t.status).toBe("error");
    expect(t.error).toContain(LEFT);
  });

  test.each([
    ["初期化していない", "echo b > sub/new"],
    ["サブモジュールの .git を消した", `${init}; rm sub/.git; echo changed > sub/README.md`],
  ])("リポジトリのない submodule の場所に書いたファイルも、見落とさない (%s)", async (_, agent) => {
    await addSub();
    const t = await run(`echo a > a; ${agent}`, { verify: "true" });
    expect(t.status).toBe("error");
    expect(t.error).toContain(LEFT);
  });

  test.each([
    ["初期化していない", "true"],
    [
      "初期化していない場所に、無視するファイルと空のディレクトリだけができた",
      "mkdir sub/d; echo x > sub/x.o",
    ],
    ["初期化しただけ", init],
    ["無視するファイルだけができた", `${init}; echo x > sub/x.o`],
    [
      "中でコミットした",
      `${init}; cd sub; git config user.name t; git config user.email t@example.com; ${commit("s")}; cd ..`,
    ],
    [
      "取り出しただけで変更とみなされるファイルがある",
      `${init}; touch -d 2001-01-01 sub/crlf; git -C sub status --short | grep -q crlf`,
    ],
    // ほかの環境では、そういう名前のファイルを作れないことがある
    ...(process.platform === "linux"
      ? [
          [
            "そのファイルの名前が UTF-8 でない",
            `${init}; touch -d 2001-01-01 "$(printf 'sub/\\377.crlf')"; git -C sub status --short | grep -q 377`,
          ],
        ]
      : []),
    [
      "そのファイルが 64 MiB を超える",
      `${init}; touch -d 2001-01-01 sub/big.crlf; git -C sub status --short | grep -q big`,
    ],
  ])("残した変更がなければ、これまでどおり成功にする (%s)", { timeout: 60_000 }, async (what, agent) => {
    await writeFile(path.join(repo, ".gitignore"), "*.o\n");
    await git(repo, ["add", ".gitignore"]);
    await addSub(async (sub) => {
      await writeFile(path.join(sub, ".gitignore"), "*.o\n");
      await writeFile(path.join(sub, "crlf"), "a\r\n");
      if (what.includes("UTF-8")) {
        await writeFile(Buffer.concat([Buffer.from(`${sub}/`), Buffer.from("ff2e63726c66", "hex")]), "a\r\n");
      }
      if (what.includes("64 MiB")) await writeFile(path.join(sub, "big.crlf"), "a\r\n".repeat(23 * 2 ** 20));
      await git(sub, ["add", "-A"]);
      await git(sub, ["commit", "-qm", "files"]);
      await writeFile(path.join(sub, ".gitattributes"), "*crlf text\n");
      await git(sub, ["add", ".gitattributes"]);
      await git(sub, ["commit", "-qm", "attributes"]);
    });
    expect(await run(`echo a > a; ${agent}`, { verify: "true" })).toMatchObject({ status: "passed" });
  });
});

describe("確かめている間に、ほかのプロセスが動かしたとき", () => {
  /** ブランチを進めてよいか確かめた直後 (先頭を読んだあと、進める前) に、fn を割り込ませる */
  const interrupt = (fn: () => Promise<unknown>) => {
    const target = TaskBranch.prototype as unknown as { checkUnused: () => Promise<void> };
    vi.spyOn(target, "checkUnused").mockImplementationOnce(async () => {
      await fn();
    });
  };

  /** main の次に late を足したコミットを、どのブランチも動かさずに作る */
  const lateCommit = async () => {
    const other = path.join(shared, "late");
    await git(repo, ["worktree", "add", "-q", "--detach", other, "main"]);
    await writeFile(path.join(other, "late"), "late\n");
    await git(other, ["add", "late"]);
    await git(other, ["commit", "-q", "-m", "late"]);
    return git(other, ["rev-parse", "HEAD"]);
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

  test("進める必要がなくても、ブランチが動いていたら、その変更を取り消すコミットをしない", async () => {
    let late = "";
    interrupt(async () => {
      late = await lateCommit();
      await git(repo, ["update-ref", REF, late]);
    });
    const t = await run("git checkout -q --detach; echo x > x");
    expect(t.status).toBe("error");
    expect(t.error).toContain("進められませんでした");
    expect(await rev(BRANCH)).toBe(late);
  });

  test("コミットする間にブランチが動いたら、その変更を取り消すコミットをしない", async () => {
    let late = "";
    interrupt(async () => {
      late = await lateCommit();
      await git(repo, ["update-ref", REF, late]);
    });
    const t = await run("echo x > x");
    expect(t.status).toBe("error");
    expect(await rev(BRANCH)).toBe(late);
    expect(existsSync(path.join(worktree(), "x"))).toBe(true);
  });

  test("ブランチがほかの worktree から動かされ、ファイルが古いままなら、取り消すコミットをしない", async () => {
    const other = q(path.join(shared, "wt"));
    const t = await run(
      `git worktree add -q --detach ${other}; (cd ${other}; ${commit("x")}; git update-ref ${REF} HEAD)`,
      { verify: "true" },
    );
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev(BRANCH) });
    expect(t.error).toContain("のままのファイル (x)");
    expect(await files(BRANCH)).toEqual(["x"]);
  });

  test.each([
    ["ブランチを進める", `git checkout -q --detach; ${commit("x")}`],
    ["コミットする", "echo x > x"],
  ])(
    "%s間に、ほかの worktree がブランチをチェックアウトしたら、成功にせず、場所を伝える",
    async (_, agent) => {
      const other = path.join(shared, "wt");
      interrupt(() => git(repo, ["worktree", "add", "-q", "--force", other, BRANCH]));
      const t = await run(agent);
      expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev(BRANCH) });
      expect(t.error).toContain(other);
      expect(t.error).toContain((await rev(BRANCH)).slice(0, 12));
    },
  );

  test("コミットする間に HEAD がほかのブランチへ移っても、そのブランチを動かさない。署名と merge の親は残す", async () => {
    await git(repo, ["branch", "other"]);
    await git(repo, ["checkout", "-q", "-b", "side"]);
    await git(repo, ["commit", "-q", "--allow-empty", "-m", "side"]);
    await git(repo, ["checkout", "-q", "main"]);
    const gpg = path.join(shared, "gpg");
    await writeFile(
      gpg,
      '#!/bin/sh\ncat > /dev/null\nprintf "\\n[GNUPG:] SIG_CREATED \\n" >&2\nprintf -- "-----BEGIN PGP SIGNATURE-----\\n\\nx\\n-----END PGP SIGNATURE-----\\n"\n',
    );
    await chmod(gpg, 0o755);
    await git(repo, ["config", "gpg.format", "openpgp"]);
    await git(repo, ["config", "gpg.program", gpg]);
    await git(repo, ["config", "commit.gpgSign", "true"]);
    const other = await rev("other");
    interrupt(() => git(worktree(), ["symbolic-ref", "HEAD", "refs/heads/other"]));
    const t = await run("git merge -q --no-commit --no-ff side; echo x > x");
    expect(await rev("other")).toBe(other);
    expect(t).toMatchObject({ status: "error", diff: { files: 1 }, commit: await rev(BRANCH) });
    expect(t.error).toContain("動きました");
    expect(await files(BRANCH)).toEqual(["x"]);
    expect(await rev(`${BRANCH}^2`)).toBe(await rev("side"));
    expect(await git(repo, ["cat-file", "commit", BRANCH])).toContain("gpgsig -----BEGIN PGP SIGNATURE");
    expect(existsSync(path.join(repo, ".git", "worktrees", "a", "MERGE_HEAD"))).toBe(false);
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

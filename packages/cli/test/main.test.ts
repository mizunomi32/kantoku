import { type ChildProcess, spawn } from "node:child_process";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attemptLogPath } from "@kantoku/core";
import { afterEach, describe, expect, test } from "vitest";
import { initRepo, openStore, seedRun } from "./helpers.ts";

const MAIN = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const RUN = "20261220-100000-abcd";

const children: ChildProcess[] = [];
afterEach(() => {
  // 自分で起動したプロセスだけを、残っていれば止める
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
});

/** CLI を本物のプロセスとして起動する。出力はパイプで受ける */
function spawnMain(cwd: string, ...argv: string[]) {
  const child = spawn(process.execPath, ["--conditions=source", MAIN, ...argv], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>(
    (resolve) => {
      child.on("close", (code, signal) => resolve({ code, signal, stderr }));
    },
  );
  return { child, exited };
}

describe("main（本物のプロセス）", () => {
  test("出力の受け手が先に閉じていても、例外で落ちずに終わる", { timeout: 15_000 }, async () => {
    const { child, exited } = spawnMain(await initRepo(), "--help");
    child.stdout.destroy();
    expect(await exited).toEqual({ code: 0, signal: null, stderr: "" });
  });

  test("logs -f の出力の受け手が途中で閉じたら、中断として終わる", { timeout: 15_000 }, async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, RUN, [{ id: "shell" }]);
    store.startAttempt(RUN, "shell", 1, "2026-12-20T10:00:00.000Z");
    const file = attemptLogPath(repo, RUN, "shell", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "1 行目\n");

    const { child, exited } = spawnMain(repo, "logs", "shell", "-f");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.stdout.destroy();
    // 閉じたことは、次に書いたときに分かる
    const writing = setInterval(() => void appendFile(file, "続き\n").catch(() => {}), 50);
    try {
      expect(await exited).toEqual({ code: 130, signal: null, stderr: "" });
    } finally {
      clearInterval(writing);
    }
  });

  test("logs -f は SIGINT で、終了コード 130 で終わる", { timeout: 15_000 }, async () => {
    const repo = await initRepo();
    const store = openStore(repo);
    seedRun(store, repo, RUN, [{ id: "shell" }]);
    store.startAttempt(RUN, "shell", 1, "2026-12-20T10:00:00.000Z");
    const file = attemptLogPath(repo, RUN, "shell", 1, "agent");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "1 行目\n");

    const { child, exited } = spawnMain(repo, "logs", "shell", "-f");
    await new Promise((resolve) => child.stdout.once("data", resolve));
    child.kill("SIGINT");
    expect(await exited).toEqual({ code: 130, signal: null, stderr: "" });
  });
});

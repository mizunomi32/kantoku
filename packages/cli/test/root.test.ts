import { access, chown, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Io } from "../src/cli.ts";
import { rootAllowed, rootRefusal, type UserView } from "../src/root.ts";
import { cli, cliWith, fakeDaemon, initRepo, openStore, seedRun, tempDir } from "./helpers.ts";

const INITIAL = "         0          0 4294967295\n";
/** rootless の podman など。中の 0 が、動かした人 */
const ROOTLESS = "         0       1000          1\n         1     100000      65536\n";

const view = (euid: number | undefined, owners: Record<string, number>, uidMap = INITIAL): UserView => ({
  euid: () => euid,
  ownerOf: async (file) => owners[file],
  uidMap: () => uidMap,
});

beforeEach(() => vi.stubEnv("KANTOKU_ALLOW_ROOT", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("rootRefusal", () => {
  test.each<[string, UserView]>([
    ["root でない", view(1000, { "/r": 1001 })],
    ["uid のない環境", view(undefined, { "/r": 1000 })],
    ["持ち主も root", view(0, { "/r": 0 })],
    [".kantoku/ の持ち主が root (リポジトリはほかの人のもの)", view(0, { "/r": 1000, "/r/.kantoku": 0 })],
    ["rootless のコンテナで、動かした人のリポジトリ (中からは root のもの)", view(0, { "/r": 0 }, ROOTLESS)],
    ["所有者を読めない", view(0, {})],
  ])("%s なら、続ける", async (_name, user) => {
    expect(await rootRefusal("/r", "kantoku run", user)).toBeUndefined();
  });

  test.each<[string, UserView]>([
    [".kantoku/ がまだない", view(0, { "/r": 1000 })],
    [".kantoku/ の持ち主がほかの人 (リポジトリは root のもの)", view(0, { "/r": 0, "/r/.kantoku": 1000 })],
  ])("root で、%s なら、持ち主と代わりの方法を伝えて断る", async (_name, user) => {
    const text = await rootRefusal("/r", "kantoku run", user);
    expect(text).toContain("/r の持ち主は uid 1000 なので");
    expect(text).toContain("sudo -u '#1000' kantoku run");
    expect(text).toContain("--allow-root");
    expect(text).toContain("KANTOKU_ALLOW_ROOT=1");
  });

  test("名前空間に対応する利用者のいない所有者も断る。使えない sudo は勧めない", async () => {
    const text = await rootRefusal("/r", "kantoku run", view(0, { "/r": 65534 }, ROOTLESS));
    expect(text).toContain("この名前空間（コンテナなど）からは分からない利用者");
    expect(text).not.toContain("sudo");
    // 初めの名前空間では、65534 は本当の利用者 (nobody)
    expect(await rootRefusal("/r", "kantoku run", view(0, { "/r": 65534 }))).toContain("sudo -u '#65534'");
  });

  test.each([
    [undefined, undefined, false],
    [undefined, "", false],
    [undefined, "0", false],
    [undefined, "1", true],
    [true, undefined, true],
  ])("--allow-root が %s、KANTOKU_ALLOW_ROOT が %j なら %s", (flag, env, expected) => {
    vi.stubEnv("KANTOKU_ALLOW_ROOT", env);
    expect(rootAllowed(flag)).toBe(expected);
  });
});

describe("ほかの人のリポジトリで、root で動かしたコマンド", () => {
  let repo: string;
  /** root で動いていて、リポジトリは uid 1000 のもの、.kantoku/ はまだないように見せる */
  const asRoot = (extra: Partial<Io> = {}): Partial<Io> => ({
    user: {
      euid: () => 0,
      ownerOf: async (file) => (file.endsWith(".kantoku") ? undefined : 1000),
      uidMap: () => INITIAL,
    },
    ...extra,
  });
  const files = async () => (await readdir(repo, { recursive: true })).sort();

  beforeEach(async () => {
    repo = await initRepo();
    await writeFile(
      path.join(repo, "kantoku.yaml"),
      "agents:\n  command:\n    run: echo hi > made.txt\ntasks:\n  - { id: a, agent: command, prompt: x }\n",
    );
  });

  test.each([
    [["init", "new.yaml"], "init"],
    [["run", "kantoku.yaml"], "run"],
    [["run", "kantoku.yaml", "--local"], "run"],
    [["clean", "r1"], "clean"],
    [["daemon", "start"], "daemon start"],
    [["daemon", "start", "--foreground"], "daemon start"],
  ])("%j は、何も作らず、何も起動せずに断る", async (argv, shown) => {
    const before = await files();
    const spawned: number[] = [];
    const daemon = { onSpawn: (pid: number) => void spawned.push(pid) };
    // 断らないと動き続けるもの (--foreground) も、すぐに終わるようにしておく
    const io = asRoot({ daemon, signal: AbortSignal.timeout(10_000) });
    const res = await cliWith(io, repo, ...argv);
    // 断らずに起動してしまっても、daemon を残さない
    for (const pid of spawned) process.kill(pid, "SIGKILL");
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).toContain(`sudo -u '#1000' kantoku ${shown}`);
    expect(await files()).toEqual(before);
    expect(spawned).toEqual([]);
  });

  test("--allow-root か KANTOKU_ALLOW_ROOT=1 なら続ける", async () => {
    expect((await cliWith(asRoot(), repo, "run", "kantoku.yaml", "--allow-root")).code).toBe(0);
    vi.stubEnv("KANTOKU_ALLOW_ROOT", "1");
    expect((await cliWith(asRoot(), repo, "init", "new.yaml")).code).toBe(0);
  });

  test("ファイルを作らないコマンドは断らない", async () => {
    const store = openStore(repo);
    seedRun(store, repo, "r1", [{ id: "a" }]);
    expect((await cliWith(asRoot(), repo, "status")).code).toBe(0);
    expect((await cliWith(asRoot(), repo, "list")).code).toBe(0);
    expect((await cliWith(asRoot(), repo, "run", "kantoku.yaml", "--dry-run")).code).toBe(0);
    expect((await cliWith(asRoot(), repo, "daemon", "stop")).code).toBe(0);
    expect((await cliWith(asRoot(), repo, "daemon", "status")).stdout).toBe("daemon は動いていません\n");
  });

  test("残った daemon.json があっても、断る前に片付けたり、ロックのファイルを作ったりしない", async () => {
    await fakeDaemon(repo, () => undefined);
    const file = path.join(repo, ".kantoku", "daemon.json");
    // あり得ない pid なので、確かめるまでもなく残ったもの
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), pid: 0 }));
    const before = await files();
    const res = await cliWith(asRoot(), repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("root で動いていますが");
    expect(res.stderr).not.toContain("片付けました");
    expect(await files()).toEqual(before);
  });

  const isRoot = process.geteuid?.() === 0;
  test.skipIf(!isRoot)("本物の所有者で判断する", async () => {
    // git は、SUDO_UID の人のリポジトリなら、root でも扱う
    vi.stubEnv("SUDO_UID", "12345");
    await chown(repo, 12345, 12345);
    await chown(path.join(repo, ".git"), 12345, 12345);
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("の持ち主は uid 12345 なので");
    await expect(access(path.join(repo, ".kantoku"))).rejects.toThrow("ENOENT");
    // .kantoku/ が root のものなら、そのまま動く
    await mkdir(path.join(repo, ".kantoku"));
    expect((await cli(repo, "run", "kantoku.yaml")).code).toBe(0);
  });

  test("init は、置く先のディレクトリの持ち主で判断する", async () => {
    const dir = await tempDir("init");
    const asked: string[] = [];
    const user: UserView = {
      euid: () => 0,
      ownerOf: async (file) => {
        asked.push(file);
        return file === dir ? 1000 : undefined;
      },
    };
    expect((await cliWith({ user }, dir, "init")).code).toBe(1);
    expect(asked).toContain(dir);
  });
});

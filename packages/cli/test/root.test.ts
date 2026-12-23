import { access, chown, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { startDaemon, tryDaemonLock } from "@kantoku/daemon";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Io } from "../src/cli.ts";
import { receivingDir, rootAllowed, rootRefusal, shellCommand, type UserView } from "../src/root.ts";
import { cli, cliWith, fakeDaemon, git, initRepo, openStore, seedRun, tempDir } from "./helpers.ts";

const INITIAL = "         0          0 4294967295\n";
/** rootless の podman など。中の 0 が、動かした人 */
const ROOTLESS = "         0       1000          1\n         1     100000      65536\n";

/** ホストの 65536 人ぶんだけを、そのまま対応させた名前空間。65534 は本当の利用者 */
const PARTIAL = "         0          0      65536\n";

const view = (euid: number | undefined, owners: Record<string, number>, uidMap = INITIAL): UserView => ({
  euid: () => euid,
  ownerOf: async (file) => owners[file],
  uidMap: () => uidMap,
  sudoTo: async () => true,
});
/** リポジトリの最上位、.kantoku/、git のディレクトリ */
const places = async () => ["/r", "/r/.kantoku", "/g"];
const refusal = (user: UserView, argv = ["run", "a.yaml"]) => rootRefusal(places, argv, user);

beforeEach(() => vi.stubEnv("KANTOKU_ALLOW_ROOT", undefined));
afterEach(() => vi.unstubAllEnvs());

describe("rootRefusal", () => {
  test.each<[string, UserView]>([
    ["root でない", view(1000, { "/r": 1001, "/g": 1001 })],
    ["uid のない環境", view(undefined, { "/r": 1000 })],
    ["すべて root のもの", view(0, { "/r": 0, "/r/.kantoku": 0, "/g": 0 })],
    ["rootless のコンテナで、動かした人のリポジトリ (中からは root のもの)", view(0, { "/r": 0 }, ROOTLESS)],
    ["所有者を読めない", view(0, {})],
  ])("%s なら、続ける", async (_name, user) => {
    expect(await refusal(user)).toBeUndefined();
  });

  test("root でなければ、場所も調べない (git を呼ばない)", async () => {
    const ask = vi.fn(places);
    await rootRefusal(ask, ["run"], view(1000, { "/r": 1001 }));
    expect(ask).not.toHaveBeenCalled();
  });

  test.each<[string, Record<string, number>, string]>([
    ["最上位 (.kantoku/ はまだない)", { "/r": 1000 }, "/r: uid 1000"],
    [
      "最上位 (.kantoku/ と git は、前に root で作った)",
      { "/r": 1000, "/r/.kantoku": 0, "/g": 0 },
      "/r: uid 1000",
    ],
    [".kantoku/", { "/r": 0, "/r/.kantoku": 1000, "/g": 0 }, "/r/.kantoku: uid 1000"],
    ["git のディレクトリ", { "/r": 0, "/r/.kantoku": 0, "/g": 1000 }, "/g: uid 1000"],
  ])("%s だけでも、ほかの人のものなら断る", async (_name, owners, shown) => {
    const text = await refusal(view(0, owners));
    expect(text).toContain(`    ${shown}\n`);
    expect(text?.match(/: uid /g)).toHaveLength(1);
    expect(text).toContain("--allow-root");
    // sudo は環境変数を引き継がない
    expect(text).toContain("sudo env KANTOKU_ALLOW_ROOT=1 kantoku");
  });

  test("持ち主として実行するコマンドを、元の引数のまま、貼り付けられる形で伝える", async () => {
    const text = await refusal(view(0, { "/r": 1000 }), ["init", "it's $x.yaml", "--repo", "/a/b"]);
    expect(text).toContain("sudo -u '#1000' kantoku init 'it'\\''s $x.yaml' --repo /a/b。");
  });

  test("画面に出せない文字を含む引数は写さない", () => {
    expect(shellCommand(["run", "a\u001b[2J.yaml"])).toBe("kantoku …（同じ引数）");
    expect(shellCommand(["run", ""])).toBe("kantoku run ''");
  });

  test("sudo を使えなければ、uid だけを伝える", async () => {
    const text = await refusal({ ...view(0, { "/r": 1000 }), sudoTo: async () => false });
    expect(text).toContain("持ち主 (uid 1000) として実行してください");
    expect(text).not.toContain("sudo -u");
  });

  test("root のものが混ざっていれば、持ち主に戻すよう伝える", async () => {
    const left = "/r/.kantoku と /g は root のものです";
    expect(await refusal(view(0, { "/r": 1000, "/r/.kantoku": 0, "/g": 0 }))).toContain(left);
    expect(await refusal(view(0, { "/r": 1000, "/g": 1000 }))).not.toContain("は root のものです");
  });

  test.each<[string, Record<string, number>]>([
    ["2 人のもの", { "/r": 1000, "/g": 1001 }],
    ["最上位は root のもの", { "/r": 0, "/g": 1000 }],
  ])("1 人として実行しても書き込めないとき (%s) は、sudo を勧めない", async (_name, owners) => {
    const text = await refusal(view(0, owners));
    expect(text).toContain("持ち主が分かれているので");
    expect(text).not.toContain("sudo -u");
  });

  test("名前空間に対応する利用者のいない所有者も断る。使えない sudo は勧めない", async () => {
    const text = await refusal(view(0, { "/r": 65534 }, ROOTLESS.replace("65536", "1000")));
    expect(text).toContain("この名前空間（コンテナなど）からは分からない利用者");
    expect(text).not.toContain("sudo -u");
  });

  test.each([INITIAL, PARTIAL])(
    "65534 に対応する利用者がいれば (%j)、ふつうの利用者として扱う",
    async (map) => {
      const text = await refusal(view(0, { "/r": 65534 }, map));
      expect(text).toContain("/r: uid 65534\n");
      expect(text).toContain("sudo -u '#65534'");
    },
  );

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

test("receivingDir は、先のないシンボリックリンクを続けてたどる", async () => {
  const [from, via, to] = [await tempDir("from"), await tempDir("via"), await tempDir("to")];
  await symlink(path.join(via, "b"), path.join(from, "a"));
  await symlink(path.relative(via, path.join(to, "c")), path.join(via, "b"));
  expect(await receivingDir(path.join(from, "a"))).toBe(to);
  expect(await receivingDir(path.join(from, "plain"))).toBe(from);
  // 輪になっていても終わる
  await symlink("loop", path.join(from, "loop"));
  expect(await receivingDir(path.join(from, "loop"))).toBe(from);
});

describe("ほかの人のリポジトリで、root で動かしたコマンド", () => {
  let repo: string;
  /** root で動いていて、リポジトリは uid 1000 のもの、.kantoku/ はまだないように見せる */
  const asRoot = (extra: Partial<Io> = {}): Partial<Io> => ({
    user: {
      euid: () => 0,
      ownerOf: async (file) => (file.endsWith(".kantoku") ? undefined : 1000),
      uidMap: () => INITIAL,
      sudoTo: async () => true,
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
    [["init", "new.yaml"]],
    [["run", "kantoku.yaml"]],
    [["run", "kantoku.yaml", "--local"]],
    // daemon の起動や、--detach を外すことを勧めても、それも断ることになる
    [["run", "kantoku.yaml", "--detach"]],
    [["clean", "r1"]],
    [["daemon", "start"]],
    [["daemon", "start", "--foreground"]],
  ])("%j は、何も作らず、何も起動せずに断る", async (argv) => {
    const before = await files();
    const spawned: number[] = [];
    const daemon = { onSpawn: (pid: number) => void spawned.push(pid) };
    // 断らないと動き続けるもの (--foreground) も、すぐに終わるようにしておく
    const io = asRoot({ daemon, signal: AbortSignal.timeout(10_000) });
    const res = await cliWith(io, repo, ...argv);
    // 断らずに起動してしまっても、daemon を残さない
    for (const pid of spawned) process.kill(pid, "SIGKILL");
    expect(res).toMatchObject({ code: 1, stdout: "" });
    expect(res.stderr).toContain(`sudo -u '#1000' kantoku ${argv.join(" ")}。`);
    expect(res.stderr).not.toContain("--detach を外して");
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
    const logs = await cliWith(asRoot(), repo, "logs", "a");
    // まだ始まっていないタスクなので失敗するが、root だからではない
    expect(logs.stderr).toBe("タスク a はまだ試行を始めていません\n");
    // 動かしている daemon がいないので失敗するが、root だからではない
    expect((await cliWith(asRoot(), repo, "cancel", "r1")).stderr).toContain("daemon");
    expect((await cliWith(asRoot(), repo, "cancel", "r1")).stderr).not.toContain("root で動いていますが");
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

  test("持ち主の daemon が動いていれば、run は断らずに任せる", async () => {
    const daemon = await startDaemon({ repo });
    try {
      const res = await cliWith(asRoot(), repo, "run", "kantoku.yaml");
      expect(res.code).toBe(0);
      expect(res.stderr).toContain("daemon に実行");
      expect(res.stderr).not.toContain("root で動いていますが");
    } finally {
      await daemon.stop();
    }
  });

  test("daemon に任せられないとき、同じく断ることになる方法は勧めない", async () => {
    await mkdir(path.join(repo, ".kantoku"));
    await writeFile(path.join(repo, ".kantoku", "daemon.json"), "{");
    const res = await cliWith(asRoot(), repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("daemon の接続情報として読み取れません");
    expect(res.stderr).toContain("--allow-root と --local を付けてください");
    expect(res.stderr).not.toContain("実行するには、--local");
    // root でなければ、これまでどおり
    const user: UserView = { euid: () => 1000 };
    expect((await cliWith({ user }, repo, "run", "kantoku.yaml")).stderr).toContain("実行するには、--local");
  });

  test.skipIf(process.platform !== "linux")(
    "別のネットワークの名前空間の daemon には、root でもトークンを送らず、何も変えずに断る",
    async () => {
      const fake = await fakeDaemon(repo, () => undefined);
      const file = path.join(repo, ".kantoku", "daemon.json");
      const info = { ...JSON.parse(await readFile(file, "utf8")), netNs: "net:[1]" };
      await writeFile(file, JSON.stringify(info));
      const before = await files();
      const res = await cliWith(asRoot({ fetch: fake.fetch }), repo, "run", "kantoku.yaml");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("別のネットワークの名前空間");
      expect(res.stderr).toContain("--allow-root と --local を付けてください");
      expect(fake.requests).toEqual([]);
      expect(await files()).toEqual(before);
    },
  );

  test("daemon.json が残ったものでも、daemon がロックしていれば、いないとは言わない", async () => {
    await fakeDaemon(repo, () => undefined);
    const file = path.join(repo, ".kantoku", "daemon.json");
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), pid: 0 }));
    const lock = tryDaemonLock(repo);
    try {
      expect(lock).toBeDefined();
      lock?.announce();
      const res = await cliWith(asRoot({ daemon: { heldWaitMs: 0 } }), repo, "run", "kantoku.yaml");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain("daemon.lock をロックしている");
    } finally {
      lock?.release();
    }
  });

  test("リンクした worktree では、最上位の外にある git のディレクトリも含めて、すべての持ち主を確かめる", async () => {
    const main = path.join(repo, ".git");
    const linked = path.join(await tempDir("linked"), "wt");
    await git(repo, ["worktree", "add", "-q", linked]);
    const file = path.join(repo, "kantoku.yaml");
    await writeFile(path.join(linked, "kantoku.yaml"), await readFile(file, "utf8"));
    const places = [linked, path.join(linked, ".kantoku"), main, path.join(main, "worktrees", "wt")];
    for (const owned of places) {
      const user: UserView = { euid: () => 0, ownerOf: async (p) => (p === owned ? 1000 : 0) };
      const res = await cliWith({ user }, linked, "run", "kantoku.yaml");
      expect(res.code).toBe(1);
      expect(res.stderr).toContain(`    ${owned}: uid 1000\n`);
    }
  });

  const isRoot = process.geteuid?.() === 0;
  test.skipIf(!isRoot)("本物の所有者で判断する", async () => {
    // git は、SUDO_UID の人のリポジトリなら、root でも扱う
    vi.stubEnv("SUDO_UID", "12345");
    await chown(repo, 12345, 12345);
    await chown(path.join(repo, ".git"), 12345, 12345);
    const res = await cli(repo, "run", "kantoku.yaml");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`${repo}: uid 12345\n`);
    // 登録のない利用者には、sudo が使えない
    expect(res.stderr).not.toContain("sudo -u");
    await expect(access(path.join(repo, ".kantoku"))).rejects.toThrow("ENOENT");
    // 許すのはその 1 回だけ。.kantoku/ が root のものになっても、次はまた断る
    expect((await cli(repo, "run", "kantoku.yaml", "--allow-root")).code).toBe(0);
    const again = await cli(repo, "run", "kantoku.yaml");
    expect(again.code).toBe(1);
    expect(again.stderr).toContain(`${path.join(repo, ".kantoku")} は root のものです`);
  });

  test("init は、ファイルが実際にできるディレクトリだけで判断する", async () => {
    const [dir, elsewhere] = [await tempDir("init"), await tempDir("elsewhere")];
    const only = (owned: string): UserView => ({
      euid: () => 0,
      ownerOf: async (file) => (file === owned ? 1000 : 0),
    });
    await symlink(path.join(elsewhere, "real.yaml"), path.join(dir, "link.yaml"));
    // 先のないリンクなら、リンクの先にできる
    expect((await cliWith({ user: only(elsewhere) }, dir, "init", "link.yaml")).code).toBe(1);
    expect(await readdir(elsewhere)).toEqual([]);
    expect((await cliWith({ user: only(dir) }, dir, "init", "link.yaml")).code).toBe(0);
    expect(await readdir(elsewhere)).toEqual(["real.yaml"]);
    expect((await cliWith({ user: only(dir) }, dir, "init")).code).toBe(1);
    // 同じディレクトリの .kantoku/ は、init では使わない
    expect((await cliWith({ user: only(path.join(dir, ".kantoku")) }, dir, "init")).code).toBe(0);
  });
});

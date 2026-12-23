import { execFile } from "node:child_process";
import { constants, readFileSync } from "node:fs";
import { access, readlink, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { git } from "@kantoku/core";
import { sanitizeLine } from "./sanitize.ts";

/** 利用者の見え方。既定は、このプロセスとファイルシステムから読む。テストで差し替える */
export interface UserView {
  /** 実効 uid。uid のない環境 (Windows) では undefined */
  euid?: () => number | undefined;
  /** ファイルやディレクトリの所有者 (シンボリックリンクはたどる)。なければ undefined */
  ownerOf?: (file: string) => Promise<number | undefined>;
  /** /proc/self/uid_map の中身。/proc のない環境では undefined */
  uidMap?: () => string | undefined;
  /** `sudo -u '#uid'` を使えるか。sudo がないか、その uid の利用者が登録されていなければ使えない */
  sudoTo?: (uid: number) => Promise<boolean>;
}

const ownerOf = (file: string) =>
  stat(file).then(
    (s) => s.uid,
    () => undefined,
  );

const read = (file: string) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
};

const succeeded = (p: Promise<unknown>) =>
  p.then(
    () => true,
    () => false,
  );

async function sudoTo(uid: number): Promise<boolean> {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const found = await Promise.all(dirs.map((d) => succeeded(access(path.join(d, "sudo"), constants.X_OK))));
  // 登録のない uid は、sudo が「unknown user」で断る
  return found.includes(true) && (await succeeded(promisify(execFile)("id", ["-un", String(uid)])));
}

/** 対応する利用者のいない所有者が、代わりに見える uid */
const OVERFLOW_UID = 65534;

/** uid が、この名前空間の利用者に対応しているか。対応が分からなければ (/proc がない)、対応しているものとする */
const mapped = (uid: number, uidMap: string | undefined) =>
  uidMap === undefined ||
  uidMap.split("\n").some((line) => {
    const [inside, , count] = line.trim().split(/\s+/).map(Number);
    return inside !== undefined && count !== undefined && uid >= inside && uid < inside + count;
  });

/** --allow-root か、環境変数 KANTOKU_ALLOW_ROOT (空と 0 以外) で、root のまま続けることを許したか */
export function rootAllowed(flag: boolean | undefined): boolean {
  const env = process.env.KANTOKU_ALLOW_ROOT;
  return flag === true || (env !== undefined && env !== "" && env !== "0");
}

/**
 * リポジトリで kantoku と git が書き込む場所。最上位、.kantoku/、git のディレクトリ。
 * リンクした worktree・サブモジュール・--separate-git-dir では、git のディレクトリは最上位の外にあり、持ち主も違うことがある
 */
export async function repoPlaces(repo: string): Promise<string[]> {
  const [common, own] = await Promise.all(
    ["--git-common-dir", "--git-dir"].map(async (arg) =>
      path.resolve(repo, await git(repo, ["rev-parse", arg])),
    ),
  );
  return [...new Set([repo, path.join(repo, ".kantoku"), common ?? repo, own ?? repo])];
}

/** file に書き込むと、実際にファイルができるディレクトリ。先のないシンボリックリンクなら、リンクの先にできる */
export async function receivingDir(file: string): Promise<string> {
  let target = file;
  // 輪になったリンクは、書き込むときにエラーになる
  for (let i = 0; i < 40; i++) {
    const link = await readlink(target).catch(() => undefined);
    if (link === undefined) break;
    const dir = path.dirname(target);
    target = path.resolve(await realpath(dir).catch(() => dir), link);
  }
  return path.dirname(target);
}

/** シェルに貼り付けられる形のコマンド。画面に出せない文字を含むなら、引数は写さない */
export function shellCommand(argv: string[]): string {
  if (argv.some((a) => sanitizeLine(a) !== a)) return "kantoku …（同じ引数）";
  const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`);
  return ["kantoku", ...argv.map(quote)].join(" ");
}

/**
 * root で動いていて、places のどれか 1 つでも持ち主が root でなければ、続けない理由 (利用者に見せる文。改行で終わる) を返す。
 * 続けると root のファイルが残り、持ち主が使えなくなる。何かを作る前に呼ぶ。places は、root で動いているときだけ調べる。
 *
 * すべてを見るのは、どれか 1 つでは決められないため。一度 root で動かすと .kantoku/ は root のものになり、
 * それを持ち主とみなすと、次からは確かめなくなってしまう。
 * 見るのは実効 uid と所有者の番号だけで、名前空間の中から見える番号のまま比べる。rootless のコンテナで動かした人自身の
 * リポジトリは、中からは root のものに見えるので、そのまま動く (作ったファイルも、外ではその人のものになる)。
 * 対応する利用者のいない所有者 (65534) は、少なくともこの root ではないので、ほかの人と同じに断る
 */
export async function rootRefusal(
  places: () => Promise<string[]>,
  argv: string[],
  view: UserView = {},
): Promise<string | undefined> {
  if ((view.euid ?? (() => process.geteuid?.()))() !== 0) return undefined;
  const owner = view.ownerOf ?? ownerOf;
  const owners = await Promise.all((await places()).map(async (p) => ({ path: p, uid: await owner(p) })));
  // 所有者を読めないものは判断できない (まだないものを含む)
  const others = owners.flatMap(({ path: p, uid }) => (uid === undefined || uid === 0 ? [] : [{ p, uid }]));
  const [first] = others;
  if (!first) return undefined;

  const { uid } = first;
  const command = shellCommand(argv);
  const uidMap = (view.uidMap ?? (() => read("/proc/self/uid_map")))();
  const unknown = (u: number) => u === OVERFLOW_UID && !mapped(u, uidMap);
  const roots = owners.filter((o) => o.uid === 0).map((o) => sanitizeLine(o.path));
  // 最上位が root のもので、git のディレクトリだけがほかの人のものなら、その人として実行しても書き込めない
  const single = owners[0]?.uid === uid && others.every((o) => o.uid === uid);
  let advice: string;
  if (others.some((o) => unknown(o.uid))) {
    advice =
      "コンテナの外で持ち主として実行するか、持ち主がコンテナの中の利用者に対応するように動かしてください";
  } else if (!single) {
    advice = "持ち主が分かれているので、1 人にそろえてから、その利用者として実行してください";
  } else {
    const sudo = (await (view.sudoTo ?? sudoTo)(uid)) ? `例: sudo -u '#${uid}' ${command}。` : "";
    advice = `持ち主 (uid ${uid}) として実行してください（${sudo}コンテナなら docker run --user ${uid} など）`;
  }
  return (
    "エラー: root で動いていますが、次のものの持ち主は root ではないので、何もせずに終わります。\n" +
    others
      .map(
        (o) =>
          `    ${sanitizeLine(o.p)}: ${unknown(o.uid) ? `この名前空間（コンテナなど）からは分からない利用者（uid ${o.uid} に見えます）` : `uid ${o.uid}`}\n`,
      )
      .join("") +
    "  続けると root のファイルが残り、持ち主が kantoku を使えなくなることがあります。\n" +
    `  ${advice}\n` +
    (single && roots.length
      ? `  ${roots.join(" と ")} は root のものです。前に root で動かして残ったものなら、持ち主に戻してください（README の「root で動かすとき」）\n`
      : "") +
    "  承知のうえで root のまま続けるときは、--allow-root を付けてください。環境変数 KANTOKU_ALLOW_ROOT=1 でも同じです\n" +
    "  （sudo は環境変数を引き継がないので、sudo env KANTOKU_ALLOW_ROOT=1 kantoku … のように渡します）\n"
  );
}

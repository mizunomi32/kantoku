// ビルドした画面 (packages/web/dist) を、daemon のパッケージの dist/web に写す。
// npm で配るのは daemon の dist なので、ここに入れておけば、画面も一緒に入る。ワークスペースの中でも同じ場所から読む。
// --required (pack・publish の前) を付けると、画面がビルドされていないときに失敗する
import { cpSync, existsSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const from = at("../packages/web/dist");
const to = at("../packages/daemon/dist/web");

rmSync(to, { recursive: true, force: true });
if (existsSync(`${from}/index.html`)) {
  // Vite の manifest (.vite) など、daemon が配らないものは写さない
  cpSync(from, to, { recursive: true, filter: (p) => !path.basename(p).startsWith(".") });
} else if (process.argv.includes("--required")) {
  console.error(
    "画面がビルドされていません (packages/web/dist/index.html がありません)。先に pnpm build を実行してください",
  );
  process.exit(1);
} else {
  console.log("画面がビルドされていないので、daemon には入れません (API だけを配信します)");
}

import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vitest";

const WEB = fileURLToPath(new URL("..", import.meta.url));
const REPO = path.resolve(WEB, "../..");

let server: ViteDevServer;
let url: string;
beforeAll(async () => {
  server = await createServer({
    root: WEB,
    configFile: path.join(WEB, "vite.config.ts"),
    logLevel: "silent",
    server: { port: 0, host: "127.0.0.1", ws: false },
    optimizeDeps: { noDiscovery: true },
  });
  await server.listen();
  url = server.resolvedUrls?.local[0] ?? "";
});
afterAll(() => server.close());

// このリポジトリで動かしている daemon の .kantoku/daemon.json には、すべてを許すトークンがある
test("開発サーバーは、画面に要らないファイルを返さない", async () => {
  expect((await fetch(new URL("/src/main.tsx", url))).status).toBe(200);
  expect((await fetch(new URL(`/@fs${REPO}/packages/shared/src/index.ts`, url))).status).toBe(200);
  for (const query of ["", "?raw", "?import&raw", "?url"]) {
    const res = await fetch(new URL(`/@fs${REPO}/package.json${query}`, url));
    expect([query, res.status]).toEqual([query, 403]);
  }
});

test("開発サーバーは、ほかのポートのページに読ませない", async () => {
  const res = await fetch(new URL("/src/main.tsx", url), { headers: { Origin: "http://localhost:3000" } });
  expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
});

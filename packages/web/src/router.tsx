import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  type RouterHistory,
} from "@tanstack/react-router";
import { Empty, ErrorNotice } from "./components/feedback.tsx";
import { Frame } from "./components/frame.tsx";
import { Page } from "./components/page.tsx";
import { HealthPage } from "./pages/health.tsx";
import { RunDetailPage } from "./pages/run-detail.tsx";
import { RunsPage } from "./pages/runs.tsx";

const rootRoute = createRootRoute({
  component: () => (
    <Frame>
      <Outlet />
    </Frame>
  ),
  notFoundComponent: () => (
    <Page title="ページがありません">
      <Empty title="この URL の画面はありません">
        <p>
          <Link to="/">最初の画面に戻る</Link>
        </p>
      </Empty>
    </Page>
  ),
});

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: RunsPage });
const daemonRoute = createRoute({ getParentRoute: () => rootRoute, path: "/daemon", component: HealthPage });
const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  component: () => {
    const { runId } = runRoute.useParams();
    return <RunDetailPage key={runId} runId={runId} />;
  },
});

const routeTree = rootRoute.addChildren([indexRoute, daemonRoute, runRoute]);

/** URL からトークンを取り除いたあとで呼ぶ (作るときに URL を読むため) */
export function createAppRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
    // 一覧に戻ったときに、見ていた位置に戻す
    scrollRestoration: true,
    defaultErrorComponent: ({ error, reset }) => (
      <ErrorNotice title="画面を表示できませんでした" error={error} onRetry={reset} />
    ),
    ...(history ? { history } : {}),
  });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}

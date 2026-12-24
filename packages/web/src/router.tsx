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
import { moveFocusOnNavigation } from "./focus.ts";
import { parseTaskLogSearch, TASK_LOG_PATH } from "./log/link.ts";
import { HealthPage } from "./pages/health.tsx";

import { NewRunPage, parseNewRunSearch } from "./pages/new-run.tsx";
import { RunDetailPage } from "./pages/run-detail.tsx";
import { RunsPage } from "./pages/runs.tsx";

import { TaskDiffPage } from "./pages/task-diff.tsx";
import { TaskLogPage } from "./pages/task-log.tsx";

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
const newRunRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/new",
  validateSearch: parseNewRunSearch,
  component: () => {
    // useSearch は、validateSearch が除いた値も返す。読めない from を、黙って無視しないために使う
    const search: Record<string, unknown> = { ...newRunRoute.useSearch() };
    const { from } = parseNewRunSearch(search);
    return <NewRunPage from={from} badFrom={from === undefined && search.from !== undefined} />;
  },
});
const runRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId",
  component: () => {
    const { runId } = runRoute.useParams();
    return <RunDetailPage key={runId} runId={runId} />;
  },
});

const taskLogRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: TASK_LOG_PATH,
  validateSearch: parseTaskLogSearch,
  component: () => {
    const { runId, taskId } = taskLogRoute.useParams();
    // useSearch は、validateSearch が除いた値も、URL にあれば残して返す
    const search = parseTaskLogSearch({ ...taskLogRoute.useSearch() });
    return <TaskLogPage key={`${runId}/${taskId}`} runId={runId} taskId={taskId} search={search} />;
  },
});

const taskDiffRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/runs/$runId/tasks/$taskId/diff",
  component: () => {
    const { runId, taskId } = taskDiffRoute.useParams();
    return <TaskDiffPage key={`${runId}/${taskId}`} runId={runId} taskId={taskId} />;
  },
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  daemonRoute,
  newRunRoute,
  runRoute,
  taskLogRoute,
  taskDiffRoute,
]);

/** URL からトークンを取り除いたあとで呼ぶ (作るときに URL を読むため) */
export function createAppRouter(history?: RouterHistory) {
  const router = createRouter({
    routeTree,
    // 一覧に戻ったときに、見ていた位置に戻す
    scrollRestoration: true,
    defaultErrorComponent: ({ error, reset }) => (
      <ErrorNotice title="画面を表示できませんでした" error={error} onRetry={reset} />
    ),
    ...(history ? { history } : {}),
  });
  moveFocusOnNavigation(router);
  return router;
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}

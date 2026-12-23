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
import { parseTaskLogSearch, TASK_LOG_PATH } from "./log/link.ts";
import { HealthPage } from "./pages/health.tsx";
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

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: HealthPage });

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

const routeTree = rootRoute.addChildren([indexRoute, taskLogRoute]);

/** URL からトークンを取り除いたあとで呼ぶ (作るときに URL を読むため) */
export function createAppRouter(history?: RouterHistory) {
  return createRouter({
    routeTree,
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

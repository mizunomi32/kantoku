import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { useState, useSyncExternalStore } from "react";
import { ConnectionFailure } from "./api/request.ts";
import { Loading } from "./components/feedback.tsx";
import { TokenForm } from "./components/token-form.tsx";
import type { AppRouter } from "./router.tsx";
import { session } from "./session.ts";

function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // daemon は同じマシンのこともある。ブラウザがオフラインと判断していても、要求を送る
        networkMode: "always",
        // 断られた要求は、送り直しても変わらない。つながらないときだけ、1 回送り直す
        retry: (count, error) => count < 1 && error instanceof ConnectionFailure,
      },
      mutations: { networkMode: "always" },
    },
  });
}

/** トークンが変わるたびに作り直す。前のトークンで取った内容は残さない */
function Connected({ router }: { router: AppRouter }) {
  const [queryClient] = useState(createQueryClient);
  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  );
}

export function App({ router }: { router: AppRouter }) {
  const { token, rejected, checking, version } = useSyncExternalStore(session.subscribe, session.getState);
  if (token === undefined && checking) {
    return (
      <main>
        <Loading>トークンを確かめています</Loading>
      </main>
    );
  }
  if (token === undefined) return <TokenForm rejected={rejected} />;
  return <Connected key={version} router={router} />;
}

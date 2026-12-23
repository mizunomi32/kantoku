import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { createAppRouter } from "./router.tsx";
import { watchTokenInUrl } from "./token-url.ts";
import "./styles.css";

// ルーターが URL を読むより先に、トークンを取り除く
watchTokenInUrl();

const root = document.getElementById("root");
if (!root) throw new Error("#root がありません");
createRoot(root).render(
  <StrictMode>
    <App router={createAppRouter()} />
  </StrictMode>,
);

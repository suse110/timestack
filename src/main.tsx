import React from "react";
import { createRoot } from "react-dom/client";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { App } from "./ui/App";
import { MiniBar } from "./ui/MiniBar";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import "./ui/styles.css";

// 致命错误可视化：任何未捕获的 JS 错误直接画在界面上（否则 WebView2 里只能看到白屏/空网格，无法定位）
function showFatal(tag: string, detail: string) {
  if (document.getElementById("fatal-overlay")) return;
  const box = document.createElement("div");
  box.id = "fatal-overlay";
  box.style.cssText =
    "position:fixed;inset:0;z-index:999999;background:rgba(42,20,20,0.93);color:#ffd7d7;padding:16px;overflow:auto;font:12px/1.5 Consolas,monospace;";
  box.textContent = `【${tag}】${detail}`;
  (document.getElementById("root") || document.body).appendChild(box);
}
window.addEventListener("error", (e) => showFatal("JS 错误", String(e.error?.stack || e.message)));
window.addEventListener("unhandledrejection", (e) =>
  showFatal("Promise 拒绝", String((e.reason as Error)?.stack || e.reason)),
);

// 迷你条是独立的置顶小窗（Rust 侧创建的 label 为 mini），复用同一份前端；
// 用窗口 label 判定（同步元数据，不发 IPC），?view=mini 只作为浏览器直开时的备选
let isMini = false;
if ("__TAURI_INTERNALS__" in window) {
  try {
    isMini = getCurrentWebviewWindow().label === "mini";
  } catch {
    isMini = false;
  }
}
if (!isMini) isMini = new URLSearchParams(window.location.search).get("view") === "mini";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary label={isMini ? "迷你条" : "主界面"}>{isMini ? <MiniBar /> : <App />}</ErrorBoundary>
  </React.StrictMode>,
);

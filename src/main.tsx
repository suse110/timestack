import React from "react";
import { createRoot } from "react-dom/client";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { App } from "./ui/App";
import { MiniBar } from "./ui/MiniBar";
import "./ui/styles.css";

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
  <React.StrictMode>{isMini ? <MiniBar /> : <App />}</React.StrictMode>,
);

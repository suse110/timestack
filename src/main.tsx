import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./ui/App";
import { MiniBar } from "./ui/MiniBar";
import "./ui/styles.css";

// 迷你条是独立的置顶小窗（Rust 侧用 ?view=mini 打开），复用同一份前端
const isMini = new URLSearchParams(window.location.search).get("view") === "mini";

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>{isMini ? <MiniBar /> : <App />}</React.StrictMode>,
);

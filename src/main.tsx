import React from "react";
import { createRoot } from "react-dom/client";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import { App } from "./ui/App";
import { MiniBar } from "./ui/MiniBar";
import { SwitchPalette } from "./ui/SwitchPalette";
import { AuthGate } from "./ui/AuthGate";
import { ErrorBoundary } from "./ui/ErrorBoundary";
import { accountIdForWindow, isTauri, isHostWindow, OWNER_ID } from "./account";
import { preloadSettings } from "./ui/settingsStore";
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

// 同一份前端服务三类窗口：
//  - mini：置顶迷你条（label = mini）
//  - acct-<id>：家人账号的隐藏宿主窗口，直接跑该账号的 App（不经过登录门）
//  - main / 浏览器：主人桌面窗口，先过登录门（AuthGate），登录后再进 App
let label = "main";
if (isTauri()) {
  try {
    label = getCurrentWebviewWindow().label;
  } catch {
    label = "main";
  }
}
const isMini = label === "mini" || (!isTauri() && new URLSearchParams(window.location.search).get("view") === "mini");
const isSwitch =
  label === "switch" || (!isTauri() && new URLSearchParams(window.location.search).get("view") === "switch");
const host = isHostWindow();

const content = isMini ? (
  <MiniBar />
) : isSwitch ? (
  <SwitchPalette />
) : host ? (
  <App accountId={accountIdForWindow()} host />
) : isTauri() ? (
  <AuthGate />
) : (
  // 浏览器里跑原型：无 Tauri 后端，直接用本地账号存储
  <App accountId={OWNER_ID} />
);

// 设置存在各账号的 SQLite 里：渲染前先预加载，保证首屏同步读到本账号设置
async function boot() {
  try {
    await preloadSettings(accountIdForWindow());
  } catch {
    /* 预加载失败时设置层会退回默认值 */
  }
  createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <ErrorBoundary label={isMini ? "迷你条" : isSwitch ? "快速切换" : host ? "家庭空间" : "主界面"}>{content}</ErrorBoundary>
    </React.StrictMode>,
  );
}

void boot();

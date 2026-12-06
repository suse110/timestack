// 界面渲染冒烟测试：node scripts/ui-smoke.mjs
// 在 Node 里用 renderToString 把首屏、方块面板、「今天做了什么」、报告页各渲染一遍，
// 再带上示例数据渲染一次，确保有数据时也不抛异常。不执行副作用，只抓渲染期的崩溃。
import { build } from "vite";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";

const root = process.cwd().replace(/\\/g, "/");
// 产物放在项目的 node_modules 里，这样 react / react-dom 能被正常解析
const dir = mkdtempSync(join(process.cwd(), "node_modules", ".ui-smoke-"));
const entry = join(dir, "entry.tsx");
writeFileSync(
  entry,
  `import { renderToString } from "react-dom/server";
   import { createElement } from "react";
   import { App } from "${root}/src/ui/App";
   import { TileGrid } from "${root}/src/ui/Tile";
   import { TodayView } from "${root}/src/ui/TodayView";
   import { TaskRow } from "${root}/src/ui/TaskRow";
   import { TaskPanel } from "${root}/src/ui/TaskPanel";
   import { Reports } from "${root}/src/ui/Reports";
   import { MiniBar } from "${root}/src/ui/MiniBar";
   import { DayRibbon } from "${root}/src/ui/DayRibbon";
   import { HelpPanel } from "${root}/src/ui/HelpPanel";
   import { UiContext } from "${root}/src/ui/hooks";
   import { core, initStore } from "${root}/src/store";
   import { emptySnapshot } from "${root}/src/core/defaults";
   const ui = new Proxy({ closeModal() {}, go() {} }, { get: (t, k) => t[k] ?? (() => {}) });
   export const cases = {
     App: () => renderToString(createElement(App)),
     Grid: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TileGrid, { asym: false }))),
     GridAsym: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TileGrid, { asym: true }))),
     Today: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TodayView, { dayStart: Date.now() - 86400000, onPrevDay() {}, onNextDay() {} }))),
     Plan: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: "2026-12-07", variant: "grid" }))),
     TodayPlan: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: "2026-12-07", variant: "today" }))),
     TaskRow: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_demo", text: "写周报", categoryId: "dev", plannedDate: "2026-12-07", plannedMin: 840, done: false, createdAt: Date.now() } }))),
     Reports: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Reports))),
     MiniBar: () => renderToString(createElement(MiniBar)),
     DayRibbon: () => renderToString(createElement(DayRibbon, { segments: [{ id: "demo", startMs: Date.now() - 3600000, endMs: Date.now(), slotId: "dev", slotName: "核心研发", itemName: "主线开发", sessionId: "S0", note: "" }], now: Date.now(), dayStart: Date.now() - 3600000, dayMs: 86400000, accentOf: () => "#7aa7d9" })),
     HelpPanel: () => renderToString(createElement(HelpPanel, { onClose() {} })),
   };
   export async function seed() {
     await initStore();
     let clock = Date.now() - 3 * 3600000;
     core.load(emptySnapshot());
      core.addTask({ text: "写第3章习题", categoryId: "dev" });
      core.addTask({ text: "给老师发邮件" });
     const c = core;
     // 直接操作内部时钟不方便，这里用真实时间快速造几段历史数据
     const now = Date.now();
     const M = 60000;
     c.segments.push(
       { id: "a", startMs: now - 180 * M, endMs: now - 120 * M, slotId: "dev", slotName: "核心研发", itemName: "调试排错", sessionId: "S1", note: "排查 DMA 丢包" },
       { id: "b", startMs: now - 120 * M, endMs: now - 110 * M, slotId: "interrupt", slotName: "临时答疑", itemName: "同事答疑", sessionId: "S2", note: "" },
       { id: "c", startMs: now - 110 * M, endMs: now - 60 * M, slotId: "dev", slotName: "核心研发", itemName: "调试排错", sessionId: "S1", note: "" },
       { id: "d", startMs: now - 50 * M, endMs: now - 20 * M, slotId: "meeting", slotName: "会议同步", itemName: "周会站会", sessionId: "S3", note: "里程碑同步" }
     );
     c.sessionSeq = 3;
     void clock;
   }`,
);
await build({ logLevel: "error", build: { outDir: dir, ssr: entry, formats: ["es"], minify: false, emptyOutDir: false } });
const built = readdirSync(dir).find((f) => /\.m?js$/.test(f));

// 浏览器全局对象的最小替身
const store = new Map();
globalThis.window = globalThis;
globalThis.addEventListener = () => {};
globalThis.removeEventListener = () => {};
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, String(v)), removeItem: (k) => void store.delete(k) };
globalThis.document = { activeElement: null, createElement: () => ({ click() {}, set href(v) {}, style: {} }) };
Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => {} } }, configurable: true });

const m = await import(pathToFileURL(join(dir, built)).href);
let failed = 0;
const run = (phase, names) => {
  for (const n of names) {
    try {
      const html = m.cases[n]();
      const ok = html.length > 200;
      console.log(`${ok ? "ok  " : "FAIL"} ${phase} / ${n}  (${html.length} 字符)`);
      if (!ok) failed++;
    } catch (e) {
      failed++;
      console.log(`FAIL ${phase} / ${n}: ${e.message}`);
    }
  }
};
// 方块面板依赖 initStore 载入的方块配置，所以只在有数据阶段测
run("空数据", ["App", "Today", "Reports", "MiniBar", "DayRibbon", "HelpPanel"]);
await m.seed();
run("有数据", ["App", "Grid", "GridAsym", "Today", "Plan", "TodayPlan", "TaskRow", "Reports", "MiniBar"]);
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);

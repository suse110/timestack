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
   import { PlanView } from "${root}/src/ui/PlanView";
   import { Reports } from "${root}/src/ui/Reports";
   import { MiniBar } from "${root}/src/ui/MiniBar";
   import { SwitchPalette } from "${root}/src/ui/SwitchPalette";
   import { DayRibbon } from "${root}/src/ui/DayRibbon";
   import { HelpPanel } from "${root}/src/ui/HelpPanel";
   import { AlarmCard, AlarmEditor } from "${root}/src/ui/AlarmCard";
   import { Modals } from "${root}/src/ui/Modals";
   import { DateField, TimeField } from "${root}/src/ui/DateTimeFields";
   import { FocusBar } from "${root}/src/ui/FocusBar";
   import { LiveClock, LiveDuration } from "${root}/src/ui/LiveClock";
   import { UiContext } from "${root}/src/ui/hooks";
   import { core, initStore } from "${root}/src/store";
   import { emptySnapshot } from "${root}/src/core/defaults";
   const todayKey = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
   const dueKey = new Date(Date.now() + 86400000 - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
   const ui = new Proxy({ closeModal() {}, go() {} }, { get: (t, k) => t[k] ?? (() => {}) });
   export const cases = {
     App: () => renderToString(createElement(App)),
     Grid: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TileGrid, { tileMinWidth: 200, tileSwipe: { left: "complete", right: "note" }, legacyMajor: false }))),
     Today: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TodayView, { dayStart: Date.now() - 86400000, onPrevDay() {}, onNextDay() {} }))),
     Plan: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: todayKey, variant: "grid" }))),
     PlanGantt: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: todayKey, variant: "grid", initialTab: "plan" }))),
     PlanDay: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(PlanView, { date: todayKey, initialScale: "day" }))),
     PlanMonth: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(PlanView, { date: todayKey, initialScale: "month" }))),
     TodayPlan: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: todayKey, variant: "today" }))),
     TaskRow: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_demo", text: "写周报", categoryId: "dev", plannedDate: todayKey, plannedMin: 840, estimateMin: 45, actualMs: 90 * 60000, done: false, createdAt: Date.now() } }))),
     TaskRowDone: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_done", text: "已完成的周报", categoryId: "dev", plannedDate: todayKey, plannedMin: 840, estimateMin: 45, actualMs: 90 * 60000, done: true, createdAt: Date.now() } }))),
     TaskRowRepeat: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_rep", text: "每周复盘", categoryId: "dev", plannedDate: todayKey, plannedMin: 600, estimateMin: 60, recur: { kind: "weekly", weekdays: [5] }, done: false, createdAt: Date.now() } }))),
     TaskRowInbox: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_inbox", text: "预约体检", categoryId: null, done: false, createdAt: Date.now() } }))),
     TaskRowDue: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_due", text: "带截止的周报", categoryId: "dev", plannedDate: todayKey, plannedMin: 840, dueDate: dueKey, done: false, createdAt: Date.now() } }))),
     TaskRowDueOnly: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_dueonly", text: "只设截止的体检", categoryId: null, dueDate: todayKey, done: false, createdAt: Date.now() } }))),
     ActiveEdit: () => {
       const prev = core.active;
       const at = Date.now() - 42 * 60000;
       core.active = { slotId: "dev", slotName: "核心研发", itemName: "主线开发", sessionId: "S9", startMs: at, accumulatedMs: 0, note: "" };
       try {
         return renderToString(
           createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "editseg", segId: "ACTIVE" } })),
         );
       } finally {
         core.active = prev;
       }
     },
     TaskRowTileLong: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { variant: "tile", task: { id: "tk_tile", text: "把季度评审的所有接口文档和验收标准重新梳理一遍并给出结论", categoryId: "dev", plannedDate: todayKey, plannedMin: 840, estimateMin: 90, done: false, createdAt: Date.now() } }))),
     TaskRowTags: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_tags", text: "带标签和清单的任务", categoryId: "dev", tags: ["项目甲", "后端"], checklist: [{ id: "ck1", text: "写接口", done: true }, { id: "ck2", text: "补测试", done: false }], done: false, createdAt: Date.now() } }))),
     TaskDetail: () => {
       const t = { id: "tk_detail", text: "带标签和清单的任务", categoryId: "dev", tags: ["项目甲"], checklist: [{ id: "ck1", text: "写接口", done: true }], done: false, createdAt: Date.now() };
       core.tasks.push(t);
       try {
         return renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "taskdetail", taskId: t.id } })));
       } finally {
         core.tasks = core.tasks.filter((x) => x.id !== t.id);
       }
     },
     FocusModal: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "focus" } }))),
     Idle: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "idle", awayBeganAt: Date.now() - 12 * 60000, returnAt: Date.now(), minutes: 12 } }))),
     IdleShort: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "idle", awayBeganAt: Date.now() - 6 * 60000, returnAt: Date.now(), minutes: 6 } }))),
     IdleLong: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "idle", awayBeganAt: Date.now() - 45 * 60000, returnAt: Date.now(), minutes: 45 } }))),
     IdleRemembered: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "idle", awayBeganAt: Date.now() - 6 * 60000, returnAt: Date.now(), minutes: 6 }, idleChoice: { choice: "rest", bucket: "short" } }))),
     Away: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Modals, { state: { kind: "away", startMs: Date.now() - 8 * 60000, endMs: Date.now() } }))),
     FocusBar: () => {
       const prev = core.focus;
       core.focus = { startedAt: Date.now() - 60000, endsAt: Date.now() + 24 * 60000, plannedMin: 25, label: "写方案", interruptCount: 1 };
       try {
         return renderToString(createElement(UiContext.Provider, { value: ui }, createElement(FocusBar)));
       } finally {
         core.focus = prev;
       }
     },
     LiveClock: () => renderToString(createElement(LiveClock, { className: "clock mono" })),
     LiveDuration: () => renderToString(createElement(LiveDuration, { startMs: Date.now() - 60000, baseMs: 30000 })),
     Reports: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Reports))),
     ReportsYear: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(Reports, { initialMode: "year" }))),
     MiniBar: () => renderToString(createElement(MiniBar)),
     Palette: () => renderToString(createElement(SwitchPalette)),
     DayRibbon: () => renderToString(createElement(DayRibbon, { segments: [{ id: "demo", startMs: Date.now() - 3600000, endMs: Date.now(), slotId: "dev", slotName: "核心研发", itemName: "主线开发", sessionId: "S0", note: "" }], now: Date.now(), dayStart: Date.now() - 3600000, dayMs: 86400000, accentOf: () => "#7aa7d9" })),
     HelpPanel: () => renderToString(createElement(HelpPanel, { onClose() {} })),
     AlarmCard: () => renderToString(createElement(AlarmCard, { items: [{ id: "al_demo", title: "起来走走", minute: 870, repeat: { kind: "daily" }, enabled: true, pendingAt: Date.now(), createdAt: Date.now() }], now: Date.now(), onDismiss() {}, onSnooze() {}, onEdit() {} })),
     AlarmEditor: () => renderToString(createElement(AlarmEditor, { alarm: { id: "al_edit", title: "起来走走", minute: 870, repeat: { kind: "daily" }, enabled: true, createdAt: Date.now() }, onSave() {}, onCancel() {} })),
     DateTime: () => renderToString(createElement("div", null,
       createElement(DateField, { value: todayKey, onChange() {}, quick: "due", allowEmpty: true, emptyLabel: "不设" }),
       createElement(TimeField, { value: "10:59", onChange() {} }),
     )),
   };
   export async function seed() {
     await initStore();
     let clock = Date.now() - 3 * 3600000;
     core.load(emptySnapshot());
      core.addTask({ text: "写第3章习题", categoryId: "dev" });
      core.addTask({ text: "给老师发邮件" });
      const yd = new Date(Date.now() - 86400000);
      const yesterdayKey = yd.getFullYear() + "-" + String(yd.getMonth() + 1).padStart(2, "0") + "-" + String(yd.getDate()).padStart(2, "0");
      core.addTask({ text: "昨天的遗留", plannedDate: yesterdayKey, plannedMin: 600 });
      const tPlan = core.addTask({ text: "写周报", plannedDate: todayKey, plannedMin: 840, estimateMin: 45 });
      core.addTask({ text: "复习第 3 章", plannedDate: todayKey, estimateMin: 60 });
     core.addAlarm({ title: "起来走走", minute: 600, repeat: { kind: "daily" } });
     const c = core;
     // 直接操作内部时钟不方便，这里用真实时间快速造几段历史数据
     const now = Date.now();
     const M = 60000;
     if (tPlan) {
       core.markTaskDone(tPlan.id);
       tPlan.actualMs = 50 * M;
     }
     c.seedSegments([
       { id: "a", startMs: now - 180 * M, endMs: now - 120 * M, slotId: "dev", slotName: "核心研发", itemName: "调试排错", sessionId: "S1", note: "排查 DMA 丢包" },
       { id: "b", startMs: now - 120 * M, endMs: now - 110 * M, slotId: "interrupt", slotName: "临时答疑", itemName: "同事答疑", sessionId: "S2", note: "" },
       { id: "c", startMs: now - 110 * M, endMs: now - 60 * M, slotId: "dev", slotName: "核心研发", itemName: "调试排错", sessionId: "S1", note: "" },
       { id: "d", startMs: now - 50 * M, endMs: now - 20 * M, slotId: "meeting", slotName: "会议同步", itemName: "周会站会", sessionId: "S3", note: "里程碑同步" }
     ]);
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
run("空数据", ["App", "Today", "Reports", "ReportsYear", "MiniBar", "DayRibbon", "HelpPanel", "DateTime", "AlarmCard", "AlarmEditor"]);
await m.seed();
run("有数据", ["App", "Grid", "Today", "Plan", "PlanGantt", "PlanDay", "PlanMonth", "TodayPlan", "TaskRow", "TaskRowDone", "TaskRowRepeat", "TaskRowInbox", "TaskRowDue", "TaskRowDueOnly", "TaskRowTags", "TaskDetail", "FocusModal", "FocusBar", "ActiveEdit", "TaskRowTileLong", "Reports", "ReportsYear", "MiniBar", "Idle", "IdleShort", "IdleLong", "IdleRemembered", "Away", "Palette"]);
const expect = [
  ["任务卡显示预计耗时", m.cases.Plan().includes("预计"), "Plan"],
  ["计划视图渲染周列", m.cases.PlanGantt().includes("plan-week") && m.cases.PlanGantt().includes("plan-daycol"), "PlanGantt"],
  ["计划视图有待排抽屉", m.cases.PlanGantt().includes("plan-tray") && m.cases.PlanGantt().includes("plan-chip"), "PlanGantt"],
  ["周视图渲染任务卡", m.cases.PlanGantt().includes("plan-card"), "PlanGantt"],
  ["日视图渲染执行清单", m.cases.PlanDay().includes("plan-agenda") && m.cases.PlanDay().includes("plan-item"), "PlanDay"],
  ["月视图渲染负载格", m.cases.PlanMonth().includes("gantt-cell load"), "PlanMonth"],
  ["今日计划显示实际耗时", m.cases.TodayPlan().includes("实际"), "TodayPlan"],
  ["今日计划展示逾期任务", m.cases.TodayPlan().includes("逾期未做"), "TodayPlan"],
  ["今日计划展示今日提醒", m.cases.TodayPlan().includes("今日提醒") && m.cases.TodayPlan().includes("起来走走"), "TodayPlan"],
  ["提醒卡强提示与大出口", m.cases.AlarmCard().includes("提醒时间到了") && m.cases.AlarmCard().includes("改事项/时间") && m.cases.AlarmCard().includes("知道了"), "AlarmCard"],
  ["提醒可随时改事项、时间与频次", m.cases.AlarmEditor().includes("提醒事项") && m.cases.AlarmEditor().includes("提醒频次") && m.cases.AlarmEditor().includes("每 N 天") && m.cases.AlarmEditor().includes("保存") && m.cases.AlarmEditor().includes("取消"), "AlarmEditor"],
  ["报表显示计划 vs 实际", m.cases.Reports().includes("计划 vs 实际"), "Reports"],
  ["年报表渲染热力图、强度图例、月度汇总与未来日期占位", m.cases.ReportsYear().includes("年度热力图") && m.cases.ReportsYear().includes("heat-legend") && m.cases.ReportsYear().includes("月度汇总") && m.cases.ReportsYear().includes("heat-cell future"), "ReportsYear"],
  ["任务行显示实际耗时", m.cases.TaskRowDone().includes("实际"), "TaskRowDone"],
  ["任务行显示每周重复", m.cases.TaskRowRepeat().includes("每周五"), "TaskRowRepeat"],
  ["任务行显示日期与时间", m.cases.TaskRow().includes("今天 14:00"), "TaskRow"],
  ["收件箱任务显示排期入口", m.cases.TaskRowInbox().includes("排期"), "TaskRowInbox"],
  ["任务行显示截止日期", m.cases.TaskRowDue().includes("截止 "), "TaskRowDue"],
  ["只设截止的任务显示今天截止", m.cases.TaskRowDueOnly().includes("今天截止"), "TaskRowDueOnly"],
  ["任务行显示标签与清单进度", m.cases.TaskRowTags().includes("#项目甲") && m.cases.TaskRowTags().includes("1/2"), "TaskRowTags"],
  ["任务设置弹窗按页签分区", m.cases.TaskDetail().includes("任务设置") && m.cases.TaskDetail().includes("基本") && m.cases.TaskDetail().includes("排期与重复") && m.cases.TaskDetail().includes("清单与依赖") && m.cases.TaskDetail().includes("备注"), "TaskDetail"],
  ["专注弹窗含时长与绑定任务", m.cases.FocusModal().includes("专注模式") && m.cases.FocusModal().includes("绑定任务") && m.cases.FocusModal().includes("开始专注"), "FocusModal"],
  ["专注条显示倒计时与打断", m.cases.FocusBar().includes("专注中") && m.cases.FocusBar().includes("focus-bar-int") && m.cases.FocusBar().includes("结束专注"), "FocusBar"],
  ["正在计时的记录可编辑开始时间", m.cases.ActiveEdit().includes("dt-time-input") && m.cases.ActiveEdit().includes("进行中"), "ActiveEdit"],
  ["日期控件渲染快捷片与不设", m.cases.DateTime().includes("dt-quick") && m.cases.DateTime().includes("不设"), "DateTime"],
  ["时间控件渲染时分输入", m.cases.DateTime().includes("dt-time-input") && m.cases.DateTime().includes("10:59"), "DateTime"],
  ["离座弹窗有四个选项", ["算打断", "保留在原任务", "记为离座", "记到别的事"].every((t) => m.cases.Idle().includes(t)), "Idle"],
  ["短离开把「保留在原任务」排第一", m.cases.IdleShort().indexOf("保留在原任务") < m.cases.IdleShort().indexOf("算打断"), "IdleShort"],
  ["长离开把「记到别的事」排在保留前面", m.cases.IdleLong().indexOf("记到别的事") < m.cases.IdleLong().indexOf("保留在原任务"), "IdleLong"],
  ["记住上次同类时长的选择", m.cases.IdleRemembered().indexOf("记为离座") < m.cases.IdleRemembered().indexOf("保留在原任务"), "IdleRemembered"],
  ["离座弹窗必须显式选一项", m.cases.Idle().includes("选一项才会关闭") && !m.cases.Idle().includes("×"), "Idle"],
  ["无任务离座弹窗只问在做什么", m.cases.Away().includes("刚才在做什么") && m.cases.Away().includes("这段时间在做什么？"), "Away"],
];
for (const [name, ok, from] of expect) {
  console.log(`${ok ? "ok  " : "FAIL"} 文案 / ${name}  (${from})`);
  if (!ok) failed++;
}
console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);

// 核心状态机冒烟测试：node scripts/core-smoke.mjs
// 用 esbuild 把 src/core 打包后直接在 Node 里跑，不依赖浏览器和 Tauri。
import { build } from "vite";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";

const dir = mkdtempSync(join(tmpdir(), "timestack-"));
const entry = join(dir, "entry.ts");
writeFileSync(
  entry,
  `export * from "${process.cwd().replace(/\\/g, "/")}/src/core/TimeStackCore";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/defaults";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/report";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/import";`,
);
await build({ logLevel: "error", build: { outDir: dir, lib: { entry, formats: ["es"] }, minify: false, emptyOutDir: false } });
const built = readdirSync(dir).find((f) => /\.(m?js)$/.test(f));
const m = await import(pathToFileURL(join(dir, built)).href);

let clock = new Date(2026, 11, 2, 9, 0).getTime();
const MIN = 60000;
const c = new m.TimeStackCore(() => clock);
c.load(m.emptySnapshot());
const adv = (min) => (clock += min * MIN);

let failed = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${extra ? "  (" + extra + ")" : ""}`);
  if (!cond) failed++;
};

// 1. 开始 → 被别的方块打断 → 结束后自动恢复
c.tap("dev"); adv(30);
c.tap("interrupt"); adv(8);
check("打断后旧项挂起", c.stack.length === 1 && c.active.itemName === "同事答疑");
const r1 = c.tap("interrupt");
check("结束打断项自动恢复", r1.type === "stop_and_resume" && c.active.itemName === "写代码" && c.stack.length === 0);
check("恢复的片段同 session", r1.finished.sessionId !== r1.resumed.sessionId);
adv(25); c.tap("dev");
check("停止后共 3 段", c.segments.length === 3);

// 2. 同方块打断：运行中滚到另一子项再点「打断」
c.tap("dev"); adv(5);
c.scroll("dev", 1); // 预览「调试排错」
check("预览不改运行中任务", c.active.itemName === "写代码" && c.isPreviewingOther("dev"));
const r2 = c.tap("dev", "interrupt");
check("同方块打断压栈", r2.type === "interrupt" && c.active.itemName === "调试排错" && c.stack[0].itemName === "写代码");
adv(10); const r3 = c.tap("dev");
check("同方块结束后自动拨回", r3.type === "stop_and_resume" && c.active.itemName === "写代码" && c.getSlot("dev").index === 0);
adv(3); c.tap("dev");

// 3. 不足 1 分钟点错子项 → 原地改名，不产生切片
c.tap("study"); adv(0.5); c.scroll("study", 1); const r4 = c.tap("study");
check("不足 1 分钟原地改名", r4.type === "amend" && c.segments.length === 6);
adv(2); c.tap("study");

// 4. 紧邻补时：上一条没停就开始了当前 → 从上一条尾段划时间
c.tap("chore"); adv(5);
const r5 = c.tap("rest"); // 打断，rest 紧接 chore
adv(3);
// 上一条「杂务」只跑了 5 分钟，rest 紧接着开始 → 最多只能从它划出 4 分钟（给它留 1m）
const prevEnd = c.segments[c.segments.length - 1].endMs;
const plan = c.analyzeBackfill(8);
check("识别为紧邻", plan.mode === "adjacent_split", plan.mode);
check("超过可划上限会被卡住", plan.capped && plan.effectiveMin === 4, `effective=${plan.effectiveMin}`);
const applied = c.applyBackfill(3, false);
check("紧邻划出 3m", applied.effectiveMin === 3 && applied.borrowMin === 3);
check("上一条结束时间被提前 3m", c.segments[c.segments.length - 1].endMs === prevEnd - 3 * MIN);
check("挂起栈累计同步扣减", Math.abs(c.stack[0].accumulatedMs - 2 * MIN) < 1);
c.discardActive(); c.stack = []; c.active = null;

// 5. 空白补时：前面有空档，默认只吃空白
c.segments = []; c.stack = []; c.active = null;
c.segments.push({ id: "A", startMs: clock - 60 * MIN, endMs: clock - 40 * MIN, slotId: "dev", slotName: "核心研发", itemName: "写代码", sessionId: "S1", note: "" });
c.tap("study"); adv(10); // 距上一条结束有 40m 空白
const p2 = c.analyzeBackfill(20);
check("空白充足只填空白", p2.mode === "fill_gap" && p2.borrowMin === 0);
const p3 = c.analyzeBackfill(50, false);
check("超过空白默认卡在空白边缘", p3.mode === "gap_capped" && p3.effectiveMin === 40 && p3.canBorrowOverGap);
const p4 = c.analyzeBackfill(50, true);
check("勾选后才动上一条", p4.mode === "gap_plus_borrow" && p4.borrowMin === 10);
c.applyBackfill(20, false);
check("补后开始时间正确", c.active.startMs === clock - 30 * MIN);

// 6. 标记完成归档
const before = c.visibleItems(c.getSlot("study")).length;
c.bounceBack("study");
c.markCurrentDone("study");
check("完成后从滚轮移除", c.visibleItems(c.getSlot("study")).length === before - 1);

// 7. 报表与导入
const rep = m.buildRangeReport(c.segments, c.slots, clock - 24 * 3600000, clock + MIN, 0);
check("报表有分类汇总", rep.slotTotals.length > 0 && rep.totalMs > 0);
const rows = m.parseTasks("核心研发\t补单测\n临时答疑\t回消息\n随便一条", c.slots);
check("导入按分类匹配方块", rows[0].targetSlotId === "dev" && rows[1].targetSlotId === "interrupt" && rows[2].targetSlotId === c.slots[0].id);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);

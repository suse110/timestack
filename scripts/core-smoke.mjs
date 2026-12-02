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
check("结束打断项自动恢复", r1.type === "stop_and_resume" && c.active.itemName === "主线开发" && c.stack.length === 0);
check("恢复的片段同 session", r1.finished.sessionId !== r1.resumed.sessionId);
adv(25); c.tap("dev");
check("停止后共 3 段", c.segments.length === 3);

// 2. 同方块打断：运行中滚到另一子项再点「打断」
c.tap("dev"); adv(5);
c.scroll("dev", 1); // 预览「修 Bug / 技术债」
check("预览不改运行中任务", c.active.itemName === "主线开发" && c.isPreviewingOther("dev"));
const r2 = c.tap("dev", "interrupt");
check("同方块打断压栈", r2.type === "interrupt" && c.active.itemName === "修 Bug / 技术债" && c.stack[0].itemName === "主线开发");
adv(10); const r3 = c.tap("dev");
check("同方块结束后自动拨回", r3.type === "stop_and_resume" && c.active.itemName === "主线开发" && c.getSlot("dev").index === 0);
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
c.segments.push({ id: "A", startMs: clock - 60 * MIN, endMs: clock - 40 * MIN, slotId: "dev", slotName: "核心研发", itemName: "主线开发", sessionId: "S1", note: "" });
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

// 8. 同名子项防串：addItem 拒绝同方块重名；跨方块同名互不影响
const dup = c.addItem("study", "看技术书");
check("同方块重名子项被拒绝", dup === null);
const okSame = c.addItem("dev", "看技术书");
check("跨方块同名允许", okSame !== null);

// 9. 跨组移动：正在计时/挂起的子项按方块 id 精确拦截（不能只比名字）
// 清场：结束一切活动和挂起（走正规入口，避免状态残留）
c.tap("study"); // 结束当前 study 计时
c.stack = []; c.active = null;
const nameShared = "看技术书";
// study 里此时应有一条空闲的「看技术书」（用例 8 从 dev 加进来同名后原有一条）
const studyShared = c.visibleItems(c.getSlot("study")).find((it) => it.text === nameShared);
check("study 里有同名子项且空闲", !!studyShared);
// 计时它 → 挂起它 → 移动应被拦
c.tap("study"); adv(1);
const si2 = c.visibleItems(c.getSlot("study")).findIndex((it) => it.id === studyShared.id);
while (c.getSlot("study").index !== si2) c.scroll("study", 1);
check("滚轮已对准目标子项", c.currentItem(c.getSlot("study")).text === nameShared);
// 对准后单点 = 切到该子项（计时中切走会被当作切换，这里直接打断产生挂起）
c.tap("study", "interrupt"); // 原活动项挂起，看技术书成为活动
check("看技术书正在计时", c.active?.itemName === nameShared);
check("计时中的子项不能移动", c.moveItemAcross("study", studyShared.id, "dev") === "running");
c.stack = []; c.active = null;

// 10. replaceSlots：应用模板不中断正在计时的任务（按方块名+子项名接力）
c.tap("dev"); adv(5);
const beforeName = c.active.itemName;
const beforeStart = c.active.startMs;
const fresh = m.defaultSlots();
c.replaceSlots(fresh.map((s) => ({ ...s, id: "tpl_" + s.id })));
check(
  "应用模板时正在计时的任务被接力",
  c.active !== null && c.active.itemName === beforeName && c.active.startMs === beforeStart && c.active.slotId.startsWith("tpl_"),
  `active=${c.active?.itemName}/${c.active?.slotId}`,
);
check("接力后方块存在且滚轮对准运行项", c.getSlot(c.active.slotId) !== undefined && c.getSlot(c.active.slotId).index >= 0);
c.discardActive();

// 11. 编辑方块路径（updateSlot spread / weeklyGoal / addSlot 扩展参数）
c.updateSlot("tpl_dev", { spread: "v", weeklyGoalMin: 600 });
check("updateSlot 支持拆分与周目标", c.getSlot("tpl_dev").spread === "v" && c.getSlot("tpl_dev").weeklyGoalMin === 600);
const added2 = c.addSlot({ name: "临时方块", accent: "#fff", accentBg: "#000", items: ["a", "b"], isMajor: false, spread: "h", weeklyGoalMin: 120 });
check("addSlot 带全部参数", added2.spread === "h" && added2.weeklyGoalMin === 120 && added2.items.length === 2);
c.deleteSlot(added2.id);

// 12. 自由拖拽排序：moveSlotTo（相邻后移 / 拖到末尾 / 拖回首位）/ setSlotOrder
const origOrder = c.slots.map((s) => s.id);
const firstId = origOrder[0];
const secondId = origOrder[1];
check("相邻后移（0→1）互换成功", c.moveSlotTo(firstId, 1) && c.slots[0].id === secondId && c.slots[1].id === firstId);
check("拖到末尾成功", c.moveSlotTo(firstId, c.slots.length - 1) && c.slots[c.slots.length - 1].id === firstId);
check("拖回首位成功", c.moveSlotTo(firstId, 0) && c.slots[0].id === firstId);
check("同位置移动返回 false 不空触发", c.moveSlotTo(firstId, 0) === false);
c.moveSlotTo(firstId, 2);
c.setSlotOrder(origOrder);
check("setSlotOrder 一键还原顺序", c.slots.map((s) => s.id).join(",") === origOrder.join(","));

// 13. 组内重排保持选中项 + 跨组精准下标 / 重名拦截 / 末项防移空
const solo = c.addSlot({ name: "单子项组", accent: "#aaa", accentBg: "#111", items: ["独苗"] });
const targetSlot = c.slots[0];
check("仅剩 1 条子项的方块不能移空", c.moveItemAcross(solo.id, solo.items[0].id, targetSlot.id, 0) === "last_item");
const dupItem = c.addItem(solo.id, c.visibleItems(targetSlot)[0].text);
check("目标组已有同名子项被拦截", !!dupItem && c.moveItemAcross(solo.id, dupItem.id, targetSlot.id, 0) === "duplicate");
const uniqueItem = c.addItem(solo.id, "精准插入测试项");
check("跨组按数字下标精准插入到第 1 位", !!uniqueItem && c.moveItemAcross(solo.id, uniqueItem.id, targetSlot.id, 1) === "ok" && c.visibleItems(targetSlot)[1].id === uniqueItem.id);
// 组内重排：把刚插在第 1 位的项移到第 0 位，且若目标方块正在选中原第 0 项则保持指向它
const keptId = c.visibleItems(targetSlot)[0].id;
targetSlot.index = 0;
check("reorderItem 移动且保持选中项不串位", c.reorderItem(targetSlot.id, uniqueItem.id, 0) && c.visibleItems(targetSlot)[0].id === uniqueItem.id && c.currentItem(targetSlot).id === keptId);
c.deleteSlot(solo.id);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);

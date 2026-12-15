// 核心状态机冒烟测试：node scripts/core-smoke.mjs
// 用 esbuild 把 src/core 打包后直接在 Node 里跑，不依赖浏览器和 Tauri。
import { build } from "vite";
import assert from "node:assert/strict";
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
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/insight";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/import";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/alarms";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/appUsage";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/plan";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/capture";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/workTime";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/calendar";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/templates";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/demo";`,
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
c.seedSegments([{ id: "A", startMs: clock - 60 * MIN, endMs: clock - 40 * MIN, slotId: "dev", slotName: "核心研发", itemName: "主线开发", sessionId: "S1", note: "" }]);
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

// 14. 快照撤销：破坏性操作 8 秒内可撤销，过期不可撤
const c2 = new m.TimeStackCore(() => clock);
c2.load(m.emptySnapshot());
c2.tap("dev"); adv(12); c2.tap("interrupt"); adv(5); // dev 挂起，正在跑「同事答疑」
c2.tap("interrupt"); adv(2); // 结束答疑 → 自动恢复 dev
check("undo-0 挂起栈已建立", c2.stack.length === 0 && c2.active.itemName === "主线开发");
c2.tap("meeting"); adv(4); // dev 再次挂起，正在跑「周会」
const lp2 = c2.longPress("meeting"); // 长按：收工并清空挂起栈
check("长按收工并清栈", lp2 !== "edit" && lp2 !== null && lp2.finished !== null && c2.stack.length === 0);
check("8 秒内可撤销", c2.peekUndo()?.label === "收工并清空挂起栈");
clock += 1000; // 1 秒后仍在窗口内
check("撤销恢复挂起栈", c2.undo() === "收工并清空挂起栈" && c2.stack.length === 1 && c2.stack[0].itemName === "主线开发" && c2.active.itemName === "周会");
check("撤销后再撤返回 null", c2.undo() === null);
clock += 9000; // 再过 9 秒 → 超窗
check("超过 8 秒不可撤销", c2.peekUndo() === null && c2.undo() === null);

// 15. 补录重叠：新段优先，尾侧重叠的原段被截短
const c3 = new m.TimeStackCore(() => clock);
c3.load(m.emptySnapshot());
c3.tap("dev"); adv(30); c3.tap("dev"); // [T0, T0+30m] 主线开发
adv(5); // 现在 = T0+35m
const rec15 = c3.insertSegment({ startMs: clock - 15 * MIN, endMs: clock, slotId: "study", itemName: "看技术书" }); // [T0+20m, T0+35m]
check("补录返回片段", !!rec15 && rec15.itemName === "看技术书" && rec15.endMs === clock);
const dev3 = c3.segments.filter((r) => r.slotId === "dev");
check("尾侧重叠的原段被截短", dev3.length === 1 && dev3[0].endMs === clock - 15 * MIN && dev3[0].startMs < dev3[0].endMs);

// 16. 跨覆盖：被穿过的片段一分为二，session 保持
const c4 = new m.TimeStackCore(() => clock);
c4.load(m.emptySnapshot());
c4.tap("dev"); adv(30); c4.tap("dev");
c4.insertSegment({ startMs: clock - 15 * MIN, endMs: clock - 5 * MIN, slotId: "interrupt", itemName: "同事答疑" });
const dev4 = c4.segments.filter((r) => r.slotId === "dev");
check("跨覆盖片段一分为二", dev4.length === 2 && dev4[0].endMs === clock - 15 * MIN && dev4[1].startMs === clock - 5 * MIN);
check("两段同 session（统计仍算同一事项）", dev4[0].sessionId === dev4[1].sessionId);

// 17. 正在计时的任务命中插入区间：在插入点断开，计时不中断
const c5 = new m.TimeStackCore(() => clock);
c5.load(m.emptySnapshot());
c5.tap("dev"); adv(20); // T-20m 起计时
const rec17 = c5.insertSegment({ startMs: clock - 10 * MIN, endMs: clock - 2 * MIN, slotId: "meeting", itemName: "周会" });
check("计时被插入段断开", rec17 !== null && c5.active !== null && c5.active.startMs === clock - 2 * MIN && c5.active.itemName === "主线开发");
check("断开部分当场落盘", c5.segments.some((r) => r.slotId === "dev" && r.endMs === clock - 10 * MIN));
adv(5);
const stop17 = c5.tap("dev");
check("停止后 session 延续（打断统计仍算一次）", stop17.type === "stop" && c5.segments.filter((r) => r.sessionId === stop17.finished.sessionId).length === 2);

// 18. load 自愈：无效片段、失效挂起、异常计时状态
const c6 = new m.TimeStackCore(() => clock);
const snap6 = m.emptySnapshot();
snap6.segments.push({ id: "RBAD", startMs: clock - 30 * MIN, endMs: clock - 30 * MIN, slotId: "dev", slotName: "核心研发", itemName: "零时长", sessionId: "SX", note: "" });
snap6.segments.push({ id: "ROK", startMs: clock - 20 * MIN, endMs: clock - 10 * MIN, slotId: "dev", slotName: "核心研发", itemName: "正常段", sessionId: "SY", note: "" });
snap6.stack.push({ slotId: "ghost-slot", slotName: "幽灵", itemName: "x", sessionId: "S9", accumulatedMs: 0 });
snap6.active = { slotId: "ghost-slot", slotName: "幽灵", itemName: "x", sessionId: "S10", startMs: clock + 5 * MIN, accumulatedMs: 0, note: "" };
c6.load(snap6);
check("零时长片段被丢弃", !c6.segments.some((r) => r.id === "RBAD"));
check("正常片段保留", c6.segments.some((r) => r.id === "ROK"));
check("失效挂起被移除", c6.stack.length === 0);
check("失效计时被清除", c6.active === null);
check("自愈说明已记录", c6.sanitizeNotes.length >= 3);

// 19. 快速加任务 #备注：子项备注随计时进入片段
const c7 = new m.TimeStackCore(() => clock);
c7.load(m.emptySnapshot());
c7.addItem("dev", "写周报补充", { note: "先跑通主流程" });
const devSlot = c7.getSlot("dev");
const added19 = c7.visibleItems(devSlot).find((i) => i.text === "写周报补充");
c7.setSlotIndex("dev", c7.visibleItems(devSlot).findIndex((i) => i.id === added19.id));
c7.tap("dev"); adv(6);
const stop19 = c7.tap("dev");
check("备注随片段落盘", stop19.type === "stop" && stop19.finished.note === "先跑通主流程");

// 20. 打断洞察：事件识别、归因、回归耗时，与统一口径一致
const c8 = new m.TimeStackCore(() => clock);
c8.load(m.emptySnapshot());
c8.tap("dev"); adv(20); c8.tap("interrupt"); adv(10); c8.tap("interrupt"); adv(5); c8.tap("dev");
const range8 = { startMs: clock - 40 * MIN, endMs: clock + 1 };
const list8 = c8.allSegmentsInRange(range8.startMs, range8.endMs);
const ins8 = m.buildInterruptInsight(list8, c8.slots, range8.startMs, range8.endMs, 0);
check("打断事件识别与归因", ins8.events.length === 1 && ins8.events[0].interruptorSlotName === "临时答疑" && ins8.events[0].victimSlotName === "核心研发");
// 栈模型下打断结束立即自动恢复，回归耗时就是 0（非零值只出现在手动调整时间后）
check("自动恢复 → 回归耗时 0", ins8.events[0].returnMs === 0);
check("与 countInterrupts 口径一致", ins8.count === m.countInterrupts(list8, 0) && ins8.count === 1);
check("与报表口径一致", m.buildRangeReport(list8, c8.slots, range8.startMs, range8.endMs, 0).interruptCount === ins8.count);

// 21. 离座归档：splitActiveAt 在指定时刻断开计时，离开时间不计入任务
const c9 = new m.TimeStackCore(() => clock);
c9.load(m.emptySnapshot());
c9.tap("dev"); adv(30); // T0 起计时，现在 T0+30m
const awayBegan9 = clock - 15 * MIN; // 用户 15 分钟前离座（最后一次键鼠输入）
clock += 2 * MIN; // 归来时刻（检测有轮询延迟）
const return9 = clock;
const sp9 = c9.splitActiveAt(awayBegan9, return9);
check("splitActiveAt 断开计时", sp9 !== null && sp9.finished !== null && sp9.finished.endMs === awayBegan9 && c9.active.startMs === return9 && c9.active.sessionId === sp9.finished.sessionId);
check("离开时段没有记录", c9.allSegmentsInRange(awayBegan9 + MIN, return9 - MIN).length === 0);
check("session 分段 → 打断统计 +1", c9.statsInRange(return9 - 40 * MIN, clock + 1).interruptCount >= 1);
adv(10);
const sp9b = c9.splitActiveAt(clock - 30 * MIN, clock - 29 * MIN); // atMs 早于当前 startMs → 截到开头，不落盘
check("早于开始时间的断开不产生片段", sp9b === null || (sp9b.finished === null && c9.active.startMs === return9));
const no9 = new m.TimeStackCore(() => clock).splitActiveAt(clock);
check("无计时任务时返回 null", no9 === null);

// 22. 编辑既有记录：updateSegment 改归属/名称/时间，重叠裁剪与补录同一套规则
const c10 = new m.TimeStackCore(() => clock);
c10.load(m.emptySnapshot());
c10.insertSegment({ startMs: clock - 60 * MIN, endMs: clock - 40 * MIN, slotId: "dev", itemName: "旧事项" });
c10.insertSegment({ startMs: clock - 40 * MIN, endMs: clock - 20 * MIN, slotId: "study", itemName: "学习" });
const target10 = c10.segments[0];
// 改归属 + 名称
const up1 = c10.updateSegment(target10.id, { slotId: "study", itemName: "改后事项" });
check("updateSegment 改归属与名称", up1 !== null && up1.slotId === "study" && up1.slotName === "学习充电" && up1.itemName === "改后事项");
// 改时间：部分重叠被截短
const up2 = c10.updateSegment(target10.id, { startMs: clock - 60 * MIN, endMs: clock - 30 * MIN });
const studyClip = c10.segments.find((r) => r.itemName === "学习");
check("部分重叠被截短", up2.endMs === clock - 30 * MIN && !!studyClip && studyClip.startMs === clock - 30 * MIN && studyClip.endMs === clock - 20 * MIN);
// 时长不足一分钟 → 拒绝
check("不足一分钟的修改被拒绝", c10.updateSegment(target10.id, { startMs: clock - 60 * MIN, endMs: clock - 60 * MIN + 30000 }) === null);

// 22b. 拖动结束时间：碰到下一段就让它跟着变短，区间永不重叠
const cs = new m.TimeStackCore(() => clock);
cs.load(m.emptySnapshot());
const segS1 = cs.insertSegment({ startMs: clock - 60 * MIN, endMs: clock - 30 * MIN, slotId: "dev", itemName: "甲" });
const segS2 = cs.insertSegment({ startMs: clock - 30 * MIN, endMs: clock, slotId: "study", itemName: "乙" });
const endS1 = cs.setEnd(segS1.id, clock - 10 * MIN);
const segS2Now = cs.segments.find((r) => r.id === segS2.id);
check(
  "拖动结束时间：相邻段变短且不重叠",
  endS1.endMs === clock - 10 * MIN && segS2Now.startMs === clock - 10 * MIN && segS2Now.endMs === clock,
);
const capS1 = cs.setEnd(segS1.id, clock + 30 * MIN);
const segS2Cap = cs.segments.find((r) => r.id === segS2.id);
check(
  "最多长到相邻段结束前 1 分钟",
  capS1.endMs === clock - MIN && segS2Cap.startMs === clock - MIN && segS2Cap.endMs - segS2Cap.startMs === MIN,
);
check(
  "所有片段仍按起点有序且不重叠",
  cs.segments.every((r, i) => i === 0 || cs.segments[i - 1].endMs <= r.startMs),
);

// 23. 穿过段一分为二：短段扩到长段中间，长段从两侧截开（同 session）
const c11 = new m.TimeStackCore(() => clock);
c11.load(m.emptySnapshot());
const jia = c11.insertSegment({ startMs: clock - 80 * MIN, endMs: clock - 70 * MIN, slotId: "dev", itemName: "甲" });
c11.insertSegment({ startMs: clock - 70 * MIN, endMs: clock - 10 * MIN, slotId: "study", itemName: "长段" });
c11.updateSegment(jia.id, { startMs: clock - 50 * MIN, endMs: clock - 30 * MIN });
const parts = c11.segments.filter((r) => r.itemName === "长段");
check("穿过段一分为二", parts.length === 2 && parts[0].endMs === clock - 50 * MIN && parts[1].startMs === clock - 30 * MIN && parts[0].sessionId === parts[1].sessionId);

// 24. clearRange：跨界段截短保留区间外部分，区间外整段不动，8 秒内可撤销
c11.clearRange(clock - 45 * MIN, clock - 35 * MIN);
const jiaAfter = c11.segments.find((r) => r.itemName === "甲");
check("clearRange 跨界段截短保留区间外", !!jiaAfter && jiaAfter.startMs === clock - 50 * MIN && jiaAfter.endMs === clock - 45 * MIN);
check("clearRange 区间外整段保留", c11.segments.filter((r) => r.itemName === "长段").length === 2);
check("clearRange 可撤销", typeof c11.peekUndo()?.label === "string");

// 24b. 休息只统计「上班到下班」之间：按当天第一段/最后一段非休息推断
const day0 = new Date(2026, 11, 7, 0, 0, 0, 0).getTime();
const workClock = new Date(2026, 11, 7, 20, 0, 0, 0).getTime();
const cw = new m.TimeStackCore(() => workClock);
cw.load(m.emptySnapshot());
const at = (h, mnt = 0) => new Date(2026, 11, 7, h, mnt, 0, 0).getTime();
cw.insertSegment({ startMs: at(8), endMs: at(9), slotId: "rest", itemName: "睡懒觉" });
cw.insertSegment({ startMs: at(9), endMs: at(10), slotId: "dev", itemName: "上午开发" });
cw.insertSegment({ startMs: at(10), endMs: at(10, 30), slotId: "rest", itemName: "喝水" });
cw.insertSegment({ startMs: at(10, 30), endMs: at(12), slotId: "dev", itemName: "继续开发" });
cw.insertSegment({ startMs: at(12), endMs: at(13), slotId: "rest", itemName: "午休" });
cw.insertSegment({ startMs: at(13), endMs: at(18), slotId: "dev", itemName: "下午开发" });
cw.insertSegment({ startMs: at(18), endMs: at(20), slotId: "rest", itemName: "下班后" });
const dayStats = cw.statsInRange(day0, day0 + 24 * 60 * MIN);
check(
  "休息只算上班到下班之间",
  dayStats.bySlot.get("rest") === 90 * MIN &&
    dayStats.totalMs === (7.5 * 60 + 90) * MIN &&
    dayStats.maxFocusMs === 5 * 60 * MIN,
  `${Math.round((dayStats.bySlot.get("rest") ?? 0) / MIN)}m rest`,
);
const dayReport = m.buildRangeReport(cw.segments, cw.slots, day0, day0 + 24 * 60 * MIN);
check(
  "报表里下班后的休息也不计入",
  dayReport.totalMs === (7.5 * 60 + 90) * MIN &&
    dayReport.slotTotals.find((s) => s.slotId === "rest")?.ms === 90 * MIN,
);
check("模板休息方块也能识别", m.isRestSegment({ slotId: "t_休息放空_ab", slotName: "休息放空" }));

// 25. tapItem：按「方块 + 子项」精确启动/恢复（迷你条多级菜单）
const c12 = new m.TimeStackCore(() => clock);
c12.load(m.emptySnapshot());
// 滚轮停在别的子项上，tapItem 仍应命中选择的名字
c12.setSlotIndex("dev", 1);
const t25a = c12.tapItem("dev", "主线开发");
check("tapItem 精确启动指定子项（不看滚轮）", t25a.type === "start" && c12.active.itemName === "主线开发" && c12.currentItem(c12.slots.find((s) => s.id === "dev")).text === "主线开发");
check("tapItem 未知子项返回 noop", c12.tapItem("dev", "不存在的子项").type === "noop");
adv(5);
const t25b = c12.tapItem("interrupt", "同事答疑");
check("tapItem 打断时旧项入栈", t25b.type === "interrupt" && c12.stack.length === 1 && c12.stack[0].itemName === "主线开发");
adv(3);
const sess25 = c12.stack[0].sessionId;
const t25c = c12.tapItem("dev", "主线开发");
check("tapItem 选中挂起项恢复原 session", t25c.type === "resume" && c12.active.sessionId === sess25 && c12.stack.length === 1 && c12.stack[0].itemName === "同事答疑");
const segsBefore25 = c12.segments.length;
const t25d = c12.tapItem("dev", "修 Bug / 技术债");
check("tapItem 同方块不足 1 分钟原地改名", t25d.type === "amend" && c12.active.itemName === "修 Bug / 技术债" && c12.segments.length === segsBefore25);
const t25e = c12.tapItem("dev", "修 Bug / 技术债");
check("tapItem 选中当前项即停止并恢复挂起", t25e.type === "stop_and_resume" && c12.active.itemName === "同事答疑" && c12.stack.length === 0);
// 有挂起项时启动另一个方块的子项：只入栈，不误恢复栈里的项
adv(2);
c12.tapItem("dev", "修 Bug / 技术债");
adv(2);
const stackBefore25 = c12.stack.length;
const t25f = c12.tapItem("study", "看技术书");
check("tapItem 有挂起项时启动别的子项保留围栈", t25f.type === "interrupt" && c12.active.itemName === "看技术书" && c12.stack.length === stackBefore25 + 1 && c12.stack[0].itemName === "同事答疑");

// 25b. suspendActive：快速切换面板回车「运行中」= 挂起它，并接着做最近挂起的另一项
const c12b = new m.TimeStackCore(() => clock);
c12b.load(m.emptySnapshot());
c12b.tapItem("dev", "主线开发");
adv(6);
c12b.tapItem("interrupt", "同事答疑"); // 主线开发挂起，同事答疑在跑
adv(4);
const stackBefore25b = c12b.stack.length;
const t25g = c12b.suspendActive();
check(
  "suspendActive 挂起当前项并恢复最近挂起项",
  t25g.type === "suspend" &&
    t25g.suspended.itemName === "同事答疑" &&
    t25g.resumed?.itemName === "主线开发" &&
    c12b.active.itemName === "主线开发" &&
    c12b.stack.length === stackBefore25b &&
    c12b.stack[c12b.stack.length - 1].itemName === "同事答疑",
);
check("suspendActive 不丢当前项的 session", c12b.stack[c12b.stack.length - 1].sessionId === t25g.suspended.sessionId);
// 栈里没有别的项：只挂起，不自动开始任何东西
const c12c = new m.TimeStackCore(() => clock);
c12c.load(m.emptySnapshot());
c12c.tapItem("dev", "主线开发");
adv(3);
const t25h = c12c.suspendActive();
check(
  "suspendActive 栈空时只挂起",
  t25h.type === "suspend" && t25h.resumed === null && c12c.active === null && c12c.stack.length === 1 && c12c.stack[0].itemName === "主线开发",
);
check("suspendActive 空闲时 noop", c12c.suspendActive().type === "noop");

// 26. 计划：日期、排序、清除
const c13 = new m.TimeStackCore(() => clock);
c13.load(m.emptySnapshot());
const dev13 = c13.getSlot("dev");
const [itemA, itemB] = c13.visibleItems(dev13);
check("计划加入当天", c13.planItem("dev", itemB.id, "2026-12-02", 9 * 60 + 30));
const day13 = c13.plannedItems("2026-12-02");
check("计划按时间排序", day13.length === 1 && day13[0].item.id === itemB.id && day13[0].item.plannedMin === 570);
c13.planItem("dev", itemA.id, "2026-12-02", null);
const day13b = c13.plannedItems("2026-12-02");
check("无具体时间的计划排在有时间的后面", day13b.length === 2 && day13b[1].item.id === itemA.id && day13b[1].item.plannedMin === null);
check("计划不串日期", c13.plannedItems("2026-12-03").length === 0);
c13.planItem("dev", itemA.id, null);
check("清除计划", c13.plannedItems("2026-12-02").length === 1 && !("plannedDate" in itemA));
// 已完成的计划沉到底部
c13.planItem("dev", itemA.id, "2026-12-02", 8 * 60);
c13.markCurrentDone("dev");
const day13c = c13.plannedItems("2026-12-02");
check("已完成的计划排在未完成之后", day13c.length === 2 && day13c[0].item.id === itemB.id && day13c[1].item.done);
check("已完成项不能再加入计划", !c13.planItem("dev", itemA.id, "2026-12-02", 600));

// 27. markItemDone：按 id 精确完成，不依赖滚轮
const c14 = new m.TimeStackCore(() => clock);
c14.load(m.emptySnapshot());
const dev14 = c14.getSlot("dev");
const [a14, b14] = c14.visibleItems(dev14);
c14.planItem("dev", b14.id, "2026-12-02", 600);
const done14 = c14.markItemDone("dev", b14.id);
check("按 id 完成指定计划项", done14?.id === b14.id && b14.done === true && !!b14.doneAt);
check("完成指定项不影响同方块其他项", a14.done === false && c14.visibleItems(dev14).length === 1);
check("最后一条不能完成", c14.markItemDone("dev", a14.id) === null && a14.done === false);

const c15 = new m.TimeStackCore(() => clock);
c15.load(m.emptySnapshot());
const dev15 = c15.getSlot("dev");
const [x15] = c15.visibleItems(dev15);
c15.tapItem("dev", x15.text);
adv(2);
const done15 = c15.markItemDone("dev", x15.id);
check("完成正在计时的项会先停止", done15?.id === x15.id && c15.active === null);

// 28. 程序分类：按 exe 归并，未知落到「其他」
check("已知程序归入开发类", m.appCategory("Code.exe").name === "开发");
check("未知程序归入其他", m.appCategory("mystery.exe").name === "其他");
check("AI IDE 归入开发", m.appCategory("Trae CN.exe").name === "开发" && m.appCategory("ZCode.exe").name === "开发");
check("微信小程序容器归入沟通", m.appCategory("WeChatAppEx.exe").name === "沟通");
check("输入法与文件工具归入系统", m.appCategory("TextInputHost.exe").name === "系统" && m.appCategory("Everything.exe").name === "系统");
check("待办应用归入文档", m.appCategory("Super Productivity.exe").name === "文档");
check("远程桌面归入远程", m.appCategory("horizon-client.exe").name === "远程");
check("gitk / 对比工具归入开发", m.appCategory("wish.exe").name === "开发" && m.appCategory("BCompare.exe").name === "开发");
const cats28 = m.categoryTotals([
  { app: "chrome.exe", ms: 60000 },
  { app: "msedge.exe", ms: 60000 },
  { app: "code.exe", ms: 180000 },
]);
check(
  "分类按时长降序且百分比正确",
  cats28.length === 2 &&
    cats28[0].cat.name === "开发" &&
    cats28[0].ms === 180000 &&
    Math.round(cats28[0].pct * 100) === 60 &&
    cats28[1].cat.name === "浏览" &&
    Math.round(cats28[1].pct * 100) === 40,
);

// 29. 计划输入解析：末尾时间、@、非法时间、纯文本
assert.deepEqual(m.parsePlanInput("写报告 14:00"), { text: "写报告", min: 840 });
assert.deepEqual(m.parsePlanInput("写报告 @14:00"), { text: "写报告", min: 840 });
assert.deepEqual(m.parsePlanInput("写报告 9:05"), { text: "写报告", min: 545 });
assert.deepEqual(m.parsePlanInput("写报告"), { text: "写报告", min: null });
assert.deepEqual(m.parsePlanInput("14:00 写报告"), { text: "14:00 写报告", min: null });
assert.deepEqual(m.parsePlanInput("写报告 25:00"), { text: "写报告 25:00", min: null });
assert.deepEqual(m.parsePlanInput("  "), { text: "", min: null });
assert.equal(m.fmtPlanMin(840), "14:00");
assert.equal(m.fmtPlanMin(null), "");
assert.equal(m.parseEstimateInput("45m"), 45);
assert.equal(m.parseEstimateInput("1h30"), 90);
assert.equal(m.parseEstimateInput("1.5h"), 90);
assert.equal(m.parseEstimateInput("90"), 90);
assert.equal(m.parseEstimateInput("  "), null);
assert.equal(m.parseEstimateInput("abc"), null);
const hintSlots = m.defaultSlots();
const hintAt = m.parseCaptureInput("写周报 @14:00", hintSlots, "2026-12-07");
const hintAfter = m.parseCaptureInput("写周报 后天", hintSlots, "2026-12-07");
const hintCnDate = m.parseCaptureInput("写周报 12月9日", hintSlots, "2026-12-07");
const hintEst = m.parseCaptureInput("写周报 ~90m", hintSlots, "2026-12-07");
const hintNotes = m.parseCaptureInput("写周报 #等评审 #带电脑", hintSlots, "2026-12-07");
const hintRecur = m.parseCaptureInput("健身 每周五 19:00", hintSlots, "2026-12-07");
check(
  "提示里的写法都能解析",
  hintAt.ok && hintAt.plannedMin === 840 &&
    hintAfter.ok && hintAfter.plannedDate === "2026-12-09" &&
    hintCnDate.ok && hintCnDate.plannedDate === "2026-12-09" &&
    hintEst.ok && hintEst.estimateMin === 90 &&
    hintNotes.ok && hintNotes.note === "等评审\n带电脑" &&
    hintRecur.ok && hintRecur.recur?.weekdays[0] === 5 && hintRecur.plannedMin === 1140,
);
console.log("plan parse ok");

// 30. 唯一加任务输入解析
const capSlots = m.defaultSlots();
const cap1 = m.parseCaptureInput("预约体检", capSlots, "2026-12-07");
check("收件箱捕获", cap1.ok && cap1.text === "预约体检" && cap1.categoryId === null && cap1.plannedDate === undefined);
const cap2 = m.parseCaptureInput("1 预约体检 14:00 #资料", capSlots, "2026-12-07");
check(
  "编号分类 + 时间 + 备注",
  cap2.ok && cap2.text === "预约体检" && cap2.categoryId === capSlots[0].id && cap2.plannedDate === "2026-12-07" && cap2.plannedMin === 840 && cap2.note === "资料",
);
const cap3 = m.parseCaptureInput("核心研发 写周报 今天", capSlots, "2026-12-07");
check("分类名 + 今天不排点", cap3.ok && cap3.text === "写周报" && cap3.categoryId === "dev" && cap3.plannedDate === "2026-12-07" && cap3.plannedMin === null);
const cap4 = m.parseCaptureInput("预约体检 25:00", capSlots, "2026-12-07");
check("非法时间按普通文本", cap4.ok && cap4.text === "预约体检 25:00" && cap4.plannedDate === undefined);
check("不存在的编号报错", m.parseCaptureInput("99 任务", capSlots, "2026-12-07").error === "no-slot");
check("只有时间视为空任务", m.parseCaptureInput("14:00", capSlots, "2026-12-07").error === "empty");
console.log("capture parse ok");

// 31. 任务 CRUD / 收件箱 / 今日计划 / 归类
const ct = new m.TimeStackCore(() => clock);
ct.load(m.emptySnapshot());
const tkInbox = ct.addTask({ text: "预约体检" });
check("任务进入收件箱", !!tkInbox && ct.inboxTasks().some((t) => t.id === tkInbox.id));
const tkDev = ct.addTask({ text: "写周报", categoryId: "dev" });
check("归类任务离开收件箱", !!tkDev && ct.inboxTasks().every((t) => t.id !== tkDev.id) && ct.tasksForCategory("dev").some((t) => t.id === tkDev.id));
check("任务可排今天", ct.planTask(tkDev.id, "2026-12-02", 840) && ct.plannedTasks("2026-12-02")[0].id === tkDev.id);
check("计划按时间排序", !!ct.addTask({ text: "先做", categoryId: "dev", plannedDate: "2026-12-02", plannedMin: 600 }) && ct.plannedTasks("2026-12-02")[0].text === "先做");
check("任务可改分类", ct.setTaskCategory(tkInbox.id, "chore") && ct.getTask(tkInbox.id).categoryId === "chore");
check("任务可标记完成", ct.markTaskDone(tkInbox.id)?.done === true && ct.openTasks().every((t) => t.id !== tkInbox.id));
check("任务可删除", ct.deleteTask(tkDev.id)?.id === tkDev.id && !ct.getTask(tkDev.id));
const snapTasks = ct.toSnapshot();
const ct2 = new m.TimeStackCore(() => clock);
ct2.load(snapTasks);
check("任务随快照持久化", ct2.tasks.length === snapTasks.tasks.length && ct2.tasks.every((t) => snapTasks.tasks.some((x) => x.id === t.id)));
console.log("task crud ok");

// 31a1. 已完成恢复 / 到点延后
const cu = new m.TimeStackCore(() => clock);
cu.load(m.emptySnapshot());
const undoTask = cu.addTask({ text: "误标完成", plannedDate: "2026-12-02", plannedMin: 600, estimateMin: 30 });
cu.markTaskDone(undoTask.id);
check("完成后进入已完成", cu.doneTasks().some((t) => t.id === undoTask.id) && cu.openTasks().every((t) => t.id !== undoTask.id));
const restored = cu.unmarkTaskDone(undoTask.id);
check(
  "已完成可恢复为待办且保留排期",
  !!restored &&
    restored.done === false &&
    restored.doneAt === undefined &&
    restored.actualMs === undefined &&
    restored.plannedDate === "2026-12-02" &&
    restored.plannedMin === 600 &&
    cu.openTasks().some((t) => t.id === undoTask.id),
);
const lateTask = cu.addTask({ text: "跨午夜延后", plannedDate: "2026-12-02", plannedMin: 1400 });
cu.markTaskReminded(lateTask.id, clock);
const postponed = cu.postponeTask(lateTask.id, 60);
check(
  "提醒延后跨午夜滚到第二天",
  !!postponed &&
    postponed.plannedDate === "2026-12-03" &&
    postponed.plannedMin === 20 &&
    postponed.remindedAt === undefined,
);
cu.planTask(lateTask.id, "2026-12-03", 60);
cu.markTaskReminded(lateTask.id, clock);
cu.planTask(lateTask.id, "2026-12-03", 120);
check("改排期会清掉已提醒标记", cu.getTask(lateTask.id).remindedAt === undefined);
const cu2 = new m.TimeStackCore(() => clock);
cu2.load(m.emptySnapshot());
const undoSlot = cu2.slots[0];
const undoItem = cu2.visibleItems(undoSlot)[0];
cu2.markItemDone(undoSlot.id, undoItem.id);
check("子项完成后隐藏", cu2.visibleItems(undoSlot).every((it) => it.id !== undoItem.id));
const undoLabel = cu2.undo();
const undoSlotAfter = cu2.getSlot(undoSlot.id);
check(
  "子项完成可撤销（快照是深拷贝）",
  undoLabel !== null && !!undoSlotAfter && cu2.visibleItems(undoSlotAfter).some((it) => it.id === undoItem.id),
);
console.log("task done restore / postpone ok");

// 31a4. 演示快照：任务、计时、历史记录都能正常载入
const demo = m.demoSnapshot(clock);
const cdemo = new m.TimeStackCore(() => clock);
cdemo.load(demo);
check(
  "演示数据可直接载入",
  demo.slots.length >= 8 &&
    demo.tasks.length >= 6 &&
    demo.segments.length > 0 &&
    !!demo.active &&
    demo.tasks.find((t) => t.id === "demo-task-tomorrow")?.plannedDate === "2026-12-03" &&
    cdemo.slots.length === demo.slots.length &&
    cdemo.statsInRange(new Date(2026, 11, 1, 0, 0).getTime(), new Date(2026, 11, 3, 0, 0).getTime()).totalMs > 0,
);
check(
  "演示数据覆盖标签、清单、依赖、专注、提醒与挂起栈",
  demo.tasks.filter((t) => (t.tags ?? []).length > 0).length >= 8 &&
    demo.tasks.some((t) => (t.checklist ?? []).length > 0) &&
    demo.tasks.some((t) => (t.dependsOn ?? []).length > 0) &&
    cdemo.alarms.length >= 4 &&
    cdemo.focus !== null &&
    cdemo.focusSessions.length >= 2 &&
    cdemo.stack.length === 2 &&
    !!cdemo.active?.taskId &&
    cdemo.taskBlockedBy("demo-task-deploy").length === 2,
  `tags=${demo.tasks.filter((t) => (t.tags ?? []).length > 0).length}, alarm=${cdemo.alarms.length}, focus=${!!cdemo.focus}, fs=${cdemo.focusSessions.length}, stack=${cdemo.stack.length}, task=${!!cdemo.active?.taskId}, blocked=${cdemo.taskBlockedBy("demo-task-deploy").length}`,
);

// 31a2. 估时可单独设置 / 清空，不影响排期
const ce = new m.TimeStackCore(() => clock);
ce.load(m.emptySnapshot());
const et = ce.addTask({ text: "估时任务", plannedDate: "2026-12-09" });
ce.setTaskEstimate(et.id, 90);
check(
  "估时可单独设置",
  ce.getTask(et.id).estimateMin === 90 && ce.getTask(et.id).plannedDate === "2026-12-09",
);
ce.setTaskEstimate(et.id, null);
check("估时可清空", ce.getTask(et.id).estimateMin === undefined);
console.log("task estimate ok");

// 31a3. 任务重命名
const crn = new m.TimeStackCore(() => clock);
crn.load(m.emptySnapshot());
const renameTk = crn.addTask({ text: "旧名字", categoryId: "dev", plannedDate: "2026-12-09" });
const renamedTk = crn.renameTask(renameTk.id, "新名字");
check(
  "任务可重命名且保留排期",
  renamedTk.ok && crn.getTask(renameTk.id).text === "新名字" && crn.getTask(renameTk.id).plannedDate === "2026-12-09",
);
check("空任务名拒绝重命名", crn.renameTask(renameTk.id, "  ").ok === false);
const dupTk = crn.addTask({ text: "已有任务", categoryId: "dev" });
check("同名待办拒绝重命名", crn.renameTask(renameTk.id, "已有任务").ok === false && dupTk.text === "已有任务");

// 31a4. 任务备注与时间段备注分开
const ctn = new m.TimeStackCore(() => clock);
ctn.load(m.emptySnapshot());
const nt = ctn.addTask({ text: "任务备注测试", note: "初始任务背景", categoryId: "dev" });
check("任务备注保存在任务上", ctn.getTask(nt.id).note === "初始任务背景");
check("任务备注记录加入时间", ctn.getTask(nt.id).noteAt === clock);
clock += 5 * MIN;
ctn.setTaskNote(nt.id, "等后端联调");
check("任务备注可修改且更新时间", ctn.getTask(nt.id).note === "等后端联调" && ctn.getTask(nt.id).noteAt === clock);
ctn.setTaskNote(nt.id, "等后端联调");
check("备注内容没变不改时间", ctn.getTask(nt.id).noteAt === clock);
ctn.tapTask(nt.id);
check("开始任务不把任务备注复制进时间段", ctn.active?.note === "");
ctn.setNote("ACTIVE", "这一段的具体工作");
check("时间段备注独立保存", ctn.active?.note === "这一段的具体工作" && ctn.getTask(nt.id).note === "等后端联调");
check("时间段备注记录加入时间", ctn.active?.noteAt === clock);
clock += 3 * MIN;
ctn.setNote("ACTIVE", "补充一句");
check("修改时间段备注更新时间", ctn.active?.noteAt === clock);
ctn.setNote("ACTIVE", "");
check("清空时间段备注移除时间", ctn.active?.noteAt === undefined);
ctn.setTaskNote(nt.id, "");
check("任务备注可清空", ctn.getTask(nt.id).note === undefined && ctn.getTask(nt.id).noteAt === undefined);
const att = { id: "att1", name: "图.png", mime: "image/png", size: 123, file: "a.png" };
ctn.setTaskAttachments(nt.id, [att]);
check("任务图片附件可保存", ctn.getTask(nt.id).attachments?.[0]?.id === "att1");
check("只有图片也记录备注时间", ctn.getTask(nt.id).noteAt === clock);
ctn.setNoteAttachments("ACTIVE", [att]);
check("时间段图片附件可保存", ctn.active?.attachments?.[0]?.id === "att1");
check("时间段只有图片也记录备注时间", ctn.active?.noteAt === clock);
ctn.setNoteAttachments("ACTIVE", []);
check("时间段图片附件可清空", ctn.active?.attachments === undefined && ctn.active?.noteAt === undefined);

// 31b. 多天任务：每天一条独立任务，估时按天分摊
const cm = new m.TimeStackCore(() => clock);
cm.load(m.emptySnapshot());
const rangeTask = cm.addTask({ text: "集中写方案", categoryId: "dev", estimateMin: 120, plannedDate: "2026-12-09", plannedMin: 540 });
const created = cm.planTaskRange(rangeTask.id, "2026-12-09", 540, 3);
const rangeDays = ["2026-12-09", "2026-12-10", "2026-12-11"];
check(
  "多天任务每天生成一条",
  created === 3 && rangeDays.every((d) => cm.plannedTasks(d).length === 1),
);
check(
  "多天任务是各自独立的 id",
  new Set(rangeDays.map((d) => cm.plannedTasks(d)[0].id)).size === 3,
);
const rangeEsts = rangeDays.map((d) => cm.plannedTasks(d)[0].estimateMin ?? 0);
check("多天估时按天分摊且总量不变", rangeEsts.reduce((s, x) => s + x, 0) === 120);
check("多天任务保留同一计划时间", rangeDays.every((d) => cm.plannedTasks(d)[0].plannedMin === 540));
console.log("multi-day plan ok");

// 31c. 方块内待办只算「未排期 + 今天 + 逾期」，未来计划不塞进方块
const ctile = new m.TimeStackCore(() => clock);
ctile.load(m.emptySnapshot());
ctile.addTask({ text: "今天归类", categoryId: "dev", plannedDate: "2026-12-02" });
const futureTile = ctile.addTask({ text: "未来归类", categoryId: "dev", plannedDate: "2026-12-05" });
ctile.addTask({ text: "未排归类", categoryId: "dev" });
check("方块待办包含今天与未排期", ctile.tileTasks("dev").length === 2);
check("未来计划不在方块待办里", ctile.tileTasks("dev").every((t) => t.id !== futureTile.id));
check(
  "未来计划单独统计",
  ctile.futureTasksForCategory("dev").length === 1 && ctile.futureTasksForCategory("dev")[0].id === futureTile.id,
);
console.log("tile task split ok");

// 31d. 甘特图辅助：已完成任务、当天实际片段、分类日负载
let gclock = new Date(2026, 11, 9, 8, 0).getTime();
const cg = new m.TimeStackCore(() => gclock);
cg.load(m.emptySnapshot());
const gTask = cg.addTask({ text: "甘特任务", categoryId: "dev", plannedDate: "2026-12-09", plannedMin: 480, estimateMin: 90 });
const gDone = cg.addTask({ text: "甘特已完成", categoryId: "dev", plannedDate: "2026-12-09", plannedMin: 600, estimateMin: 30 });
cg.tapTask(gTask.id);
gclock += 25 * MIN;
cg.tapTask(gTask.id);
cg.tapTask(gDone.id);
gclock += 10 * MIN;
cg.markTaskDone(gDone.id);
check("已完成任务不在 plannedTasks", cg.plannedTasks("2026-12-09").every((t) => t.id !== gDone.id));
check("甘特连已完成一起取", cg.plannedTasksOn("2026-12-09", { includeDone: true }).length === 2);
const gseg = cg.taskSegmentsOn(gTask.id, "2026-12-09");
check("实际片段落在当天", gseg.length === 1 && gseg[0].endMs - gseg[0].startMs === 25 * MIN);
check(
  "别的日期没有当天片段",
  cg.taskSegmentsOn(gTask.id, "2026-12-08").length === 0 && cg.taskSegmentsOn(gTask.id, "2026-12-10").length === 0,
);
const gload = cg.categoryDayLoad("dev", "2026-12-09");
check("分类日负载合计计划分钟", gload.plannedMin === 120 && gload.taskCount === 2 && gload.doneCount === 1);
check("分类日负载含实际耗时", gload.actualMs === 35 * MIN);
check("未分类日负载为空", cg.categoryDayLoad(null, "2026-12-09").taskCount === 0);
console.log("gantt helpers ok");

// 32. 任务计时：分类/未分类、打断、挂起恢复、完成
const ctask = new m.TimeStackCore(() => clock);
ctask.load(m.emptySnapshot());
const tA = ctask.addTask({ text: "写方案", categoryId: "design" });
const tB = ctask.addTask({ text: "回消息", categoryId: "interrupt" });
const rA = ctask.tapTask(tA.id);
check("任务开始计时", rA.type === "start" && ctask.active.taskId === tA.id && ctask.active.slotId === "design");
adv(5);
const rB = ctask.tapTask(tB.id);
check("任务打断任务并入栈", rB.type === "interrupt" && ctask.stack[0].taskId === tA.id);
adv(2);
const rA2 = ctask.tapTask(tA.id);
check("从栈恢复任务", rA2.type === "resume" && ctask.active.taskId === tA.id && ctask.stack[0].taskId === tB.id);
adv(3);
const rStop = ctask.tapTask(tA.id);
check("停止任务自动恢复栈顶", rStop.type === "stop_and_resume" && ctask.active.taskId === tB.id);
const tU = ctask.addTask({ text: "预约体检" });
ctask.tapTask(tU.id);
adv(2);
const uStop = ctask.tapTask(tU.id);
check(
  "未分类任务记到未分类",
  (uStop.type === "stop" || uStop.type === "stop_and_resume") &&
    uStop.finished.slotId === "uncategorized" &&
    uStop.finished.slotName === "未分类" &&
    uStop.finished.taskId === tU.id,
);
const uRep = m.buildRangeReport(ctask.segments, ctask.slots, clock - 3600000, clock + 1, 0);
check("未分类进入报表", uRep.slotTotals.some((r) => r.slotId === "uncategorized" && r.slotName === "未分类"));
const tD = ctask.addTask({ text: "做完了", categoryId: "dev" });
ctask.tapTask(tD.id);
adv(2);
check("完成任务先停止并移除栈项", ctask.markTaskDone(tD.id)?.done === true && ctask.active?.taskId !== tD.id && ctask.stack.every((e) => e.taskId !== tD.id));
console.log("task timing ok");

// 33. 旧计划迁移 / 分类删除 / 模板重映射 / 任务自愈
const legacySnap = m.emptySnapshot();
legacySnap.slots[0].items[0].plannedDate = "2026-12-02";
legacySnap.slots[0].items[0].plannedMin = 600;
const cl = new m.TimeStackCore(() => clock);
cl.load(legacySnap);
const legacyTask = cl.tasks.find((t) => t.text === legacySnap.slots[0].items[0].text);
check("旧计划迁移成任务", !!legacyTask && legacyTask.categoryId === legacySnap.slots[0].id && legacyTask.plannedMin === 600);
check("迁移后子项计划字段清空", !legacySnap.slots[0].items[0].plannedDate && legacySnap.slots[0].items[0].plannedMin === undefined);

const cd = new m.TimeStackCore(() => clock);
cd.load(m.emptySnapshot());
const delTask = cd.addTask({ text: "删分类测试", categoryId: "dev" });
cd.deleteSlot("dev");
check("删分类任务转未分类", cd.getTask(delTask.id).categoryId === null);

const cr = new m.TimeStackCore(() => clock);
cr.load(m.emptySnapshot());
const remapTask = cr.addTask({ text: "模板重映射", categoryId: "dev" });
const freshSlots = m.defaultSlots().map((s) => ({ ...s, id: "tpl_" + s.id }));
cr.replaceSlots(freshSlots);
check("应用模板按分类名重映射", cr.getTask(remapTask.id).categoryId === "tpl_dev");

const cbad = new m.TimeStackCore(() => clock);
const badSnap = m.emptySnapshot();
badSnap.tasks.push({ id: "tk_bad", text: "坏任务", categoryId: "ghost", plannedDate: "2026-12-02", plannedMin: 2000, done: false, createdAt: clock });
cbad.load(badSnap);
check("无效分类转未分类", cbad.getTask("tk_bad").categoryId === null);
check("非法计划分钟归零", cbad.getTask("tk_bad").plannedMin === null);
console.log("task migration ok");

// 25. 估时语法：~30m / ~1h / ~1h30，与计划时间共存
const slots25 = m.emptySnapshot().slots;
const e1 = m.parseCaptureInput("1 写周报 14:00 ~30m", slots25, "2026-12-07");
check("估时 ~30m 解析", e1.ok && e1.estimateMin === 30 && e1.plannedMin === 840 && e1.text === "写周报");
const e2 = m.parseCaptureInput("1 备课 ~1h30", slots25, "2026-12-07");
check("估时 ~1h30 解析", e2.ok && e2.estimateMin === 90 && e2.plannedMin == null);
const e3 = m.parseCaptureInput("1 第 3 天任务", slots25, "2026-12-07");
check("无估时不误伤", e3.ok && e3.estimateMin === undefined);

// 26. Jira 导入：按 jiraKey 去重，更新不重建
const c25 = new m.TimeStackCore(() => clock);
c25.load(m.emptySnapshot());
const j1 = c25.upsertJiraTask({ key: "TS-1", text: "修复蓝牙重连", estimateMin: 45, url: "https://x.atlassian.net/browse/TS-1" });
check("Jira 首次导入创建任务", j1.created && j1.task.jiraKey === "TS-1" && j1.task.estimateMin === 45 && j1.task.categoryId === null);
const j2 = c25.upsertJiraTask({ key: "TS-1", text: "修复蓝牙重连（改）", estimateMin: null, url: "https://x.atlassian.net/browse/TS-1" });
check("Jira 二次同步更新不重建", !j2.created && j2.task.id === j1.task.id && j2.task.text === "修复蓝牙重连（改）" && j2.task.estimateMin === 45 && c25.tasks.length === 1);

// 27. 完成时冻结实际耗时；后续片段不影响冻结值
const c27 = new m.TimeStackCore(() => clock);
c27.load(m.emptySnapshot());
const t27 = c27.addTask({ text: "冻结时长", categoryId: "dev", plannedDate: "2026-12-02", estimateMin: 30 });
c27.tapTask(t27.id);
adv(40);
c27.markTaskDone(t27.id);
check("完成时冻结实际耗时", t27.done && t27.actualMs === 40 * MIN);
c27.seedSegments(c27.segments.concat([{ id: "R27", startMs: clock, endMs: clock + 10 * MIN, slotId: "dev", slotName: "核心研发", itemName: "冻结时长", sessionId: "S27", note: "", taskId: t27.id }]));
check("冻结值不被后续片段改写", c27.taskSpentMs(t27) === 40 * MIN);

// 28. 计划 vs 实际汇总：完成数、超时、估时偏差
const c28 = new m.TimeStackCore(() => clock);
c28.load(m.emptySnapshot());
const p28a = c28.addTask({ text: "计划 A", plannedDate: "2026-12-02", estimateMin: 60 });
const p28b = c28.addTask({ text: "计划 B", plannedDate: "2026-12-02", estimateMin: 30 });
c28.addTask({ text: "计划 C", plannedDate: "2026-12-03", estimateMin: 30 });
c28.markTaskDone(p28a.id);
p28a.actualMs = 90 * MIN;
p28b.actualMs = 15 * MIN;
const s28 = c28.planSummary("2026-12-02", "2026-12-02");
check("计划汇总只算区间内", s28.planned === 2 && s28.done === 1);
check("计划汇总超时任务", s28.overtime === 1);
check(
  "计划汇总预估与实际",
  s28.estimateMin === 90 && s28.estimatedActualMs === 105 * MIN && Math.abs(s28.deviation - 1 / 6) < 1e-9,
  `deviation=${s28.deviation}`,
);

// 29. 今日容量：08:00–23:00 的剩余清醒时间
check("14:30 还剩 8h30m", m.remainingWakingMin(new Date(2026, 11, 2, 14, 30).getTime()) === 510);
check("23:30 剩余为 0", m.remainingWakingMin(new Date(2026, 11, 2, 23, 30).getTime()) === 0);
check("07:00 按 08:00 起算", m.remainingWakingMin(new Date(2026, 11, 2, 7, 0).getTime()) === 15 * 60);

// 30. 自然语言日期：明天 / 周五 / 下周一 / 12-09 / 12月9日
const TODAY = "2026-12-07"; // 周一
check("明天", m.resolveNaturalDate("明天", TODAY) === "2026-12-08");
check("后天", m.resolveNaturalDate("后天", TODAY) === "2026-12-09");
check("周五", m.resolveNaturalDate("周五", TODAY) === "2026-12-11");
check("下周一", m.resolveNaturalDate("下周一", TODAY) === "2026-12-14");
check("12-09", m.resolveNaturalDate("12-09", TODAY) === "2026-12-09");
check("12月9日", m.resolveNaturalDate("12月9日", TODAY) === "2026-12-09");
check("过去的日期滚到明年", m.resolveNaturalDate("01-05", TODAY) === "2027-01-05");
check("非日期词不误伤", m.resolveNaturalDate("第 3 章", TODAY) === null);

const d1 = m.parseCaptureInput("1 写周报 明天 14:00 ~30m #重要", slots25, TODAY);
check(
  "日期 + 时间 + 估时 + 备注共存",
  d1.ok &&
    d1.text === "写周报" &&
    d1.plannedDate === "2026-12-08" &&
    d1.plannedMin === 840 &&
    d1.estimateMin === 30 &&
    d1.note === "重要",
);
const d2 = m.parseCaptureInput("1 交材料 12-09", slots25, TODAY);
check("日期词在后也能排期", d2.ok && d2.text === "交材料" && d2.plannedDate === "2026-12-09" && d2.plannedMin == null);
const d3 = m.parseCaptureInput("1 健身 每周五 20:00", slots25, TODAY);
check(
  "每周重复 + 时间",
  d3.ok &&
    d3.text === "健身" &&
    d3.recur?.kind === "weekly" &&
    d3.recur.weekdays[0] === 5 &&
    d3.plannedDate === "2026-12-11" &&
    d3.plannedMin === 1200,
);
const d4 = m.parseCaptureInput("1 健身 每周五", slots25, TODAY);
check("只写每周重复时排到最近一次", d4.ok && d4.recur?.weekdays[0] === 5 && d4.plannedDate === "2026-12-11");

// 31. 逾期判断：跨日 / 当天超过开始时间 + 5 分钟 / 没排点不算
const at1410 = new Date(2026, 11, 7, 14, 10).getTime();
check(
  "当天过了计划时间标逾期",
  m.isTaskOverdueAt({ plannedDate: "2026-12-07", plannedMin: 840, done: false }, at1410),
);
check(
  "计划时间未到不逾期",
  !m.isTaskOverdueAt({ plannedDate: "2026-12-07", plannedMin: 900, done: false }, at1410),
);
check(
  "昨天没做算逾期",
  m.isTaskOverdueAt({ plannedDate: "2026-12-06", plannedMin: 840, done: false }, at1410),
);
check(
  "只排日期不排点当天不逾期",
  !m.isTaskOverdueAt({ plannedDate: "2026-12-07", plannedMin: null, done: false }, at1410),
);
const c31 = new m.TimeStackCore(() => at1410);
c31.load(m.emptySnapshot());
c31.addTask({ text: "昨天没做", plannedDate: "2026-12-06", plannedMin: 600 });
const donePast = c31.addTask({ text: "昨天做完", plannedDate: "2026-12-06", plannedMin: 700 });
c31.markTaskDone(donePast.id);
c31.addTask({ text: "今天要做", plannedDate: "2026-12-07", plannedMin: 900 });
c31.addTask({ text: "明天要做", plannedDate: "2026-12-08", plannedMin: 600 });
const carried = c31.carriedTasks();
check("逾期未做只带未完成的过去任务", carried.length === 1 && carried[0].text === "昨天没做");

// 32. 每周重复：完成时克隆下一条，保留时间/估时/分类
const c32 = new m.TimeStackCore(() => new Date(2026, 11, 7, 9, 0).getTime());
c32.load(m.emptySnapshot());
const rec = c32.addTask({
  text: "周报",
  categoryId: "dev",
  plannedDate: "2026-12-11",
  plannedMin: 600,
  estimateMin: 60,
  recur: { kind: "weekly", weekdays: [5] },
});
c32.markTaskDone(rec.id);
const recNext = c32.tasks.find((t) => !t.done && t.text === "周报");
check(
  "完成后生成下一条",
  !!recNext &&
    recNext.id !== rec.id &&
    recNext.plannedDate === "2026-12-18" &&
    recNext.plannedMin === 600 &&
    recNext.estimateMin === 60 &&
    recNext.categoryId === "dev" &&
    recNext.recur?.weekdays[0] === 5,
);
check("原任务保持完成", rec.done && rec.plannedDate === "2026-12-11");
const recPast = c32.addTask({
  text: "过期周报",
  plannedDate: "2026-12-04",
  plannedMin: 600,
  recur: { kind: "weekly", weekdays: [5] },
});
c32.markTaskDone(recPast.id);
check("过期任务的下一条排到最近一次", c32.tasks.some((t) => !t.done && t.text === "过期周报" && t.plannedDate === "2026-12-11"));

// 33. 提醒开关与每周文案
const c33 = new m.TimeStackCore(() => new Date(2026, 11, 7, 9, 0).getTime());
c33.load(m.emptySnapshot());
const rem = c33.addTask({ text: "打电话", plannedDate: "2026-12-07", plannedMin: 600 });
check("排了时间默认提醒", c33.taskReminderOn(rem));
c33.setTaskReminder(rem.id, false);
check("手动关闭提醒", !c33.taskReminderOn(rem));
c33.setTaskReminder(rem.id, true);
check("重新开启提醒", c33.taskReminderOn(rem));
check("每周文案", m.fmtRecur({ weekdays: [1, 3, 5] }) === "每周一、三、五");
check("本周一", m.startOfWeekKey("2026-12-09") === "2026-12-07");
check("下一次周五", m.nextOccurrenceKey([5], "2026-12-07") === "2026-12-11");

// 34. 截止日期：捕获、今日计划、逾期、排序、多天、重复平移
const capDue = m.parseCaptureInput("写周报 明天 14:00 !周五 ~1h", m.emptySnapshot().slots, "2026-12-07");
check(
  "捕获截止日期并与时间/估时共存",
  capDue.ok &&
    capDue.text === "写周报" &&
    capDue.plannedDate === "2026-12-08" &&
    capDue.plannedMin === 840 &&
    capDue.dueDate === "2026-12-11" &&
    capDue.estimateMin === 60,
);
const capDueBad = m.parseCaptureInput("写周报 !随便", m.emptySnapshot().slots, "2026-12-07");
check("解析不到的 ! 当普通文本", capDueBad.ok && capDueBad.text === "写周报 !随便" && capDueBad.dueDate === undefined);

const dueBadSnap = m.emptySnapshot();
dueBadSnap.tasks = [
  { id: "tk_baddue", text: "坏截止", categoryId: null, dueDate: "2026-13-40", done: false, createdAt: at1410 },
];
const cBad = new m.TimeStackCore(() => at1410);
cBad.load(dueBadSnap);
check("非法截止日期在载入时丢弃", cBad.getTask("tk_baddue").dueDate === undefined);

const cDue = new m.TimeStackCore(() => at1410);
cDue.load(m.emptySnapshot());
const dueOnly = cDue.addTask({ text: "只设截止", dueDate: "2026-12-07" });
const futureDue = cDue.addTask({ text: "未来截止", dueDate: "2026-12-09" });
const pastDue = cDue.addTask({ text: "计划日已过但截止未到", plannedDate: "2026-12-01", dueDate: "2026-12-08" });
const overdueDue = cDue.addTask({ text: "截止已过", dueDate: "2026-12-06" });
check(
  "只设截止的任务当天进今日计划",
  !!dueOnly && dueOnly.plannedDate === undefined && cDue.todayTasks("2026-12-07").some((t) => t.id === dueOnly.id),
);
check("未来截止不进今天", !cDue.todayTasks("2026-12-07").some((t) => t.id === futureDue.id));
check("截止当天不算逾期", !cDue.isTaskOverdue(dueOnly));
check("有截止时计划日已过但截止未到不算逾期", !cDue.isTaskOverdue(pastDue));
check("截止已过算逾期", cDue.isTaskOverdue(overdueDue));
check("逾期列表包含截止已过", cDue.carriedTasks().some((t) => t.id === overdueDue.id));
check("有截止时不走旧计划日逾期", !cDue.carriedTasks().some((t) => t.id === pastDue.id));

const cSort = new m.TimeStackCore(() => at1410);
cSort.load(m.emptySnapshot());
cSort.addTask({ text: "晚截止", categoryId: "dev", dueDate: "2026-12-12" });
cSort.addTask({ text: "早截止", categoryId: "dev", dueDate: "2026-12-10" });
cSort.addTask({ text: "有开始时间", categoryId: "dev", plannedDate: "2026-12-07", plannedMin: 600 });
check(
  "排序：开始时间 → 截止日期 → 创建时间",
  cSort.tasksForCategory("dev").map((t) => t.text).join("|") === "有开始时间|早截止|晚截止",
);
check("可单独清空截止日期", cSort.setTaskDue(cSort.tasks[0].id, null) && cSort.tasks[0].dueDate === undefined);

const cRangeDue = new m.TimeStackCore(() => at1410);
cRangeDue.load(m.emptySnapshot());
const rangeDueTask = cRangeDue.addTask({
  text: "多天带截止",
  plannedDate: "2026-12-09",
  plannedMin: 540,
  dueDate: "2026-12-12",
});
cRangeDue.planTaskRange(rangeDueTask.id, "2026-12-09", 540, 3);
const rangeDueDays = ["2026-12-09", "2026-12-10", "2026-12-11"];
check(
  "多天排期只有最后一天带截止",
  rangeDueDays.map((d) => cRangeDue.plannedTasks(d)[0].dueDate ?? "").join("|") === "||2026-12-12",
);

const cRecDue = new m.TimeStackCore(() => new Date(2026, 11, 7, 9, 0).getTime());
cRecDue.load(m.emptySnapshot());
const recurDue = cRecDue.addTask({
  text: "带截止的周报",
  plannedDate: "2026-12-11",
  plannedMin: 600,
  dueDate: "2026-12-14",
  recur: { kind: "weekly", weekdays: [5] },
});
cRecDue.markTaskDone(recurDue.id);
const recurDueNext = cRecDue.tasks.find((t) => !t.done && t.text === "带截止的周报");
check(
  "重复任务的下一条截止按天数差平移",
  !!recurDueNext && recurDueNext.plannedDate === "2026-12-18" && recurDueNext.dueDate === "2026-12-21",
);

// 35. 程序分类覆盖表
const classify = m.buildAppClassifier([
  { app: "AutoClaw2", cat: "dev" },
  { app: "C:\\Program Files\\Foo\\bar.exe", cat: "chat" },
  { app: "x-unknown.exe", cat: "not-a-category" },
]);
check("自定义规则忽略大小写并自动补 .exe", classify("autoclaw2.EXE").id === "dev");
check("完整路径只取文件名", classify("C:\\Program Files\\Foo\\BAR.EXE").id === "chat");
check("非法分类回落内置规则", classify("x-unknown.exe").id === "other");
check("AI 助手内置分类收录 AutoClaw 与豆包", m.appCategory("AutoClaw2.exe").id === "ai" && m.appCategory("doubao.exe").id === "ai");
check("内置分类清单包含 AI 助手", m.APP_CATEGORIES.some((c) => c.id === "ai"));
const customTotals = m.categoryTotals(
  [
    { app: "AutoClaw2.exe", ms: 60000 },
    { app: "chrome.exe", ms: 30000 },
  ],
  m.buildAppClassifier([{ app: "AutoClaw2.exe", cat: "dev" }]),
);
check("分类统计接受自定义分类器", customTotals[0].cat.id === "dev" && customTotals[1].cat.id === "web");

// 36. 正在计时的记录：收回时间 / 重叠预览 / 结束时间钳制
let actNow = new Date(2026, 11, 2, 9, 0).getTime();
const cAct = new m.TimeStackCore(() => actNow);
cAct.load(m.emptySnapshot());
cAct.tap("dev");
const actStart = actNow;
actNow += 30 * MIN;
cAct.splitActiveAt(actStart + 10 * MIN, actStart + 20 * MIN);
check("丢弃离座后主动段从归来时刻继续", cAct.active.startMs === actStart + 20 * MIN && cAct.segments.length === 1);
const actOverlap = cAct.describeOverlap("ACTIVE", actStart, actNow);
check("收回时间预览会删除被覆盖的旧片段", actOverlap.removed === 1 && actOverlap.trimmed === 0);
check("updateActiveStart 收回时间", cAct.updateActiveStart(actStart) && cAct.active.startMs === actStart);
check("收回后旧片段被删除且累计不重复", cAct.segments.length === 0 && cAct.active.accumulatedMs === 0);
check(
  "正在计时那段的开始时间不能晚于现在 1 分钟",
  (() => {
    const before = cAct.active.startMs;
    const ok = cAct.updateActiveStart(actNow);
    return ok && cAct.active.startMs === actNow - MIN && cAct.active.startMs > before;
  })(),
);
check(
  "正在计时那段可改为未分类",
  cAct.updateActive({ slotId: "uncategorized" }) &&
    cAct.active.slotId === "uncategorized" &&
    cAct.active.slotName === "未分类",
);
check("正在计时那段可改事项名", cAct.updateActive({ itemName: "改过名的任务" }) && cAct.active.itemName === "改过名的任务");

let futNow = new Date(2026, 11, 2, 9, 0).getTime();
const cFut = new m.TimeStackCore(() => futNow);
cFut.load(m.emptySnapshot());
cFut.tap("dev");
futNow += 20 * MIN;
cFut.tap("dev");
const futSeg = cFut.segments[0];
futNow += 10 * MIN;
const futUpdated = cFut.updateSegment(futSeg.id, { endMs: futNow + 60 * MIN });
check("updateSegment 结束时间钳到现在", !!futUpdated && futUpdated.endMs === futNow);

// 37. 提醒（原闹钟）：解析、到点、去重、常驻待处理、延后、一次性关闭
const aToday = "2026-12-07";
const ap1 = m.parseAlarmInput("*14:30 起来走走", aToday);
check(
  "提醒语法：今天 14:30",
  !!ap1 && ap1.minute === 870 && ap1.title === "起来走走" && ap1.repeat.kind === "once" && ap1.repeat.date === aToday,
);
const ap2 = m.parseAlarmInput("*每天 09:00 喝水", aToday);
check("提醒语法：每天", !!ap2 && ap2.repeat.kind === "daily" && ap2.minute === 540);
const ap3 = m.parseAlarmInput("*工作日 18:30 下班打卡", aToday);
check(
  "提醒语法：工作日",
  !!ap3 && ap3.repeat.kind === "weekdays" && ap3.repeat.weekdays.join(",") === "1,2,3,4,5",
);
const ap4 = m.parseAlarmInput("*每周一三五 10:00 站会", aToday);
check(
  "提醒语法：自定义周几",
  !!ap4 && ap4.repeat.kind === "weekdays" && ap4.repeat.weekdays.join(",") === "1,3,5",
);
const ap5 = m.parseAlarmInput("*明天 21:00 倒垃圾", aToday);
check("提醒语法：指定日期", !!ap5 && ap5.repeat.kind === "once" && ap5.repeat.date === "2026-12-08");
const ap6 = m.parseAlarmInput("*每3天 08:00 浇花", aToday);
check(
  "提醒语法：每 N 天",
  !!ap6 &&
    ap6.minute === 480 &&
    ap6.title === "浇花" &&
    ap6.repeat.kind === "interval" &&
    ap6.repeat.days === 3 &&
    ap6.repeat.anchor === aToday,
);
check("非 * 前缀不当作提醒", m.parseAlarmInput("14:30 起来走走", aToday) === null);
check("提醒语法坏时间返回 null", m.parseAlarmInput("*25:00 起来走走", aToday) === null);
check(
  "提醒周期文案",
  m.describeAlarmRepeat({ kind: "weekdays", weekdays: [1, 2, 3, 4, 5] }) === "工作日" &&
    m.describeAlarmRepeat({ kind: "daily" }) === "每天" &&
    m.describeAlarmRepeat({ kind: "interval", days: 3, anchor: aToday }) === "每 3 天",
);
check(
  "每 N 天从起算日按间隔出现",
  m.alarmRepeatOccursOn({ kind: "interval", days: 3, anchor: aToday }, aToday) &&
    !m.alarmRepeatOccursOn({ kind: "interval", days: 3, anchor: aToday }, "2026-12-08") &&
    m.alarmRepeatOccursOn({ kind: "interval", days: 3, anchor: aToday }, "2026-12-10") &&
    !m.alarmRepeatOccursOn({ kind: "interval", days: 3, anchor: aToday }, "2026-12-06"),
);
check(
  "提醒当天生效判断",
  m.alarmActiveOn({ id: "a1", title: "喝水", minute: 540, repeat: { kind: "daily" }, enabled: true, createdAt: 0 }, aToday),
);

const ca = new m.TimeStackCore(() => new Date(2026, 11, 7, 9, 0).getTime());
ca.load(m.emptySnapshot());
const aDaily = ca.addAlarm({ title: "喝水", minute: 9 * 60, repeat: { kind: "daily" } });
const aOnce = ca.addAlarm({ title: "交材料", minute: 9 * 60, repeat: { kind: "once", date: aToday } });
check(
  "提醒创建默认启用且随快照保存",
  !!aDaily && !!aOnce && aDaily.enabled && ca.toSnapshot().alarms.length === 2,
);
check("未到点不响", ca.checkAlarms(new Date(2026, 11, 7, 8, 59, 59).getTime()).length === 0);
const fireAt = new Date(2026, 11, 7, 9, 0, 5).getTime();
const fired = ca.checkAlarms(fireAt);
check("到点触发进入待处理", fired.length === 2 && aDaily.pendingAt === fireAt && aOnce.pendingAt === fireAt);
check("一次性提醒响后自动关闭但待处理保留", aOnce.enabled === false && aOnce.pendingAt === fireAt);
check("同一分钟不重复触发", ca.checkAlarms(fireAt + 1000).length === 0);

const ci = new m.TimeStackCore(() => new Date(2026, 11, 7, 9, 0).getTime());
ci.load(m.emptySnapshot());
const aInterval = ci.addAlarm({ title: "浇花", minute: 9 * 60, repeat: { kind: "interval", days: 3, anchor: aToday } });
const intFireAt = new Date(2026, 11, 7, 9, 0, 5).getTime();
check(
  "每 N 天提醒到点触发",
  !!aInterval && ci.checkAlarms(intFireAt).length === 1 && aInterval.pendingAt === intFireAt,
);
ci.acknowledgeAlarm(aInterval.id);
check(
  "间隔日不响",
  ci.checkAlarms(new Date(2026, 11, 8, 9, 0, 5).getTime()).length === 0 &&
    ci.checkAlarms(new Date(2026, 11, 9, 9, 0, 5).getTime()).length === 0,
);
check("到第 3 天再次响", ci.checkAlarms(new Date(2026, 11, 10, 9, 0, 5).getTime()).length === 1);
const changedRepeat = ci.updateAlarm(aInterval.id, { repeat: { kind: "weekdays", weekdays: [1, 3, 5] } });
check(
  "提醒频次可改",
  !!changedRepeat &&
    changedRepeat.repeat.kind === "weekdays" &&
    changedRepeat.repeat.weekdays.join(",") === "1,3,5" &&
    changedRepeat.pendingAt === undefined,
);
check(
  "无效提醒频次被拒绝",
  ci.updateAlarm(aInterval.id, { repeat: { kind: "weekdays", weekdays: [] } }) === null &&
    ci.updateAlarm(aInterval.id, { repeat: { kind: "interval", days: 0, anchor: aToday } }) === null,
);
check("快照保留每 N 天设置", (() => {
  const cSnap = new m.TimeStackCore(() => intFireAt);
  cSnap.load({ ...ci.toSnapshot(), alarms: [{ ...aInterval, repeat: { kind: "interval", days: 4, anchor: aToday } }] });
  return cSnap.alarms.length === 1 && cSnap.alarms[0].repeat.kind === "interval" && cSnap.alarms[0].repeat.days === 4;
})());

const reloaded = new m.TimeStackCore(() => fireAt);
reloaded.load(ca.toSnapshot());
check("待处理提醒随快照恢复（重启不丢）", reloaded.alarms.every((a) => a.pendingAt === fireAt));
reloaded.acknowledgeAlarm(aDaily.id);
check("知道了撤掉待处理", reloaded.alarms.find((a) => a.id === aDaily.id).pendingAt === undefined);
const snoozeAt = fireAt + 60_000;
reloaded.snoozeAlarm(aOnce.id, 5, snoozeAt);
const snoozed = reloaded.alarms.find((a) => a.id === aOnce.id);
check(
  "延后先撤卡并记录到点时间",
  snoozed.pendingAt === undefined && snoozed.snoozeUntil === snoozeAt + 5 * 60000,
);
check("延后未到点不响", reloaded.checkAlarms(snoozeAt + 60_000).length === 0);
const refired = reloaded.checkAlarms(snoozeAt + 5 * 60000);
check(
  "延后到点重新进入待处理",
  refired.length === 1 && refired[0].id === aOnce.id && refired[0].pendingAt === snoozeAt + 5 * 60000,
);
check("一次性提醒延后后仍可再次提醒", reloaded.alarms.find((a) => a.id === aOnce.id).enabled === false);
const reschedNow = new Date(2026, 11, 7, 9, 10).getTime();
const reFuture = reloaded.rescheduleAlarm(aOnce.id, 16 * 60, reschedNow);
check(
  "到期后可改到未来时间并自动重新启用",
  !!reFuture &&
    reFuture.enabled &&
    reFuture.minute === 960 &&
    reFuture.pendingAt === undefined &&
    reFuture.repeat.kind === "once" &&
    reFuture.repeat.date === "2026-12-07",
);
const rePast = reloaded.rescheduleAlarm(aOnce.id, 9 * 60, reschedNow);
check(
  "改到已过去的时间自动排到明天",
  !!rePast && rePast.enabled && rePast.repeat.kind === "once" && rePast.repeat.date === "2026-12-08",
);
const rearmed = reloaded.updateAlarm(aOnce.id, { minute: 8 * 60 });
check(
  "普通改时间也会自动重新启用",
  !!rearmed && rearmed.enabled && rearmed.pendingAt === undefined && rearmed.repeat.kind === "once" && rearmed.repeat.date === "2026-12-08",
);
const dailyBefore = reloaded.alarms.find((a) => a.id === aDaily.id);
dailyBefore.pendingAt = 123;
dailyBefore.enabled = false;
const titleEdited = reloaded.updateAlarm(aDaily.id, { title: "改过的提醒事项" });
check(
  "只改提醒事项保留待处理与启用状态",
  !!titleEdited && titleEdited.title === "改过的提醒事项" && titleEdited.pendingAt === 123 && !titleEdited.enabled,
);
const sameRepeatEdited = reloaded.updateAlarm(aDaily.id, { repeat: { kind: "daily" } });
check("频次没变也保留待处理状态", !!sameRepeatEdited && sameRepeatEdited.pendingAt === 123 && !sameRepeatEdited.enabled);
const sameMinute = reloaded.updateAlarm(aDaily.id, { title: "再改一次", minute: titleEdited.minute });
check("时间没变仍保留待处理", !!sameMinute && sameMinute.pendingAt === 123 && !sameMinute.enabled);
const retimed = reloaded.updateAlarm(aDaily.id, { minute: 10 * 60 });
check("改时间会清掉待处理并重新启用", !!retimed && retimed.pendingAt === undefined && retimed.enabled);
const offAlarm = reloaded.alarms.find((a) => a.id === aOnce.id);
offAlarm.pendingAt = 1;
offAlarm.snoozeUntil = 2;
reloaded.updateAlarm(offAlarm.id, { enabled: false });
check("关闭提醒会清掉待处理与延后", offAlarm.pendingAt === undefined && offAlarm.snoozeUntil === undefined);

// 26. 标签、检查清单、依赖
{
let clock26 = new Date(2026, 11, 9, 9, 0).getTime();
const c26 = new m.TimeStackCore(() => clock26);
c26.load(m.emptySnapshot());
const tA = c26.addTask({ text: "A 方案定稿" });
const tB = c26.addTask({ text: "B 按方案实现" });
check("标签可整体设置并汇总", c26.setTaskTags(tA.id, ["#项目甲", " 后端 ", "项目甲"]) && tA.tags.join(",") === "项目甲,后端" && c26.allTags().some((t) => t.name === "项目甲"));
check("标签可单独增删", c26.addTaskTag(tB.id, "项目甲") && c26.removeTaskTag(tB.id, "项目甲") && !tB.tags);
const ck1 = c26.addChecklistItem(tA.id, "写接口");
const ck2 = c26.addChecklistItem(tA.id, "补测试");
check("检查清单可添加并统计", !!ck1 && !!ck2 && c26.checklistProgress(tA).total === 2);
c26.toggleChecklistItem(tA.id, ck1.id, true);
check("检查清单勾选记录完成数与时间", c26.checklistProgress(tA).done === 1 && !!ck1.doneAt);
check("检查清单可改文字与删除", c26.setChecklistItemText(tA.id, ck2.id, "补单测") && c26.removeChecklistItem(tA.id, ck2.id) && tA.checklist.length === 1);
check("依赖设置成功", c26.setTaskDependencies(tB.id, [tA.id]).ok && c26.isTaskBlocked(tB.id));
const blockedTap = c26.tapTask(tB.id);
check("被依赖阻塞时不能开始计时", blockedTap.type === "blocked" && blockedTap.by[0].id === tA.id && c26.active === null);
check("自依赖被拒绝", c26.addTaskDependency(tA.id, tA.id).ok === false);
check("循环依赖被拒绝", c26.addTaskDependency(tA.id, tB.id).ok === false);
c26.markTaskDone(tA.id);
check("依赖完成后解除阻塞", !c26.isTaskBlocked(tB.id) && c26.tapTask(tB.id).type === "start");
const c26b = new m.TimeStackCore(() => clock26);
c26.load(m.emptySnapshot());
const tDel1 = c26.addTask({ text: "会被删的依赖" });
const tDel2 = c26.addTask({ text: "依赖它的任务" });
c26.setTaskDependencies(tDel2.id, [tDel1.id]);
c26.deleteTask(tDel1.id);
check("删除任务会清理其他任务的依赖", !tDel2.dependsOn);

// 27. 专注模式
c26.load(m.emptySnapshot());
const ft1 = c26.addTask({ text: "写周报" });
const ft2 = c26.addTask({ text: "看邮件" });
const f1 = c26.startFocus({ minutes: 25, taskId: ft1.id });
check("专注开始并绑定任务", !!f1 && f1.label === "写周报" && c26.focusRemainingMs(clock26) === 25 * MIN);
c26.tapTask(ft1.id);
clock26 += 5 * MIN;
c26.tapTask(ft2.id);
check("专注期间切到别的事记一次打断", c26.focus.interruptCount === 1);
clock26 += 19 * MIN;
check("到点前 tick 不结束", c26.tickFocus(clock26) === false);
clock26 += 2 * MIN;
check("到点 tick 自动结束并归档", c26.tickFocus(clock26) === true && c26.focus === null && c26.focusSessions.length === 1 && c26.focusSessions[0].completed);
const fsum = c26.focusSummaryOn("2026-12-09");
check("专注汇总含时长与打断", fsum.count === 1 && fsum.totalMs === 26 * MIN && fsum.interruptCount === 1);
const f2 = c26.startFocus({ minutes: 30, label: "写方案" });
clock26 += 10 * MIN;
const ended = c26.endFocus(false, clock26);
check("提前结束记为未完成", !!f2 && !!ended && ended.completed === false && c26.focusSummaryOn("2026-12-09").count === 2);

// 28. 提醒错过补偿
let clock28 = new Date(2026, 11, 10, 9, 0).getTime();
const c28 = new m.TimeStackCore(() => clock28);
c28.load(m.emptySnapshot());
const missed = c28.addAlarm({ title: "喝水", minute: 9 * 60, repeat: { kind: "daily" } });
check("错过 30 分钟后仍补响一次", c28.checkAlarms(clock28 + 30 * MIN).length === 1 && missed.pendingAt === clock28 + 30 * MIN);
c28.acknowledgeAlarm(missed.id);
check("同一次到点不会重复补响", c28.checkAlarms(clock28 + 31 * MIN).length === 0);
const c28b = new m.TimeStackCore(() => clock28);
c28b.load(m.emptySnapshot());
const oldAlarm = c28b.addAlarm({ title: "太久了", minute: 9 * 60, repeat: { kind: "daily" } });
check("超出补偿窗口不再响", c28b.checkAlarms(clock28 + 3 * 60 * MIN).length === 0 && oldAlarm.pendingAt === undefined);
const c28c = new m.TimeStackCore(() => new Date(2026, 11, 10, 23, 40).getTime());
c28c.load(m.emptySnapshot());
c28c.addAlarm({ title: "睡前提醒", minute: 23 * 60 + 50, repeat: { kind: "once", date: "2026-12-10" } });
check("跨午夜也能补响错过的提醒", c28c.checkAlarms(new Date(2026, 11, 11, 0, 20).getTime()).length === 1);

// 29. 自动排程与日历导出
let clock29 = new Date(2026, 11, 11, 8, 0).getTime();
const c29 = new m.TimeStackCore(() => clock29);
c29.load(m.emptySnapshot());
const s1 = c29.addTask({ text: "写方案", plannedDate: "2026-12-11", estimateMin: 30 });
const s2 = c29.addTask({ text: "评审", plannedDate: "2026-12-11", estimateMin: 30 });
const s3 = c29.addTask({ text: "固定会议", plannedDate: "2026-12-11", plannedMin: 9 * 60 + 30, estimateMin: 30 });
const scheduled = c29.autoScheduleDay("2026-12-11", { startMin: 9 * 60, endMin: 12 * 60, gapMin: 5 });
check("自动排程跳过固定占用", scheduled === 2 && s1.plannedMin === 10 * 60 + 5 && s2.plannedMin === 10 * 60 + 40 && s3.plannedMin === 570);
const icsTask = { ...s1, id: "ics-task", plannedMin: 9 * 60, estimateMin: 30, recur: undefined };
const ics = m.tasksToIcs([icsTask], clock29);
check("ICS 导出含事件与固定时间", ics.includes("BEGIN:VCALENDAR") && ics.includes("BEGIN:VEVENT") && ics.includes("DTSTART:20261211T090000") && ics.includes("RRULE") === false);
check("ICS 截止日期导出为全天事件", m.tasksToIcs([{ ...s1, dueDate: "2026-12-12" }], clock29).includes("DTSTART;VALUE=DATE:20261212"));
}

// 30. 离座归来「记到别的事」：原任务切开、离开段单独成一条、整步一次撤销
{
  let clock30 = new Date(2026, 11, 12, 9, 0).getTime();
  const c30 = new m.TimeStackCore(() => clock30);
  c30.load(m.emptySnapshot());
  c30.tap("dev"); // 开始主线开发
  const t0 = clock30;
  clock30 += 30 * MIN; // 离开前做了 30 分钟
  const awayBegan = clock30;
  clock30 += 12 * MIN; // 离开 12 分钟
  const back = clock30;
  const seg = c30.recordAway({ startMs: awayBegan, endMs: back, slotId: "interrupt", itemName: " 帮同事看问题 " });
  const main = c30.segments.filter((s) => s.itemName === "主线开发");
  check(
    "离开段记成一条独立记录",
    !!seg && seg.itemName === "帮同事看问题" && seg.slotId === "interrupt" && seg.startMs === awayBegan && seg.endMs === back,
  );
  check(
    "原任务在离开处切开、归来后继续",
    c30.active.itemName === "主线开发" && c30.active.startMs === back && main.length === 1 && main[0].startMs === t0 && main[0].endMs === awayBegan,
  );
  check("空名字不记", c30.recordAway({ startMs: back - MIN, endMs: back, slotId: "dev", itemName: "   " }) === null);
  const label = c30.undo();
  check(
    "一次撤销全部退回",
    label === "记录离开时间" && c30.segments.length === 0 && c30.active.itemName === "主线开发" && c30.active.startMs === t0,
  );
  c30.tap("dev"); // 停掉
  clock30 += 5 * MIN;
  const s2 = c30.recordAway({ startMs: clock30 - 2 * MIN, endMs: clock30, slotId: "meeting", itemName: "临时会议" });
  check(
    "无任务时只补一条记录",
    !!s2 && c30.active === null && c30.segments.filter((s) => s.itemName === "临时会议").length === 1,
  );
}

// 31. 增量落盘：只标记真正变化的片段
{
  let clock31 = new Date(2026, 11, 12, 9, 0).getTime();
  const c31 = new m.TimeStackCore(() => clock31);
  c31.load(m.emptySnapshot());
  check("载入后没有待发片段", c31.getDirtySegments() !== null && c31.getDirtySegments().length === 0);
  c31.seedSegments([
    {
    id: "A",
    startMs: clock31 - 60 * MIN,
    endMs: clock31 - 30 * MIN,
    slotId: "dev",
    slotName: "核心研发",
    itemName: "已有片段",
    sessionId: "S31",
    note: "",
    },
  ]);
  c31.clearDirtySegments();
  check("清脏后没有待发片段", c31.getDirtySegments().length === 0);
  const inserted = c31.insertSegment({
    startMs: clock31 - 45 * MIN,
    endMs: clock31 - 15 * MIN,
    slotId: "dev",
    itemName: "补录",
  });
  const dirtyIds = (c31.getDirtySegments() ?? []).map((s) => s.id);
  check("补录标记自身与被裁片段", !!inserted && dirtyIds.includes(inserted.id) && dirtyIds.includes("A"));
  c31.deleteSegment(inserted.id);
  const afterDelete = c31.getDirtySegments();
  check("删除片段不重发整表（靠 deleted 清单）", afterDelete !== null && !afterDelete.some((s) => s.id === inserted.id));
  check("撤销后要求全量重发", c31.undo() !== null && c31.getDirtySegments() === null);
  c31.clearDirtySegments();
  c31.setNote("A", "增量备注");
  const noteDirty = c31.getDirtySegments() ?? [];
  check("改备注只标记该片段", noteDirty.length === 1 && noteDirty[0].id === "A");
  c31.tap("study");
  c31.clearDirtySegments();
  c31.setNote("ACTIVE", "当前段备注");
  const activeDirty = c31.getDirtySegments();
  check("改当前计时备注触发及时存盘", activeDirty !== null && activeDirty.length === 0 && c31.active.note === "当前段备注");
}

// 32. 补时从上一段划时间：被划走的片段也要标脏
{
  const clock32 = new Date(2026, 11, 12, 10, 0).getTime();
  const c32 = new m.TimeStackCore(() => clock32);
  c32.load(m.emptySnapshot());
  c32.seedSegments([
    {
    id: "P",
    startMs: clock32 - 5 * MIN,
    endMs: clock32,
    slotId: "dev",
    slotName: "核心研发",
    itemName: "上一段",
    sessionId: "S32",
    note: "",
    },
  ]);
  c32.tap("dev");
  c32.clearDirtySegments();
  const bf = c32.applyBackfill(3, false);
  const bfDirty = c32.getDirtySegments() ?? [];
  check("补时划走上一条的时间会标脏", !!bf && bf.borrowMin === 3 && bfDirty.some((s) => s.id === "P"));
}

// 33. 外部模板文件解析（模板目录 %APPDATA%\timestack\templates\*.json 或导入文件）
const tplOk = m.parseTemplateFile(
  "随便起的文件名.json",
  JSON.stringify({
    name: "备考周",
    slots: [
      { name: "课程学习", items: ["看课", "跟练"], color: "钢青", major: true },
      { name: "作业练习", items: "做题\n实验报告", size: "wide" },
      "运动健康",
    ],
  }),
);
check(
  "模板文件解析：name 必填、方块与子项归一化",
  !!tplOk.template &&
    tplOk.template.name === "备考周" &&
    tplOk.template.file === "随便起的文件名.json" &&
    tplOk.template.slots.length === 3 &&
    tplOk.template.slots[0].items.length === 2 &&
    tplOk.template.slots[0].isMajor === true &&
    tplOk.template.slots[0].size === "large" &&
    tplOk.template.slots[0].accent === "#3e84ab" &&
    tplOk.template.slots[1].size === "wide" &&
    tplOk.template.slots[1].items.map((i) => i.text).join(",") === "做题,实验报告" &&
    tplOk.template.slots[2].items[0].text === "运动健康",
);
check(
  "模板文件解析：缺 name / 非法 JSON / 缺 slots / 坏颜色给出错误",
  !!m.parseTemplateFile("备考周.json", JSON.stringify({ slots: [{ name: "a" }] })).error &&
    !!m.parseTemplateFile("x.json", "{bad").error &&
    !!m.parseTemplateFile("x.json", JSON.stringify({ name: "x" })).error &&
    !!m.parseTemplateFile("x.json", JSON.stringify({ name: "x", slots: [{ name: "a", color: "no-such" }] })).error,
);
const tplHex = m.parseTemplateFile("x.json", JSON.stringify({ name: "测试", slots: [{ name: "a", color: "#112233" }] }));
check(
  "模板文件解析：支持 #rrggbb 颜色且 name 优先",
  !!tplHex.template && tplHex.template.name === "测试" && tplHex.template.slots[0].accent === "#112233",
);
// 默认模板（工作日 / 休息日 / 学习模式）序列化成文件后要能原样解析回来
const builtinFiles = m.builtinTemplateFiles();
const roundTrip = builtinFiles.map((f) => m.parseTemplateFile(f.file, f.content));
check(
  "默认模板文件可 round-trip 解析",
  builtinFiles.length === 3 &&
    roundTrip.every((r, i) => !!r.template && r.template.name === m.BUILTIN_TEMPLATES[i].name) &&
    roundTrip[0].template.slots.length === m.defaultSlots().length &&
    m.isBuiltinTemplateFile("工作日.json") &&
    !m.isBuiltinTemplateFile("备考周.json"),
);
check(
  "默认工作台方块 id 固定（旧数据靠 id 认方块）",
  m.defaultSlots().map((s) => s.id).join(",") === "dev,design,interrupt,meeting,lab,study,chore,rest",
);

// 34. 记录改到另一个任务上 / 改名后解除任务关联
const cT = new m.TimeStackCore(() => clock);
cT.load(m.emptySnapshot());
const ta = cT.addTask({ text: "任务甲", categoryId: "dev" });
const tb = cT.addTask({ text: "任务乙", categoryId: "study" });
cT.tapTask(ta.id);
adv(10);
cT.tapTask(ta.id);
cT.tapTask(tb.id);
adv(5);
cT.tapTask(tb.id);
const segA = cT.segments.find((s) => s.taskId === ta.id);
const tbBefore = cT.taskActualMs(tb.id);
const moved = segA ? cT.updateSegment(segA.id, { slotId: "study", itemName: "任务乙", taskId: tb.id }) : null;
check(
  "记录改到另一个任务上：任务归属与耗时跟着转",
  !!moved &&
    moved.taskId === tb.id &&
    moved.slotName === "学习充电" &&
    moved.itemName === "任务乙" &&
    cT.taskActualMs(ta.id) === 0 &&
    cT.taskActualMs(tb.id) === tbBefore + 10 * MIN,
);
const detached = segA ? cT.updateSegment(segA.id, { itemName: "手动改名", taskId: null }) : null;
check(
  "改名解除任务关联：原任务不再计这段",
  !!detached && !detached.taskId && detached.itemName === "手动改名" && cT.taskActualMs(tb.id) === tbBefore,
);
const tc = cT.addTask({ text: "任务丙", categoryId: "dev" });
cT.tapTask(tb.id);
adv(2);
check(
  "updateActive 可改关联任务",
  cT.updateActive({ slotId: "dev", itemName: "任务丙", taskId: tc.id }) && cT.active?.taskId === tc.id,
);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);

// 计划页性能基线：node scripts/perf-plan.mjs
// 造 10w 条片段 + 3000 条任务，对比「每张卡扫全部片段」的旧算法与现在的索引查询。
// P0 的验收口径：周视图构建从秒级降到 10ms 级。
import { build } from "vite";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const dir = mkdtempSync(join(tmpdir(), "timestack-perf-"));
const entry = join(dir, "entry.ts");
writeFileSync(
  entry,
  `export * from "${process.cwd().replace(/\\/g, "/")}/src/core/TimeStackCore";
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/defaults";`,
);
await build({ logLevel: "error", build: { outDir: dir, lib: { entry, formats: ["es"] }, minify: false, emptyOutDir: false } });
const built = readdirSync(dir).find((f) => /\.(m?js)$/.test(f));
const m = await import(pathToFileURL(join(dir, built)).href);

const MIN = 60_000;
const DAY = 86_400_000;
const now = new Date(2026, 11, 12, 15, 0, 0).getTime();

const startOfDay = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const keyOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const today0 = startOfDay(now);

/* ── 造数据（与 scripts/demo-data.mjs 同量级） ─────────────────── */
const snap = m.emptySnapshot();
const slotIds = snap.slots.map((s) => s.id);
let seed = 20261212;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const TASK_COUNT = 3000;
const tasks = [];
for (let i = 0; i < TASK_COUNT; i++) {
  const createdAt = now - int(1, 400) * DAY;
  const done = rnd() < 0.55;
  const task = {
    id: `tk${i}`,
    text: `任务 ${i}`,
    createdAt: createdAt + int(0, 12) * 3600_000,
    done,
    categoryId: rnd() < 0.9 ? pick(slotIds) : null,
  };
  if (rnd() < 0.55) {
    // 37.5% 落在今天——周视图卡数天然偏大，正是用户遇到的场景
    const offset = done ? -int(1, 120) : pick([-int(1, 30), 0, 0, 0, 1, 2, int(3, 40)]);
    task.plannedDate = keyOf(today0 + offset * DAY);
    task.plannedMin = rnd() < 0.6 ? int(8, 21) * 60 : null;
  }
  if (rnd() < 0.6) task.estimateMin = pick([15, 20, 30, 45, 60, 90, 120, 180]);
  if (done) task.doneAt = createdAt + int(1, 48) * 3600_000;
  if (!done && rnd() < 0.03) task.recur = { kind: "weekly", weekdays: [1, 3, 5] };
  tasks.push(task);
}

const TOTAL = 100_000;
const perDay = Math.ceil(TOTAL / 667);
const segments = [];
for (let d = 666; d >= 0 && segments.length < TOTAL; d--) {
  const day0 = today0 - d * DAY;
  let cursor = day0 + 6 * 3600_000;
  for (let n = 0; n < perDay && segments.length < TOTAL; n++) {
    const dur = int(2, 5) * MIN;
    const taskId = rnd() < 0.45 ? `tk${int(0, TASK_COUNT - 1)}` : undefined;
    segments.push({
      id: `R${segments.length}`,
      startMs: cursor,
      endMs: cursor + dur,
      slotId: pick(slotIds),
      sessionId: `S${segments.length}`,
      taskId,
    });
    cursor += dur + int(1, 4) * MIN;
  }
}
segments.sort((a, b) => a.startMs - b.startMs);
snap.tasks = tasks;
snap.segments = segments;

const core = new m.TimeStackCore(() => now);
core.load(snap);

/* ── 基准 ──────────────────────────────────────────────────────── */
const todayDow = (new Date(today0).getDay() + 6) % 7;
const weekKeys = Array.from({ length: 7 }, (_, i) => keyOf(today0 - todayDow * DAY + i * DAY));
const weekTasks = weekKeys.map((k) => core.plannedTasksOn(k, { includeDone: true }));
const cardCount = weekTasks.reduce((s, l) => s + l.length, 0);

const bench = (fn, runs = 3) => {
  fn();
  const t0 = performance.now();
  for (let i = 0; i < runs; i++) fn();
  return (performance.now() - t0) / runs;
};

/** 旧算法：每张卡都 for..of 全部 10w 条片段 */
function weekOld() {
  let total = 0;
  weekKeys.forEach((key, i) => {
    const dayStart = new Date(`${key}T00:00:00`).getTime();
    const dayEnd = dayStart + DAY;
    for (const t of weekTasks[i]) {
      let ms = 0;
      for (const seg of core.segments) {
        if (seg.taskId !== t.id) continue;
        const a = Math.max(seg.startMs, dayStart);
        const b = Math.min(seg.endMs, dayEnd);
        if (b > a) ms += b - a;
      }
      total += ms;
    }
    // 当天实际记录：旧实现也是全表扫一遍（有按 startMs 的缓存，这里只算首扫）
    for (const seg of core.segments) {
      if (seg.endMs > dayStart && seg.startMs < dayEnd) total += 1;
    }
  });
  return total;
}

/** 新算法：taskSegmentsOn 走 taskId 索引 + allSegmentsInRange 二分区間 */
function weekNew() {
  let total = 0;
  weekKeys.forEach((key, i) => {
    const dayStart = new Date(`${key}T00:00:00`).getTime();
    const dayEnd = dayStart + DAY;
    for (const t of weekTasks[i]) {
      for (const seg of core.taskSegmentsOn(t.id, key)) total += seg.endMs - seg.startMs;
    }
    total += core.allSegmentsInRange(dayStart, dayEnd).length;
  });
  return total;
}

const checksumOld = weekOld();
const checksumNew = weekNew();
assert.equal(checksumNew, checksumOld, "新旧算法结果必须一致");

const oldMs = bench(weekOld, 2);
const newMs = bench(weekNew, 20);
const speedup = oldMs / newMs;
// 冷启动：清掉区间索引缓存（内部字段），量「重建 10w 条索引 + 查询一次」的真实开销
const coldMs = bench(() => {
  core._rangeIndex = null;
  return weekNew();
}, 5);

const oneTask = weekTasks[3][0];
const oldOne = bench(() => {
  const dayStart = new Date(`${weekKeys[3]}T00:00:00`).getTime();
  let ms = 0;
  for (const seg of core.segments) {
    if (seg.taskId !== oneTask.id) continue;
    const a = Math.max(seg.startMs, dayStart);
    const b = Math.min(seg.endMs, dayStart + DAY);
    if (b > a) ms += b - a;
  }
  return ms;
}, 5);
const newOne = bench(() => core.taskSegmentsOn(oneTask.id, weekKeys[3]).reduce((s, r) => s + r.endMs - r.startMs, 0), 2000);

console.log(`数据：片段 ${core.segments.length} · 任务 ${core.tasks.length} · 未完成 ${core.openTasks().length}`);
console.log(`周视图：${weekKeys[0]} ~ ${weekKeys[6]} · ${cardCount} 张卡`);
console.log("");
console.log("计划页周视图构建（含每卡当天实际 + 每日实际）");
console.log(`  旧实现   ${oldMs.toFixed(1)} ms`);
console.log(`  新实现   ${newMs.toFixed(2)} ms`);
console.log(`  冷启动   ${coldMs.toFixed(2)} ms（含首次重建 10w 条片段索引）`);
console.log(`  提速     ~${speedup.toFixed(0)}x`);
console.log("");
console.log("单张卡的当日实际耗时");
console.log(`  旧实现   ${(oldOne * 1000).toFixed(1)} µs/次`);
console.log(`  新实现   ${(newOne * 1000).toFixed(2)} µs/次`);

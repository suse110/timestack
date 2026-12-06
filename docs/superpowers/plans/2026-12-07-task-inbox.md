# 任务层 / 收件箱 / 方块双区 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「任务」从方块常用动作里独立出来，新增收件箱/今日计划/分类待办，并把方块 tile 改成「常用动作 + 待办任务」双区；常用动作不再完成，只有任务完成并归档。

**Architecture:** 保留现有 `Slot`/`SubItem` 作为分类与常用动作；新增独立的 `Task` 数据层和 `tapTask` 计时路径。任务通过 `categoryId` 归属分类，通过 `plannedDate/plannedMin` 进入今日计划；没有分类的任务计时记录到 `uncategorized / 未分类`。UI 用共享 `TaskRow` + `TaskPanel`，方块 tile 下半区复用 `TaskRow`。

**Tech Stack:** React 18 + TypeScript + Vite + Tauri 2 + Rust（本期不改手机协议）+ Node smoke scripts。

---

## 文件结构

| 文件 | 责任 |
|---|---|
| `src/core/types.ts` | `Task`、`Snapshot.tasks`、`taskId` 字段、未分类常量 |
| `src/core/capture.ts` | 唯一输入框解析纯函数 |
| `src/core/TimeStackCore.ts` | 任务 CRUD、计划、计时、迁移、自愈 |
| `src/core/defaults.ts` | 空快照带 `tasks: []` |
| `src/core/plan.ts` | 保留 `fmtPlanMin`/`parsePlanInput` |
| `src/ui/TaskRow.tsx` | 共享任务行（任务卡完整行 + tile 简化行） |
| `src/ui/TaskPanel.tsx` | 收件箱 / 今日计划 / 全部 |
| `src/ui/TodayView.tsx` | 今天页使用今日计划 |
| `src/ui/Tile.tsx` | 方块双区、移除常用动作完成 |
| `src/ui/MiniBar.tsx` | 移除迷你条「完成并归档」 |
| `src/ui/App.tsx` | 唯一加任务输入、TaskPanel 接入、移除完成监听 |
| `src/ui/hooks.ts` | `UiApi.focusQuickAdd()` |
| `src/ui/Modals.tsx` | 导入创建任务 |
| `src-tauri/companion.html` | 移除手机常用动作完成手势/菜单 |
| `scripts/core-smoke.mjs` | 解析、任务、计时、迁移测试 |
| `scripts/ui-smoke.mjs` | TaskRow/TaskPanel/双区 tile 渲染 |

统一验证：

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/core-smoke.mjs
node scripts/ui-smoke.mjs
.\node_modules\.bin\vite.cmd build
cargo test --manifest-path src-tauri/Cargo.toml
```

---

## Task 1：类型、空快照、任务解析器

**Files:**
- Modify: `src/core/types.ts`
- Modify: `src/core/defaults.ts`
- Modify: `src/core/TimeStackCore.ts`
- Create: `src/core/capture.ts`
- Modify: `scripts/core-smoke.mjs`

- [ ] **Step 1: 加类型与常量**

`src/core/types.ts` 顶部加入：

```ts
export const UNCATEGORIZED_ID = "uncategorized";
export const UNCATEGORIZED_NAME = "未分类";

export interface Task {
  id: string;
  text: string;
  /** 捕获时用 #备注 写入；开始计时后随片段落盘 */
  note?: string;
  /** null = 未分类 */
  categoryId: string | null;
  /** 计划日期（本地 YYYY-MM-DD）；不排期则不存在 */
  plannedDate?: string;
  /** 计划开始分钟（0-1439）；null = 当天做但不排具体时间 */
  plannedMin?: number | null;
  done: boolean;
  doneAt?: number;
  createdAt: number;
}
```

给 `Segment`、`ActiveTask`、`StackEntry` 各加：

```ts
  /** 任务来源；常用动作片段没有这个字段 */
  taskId?: string;
```

`StackEntry` 再加：

```ts
  /** 挂起时的备注快照，恢复后继续带到片段 */
  note?: string;
```

`Snapshot` 加：

```ts
  tasks: Task[];
```

- [ ] **Step 2: 空快照与 core 字段**

`src/core/defaults.ts`：

```ts
export function emptySnapshot(): Snapshot {
  return { slots: defaultSlots(), tasks: [], active: null, stack: [], segments: [], sessionSeq: 0 };
}
```

`src/core/TimeStackCore.ts` 顶部 import 加入 `Task, UNCATEGORIZED_ID, UNCATEGORIZED_NAME`，类字段加：

```ts
  tasks: Task[] = [];
```

`load()` 中：

```ts
    this.slots = snapshot.slots ?? [];
    this.tasks = snapshot.tasks ?? [];
    this.stack = snapshot.stack ?? [];
```

`toSnapshot()`：

```ts
      slots: this.slots,
      tasks: this.tasks,
```

- [ ] **Step 3: 先写解析测试**

`scripts/core-smoke.mjs` 入口导出加入：

```js
   export * from "${process.cwd().replace(/\\/g, "/")}/src/core/capture";
```

文件末尾 `console.log("plan parse ok");` 之后加入：

```js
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
```

- [ ] **Step 4: 运行确认失败**

```powershell
node scripts/core-smoke.mjs
```

预期：`parseCaptureInput is not a function` 或编译失败。

- [ ] **Step 5: 实现 `src/core/capture.ts`**

```ts
import type { Slot } from "./types";
import { parsePlanInput } from "./plan";

const CATEGORY_NUM = /^#?(\d{1,3})\s*(?:号\s*|[.、,，:：)）\-]\s*|\s+)(\S.*)$/;

export interface CaptureResult {
  ok: boolean;
  text: string;
  note: string;
  categoryId: string | null;
  plannedDate?: string;
  plannedMin?: number | null;
  error?: "empty" | "no-slot";
}

/** 唯一加任务框解析：分类前缀 + 任务名 + 末尾时间/今天 + #备注。 */
export function parseCaptureInput(raw: string, slots: Slot[], todayKey: string): CaptureResult {
  let rest = raw.trim();
  if (!rest) return { ok: false, text: "", note: "", categoryId: null, error: "empty" };

  const notes: string[] = [];
  rest = rest
    .replace(/(?:^|\s)#([^\s#][\s\S]*?)(?=\s+#|$)/g, (_m, n: string) => {
      const clean = n.trim();
      if (clean) notes.push(clean);
      return "";
    })
    .trim();
  if (!rest || /^@?\d{1,2}:\d{2}$/.test(rest)) {
    return { ok: false, text: rest, note: notes.join("\n"), categoryId: null, error: "empty" };
  }

  let plannedDate: string | undefined;
  let plannedMin: number | null | undefined;

  const todayMatch = /(?:^|\s)@?今天\s*$/.exec(rest);
  if (todayMatch) {
    rest = rest.slice(0, todayMatch.index).trim();
    plannedDate = todayKey;
    plannedMin = null;
  } else {
    const parsed = parsePlanInput(rest);
    if (parsed.min != null) {
      rest = parsed.text;
      plannedDate = todayKey;
      plannedMin = parsed.min;
    }
  }

  let categoryId: string | null = null;
  const num = CATEGORY_NUM.exec(rest);
  if (num) {
    const no = Number(num[1]);
    if (no < 1 || no > slots.length) {
      return { ok: false, text: rest, note: notes.join("\n"), categoryId: null, error: "no-slot" };
    }
    categoryId = slots[no - 1].id;
    rest = num[2].trim();
  } else {
    const byName = slots.find((s) => rest.startsWith(s.name));
    if (byName) {
      categoryId = byName.id;
      rest = rest.slice(byName.name.length).replace(/^[\s:：,，-]+/, "").trim();
    }
  }

  if (!rest) {
    return { ok: false, text: rest, note: notes.join("\n"), categoryId, plannedDate, plannedMin, error: "empty" };
  }

  return { ok: true, text: rest, note: notes.join("\n"), categoryId, plannedDate, plannedMin };
}
```

- [ ] **Step 6: 运行通过并提交**

```powershell
node scripts/core-smoke.mjs
```

预期：`capture parse ok`，最后 `全部通过`。

```powershell
git add src/core/types.ts src/core/defaults.ts src/core/TimeStackCore.ts src/core/capture.ts scripts/core-smoke.mjs
git commit -m "feat(core): 添加任务类型与唯一输入解析"
```

---

## Task 2：任务 CRUD、计划、归类、持久化

**Files:**
- Modify: `src/core/TimeStackCore.ts`
- Modify: `scripts/core-smoke.mjs`

- [ ] **Step 1: 写任务 CRUD 测试**

`scripts/core-smoke.mjs` 末尾加入：

```js
// 31. 任务 CRUD / 收件箱 / 今日计划 / 归类
const ct = new m.TimeStackCore(() => clock);
ct.load(m.emptySnapshot());
const tkInbox = ct.addTask({ text: "预约体检" });
check("任务进入收件箱", !!tkInbox && ct.inboxTasks().some((t) => t.id === tkInbox.id));
const tkDev = ct.addTask({ text: "写周报", categoryId: "dev" });
check("归类任务离开收件箱", !!tkDev && ct.inboxTasks().every((t) => t.id !== tkDev.id) && ct.tasksForCategory("dev").some((t) => t.id === tkDev.id));
check("任务可排今天", ct.planTask(tkDev.id, "2026-12-02", 840) && ct.plannedTasks("2026-12-02")[0].id === tkDev.id);
check("计划按时间排序", ct.addTask({ text: "先做", categoryId: "dev", plannedDate: "2026-12-02", plannedMin: 600 }) && ct.plannedTasks("2026-12-02")[0].text === "先做");
check("任务可改分类", ct.setTaskCategory(tkInbox.id, "chore") && ct.getTask(tkInbox.id).categoryId === "chore");
check("任务可标记完成", ct.markTaskDone(tkInbox.id)?.done === true && ct.openTasks().every((t) => t.id !== tkInbox.id));
check("任务可删除", ct.deleteTask(tkDev.id)?.id === tkDev.id && !ct.getTask(tkDev.id));
const snapTasks = ct.toSnapshot();
const ct2 = new m.TimeStackCore(() => clock);
ct2.load(snapTasks);
check("任务随快照持久化", ct2.tasks.length === snapTasks.tasks.length && ct2.tasks.every((t) => snapTasks.tasks.some((x) => x.id === t.id)));
console.log("task crud ok");
```

- [ ] **Step 2: 运行确认失败**

```powershell
node scripts/core-smoke.mjs
```

预期：`ct.addTask is not a function`。

- [ ] **Step 3: 实现任务方法**

在 `TimeStackCore` 中 `plannedItems` 之后加入：

```ts
  getTask(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  openTasks(): Task[] {
    return this.tasks.filter((t) => !t.done);
  }

  inboxTasks(): Task[] {
    return this.openTasks().filter((t) => !t.categoryId && !t.plannedDate);
  }

  plannedTasks(date: string): Task[] {
    return this.sortTasks(this.openTasks().filter((t) => t.plannedDate === date));
  }

  tasksForCategory(categoryId: string | null): Task[] {
    return this.sortTasks(this.openTasks().filter((t) => (t.categoryId ?? null) === categoryId));
  }

  private sortTasks(list: Task[]): Task[] {
    return list.slice().sort((a, b) => {
      const am = a.plannedMin;
      const bm = b.plannedMin;
      const aHas = typeof am === "number";
      const bHas = typeof bm === "number";
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas && am !== bm) return am - bm;
      return a.createdAt - b.createdAt;
    });
  }

  addTask(input: {
    text: string;
    note?: string;
    categoryId?: string | null;
    plannedDate?: string;
    plannedMin?: number | null;
  }): Task | null {
    const text = input.text.trim();
    if (!text) return null;
    const categoryId = input.categoryId && this.getSlot(input.categoryId) ? input.categoryId : null;
    const existing = this.tasks.find((t) => !t.done && t.text === text);
    if (existing) {
      if (categoryId) existing.categoryId = categoryId;
      if (input.plannedDate !== undefined) {
        existing.plannedDate = input.plannedDate;
        existing.plannedMin = input.plannedMin ?? null;
      }
      if (input.note) existing.note = existing.note ? `${existing.note}\n${input.note}` : input.note;
      this.emit();
      return existing;
    }
    const task: Task = {
      id: uid("tk_"),
      text,
      note: input.note || undefined,
      categoryId,
      plannedDate: input.plannedDate,
      plannedMin: input.plannedDate ? input.plannedMin ?? null : undefined,
      done: false,
      createdAt: this.now(),
    };
    this.tasks.push(task);
    this.emit();
    return task;
  }

  setTaskCategory(id: string, categoryId: string | null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (categoryId && !this.getSlot(categoryId)) return false;
    task.categoryId = categoryId;
    this.emit();
    return true;
  }

  planTask(id: string, date: string | null, min: number | null = null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (date) {
      task.plannedDate = date;
      task.plannedMin = typeof min === "number" ? Math.max(0, Math.min(1439, Math.round(min))) : null;
    } else {
      delete task.plannedDate;
      delete task.plannedMin;
    }
    this.emit();
    return true;
  }

  markTaskDone(id: string): Task | null {
    const task = this.getTask(id);
    if (!task || task.done) return null;
    task.done = true;
    task.doneAt = this.now();
    this.emit();
    return task;
  }

  deleteTask(id: string): Task | null {
    const task = this.getTask(id);
    if (!task) return null;
    this.snapshotUndoable(`删除任务「${task.text}」`);
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.emit();
    return task;
  }
```

- [ ] **Step 4: 运行通过并提交**

```powershell
node scripts/core-smoke.mjs
```

预期：`task crud ok`。

```powershell
git add src/core/TimeStackCore.ts scripts/core-smoke.mjs
git commit -m "feat(core): 任务增删改查与今日计划"
```

---

## Task 3：任务计时、打断、挂起恢复

**Files:**
- Modify: `src/core/TimeStackCore.ts`
- Modify: `src/core/report.ts`
- Modify: `scripts/core-smoke.mjs`

- [ ] **Step 1: 写任务计时测试**

```js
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
check("未分类任务记到未分类", uStop.type === "stop" && uStop.finished.slotId === "uncategorized" && uStop.finished.slotName === "未分类" && uStop.finished.taskId === tU.id);
const uRep = m.buildRangeReport(ctask.segments, ctask.slots, clock - 3600000, clock + 1, 0);
check("未分类进入报表", uRep.slotTotals.some((r) => r.slotId === "uncategorized" && r.slotName === "未分类"));
const tD = ctask.addTask({ text: "做完了", categoryId: "dev" });
ctask.tapTask(tD.id);
adv(2);
check("完成任务先停止并移除栈项", ctask.markTaskDone(tD.id)?.done === true && ctask.active?.taskId !== tD.id && ctask.stack.every((e) => e.taskId !== tD.id));
console.log("task timing ok");
```

- [ ] **Step 2: 运行确认失败**

```powershell
node scripts/core-smoke.mjs
```

预期：`ctask.tapTask is not a function`。

- [ ] **Step 3: 保留 taskId / note**

`commitActive` 的 `rec` 加：

```ts
      taskId: this.active.taskId,
```

`pushCurrent`：

```ts
      taskId: cur.taskId,
      note: cur.note,
```

`resumeEntry`：

```ts
      taskId: entry.taskId,
      note: entry.note ?? "",
```

- [ ] **Step 4: 实现 `tapTask`**

```ts
  private activeForTask(task: Task, now: number): ActiveTask {
    const category = task.categoryId ? this.getSlot(task.categoryId) : undefined;
    return {
      slotId: category?.id ?? UNCATEGORIZED_ID,
      slotName: category?.name ?? UNCATEGORIZED_NAME,
      itemName: task.text,
      taskId: task.id,
      sessionId: this.newSessionId(),
      startMs: now,
      accumulatedMs: 0,
      note: task.note ?? "",
    };
  }

  /** 任务开始/停止/打断/恢复；任务不做短按原地改名。 */
  tapTask(taskId: string): TapResult {
    const now = this.now();
    const task = this.getTask(taskId);
    if (!task || task.done) return { type: "noop" };

    if (this.active?.taskId === taskId) {
      const finished = this.commitActive(now, true);
      if (this.stack.length > 0) {
        const resumed = this.resumeEntry(this.stack.pop()!, now);
        this.emit();
        return { type: "stop_and_resume", finished, resumed };
      }
      this.emit();
      return { type: "stop", finished };
    }

    const si = this.stack.findIndex((e) => e.taskId === taskId);
    if (si !== -1) {
      this.pushCurrent(now);
      const resumed = this.resumeEntry(this.stack.splice(si, 1)[0], now);
      this.emit();
      return { type: "resume", active: resumed };
    }

    const next = this.activeForTask(task, now);
    if (this.active) {
      const interrupted = { ...this.active };
      this.pushCurrent(now);
      this.active = next;
      this.emit();
      return { type: "interrupt", interrupted, active: next };
    }
    this.active = next;
    this.emit();
    return { type: "start", active: next };
  }
```

- [ ] **Step 5: 完成/删除任务联动活动状态**

替换 `markTaskDone` 与 `deleteTask`：

```ts
  markTaskDone(id: string): Task | null {
    const task = this.getTask(id);
    if (!task || task.done) return null;
    this.stack = this.stack.filter((e) => e.taskId !== id);
    if (this.active?.taskId === id) {
      this.commitActive(this.now(), true);
      if (this.stack.length > 0) this.resumeEntry(this.stack.pop()!, this.now());
    }
    task.done = true;
    task.doneAt = this.now();
    this.emit();
    return task;
  }

  deleteTask(id: string): Task | null {
    const task = this.getTask(id);
    if (!task) return null;
    this.snapshotUndoable(`删除任务「${task.text}」`);
    this.stack = this.stack.filter((e) => e.taskId !== id);
    if (this.active?.taskId === id) {
      this.commitActive(this.now(), false);
      if (this.stack.length > 0) this.resumeEntry(this.stack.pop()!, this.now());
    }
    this.tasks = this.tasks.filter((t) => t.id !== id);
    this.emit();
    return task;
  }
```

- [ ] **Step 6: 自愈允许未分类与任务栈项**

`load()` 中把 `slotIds` 的校验改成：

```ts
    const validSlotIds = new Set([...slotIds, UNCATEGORIZED_ID]);
    this.stack = this.stack.flatMap((e) => {
      if (!e) return [];
      if (e.taskId && this.getTask(e.taskId)) {
        return validSlotIds.has(e.slotId) ? [e] : [{ ...e, slotId: UNCATEGORIZED_ID, slotName: UNCATEGORIZED_NAME }];
      }
      return validSlotIds.has(e.slotId) ? [e] : [];
    });

    this.active = snapshot.active ?? null;
    if (this.active?.taskId && !this.getTask(this.active.taskId)) {
      this.active = null;
      notes.push("清除失效的任务计时");
    }
    if (this.active && !validSlotIds.has(this.active.slotId)) {
      if (this.active.taskId) {
        this.active.slotId = UNCATEGORIZED_ID;
        this.active.slotName = UNCATEGORIZED_NAME;
      } else {
        this.active = null;
        notes.push("清除失效的计时状态");
      }
    }
```

- [ ] **Step 7: 报表显示未分类**

`src/core/report.ts` 顶部 import：

```ts
import { UNCATEGORIZED_ID, UNCATEGORIZED_NAME } from "./types";
```

`buildRangeReport` 里的 `slotName` 改为：

```ts
  const slotName = (id: string) =>
    slots.find((s) => s.id === id)?.name ?? (id === UNCATEGORIZED_ID ? UNCATEGORIZED_NAME : id);
```

- [ ] **Step 8: 运行通过并提交**

```powershell
node scripts/core-smoke.mjs
```

预期：`task timing ok`。

```powershell
git add src/core/TimeStackCore.ts src/core/report.ts scripts/core-smoke.mjs
git commit -m "feat(core): 任务计时与挂起恢复"
```

---

## Task 4：迁移、自愈、删分类、模板重映射

**Files:**
- Modify: `src/core/TimeStackCore.ts`
- Modify: `scripts/core-smoke.mjs`

- [ ] **Step 1: 写迁移与联动测试**

```js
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
```

- [ ] **Step 2: 运行确认失败**

```powershell
node scripts/core-smoke.mjs
```

预期：旧计划迁移、删分类、模板重映射断言失败。

- [ ] **Step 3: 实现迁移与自愈**

在 `TimeStackCore` 中加：

```ts
  private migrateLegacyPlans(): number {
    let n = 0;
    for (const slot of this.slots) {
      for (const item of slot.items) {
        if (!item.plannedDate) continue;
        const dup = this.tasks.some(
          (t) => t.text === item.text && t.categoryId === slot.id && t.plannedDate === item.plannedDate,
        );
        if (!dup) {
          this.tasks.push({
            id: uid("tk_"),
            text: item.text,
            note: item.note,
            categoryId: slot.id,
            plannedDate: item.plannedDate,
            plannedMin: item.plannedMin ?? null,
            done: !!item.done,
            doneAt: item.doneAt,
            createdAt: item.createdAt || this.now(),
          });
          n++;
        }
        delete item.plannedDate;
        delete item.plannedMin;
      }
    }
    return n;
  }

  private sanitizeTasks(raw: Task[], slotIds: Set<string>): Task[] {
    const out: Task[] = [];
    const seen = new Set<string>();
    for (const t of raw) {
      if (!t || !t.id || !t.text?.trim() || seen.has(t.id)) continue;
      seen.add(t.id);
      const categoryId = t.categoryId && slotIds.has(t.categoryId) ? t.categoryId : null;
      let plannedDate = t.plannedDate;
      let plannedMin = t.plannedMin;
      if (!plannedDate) {
        plannedDate = undefined;
        plannedMin = undefined;
      } else if (typeof plannedMin === "number" && (!Number.isFinite(plannedMin) || plannedMin < 0 || plannedMin > 1439)) {
        plannedMin = null;
      }
      out.push({ ...t, text: t.text.trim(), categoryId, plannedDate, plannedMin, done: !!t.done });
    }
    return out;
  }
```

`load()` 改为：

```ts
    this.slots = snapshot.slots ?? [];
    const slotIds = new Set(this.slots.map((s) => s.id));
    this.tasks = snapshot.tasks ?? [];
    const migrated = this.migrateLegacyPlans();
    if (migrated) notes.push(`已把 ${migrated} 条旧计划转为任务`);
    this.tasks = this.sanitizeTasks(this.tasks, slotIds);
    this.stack = snapshot.stack ?? [];
```

- [ ] **Step 4: 删分类与模板联动**

`deleteSlot` 中，在 `this.slots = ...` 前加入：

```ts
    for (const t of this.tasks) if (t.categoryId === slotId) t.categoryId = null;
    if (this.active?.slotId === slotId && this.active.taskId) {
      this.active.slotId = UNCATEGORIZED_ID;
      this.active.slotName = UNCATEGORIZED_NAME;
    }
    this.stack = this.stack.map((e) =>
      e.slotId === slotId && e.taskId ? { ...e, slotId: UNCATEGORIZED_ID, slotName: UNCATEGORIZED_NAME } : e,
    );
```

`replaceSlots` 开头加入：

```ts
    const oldName = new Map(this.slots.map((s) => [s.id, s.name]));
    const newByName = new Map(newSlots.map((s) => [s.name, s.id]));
    for (const t of this.tasks) {
      const name = t.categoryId ? oldName.get(t.categoryId) : undefined;
      t.categoryId = name && newByName.has(name) ? newByName.get(name)! : null;
    }
```

活动任务分支改为：

```ts
    if (this.active) {
      if (this.active.taskId) {
        const nextId = newByName.get(this.active.slotName);
        if (nextId) this.active.slotId = nextId;
        else {
          this.active.slotId = UNCATEGORIZED_ID;
          this.active.slotName = UNCATEGORIZED_NAME;
        }
      } else {
        const heir = newSlots.find((s) => s.name === this.active!.slotName && s.items.some((it) => !it.done && it.text === this.active!.itemName));
        if (heir) {
          this.active.slotId = heir.id;
          this.syncSlotToItem(heir.id, this.active.itemName);
        } else {
          this.commitActive(this.now(), false);
        }
      }
    }
```

挂起栈分支加入任务处理：

```ts
      .map((e) => {
        if (e.taskId) {
          const nextId = newByName.get(e.slotName);
          return nextId ? { ...e, slotId: nextId } : { ...e, slotId: UNCATEGORIZED_ID, slotName: UNCATEGORIZED_NAME };
        }
        const heir = byName.get(e.slotName);
        return heir && heir.items.some((it) => !it.done && it.text === e.itemName) ? { ...e, slotId: heir.id } : null;
      })
```

- [ ] **Step 5: 运行通过并提交**

```powershell
node scripts/core-smoke.mjs
```

预期：`task migration ok`。

```powershell
git add src/core/TimeStackCore.ts scripts/core-smoke.mjs
git commit -m "feat(core): 旧计划迁移与任务分类联动"
```

---

## Task 5：移除常用动作完成入口（桌面/手机/迷你条）

**Files:**
- Modify: `src/ui/Tile.tsx`
- Modify: `src/ui/MiniBar.tsx`
- Modify: `src/ui/App.tsx`
- Modify: `src-tauri/companion.html`

- [ ] **Step 1: 方块移除完成手势与菜单**

`src/ui/Tile.tsx`：

- import 从 `longPressSlot, markDone, tapSlot` 改成 `longPressSlot, tapSlot`。
- 横滑只保留右滑：

```tsx
          swipe: dx > 14 ? "right" : null,
```

- `finish` 删除整个 `dx <= -SWIPE_X` 分支，只保留右滑：

```tsx
      } else if (a === "x") {
        if (dx >= SWIPE_X) {
          sfx.ui();
          if (core.active?.slotId === slotId) ui.openBackfill();
          else {
            const last = [...core.segments].reverse().find((r) => r.slotId === slotId);
            if (last) ui.openNote(last.id);
            else ui.toast("这个方块还没有记录");
          }
        }
      } else {
```

- `swipe-bg` 删除左滑内容，只留右滑：

```tsx
      <div className={`swipe-bg ${g.swipe === "right" ? "right" : ""}`}>
        <span>📝 备注 / 调时间</span>
        <span />
      </div>
```

- 右键菜单删除 `✓ 标记完成`。
- 底栏默认文案：

```tsx
  else foot = <span>↕ 切项 · 右滑备注</span>;
```

- `SpreadGroup` 删除 `doneItem` 函数和右键菜单里的 `✓ 标记`。

- [ ] **Step 2: 迷你条移除完成**

`src/ui/MiniBar.tsx`：

- `MiniState` 删除 `canDone`。
- 状态组装删除 `canDone: ...` 这一行；保留 `activeSlot`，它仍用于 `activeSlotGoalMin`。
- 菜单删除整个 `if (active && st?.canDone) { ... }` 块。

`src/ui/App.tsx` 的迷你条广播删除：

```ts
            canDone: ...,
```

- [ ] **Step 3: App 移除完成监听与手势动作**

`src/ui/App.tsx`：

- import 从 `longPressSlot, markDone, tapItemSlot, tapSlot` 改成 `longPressSlot, tapItemSlot, tapSlot`。
- 删除 `mini-done` 监听。
- 删除 `companion-done` 和 `companion-done-item` 监听。
- `GestureAction` 改为：

```ts
export type GestureAction = "tap" | "next" | "prev" | "note" | "menu" | "none";
```

- `GESTURE_ACTION_LABELS` 删除 `done: "完成"`。
- `DEFAULT_GESTURES`：

```ts
const DEFAULT_GESTURES: GestureMap = { single: "tap", double: "none", triple: "none", left: "none", right: "note" };
```

- `loadSettings` 返回前把旧存档的 `done` 归一化：

```ts
    const out = merged(DEFAULT_SETTINGS, saved) as Settings;
    const gestures = out.companion.gestures as unknown as Record<string, string>;
    for (const k of Object.keys(gestures)) if (gestures[k] === "done") gestures[k] = "none";
    return out;
```

- [ ] **Step 4: 手机移除完成动作**

`src-tauri/companion.html`：

- `ACTION_LABELS` 删除 `done`。
- `ACTION_HINTS` 删除 `done`。
- 三处默认手势 `left: "done"` 改为 `left: "none"`。
- 删除 `if (name === "done") { send({ type: "done", ... }); ... }` 分支。
- 所有 `g.left || "done"` / `g.right || ...` 的兜底改成 `"none"`。
- 删除两处长按菜单：

```js
mk(`✓ 标记「${item.text}」完成`, ...)
mk(`✓ 标记「${cur ? cur.text : slot.name}」完成`, ...)
```

- 删除拆分小方块菜单注释里的「完成」措辞。

- [ ] **Step 5: 验证**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/ui-smoke.mjs
cargo build --manifest-path src-tauri/Cargo.toml
```

预期：全部通过；`ui-smoke` 不因移除手势/菜单失败。

- [ ] **Step 6: 提交**

```powershell
git add src/ui/Tile.tsx src/ui/MiniBar.tsx src/ui/App.tsx src-tauri/companion.html
git commit -m "refactor: 常用动作不再提供完成动作"
```

---

## Task 6：共享任务行 `TaskRow`

**Files:**
- Create: `src/ui/TaskRow.tsx`
- Modify: `src/store/actions.ts`
- Modify: `src/ui/styles.css`
- Modify: `scripts/ui-smoke.mjs`

- [ ] **Step 1: 加任务 action 包装**

`src/store/actions.ts` 末尾加入：

```ts
/** 任务开始/停止/打断/恢复，复用与方块一致的音效与 toast */
export function tapTaskAction(core: TimeStackCore, ui: UiApi, taskId: string): TapResult {
  return applyTap(core, ui, core.tapTask(taskId));
}

export function markTaskDoneAction(core: TimeStackCore, ui: UiApi, taskId: string) {
  const task = core.markTaskDone(taskId);
  if (task) {
    sfx.done();
    ui.toast(`已完成「${task.text}」`);
  }
  return task;
}

export function deleteTaskAction(core: TimeStackCore, ui: UiApi, taskId: string) {
  const task = core.deleteTask(taskId);
  if (task) {
    sfx.ui();
    ui.toast(`已删除任务「${task.text}」，8 秒内可撤销`);
  }
  return task;
}
```

- [ ] **Step 2: 实现 TaskRow**

```tsx
import { useState, type MouseEvent } from "react";
import { dateKey } from "../core/format";
import { fmtPlanMin } from "../core/plan";
import type { Task } from "../core/types";
import { deleteTaskAction, markTaskDoneAction, tapTaskAction } from "../store/actions";
import { useCore, useUi, type CtxItem } from "./hooks";

/** 任务行：任务卡用完整版，方块 tile 用简化版。 */
export function TaskRow({ task, variant = "full" }: { task: Task; variant?: "full" | "tile" }) {
  const c = useCore();
  const ui = useUi();
  const [editingTime, setEditingTime] = useState(false);
  const today = dateKey(Date.now());
  const planDate = task.plannedDate ?? today;
  const active = c.active?.taskId === task.id;

  const saveTime = (value: string) => {
    setEditingTime(false);
    if (!value) {
      c.planTask(task.id, planDate, null);
      return;
    }
    const [h, m] = value.split(":").map(Number);
    c.planTask(task.id, planDate, Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null);
  };

  const editTime = () => {
    if (!task.plannedDate) c.planTask(task.id, today, null);
    setEditingTime(true);
  };

  const ctx = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (variant === "tile") return;
    const items: (CtxItem | "sep")[] = [
      active
        ? { label: "⏹ 停止", fn: () => tapTaskAction(c, ui, task.id) }
        : { label: "▶ 开始计时", fn: () => tapTaskAction(c, ui, task.id) },
      { label: "今天做（不排点）", fn: () => c.planTask(task.id, today, null) },
    ];
    if (task.plannedDate) items.push({ label: "移出今日计划", fn: () => c.planTask(task.id, null) });
    items.push("sep", { label: "删除任务", danger: true, fn: () => deleteTaskAction(c, ui, task.id) });
    ui.openCtx(e.clientX, e.clientY, task.text, items);
  };

  return (
    <div className={`task-row${active ? " live" : ""}${variant === "tile" ? " tile-task-row" : ""}`} onContextMenu={ctx}>
      {variant === "full" && (
        <select
          className="task-cat"
          value={task.categoryId ?? ""}
          onChange={(e) => c.setTaskCategory(task.id, e.target.value || null)}
          title="归类到方块"
        >
          <option value="">未分类</option>
          {c.slots.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      )}

      <button className="task-check" title="完成任务" onClick={() => markTaskDoneAction(c, ui, task.id)}>✓</button>

      {editingTime ? (
        <input
          type="time"
          className="task-time-input"
          autoFocus
          defaultValue={fmtPlanMin(task.plannedMin)}
          onBlur={(e) => saveTime(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") setEditingTime(false);
          }}
        />
      ) : (
        <button className="task-time" title="计划时间" onClick={editTime}>
          {fmtPlanMin(task.plannedMin) || "—"}
        </button>
      )}

      <button
        className="task-name"
        title={active ? "点击停止" : `开始计时：${task.text}`}
        onClick={() => tapTaskAction(c, ui, task.id)}
      >
        {task.text}
      </button>

      {variant === "full" && !task.plannedDate && (
        <button className="task-today" onClick={() => c.planTask(task.id, today, null)}>今天</button>
      )}

      {active ? <span className="task-live">●</span> : <button className="task-play" title="开始计时" onClick={() => tapTaskAction(c, ui, task.id)}>▶</button>}

      {variant === "full" && task.plannedDate && (
        <button className="task-remove" title="移出今日计划" onClick={() => c.planTask(task.id, null)}>×</button>
      )}
    </div>
  );
}
```

- [ ] **Step 3: 加样式**

`src/ui/styles.css` 追加：

```css
.task-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 3px 4px;
  border-radius: 6px;
}
.task-row:hover { background: var(--veil-2); }
.task-row.live { background: var(--accent-green-bg); }
.task-cat {
  flex-shrink: 0;
  max-width: 92px;
  padding: 2px 4px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--well);
  color: var(--text-dim);
  font-size: 10.5px;
}
.task-check {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: transparent;
  color: var(--text-dim);
  font-size: 10px;
  cursor: pointer;
}
.task-check:hover { border-color: var(--run); color: var(--run); }
.task-time,
.task-time-input {
  flex-shrink: 0;
  width: 48px;
  padding: 2px 4px;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: var(--well);
  color: var(--text);
  font-family: var(--mono);
  font-size: 10.5px;
  text-align: center;
}
.task-time { cursor: pointer; }
.task-name {
  flex: 1;
  min-width: 0;
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text);
  padding: 0;
  text-align: left;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.task-today,
.task-play,
.task-remove {
  flex-shrink: 0;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--line);
  border-radius: 5px;
  background: transparent;
  color: var(--text-dim);
  font-size: 10px;
  cursor: pointer;
}
.task-today { width: auto; padding: 0 5px; }
.task-play { color: var(--run); }
.task-remove { border: none; font-size: 14px; }
.task-remove:hover { color: var(--danger); }
.task-live { flex-shrink: 0; color: var(--run); font-size: 10px; }
.tile-task-row {
  min-height: 24px;
  padding: 1px 0;
  gap: 5px;
}
.tile-task-row .task-time { width: 42px; }
.tile-task-row .task-name { font-size: 11px; }
.tile-task-row .task-check { width: 18px; height: 18px; }
```

- [ ] **Step 4: ui-smoke 加 TaskRow**

入口 import：

```js
   import { TaskRow } from "${root}/src/ui/TaskRow";
```

`cases`：

```js
     TaskRow: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskRow, { task: { id: "tk_demo", text: "写周报", categoryId: "dev", plannedDate: "2026-12-07", plannedMin: 840, done: false, createdAt: Date.now() } }))),
```

在「有数据」列表加 `TaskRow`。

- [ ] **Step 5: 验证并提交**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/ui-smoke.mjs
```

```powershell
git add src/ui/TaskRow.tsx src/store/actions.ts src/ui/styles.css scripts/ui-smoke.mjs
git commit -m "feat(ui): 添加共享任务行"
```

---

## Task 7：任务卡 `TaskPanel` 与今天页 / 方块面板接入

**Files:**
- Create: `src/ui/TaskPanel.tsx`
- Delete: `src/ui/PlanPanel.tsx`
- Modify: `src/ui/TodayView.tsx`
- Modify: `src/ui/App.tsx`
- Modify: `src/ui/hooks.ts`
- Modify: `scripts/ui-smoke.mjs`

- [ ] **Step 1: 实现 TaskPanel**

```tsx
import { useState } from "react";
import type { Task } from "../core/types";
import { dateKey } from "../core/format";
import { useCore, useUi } from "./hooks";
import { TaskRow } from "./TaskRow";

type Tab = "inbox" | "today" | "all";

/** 任务卡：方块面板三筛选；今天页只显示今日计划。 */
export function TaskPanel({ date, variant }: { date: string; variant: "grid" | "today" }) {
  const c = useCore();
  const ui = useUi();
  const [tab, setTab] = useState<Tab>("today");
  const [showDone, setShowDone] = useState(false);
  const [open, setOpen] = useState(true);

  const inbox = c.inboxTasks();
  const planned = c.plannedTasks(date);
  const all = c.openTasks();
  const doneToday = c.tasks.filter((t) => t.done && t.plannedDate === date);

  const groups = [
    ...c.slots.map((s) => ({ key: s.id, name: s.name, accent: s.accent, tasks: c.tasksForCategory(s.id) })),
    { key: "__none__", name: "未分类", accent: "var(--text-dim)", tasks: c.tasksForCategory(null) },
  ].filter((g) => g.tasks.length);

  const empty = (msg: string) => (
    <div className="task-empty">
      <span>{msg}</span>
      <button className="mini" onClick={() => ui.focusQuickAdd()}>去加任务</button>
    </div>
  );

  const list = (tasks: Task[]) => (
    <div className="task-list">
      {tasks.map((t) => <TaskRow key={t.id} task={t} variant="full" />)}
    </div>
  );

  const content = variant === "today" ? (
    planned.length ? list(planned) : empty("今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00。")
  ) : tab === "inbox" ? (
    inbox.length ? list(inbox) : empty("收件箱是空的。在上方输入框写一件事，回车就先放这里。")
  ) : tab === "today" ? (
    planned.length || (showDone && doneToday.length) ? (
      <>
        {planned.length ? list(planned) : <div className="task-empty"><span>今天的计划都完成了。</span></div>}
        {doneToday.length > 0 && (
          <button className="mini task-done-toggle" onClick={() => setShowDone((v) => !v)}>
            {showDone ? "收起已完成" : `已完成 ${doneToday.length}`}
          </button>
        )}
        {showDone && doneToday.map((t) => (
          <div key={t.id} className="task-row done"><span>✓</span><span className="task-name">{t.text}</span></div>
        ))}
      </>
    ) : empty("今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00。")
  ) : groups.length ? (
    <div className="task-groups">
      {groups.map((g) => (
        <div key={g.key} className="task-group">
          <div className="task-group-head"><i style={{ background: g.accent }} />{g.name}<span>{g.tasks.length}</span></div>
          {list(g.tasks)}
        </div>
      ))}
    </div>
  ) : empty("还没有任务。");

  return (
    <section className={`task-panel${variant === "today" ? " task-panel-today" : ""}`} aria-label={variant === "today" ? "今日计划" : "任务"}>
      <div className="task-panel-head">
        <div className="task-panel-title">
          {variant === "today" ? "今日计划" : "任务"}
          <span className="muted">
            {variant === "today"
              ? planned.length ? `${planned.length} 条待办` : "今天没有计划"
              : `收件箱 ${inbox.length} · 今日 ${planned.length} · 全部 ${all.length}`}
          </span>
        </div>
        <div className="task-panel-tools">
          {variant === "grid" && (
            <button className="mini" onClick={() => setOpen((v) => !v)}>{open ? "收起" : "展开"}</button>
          )}
          <button className="mini accent" onClick={() => ui.focusQuickAdd()}>＋</button>
        </div>
      </div>

      {variant === "grid" && (
        <div className="task-tabs">
          <button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>收件箱 {inbox.length}</button>
          <button className={tab === "today" ? "on" : ""} onClick={() => setTab("today")}>今日计划 {planned.length}</button>
          <button className={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>全部 {all.length}</button>
        </div>
      )}

      {open && <div className="task-panel-body">{content}</div>}
    </section>
  );
}
```

- [ ] **Step 2: 加 TaskPanel 样式**

```css
.task-panel {
  flex-shrink: 0;
  margin: 16px 24px 0;
  padding: 10px 12px;
  background: var(--well);
  border: 1px solid var(--line);
  border-radius: 10px;
}
.task-panel-today { margin: 0 0 10px; }
.task-panel-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.task-panel-title { display: flex; align-items: baseline; gap: 8px; font-size: 13px; font-weight: 600; }
.task-panel-tools { display: flex; gap: 6px; }
.task-tabs { display: flex; gap: 4px; margin: 8px 0; flex-wrap: wrap; }
.task-tabs button {
  padding: 4px 8px;
  border: 1px solid var(--line);
  border-radius: 6px;
  background: transparent;
  color: var(--text-dim);
  font-size: 11px;
  cursor: pointer;
}
.task-tabs button.on { border-color: var(--run); color: var(--run); background: var(--accent-green-bg); }
.task-panel-body { max-height: 260px; overflow-y: auto; }
.task-list { display: flex; flex-direction: column; gap: 2px; }
.task-empty { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 2px; color: var(--text-muted); font-size: 11.5px; }
.task-groups { display: flex; flex-direction: column; gap: 8px; }
.task-group-head { display: flex; align-items: center; gap: 6px; padding: 2px; color: var(--text-dim); font-size: 11px; }
.task-group-head i { width: 7px; height: 7px; border-radius: 50%; }
.task-group-head span { margin-left: auto; font-family: var(--mono); }
.task-done-toggle { margin-top: 6px; }
.task-row.done { opacity: 0.55; }
.task-row.done .task-name { text-decoration: line-through; }
```

- [ ] **Step 3: 替换 TodayView 与 App**

`src/ui/TodayView.tsx`：

```tsx
import { TaskPanel } from "./TaskPanel";
...
        {isToday && <TaskPanel date={dateKey(dayStart)} variant="today" />}
```

删除 `PlanPanel` import。

`src/ui/App.tsx`：

- import 改为 `import { TaskPanel } from "./TaskPanel";`
- grid 视图：

```tsx
          {view === "grid" && (
            <div className="grid-view">
              <TaskPanel date={dateKey(now)} variant="grid" />
              <TileGrid asym={settings.layout === "asym"} />
            </div>
          )}
```

- 删除 `planFocus` state 和第一行「＋计划」按钮。
- `grid-view > .task-panel` 样式生效；更新 `grid-view > .plan` 为 `.task-panel`。

`src/ui/styles.css` 里把原来的：

```css
.grid-view > .plan {
  flex-shrink: 0;
  margin: 16px 24px 0;
}
```

改成：

```css
.grid-view > .task-panel {
  flex-shrink: 0;
  margin: 16px 24px 0;
}
```

- [ ] **Step 4: `UiApi.focusQuickAdd`**

`src/ui/hooks.ts` 的 `UiApi` 加：

```ts
  /** 聚焦顶部唯一加任务输入框 */
  focusQuickAdd(): void;
```

`src/ui/App.tsx` 的 `ui` 对象加：

```ts
      focusQuickAdd: () => {
        quickRef.current?.focus();
        quickRef.current?.select();
      },
```

- [ ] **Step 5: 删除旧 PlanPanel 与 smoke 更新**

```powershell
git rm src/ui/PlanPanel.tsx
```

`scripts/ui-smoke.mjs`：

- import `TaskPanel` 替代 `PlanPanel`。
- `Plan` 用例改为：

```js
     Plan: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: "2026-12-07", variant: "grid" }))),
     TodayPlan: () => renderToString(createElement(UiContext.Provider, { value: ui }, createElement(TaskPanel, { date: "2026-12-07", variant: "today" }))),
```

- 有数据列表加 `TodayPlan`。

- [ ] **Step 6: 验证并提交**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/ui-smoke.mjs
.\node_modules\.bin\vite.cmd build
```

```powershell
git add src/ui/TaskPanel.tsx src/ui/TodayView.tsx src/ui/App.tsx src/ui/hooks.ts src/ui/styles.css scripts/ui-smoke.mjs
git commit -m "feat(ui): 任务卡接入方块面板和今天页"
```

---

## Task 8：唯一加任务输入

**Files:**
- Modify: `src/ui/App.tsx`

- [ ] **Step 1: 替换 `addTaskFromText`**

`src/ui/App.tsx` 顶部加：

```ts
import { parseCaptureInput } from "../core/capture";
import { fmtPlanMin } from "../core/plan";
```

把 `addTaskFromText` 整个函数替换为：

```ts
  /** 唯一加任务入口：分类前缀 + 任务名 + 末尾时间/今天 + #备注。
   *  写时间/今天 → 今日计划；写分类 → 分类待办；都不写 → 收件箱。 */
  const addTaskFromText = useCallback(
    (raw: string): boolean => {
      const parsed = parseCaptureInput(raw, core.slots, dateKey(Date.now()));
      if (!parsed.ok) {
        if (parsed.error === "no-slot") toast(`没有这个编号的方块，当前编号 1–${core.slots.length}`);
        else toast("任务名不能为空");
        return false;
      }
      const task = core.addTask({
        text: parsed.text,
        note: parsed.note || undefined,
        categoryId: parsed.categoryId,
        plannedDate: parsed.plannedDate,
        plannedMin: parsed.plannedMin,
      });
      if (!task) {
        toast("添加失败，请重试");
        return false;
      }
      sfx.done();
      const slot = task.categoryId ? core.getSlot(task.categoryId) : undefined;
      if (task.plannedDate === dateKey(Date.now())) {
        toast(task.plannedMin != null ? `已排进今日 ${fmtPlanMin(task.plannedMin)}：${task.text}` : `已排进今日：${task.text}`);
      } else if (slot) {
        toast(`已归类到「${slot.name}」：${task.text}`);
      } else {
        toast(`已加入收件箱：${task.text}`);
      }
      return true;
    },
    [toast],
  );
```

- [ ] **Step 2: 更新占位文案**

顶部输入框：

```tsx
                placeholder="加任务：写作 · 1 写作 · 1 写作 14:00"
                title="回车加入收件箱/分类待办/今日计划（F2）"
```

- [ ] **Step 3: 验证并提交**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/core-smoke.mjs
node scripts/ui-smoke.mjs
```

手动检查：

- `预约体检` → 收件箱。
- `1 预约体检` → 1 号分类待办。
- `1 预约体检 14:00` → 今日 14:00。
- `预约体检 #资料` → 备注。
- 手机快速添加走同一个解析（`addTaskRef`）。

```powershell
git add src/ui/App.tsx
git commit -m "feat(ui): 统一加任务输入"
```

---

## Task 9：方块双区卡片

**Files:**
- Modify: `src/ui/Tile.tsx`
- Modify: `src/ui/styles.css`
- Modify: `scripts/ui-smoke.mjs`

- [ ] **Step 1: Tile 接入任务行**

`src/ui/Tile.tsx` 顶部：

```ts
import { TaskRow } from "./TaskRow";
```

`TileBody` 中加：

```tsx
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const tasks = core.tasksForCategory(slot.id);
  const shownTasks = tasksExpanded ? tasks : tasks.slice(0, 2);
```

头部 badge 改为：

```tsx
          <span className="tile-badge">
            {running ? (
              <>
                <i className="dot" />
                {previewing ? active!.itemName + " " : ""}
                {fmtDurShort(active!.accumulatedMs + elapsed)}
              </>
            ) : suspended ? (
              <>⏸ 挂起 {fmtDurShort(core.stack[stackIdx].accumulatedMs)}</>
            ) : (
              <>
                常用 {items.length}
                {tasks.length > 0 ? ` · 待办 ${tasks.length}` : ""}
              </>
            )}
          </span>
```

在 `</div>`（wheel 结束）之后、`tile-foot` 之前加入：

```tsx
        <div className={`tile-tasks${tasksExpanded ? " open" : ""}`}>
          {shownTasks.map((t) => (
            <TaskRow key={t.id} task={t} variant="tile" />
          ))}
          {tasks.length > 2 && (
            <button
              className="tile-more"
              onClick={(e) => {
                e.stopPropagation();
                setTasksExpanded((v) => !v);
              }}
            >
              {tasksExpanded ? "收起待办" : `还有 ${tasks.length - 2} 条 · 查看全部`}
            </button>
          )}
          {tasks.length === 0 && <div className="tile-tasks-empty">暂无待办</div>}
        </div>
```

- [ ] **Step 2: 双区样式与高度**

`src/ui/styles.css`：

```css
:root {
  --tile-h: 220px;
}
```

把 `.tile-tasks` 等加在 `.wheel` 之后：

```css
.tile-tasks {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 3px 10px 2px;
  border-top: 1px solid color-mix(in srgb, var(--line) 70%, transparent);
  max-height: 64px;
  overflow-y: auto;
}
.tile-tasks.open { max-height: 96px; }
.tile-tasks-empty {
  padding: 3px 0;
  font-size: 10.5px;
  color: var(--text-muted);
}
.tile-more {
  align-self: flex-start;
  padding: 2px 0;
  border: none;
  background: transparent;
  color: var(--text-dim);
  font-size: 10.5px;
  cursor: pointer;
}
.tile-more:hover { color: var(--text); }
@media (max-width: 900px) {
  .tile-tasks { max-height: 48px; }
  .tile-tasks .task-row:nth-child(n + 2) { display: none; }
  .tile-tasks.open .task-row { display: flex; }
  .tile-tasks.open { max-height: 96px; }
}
```

- [ ] **Step 3: 拆分模式不显示任务区**

`SpreadGroup` 保持只渲染常用动作；不要给 `SpreadGroup` 加 `TaskRow`。
如果 `Tile` 在 `spread !== "none"` 时不会渲染（本来如此），无需额外判断。

- [ ] **Step 4: smoke 加任务数据**

`scripts/ui-smoke.mjs` 的 `seed()` 在 `core.load(emptySnapshot())` 后加入：

```js
      core.addTask({ text: "写第3章习题", categoryId: "dev" });
      core.addTask({ text: "给老师发邮件" });
```

这样 `Grid` 渲染会覆盖双区 tile。

- [ ] **Step 5: 验证并提交**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/ui-smoke.mjs
.\node_modules\.bin\vite.cmd build
```

手动检查：

- 方块 tile 上半是滚轮，下半是待办。
- 任务行点名字/▶ 开始计时；点 ✓ 完成并消失。
- 常用动作没有左滑完成、没有「标记完成」菜单。
- 超过 2 条显示「还有 N 条」。

```powershell
git add src/ui/Tile.tsx src/ui/styles.css scripts/ui-smoke.mjs
git commit -m "feat(ui): 方块改为常用动作与待办双区"
```

---

## Task 10：导入改为创建任务

**Files:**
- Modify: `src/ui/Modals.tsx`

- [ ] **Step 1: 修改 ImportModal**

把标题/描述/保存文案改为：

```tsx
      title="导入任务"
      desc="直接从 Excel / WPS / 飞书粘贴。支持两列「分类 + 任务」，或每行一条纯任务。导入的任务会进入对应分类待办。"
      saveText={`导入 ${rows.length} 条任务`}
```

保存循环改为：

```tsx
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          let id = r.targetSlotId;
          if (id.startsWith("__NEW__:")) {
            const name = id.slice(8);
            if (!created.has(name)) {
              const p = PALETTE[core.slots.length % PALETTE.length];
              // 新分类至少留一个常用动作，避免 tile 没有任何可计时项
              created.set(name, core.addSlot({ name, accent: p.accent, accentBg: p.bg, items: ["其他"] }).id);
            }
            id = created.get(name)!;
          }
          if (core.tasks.some((t) => !t.done && t.text === r.task)) {
            skipped++;
            continue;
          }
          if (!core.addTask({ text: r.task, categoryId: id })) skipped++;
        }
```

Toast 改为：

```tsx
        ui.toast(
          skipped
            ? `导入 ${rows.length - skipped} 条任务，${skipped} 条与已有任务重名被跳过`
            : `已导入 ${rows.length} 条任务${created.size ? `，新建 ${created.size} 个分类` : ""}`,
        );
```

- [ ] **Step 2: 验证并提交**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/ui-smoke.mjs
```

```powershell
git add src/ui/Modals.tsx
git commit -m "feat(import): 导入任务创建任务而非常用动作"
```

---

## Task 11：README 与全量验证

**Files:**
- Modify: `README.md`

- [ ] **Step 1: 更新 README**

在操作表里加入/替换：

```md
| 加任务 | 顶部唯一输入框：`写作` 进收件箱；`1 写作` 进 1 号分类待办；`1 写作 14:00` 排进今日 14:00；`#备注` 可追加 |
| 收件箱 / 今日计划 | 方块面板顶部任务卡：收件箱 = 未归类未排期；今日 = 今天要做；全部 = 按分类查看 |
| 常用动作 | 方块里的跟练/看课等常用动作只计时，没有完成；在方块编辑里增删 |
| 任务 | 一次性的事，有完成；完成后从收件箱/计划/方块待办区移除并归档 |
| 导入任务 | 导入创建任务，按表格里的分类匹配方块 |
```

把原「今日计划」行改成新的任务卡说明。
把「手机外屏」行里的完成动作删掉，改成「手机快速添加创建任务；任务列表下一期」。

- [ ] **Step 2: 全量验证**

```powershell
.\node_modules\.bin\tsc.cmd --noEmit
node scripts/core-smoke.mjs
node scripts/ui-smoke.mjs
.\node_modules\.bin\vite.cmd build
cargo test --manifest-path src-tauri/Cargo.toml
```

预期全部退出码 0。

- [ ] **Step 3: 实机验收**

1. `预约体检` → 收件箱，方块 tile 不变。
2. `1 预约体检` → 1 号方块下半区出现待办，收件箱消失。
3. `1 预约体检 14:00` → 今日计划 14:00，方块待办显示时间。
4. 点任务名/▶ → 计时；无分类任务记录到「未分类」。
5. 任务与常用动作互相打断、恢复，栈项不串。
6. 常用动作左滑/长按无完成；任务 ✓ 后从方块和任务卡消失。
7. 导入 2 条任务 → 出现在对应分类待办，不增加常用动作。
8. 手机快速添加创建任务；手机无常用动作完成入口。
9. 删除分类/应用模板后任务分类正确。
10. 报表出现「未分类」。

- [ ] **Step 4: 提交**

```powershell
git add README.md
git commit -m "docs: 说明任务/收件箱/常用动作"
```

---

## 自查

- [x] spec 的每个概念都有对应任务：Task 类型、收件箱、今日计划、全部、未分类、双区 tile、无完成、导入任务、手机清理。
- [x] 类型名前后一致：`Task`、`tasks`、`taskId`、`UNCATEGORIZED_ID`、`UNCATEGORIZED_NAME`。
- [x] 任务计时沿用 `TapResult` 和现有打断/挂起语义。
- [x] 旧子项不迁移为任务；只迁移旧计划字段。
- [x] 常用动作完成入口在桌面、迷你条、手机三处都移除。
- [x] 每个任务都能单独运行验证并提交。

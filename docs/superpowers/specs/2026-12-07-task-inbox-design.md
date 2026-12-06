# TimeStack 任务层 / 收件箱 / 今日计划设计

日期：2026-12-07
状态：待复核
范围：桌面端（手机任务列表下一期）

## 1. 背景

当前模型里没有独立的「任务」概念：

- `Slot`（方块）既是分类，又是任务容器。
- `SubItem` 既像分类下的常用动作（看课、做题、跟练），又像一次性任务。
- 「计划」只是 `SubItem.plannedDate/plannedMin` 两个字段，不是独立的一层。
- 想排一件事，必须先把它塞进某个方块；它随后永久留在方块滚轮里。

结果是「加任务」和「排计划」变成两个并列输入框，计划卡既像命令栏又像列表，用户感知为「四不像」。

## 2. 目标

把时间管理拆成四个明确概念：

| 概念 | 回答的问题 | 例子 |
|---|---|---|
| 分类 / 方块 | 这件事算什么，用于统计复盘 | 课程学习、生活 |
| 常用动作 | 反复使用、直接点开始计时 | 看课、做题、午休 |
| 任务 | 具体、一次性要做的事 | 预约体检、写周报 |
| 计划 | 任务 + 日期（可选具体时间） | 周五 14:00 预约体检 |
| 收件箱 | 未归类、未排期的任务 | 刚想到的「给老师发邮件」 |

核心边界：

- 任务不进入方块滚轮，不污染常用动作。
- 常用动作不进入收件箱，不参与任务完成/归档。
- 任务可以没有分类、没有日期。
- 未分类任务可以直接计时，时间记到「未分类」。
- 顶部只保留一个加任务输入框。

## 3. 非目标

- 不做未来日期计划 UI（数据字段保留，先只支持今天）。
- 不做手机端任务列表 / 手机开始任务（下一期）。
- 不做常用动作和任务互相转换。
- 不做周期任务、重复任务、提醒。
- 不改现有时间轴、报表统计口径之外的部分。
- 不改账号隔离和配对协议。

## 4. 已确认决策

| 决策点 | 选择 |
|---|---|
| 模型层级 | 任务独立成层；方块里的子项保留为常用动作 |
| 收件箱定义 | 严格三层：未归类且未排期 = 收件箱 |
| 未归类任务计时 | 允许直接计时，记录到「未分类」 |
| 计划与任务关系 | 计划 = 任务 + 日期；任务可以没有计划 |
| 入口 | 只保留顶部一个加任务框 |
| 手机 | 桌面先做，手机下一期 |

## 5. 数据模型

### 5.1 新增 Task

`src/core/types.ts`：

```ts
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

常量：

```ts
export const UNCATEGORIZED_ID = "uncategorized";
export const UNCATEGORIZED_NAME = "未分类";
```

`uncategorized` 是伪分类，不存在于 `slots` 数组。

### 5.2 Snapshot

```ts
export interface Snapshot {
  slots: Slot[];
  tasks: Task[];
  active: ActiveTask | null;
  stack: StackEntry[];
  segments: Segment[];
  sessionSeq: number;
}
```

### 5.3 计时记录

```ts
export interface Segment {
  // ...现有字段
  /** 任务来源；常用动作片段没有这个字段 */
  taskId?: string;
}

export interface ActiveTask {
  // ...现有字段
  taskId?: string;
}

export interface StackEntry {
  // ...现有字段
  taskId?: string;
}
```

- 常用动作计时：`taskId` 不存在，行为与现在完全一致。
- 任务计时：`taskId` 有值；`slotId` 是任务分类或 `uncategorized`；`slotName` 是分类名或「未分类」。

### 5.4 保留字段

`SubItem.plannedDate/plannedMin` 不再被新计划 UI 使用，只在启动迁移时读取一次。迁移完成后从子项上删除这两个字段。

## 6. 加任务输入

### 6.1 顶部唯一入口

顶部保留现有 `quick` 输入框，删除独立的「＋计划」按钮和计划卡里的输入框/方块下拉/加入按钮。

占位文案：

```
加任务：写作 · 1 写作 · 1 写作 14:00
```

F2 仍然聚焦这个输入框。

### 6.2 语法

| 输入 | 结果 |
|---|---|
| `预约体检` | 收件箱，未分类、未排期 |
| `1 预约体检` | 归到 1 号分类，进入分类待办 |
| `课程学习 预约体检` | 按分类名归类，进入分类待办 |
| `1 预约体检 14:00` | 归到 1 号分类，排今天 14:00 |
| `预约体检 @14:00` | 未分类，排今天 14:00 |
| `预约体检 今天` | 未分类，排今天，不排具体时间 |
| `1 写周报 14:00 #资料` | 归类 1 号，排 14:00，备注「资料」 |

规则：

1. 不写分类 → `categoryId = null`，进收件箱或今日计划（取决于是否排期）。
2. 不写日期 → 不进计划。
3. 写了 `今天` / `@今天` → `plannedDate = 今天`，`plannedMin = null`。
4. 写了 `H:MM` / `@H:MM` → `plannedDate = 今天`，`plannedMin = H*60+MM`。
5. 非法时间（小时 > 23 / 分钟 > 59）按普通任务名处理。
6. `#备注` 可写多条，存到 `Task.note`，换行分隔。
7. 同名未完成任务复用并更新，不新建第二条。匹配顺序：同文本的未完成任务 → 更新分类/计划/备注。

### 6.3 解析顺序

新增纯函数 `src/core/capture.ts`：

```ts
export function parseCaptureInput(
  raw: string,
  slots: Slot[],
  todayKey: string,
): {
  ok: boolean;
  text: string;
  note: string;
  categoryId: string | null;
  plannedDate?: string;
  plannedMin?: number | null;
  error?: "empty" | "no-slot";
};
```

顺序：

1. `trim`，空串返回 `empty`。
2. 提取所有 `#备注`。
3. 从剩余文本末尾解析 `今天` / `@今天` / `@?H:MM`。
4. 解析开头分类：数字编号或分类名 → `categoryId`；编号不存在返回 `no-slot`。
5. 剩余文本作为任务名。
6. 任务名为空返回 `empty`。

### 6.4 不通过输入框添加常用动作

常用动作仍在方块编辑里维护。顶部输入框现在只创建任务，不再默认加到「正在计时的方块」或「第一个方块」。

## 7. 视图

### 7.1 方块面板任务卡

用 `TaskPanel` 替换现有 `PlanPanel`，放在方块网格上方。

`variant="grid"`：

- 三个筛选：`收件箱`、`今日计划`、`全部`。
- 默认选中「今日计划」。
- 每个筛选显示数量。
- 列表可折叠。

三个集合：

| 筛选 | 条件 |
|---|---|
| 收件箱 | `!done && categoryId === null && !plannedDate` |
| 今日计划 | `!done && plannedDate === 今天` |
| 全部 | `!done`，按分类分组；未分类任务放在「未分类」组 |

说明：

- 「全部」是查看视图，不是独立状态；同一任务可以同时出现在「今日计划」和「全部」。
- 未来日期的任务只出现在「全部」，行上显示日期标签；本期不提供未来日期排期入口。
- 分类组按 `slots` 顺序排列，「未分类」放在最后。

### 7.2 今天页

`TodayView` 使用 `TaskPanel variant="today"`：

- 只显示「今日计划」。
- 不显示收件箱和全部分类。
- 时间轴与现有记录列表不变。

### 7.3 方块 tiles

- 继续只显示常用动作。
- 任务不进入滚轮、不进入拆分方块。
- 正在计时的任务不要求对应某个 tile；状态条和任务行显示「进行中」。

## 8. 任务行交互

每行结构：

```
[分类 chip] [时间 chip] [任务名 / ▶] [今天] [✓] [×]
```

具体行为：

| 控件 | 行为 |
|---|---|
| 分类 chip | `<select>`：未分类 + 所有方块。改变 = 归类 / 取消归类 |
| 时间 chip | 点击展开 `<input type="time">`；空白 = 今天做但不排点 |
| 任务名 / ▶ | 开始计时；正在计时时再点 = 停止并按现有规则恢复挂起 |
| 今天 | 把任务排进今天，不排具体时间；已排今天则隐藏 |
| ✓ | 标记完成；如果正在计时，先停止并落盘 |
| ×（今日计划） | 移出今日计划，回到收件箱（未分类）或分类待办 |
| 收件箱 / 全部 | 不显示 ×；删除任务放在右键菜单，避免误删 |

右键菜单：

- ▶ 开始计时 / ⏹ 停止
- 今天做（不排点）
- 移出今日计划
- 删除任务

已完成任务：

- 今日计划支持「已完成 N」展开/收起。
- 收件箱和全部默认不显示已完成。

空状态：

- 收件箱：`收件箱是空的。在上方输入框写一件事，回车就先放这里。`
- 今日：`今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00。`
- 全部：`还没有任务。`

任务卡头部提供一个小的「＋」按钮，调用 `ui.focusQuickAdd()`，聚焦顶部输入框。空状态也可以放一个「去加任务」按钮。

## 9. 计时状态机

新增 `tapTask(taskId)`，复用现有 `TapResult`：

- 任务空闲、当前无计时 → 开始任务。
- 任务正在计时 → 停止；有挂起栈则自动恢复栈顶。
- 另一个任务/常用动作正在计时 → 把当前任务压栈，开始新任务。
- 任务与常用动作可以互相打断、互相恢复。
- 任务的短暂点击不做「原地改名」（`amend` 只保留给常用动作）。

开始任务时：

```ts
const task = getTask(taskId);
const category = task.categoryId ? getSlot(task.categoryId) : undefined;
active = {
  slotId: category?.id ?? UNCATEGORIZED_ID,
  slotName: category?.name ?? UNCATEGORIZED_NAME,
  itemName: task.text,
  taskId: task.id,
  note: task.note ?? "",
  // ...现有字段
};
```

规则：

- `pushCurrent` / `resumeEntry` / `commitActive` 都要保留 `taskId`。
- 任务完成后从活动状态停止；该任务的挂起栈条目一并移除。
- 删除任务前如果正在计时，先停止并落盘；删除操作进入 8 秒撤销。
- 删除分类时：
  - 该分类下的任务 `categoryId` 改成 `null`。
  - 正在计时/挂起的任务改用 `uncategorized`/「未分类」。
  - 不删除任务。
- 应用模板 `replaceSlots`：
  - 按旧分类名匹配新分类 id，重映射 `Task.categoryId`。
  - 匹配不到的分类设为 `null`。
  - 任务本身不删除、不改文本、不改计划。

## 10. 报表与统计

- 有分类任务：按分类统计，和现在一致。
- 未分类任务：`slotId = uncategorized`，`slotName = 未分类`。
- 报表新增「未分类」分组，使用灰色。
- 周目标只对真实分类生效，未分类没有目标。
- 历史片段不变；旧片段没有 `taskId` 也正常显示。
- 任务名继续作为片段的 `itemName`。

## 11. 迁移与兼容

### 11.1 旧快照

- `Snapshot.tasks` 缺失 → `[]`。
- `emptySnapshot()` 增加 `tasks: []`。
- `toSnapshot()` 包含 `tasks`。
- 撤销快照自动包含任务。

### 11.2 旧计划

启动 `load()` 时：

1. 扫描所有 `Slot.items` 中带 `plannedDate` 的子项。
2. 为每条创建一个 Task：
   - `text`、`note`、`done`、`doneAt`、`createdAt` 从子项复制。
   - `categoryId = slot.id`。
   - `plannedDate/plannedMin` 原样复制。
3. 从子项上删除 `plannedDate/plannedMin`。
4. 如果已有同文本、同分类、同计划日期的任务，跳过。
5. 记录自愈提示：`已把 N 条旧计划转为任务`。

常用动作本身保留，不删除。旧计划如果是某个常用动作，会出现「常用动作」和「同名任务」各一条；这是迁移的已知结果，用户可自行归档常用动作。

### 11.3 自愈

`load()` 额外校验：

- 丢弃 `id/text` 为空的 Task。
- `categoryId` 指向不存在的分类 → `null`。
- `plannedMin` 超出 0–1439 → `null`。
- 活动状态/挂起栈：
  - `slotId` 是真实分类或 `uncategorized` 时保留。
  - `taskId` 对应的任务不存在 → 移除该挂起条目；如果是活动任务，停止并清除。
  - 活动任务的 `categoryId` 指向已删除分类 → `slotId` 改为 `uncategorized`、`slotName` 改为「未分类」。
- 重复 Task id 合并。

## 12. 边界情况

| 情况 | 处理 |
|---|---|
| 任务未分类直接计时 | 记录 `未分类 / 任务名` |
| 任务归类后计时 | 记录分类 / 任务名 |
| 计时中改分类 | 当前片段保留旧分类快照；下次开始用新分类 |
| 计时中移出计划 | 不停止计时；只清 `plannedDate` |
| 计时中完成任务 | 先停止落盘，再标记完成 |
| 删除正在计时的任务 | 先停止落盘，再删除；8 秒可撤销 |
| 删除分类 | 任务转未分类；活动/挂起转未分类；不删任务 |
| 应用模板 | 任务按分类名重映射；匹配不到转未分类 |
| 同名任务 | 复用同文本未完成任务，更新分类/计划/备注 |
| 输入 `14:00` 但任务名为空 | 拒绝，提示任务名不能为空 |
| 输入非法时间 | 当普通文本 |
| 手机端 | 本期不显示任务列表；正在计时的任务名仍通过现有状态广播显示 |

## 13. 实现影响

预计修改：

- `src/core/types.ts`
  - `Task`、`Snapshot.tasks`、`Segment.taskId`、`ActiveTask.taskId`、`StackEntry.taskId`、未分类常量。
- `src/core/TimeStackCore.ts`
  - 任务 CRUD、计划、归类、`tapTask`、自愈、迁移、模板/分类删除联动、快照。
- `src/core/capture.ts`（新增）
  - `parseCaptureInput` 纯函数。
- `src/core/defaults.ts`
  - `emptySnapshot()` 增加 `tasks`。
- `src/core/plan.ts`
  - 可保留 `fmtPlanMin`；`parsePlanInput` 可被 `capture.ts` 复用或合并。
- `src/ui/TaskPanel.tsx`（新增，替代 `PlanPanel.tsx`）
  - 三筛选、任务行、归类 chip、时间 chip、完成、计划操作。
- `src/ui/TodayView.tsx`
  - 改用 `TaskPanel variant="today"`。
- `src/ui/App.tsx`
  - 唯一输入框解析任务；删除计划输入和「＋计划」按钮；`focusQuickAdd`；TaskPanel 接入。
- `src/ui/hooks.ts`
  - `UiApi.focusQuickAdd()`。
- `src/ui/styles.css`
  - 任务卡 tabs、任务行、分类 chip、空状态。
- `src/store/actions.ts`
  - 任务开始/完成/归类等 UI 动作。
- `scripts/core-smoke.mjs`
  - 任务、计划、计时、迁移、分类删除、模板重映射测试。
- `scripts/ui-smoke.mjs`
  - `TaskPanel` 渲染用例。
- `README.md`
  - 任务/收件箱/计划说明。

不修改：

- Rust 后端与手机协议（本期）。
- 账号隔离、配对、settings 持久化。
- 现有时间轴、报表基础结构。
- 常用动作的滚轮、拆分、拖拽行为。

## 14. 验收标准

1. 顶部只有一个加任务输入框；计划卡没有输入框、方块下拉和加入按钮。
2. `预约体检` 进入收件箱；`1 预约体检` 进入 1 号分类待办，收件箱为空；`1 预约体检 14:00` 进入今日 14:00。
3. 收件箱任务可以通过分类 chip 归类后离开收件箱；可以通过「今天」或时间 chip 进入今日计划。
4. 今日计划按时间排序；点任务名/▶ 开始计时；有分类记分类，无分类记「未分类」。
5. 任务与常用动作可以互相打断、挂起、恢复；栈项带 `taskId` 时不串任务。
6. 完成任务后从收件箱/计划/全部中消失；正在计时的任务先停止落盘。
7. 删除分类后任务变未分类；应用模板后任务按分类名重映射。
8. 旧计划迁移成任务；旧常用动作和历史片段不受影响。
9. 报表出现「未分类」分组。
10. `tsc --noEmit`、`core-smoke`、`ui-smoke`、`vite build`、`cargo test` 全部通过。

## 15. 分期

### 本期（桌面）

- 任务数据层 + 收件箱 + 今日计划 + 全部分类。
- 唯一加任务入口。
- 任务计时 + 未分类统计。
- 迁移、测试、README。

### 下一期（手机）

- 手机端任务列表：收件箱 / 今日。
- 手机开始/完成/归类任务。
- 手机状态广播增加任务列表。

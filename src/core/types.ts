/** TimeStack 核心数据模型：桌面端、手机端、未来的硬件屏共用 */

export const UNCATEGORIZED_ID = "uncategorized";
export const UNCATEGORIZED_NAME = "未分类";

export interface SubItem {
  id: string;
  text: string;
  /** 完成后从滚轮归档，不再显示 */
  done: boolean;
  source: "manual" | "import";
  createdAt: number;
  doneAt?: number;
  /** 快速加任务时用「#xxx」带上的备注；开始计时后随片段落盘 */
  note?: string;
  /** 备注最后写入/修改时间：新增备注时写入，改备注或附件时更新 */
  noteAt?: number;
  /** 计划日期（本地 YYYY-MM-DD）；有值表示计划在这一天做 */
  plannedDate?: string;
  /** 计划开始分钟（0-1439，本地墙上时间）；null 表示当天做但不排具体时间 */
  plannedMin?: number | null;
}

/** 每周重复：weekdays 用 ISO 编号，1=周一 … 7=周日 */
export interface TaskRecur {
  kind: "weekly";
  weekdays: number[];
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  /** Tauri 本地文件方案：附件目录下的文件名 */
  file?: string;
  thumb?: string;
  /** 浏览器 / 演示模式：直接内嵌 data URL */
  dataUrl?: string;
  thumbDataUrl?: string;
}

/** 任务内的检查清单条目：只服务于任务本身，不参与计时 */
export interface ChecklistItem {
  id: string;
  text: string;
  done: boolean;
  doneAt?: number;
}

export interface Task {
  id: string;
  text: string;
  /** 捕获时用 #备注 写入；开始计时后随片段落盘 */
  note?: string;
  /** 备注最后写入/修改时间 */
  noteAt?: number;
  /** 任务备注的图片附件 */
  attachments?: Attachment[];
  /** null = 未分类 */
  categoryId: string | null;
  /** 计划日期（本地 YYYY-MM-DD）；不排期则不存在 */
  plannedDate?: string;
  /** 计划开始分钟（0-1439）；null = 当天做但不排具体时间 */
  plannedMin?: number | null;
  /** 截止日期（本地 YYYY-MM-DD，只到天）；与 plannedDate / plannedMin 完全独立 */
  dueDate?: string;
  /** 预计耗时（分钟）；null = 没估 */
  estimateMin?: number | null;
  /** 完成后冻结的实际耗时（毫秒）；未完成或用旧数据时按片段实时算 */
  actualMs?: number;
  /** 到点提醒：false = 手动关闭；未设置且排了时间则默认开启 */
  remind?: boolean;
  /** 最近一次提醒发出的实际时间；用于跨重启去重 */
  remindedAt?: number;
  /** 每周重复：完成时自动生成下一条 */
  recur?: TaskRecur;
  /** 跨方块的项目维度：一条任务可带多个标签，不替代分类 */
  tags?: string[];
  /** 子任务 / 检查清单 */
  checklist?: ChecklistItem[];
  /** 依赖的任务 id：被依赖的任务没完成时，这条任务不能开始计时 */
  dependsOn?: string[];
  /** Jira 工单 key（如 ABC-123）；只读导入的任务才有 */
  jiraKey?: string;
  done: boolean;
  doneAt?: number;
  createdAt: number;
}

export interface Slot {
  id: string;
  name: string;
  accent: string;
  accentBg: string;
  /** 大格：占 2×2（旧字段，配合旧布局设置使用；新选择请写 size） */
  isMajor: boolean;
  /** 宽版：占 2 列 × 1 行；与 isMajor 互斥 */
  wide?: boolean;
  /** 显式尺寸：新界面选择后写入，优先于旧的 isMajor/wide */
  size?: "normal" | "wide" | "tall" | "large";
  /** 每周目标分钟数，null 表示不设目标 */
  weeklyGoalMin: number | null;
  /** 子项拆分展示：none=单个滚轮方块；h=拆成横排独立方块；v=拆成竖排独立方块 */
  spread: "none" | "h" | "v";
  items: SubItem[];
  index: number;
}

export interface Segment {
  id: string;
  startMs: number;
  endMs: number;
  slotId: string;
  /** 名称快照：方块改名或删除后历史记录不乱 */
  slotName: string;
  itemName: string;
  /** 被打断后恢复的片段共用同一个 session */
  sessionId: string;
  note: string;
  /** 备注最后写入/修改时间（文字或图片任一存在时才有） */
  noteAt?: number;
  attachments?: Attachment[];
  /** 任务来源；常用动作片段没有这个字段 */
  taskId?: string;
  /** 预留给 AI 模块（分类、扩写结果等），核心状态机不读不写 */
  aiMeta?: Record<string, unknown>;
}

export interface ActiveTask {
  slotId: string;
  slotName: string;
  itemName: string;
  sessionId: string;
  startMs: number;
  /** 同一 session 之前片段的累计时长 */
  accumulatedMs: number;
  note: string;
  /** 备注最后写入/修改时间 */
  noteAt?: number;
  attachments?: Attachment[];
  /** 本次运行前的挂起开始时刻（供恢复横幅显示「挂起了多久」）；直接点开的不存在 */
  suspendedAt?: number;
  /** 任务来源；常用动作没有这个字段 */
  taskId?: string;
}

export interface StackEntry {
  slotId: string;
  slotName: string;
  itemName: string;
  sessionId: string;
  accumulatedMs: number;
  /** 挂起开始时刻：恢复时算「挂起了多久」，也用于 UI 排序 */
  suspendedAt?: number;
  /** 任务来源；常用动作没有这个字段 */
  taskId?: string;
  /** 挂起时的备注快照，恢复后继续带到片段 */
  note?: string;
  /** 备注最后写入/修改时间 */
  noteAt?: number;
  attachments?: Attachment[];
}

/** 提醒（原闹钟）：纯到点响，不记时长，与任务/片段无关 */
export type AlarmRepeat =
  | { kind: "once"; /** 本地 YYYY-MM-DD */ date: string }
  | { kind: "daily" }
  | { kind: "weekdays"; weekdays: number[] }
  | { kind: "interval"; /** 每 N 天 */ days: number; /** 起算日，本地 YYYY-MM-DD */ anchor: string };

export interface Alarm {
  id: string;
  title: string;
  /** 0-1439 */
  minute: number;
  repeat: AlarmRepeat;
  enabled: boolean;
  /** 最近一次响的日期键；周期提醒当天去重，一次性提醒响完由 checkAlarms 自动关闭 */
  lastFiredDate?: string;
  /** 已到点、等待用户处理；有值就常驻提醒卡，重启也不丢 */
  pendingAt?: number;
  /** 已点「延后」的时间；到点后重新进入 pending */
  snoozeUntil?: number;
  createdAt: number;
}

/** 专注模式：倒计时结束前尽量只做一件事；与计时相互独立，可绑定一条任务 */
export interface FocusState {
  startedAt: number;
  endsAt: number;
  plannedMin: number;
  /** 绑定任务时显示任务名；不绑定则用自定义名称 */
  taskId?: string;
  label: string;
  /** 专注期间切走次数（开始别的任务 / 方块） */
  interruptCount: number;
}

/** 已结束的专注段，供日报/周报统计 */
export interface FocusSession {
  id: string;
  label: string;
  taskId?: string;
  startedAt: number;
  endedAt: number;
  plannedMin: number;
  interruptCount: number;
  /** 是否跑满计划时长（提前结束为 false） */
  completed: boolean;
}

export interface Snapshot {
  slots: Slot[];
  tasks?: Task[];
  alarms?: Alarm[];
  active: ActiveTask | null;
  stack: StackEntry[];
  segments: Segment[];
  sessionSeq: number;
  focus?: FocusState | null;
  focusSessions?: FocusSession[];
}

export type TapResult =
  | { type: "noop" }
  | { type: "start"; active: ActiveTask }
  | { type: "interrupt"; interrupted: ActiveTask; active: ActiveTask }
  | { type: "stop"; finished: Segment | null }
  | { type: "stop_and_resume"; finished: Segment | null; resumed: ActiveTask }
  | { type: "resume"; active: ActiveTask }
  | { type: "suspend"; suspended: StackEntry; resumed: ActiveTask | null }
  | { type: "amend"; oldName: string; newName: string }
  | { type: "blocked"; task: Task; by: Task[] }
  | { type: "split"; oldName: string; newName: string; finished: Segment | null; active: ActiveTask };

export interface BackfillPlan {
  mode: "free" | "adjacent_split" | "fill_gap" | "gap_capped" | "gap_plus_borrow";
  effectiveMin: number;
  borrowMin: number;
  prev: Segment | null;
  gapMin: number;
  maxBorrowMin: number;
  canBorrowOverGap: boolean;
  capped: boolean;
  hint: string;
}

export interface Stats {
  totalMs: number;
  maxFocusMs: number;
  interruptCount: number;
  bySlot: Map<string, number>;
  segmentCount: number;
}

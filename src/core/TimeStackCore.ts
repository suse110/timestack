import {
  ActiveTask,
  Alarm,
  Attachment,
  BackfillPlan,
  ChecklistItem,
  FocusSession,
  FocusState,
  Segment,
  Slot,
  Snapshot,
  StackEntry,
  Stats,
  SubItem,
  TapResult,
  Task,
  TaskRecur,
  UNCATEGORIZED_ID,
  UNCATEGORIZED_NAME,
} from "./types";
import { MIN, addDays, dateKey, fmtClock } from "./format";
import { isTaskOverdueAt, daysBetweenKeys, addDaysToKey, nextOccurrenceKey, nextWeekdayOnOrAfter, reminderEnabled } from "./plan";
import { clipRestToWorkWindows, isRestSegment } from "./workTime";
import { countInterrupts } from "./insight";
import { alarmRepeatEqual, alarmRepeatOccursOn, isValidAlarmRepeat } from "./alarms";

export const uid = (prefix = ""): string =>
  prefix + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

const SHORT_TAP_MS = 5_000;
const AMEND_WINDOW_MS = MIN;
const MAX_STACK = 4;
/** 与上一条间隔不超过这个值，视为「上一条忘按停就直接开始了当前事」 */
const ADJACENT_GAP_MS = 2 * MIN;
/** 单级撤销的保留窗口：与 cike-timer 一致，用「可撤销」替代「弹确认框」 */
const UNDO_WINDOW_MS = 8_000;
/** 提醒错过了精确分钟时的补偿窗口：睡醒/重启后 2 小时内仍补响 */
const ALARM_GRACE_MS = 2 * 60 * MIN;
const MAX_TAGS = 12;
const MAX_TAG_LEN = 20;
const MAX_CHECKLIST = 100;

export type Listener = () => void;

/**
 * 纯状态机：不依赖 React、Tauri、存储。
 * 输入事件，输出新状态；所有时间戳由调用方注入的 now() 提供。
 */
export class TimeStackCore {
  slots: Slot[] = [];
  tasks: Task[] = [];
  alarms: Alarm[] = [];
  active: ActiveTask | null = null;
  stack: StackEntry[] = [];
  segments: Segment[] = [];
  sessionSeq = 0;
  focus: FocusState | null = null;
  focusSessions: FocusSession[] = [];
  /** 最近一次破坏性操作的快照（单级撤销） */
  private undoState: { snap: Snapshot; label: string; at: number } | null = null;
  /** load() 时自愈修复了什么，供 UI 提示「数据为什么变了」 */
  sanitizeNotes: string[] = [];
  /** 每次状态变化自增，供 React 的 useSyncExternalStore 使用 */
  version = 0;
  /** 只在「数据」变化时自增；纯粹改展示位置（滚轮）不涨 */
  dataVersion = 0;
  /** 下一次 emit 不涨 dataVersion */
  private localOnly = false;
  /** 仅当 segments 数组内容变化时自增（push/删/改时间），用于让 segments 统计缓存失效 */
  segmentsEpoch = 0;

  /**
   * 片段查询索引：startMs 升序引用 + 前缀最大 endMs + 按 taskId 分组。
   * 10w 条只在 segmentsEpoch 变化时重建一次，之后区间查询是「二分 + 只扫命中项」。
   * 取代了旧的按 startMs 无上限缓存——那个每翻一个日期就缓存近 10w 条引用，越翻越占内存。
   */
  private _rangeIndex: {
    epoch: number;
    /** 通常直接复用 this.segments 本身（构造时已保证按 startMs 有序）；乱序数据才另排一份 */
    order: readonly Segment[];
    /** prefixMaxEnd[i] = order[0..i].endMs 的最大值：用来一次跳过整段都不相交的前缀 */
    prefixMaxEnd: Float64Array;
    byTask: Map<string, Segment[]>;
  } | null = null;

  /** taskId → 已落盘片段总耗时：10w 条只扫一次，taskActualMs 从 O(n) 变 O(1) */
  private _taskMsCache: { epoch: number; map: Map<string, number> } | null = null;
  private taskMsMap(): Map<string, number> {
    if (this._taskMsCache && this._taskMsCache.epoch === this.segmentsEpoch) return this._taskMsCache.map;
    const map = new Map<string, number>();
    // 复用区间索引里的分组，省掉一次 10w 条全扫
    for (const [taskId, list] of this.rangeIndex().byTask) {
      let sum = 0;
      for (const seg of list) sum += seg.endMs - seg.startMs;
      map.set(taskId, sum);
    }
    this._taskMsCache = { epoch: this.segmentsEpoch, map };
    return map;
  }

  /** 变脏的 segment id：存盘时只发这些，不再每次重写 10w 条。undefined 表示全部重发（load/大范围编辑）。 */
  private dirtySegmentIds: Set<string> | null = new Set();

  /** id → 当前对象：O(1) 查找，取代对 10 万条数组的线性扫描（最近片段在尾部，正向 find 最坏 ~17ms） */
  private segIndex = new Map<string, Segment>();

  private rebuildSegIndex() {
    this.segIndex = new Map<string, Segment>();
    for (const s of this.segments) this.segIndex.set(s.id, s);
  }

  /**
   * 全表替换的唯一入口：冻结新数组 + 重建 id 索引 + 登记已净化。
   * 调用方随后各自 bumpSegments 维护脏标记语义。
   */
  private replaceSegments(arr: Segment[]) {
    Object.freeze(arr);
    this.segments = arr;
    this.rebuildSegIndex();
    this.sanitizedSegArrays.add(arr);
  }

  /** 按 id 取片段：走索引，O(1)。找不到返回 undefined。 */
  private findSegment(id: string): Segment | undefined {
    return this.segIndex.get(id);
  }

  /** 已通过自愈（有序、无重复、字段合法）的 segments 数组：undo 恢复时直接共享，跳过全量扫描 */
  private sanitizedSegArrays = new WeakSet<Segment[]>();

  private bumpSegments(ids?: string[]) {
    this.segmentsEpoch++;
    if (ids === undefined) {
      this.dirtySegmentIds = null; // 全部重发
    } else if (this.dirtySegmentIds) {
      for (const id of ids) this.dirtySegmentIds.add(id);
    }
    // 维持不变量：this.segments 永远冻结（元素在创建/加载时已各自冻结）。
    // Object.freeze 对数组本身是 O(1)，10 万条无成本。
    Object.freeze(this.segments);
  }

  /* ---------------------------------------------------------------- */
  /* 片段 COW（写时复制）基建                                           */
  /*                                                                   */
  /* 不变量：this.segments 与其中每个元素永远冻结。所有修改都必须走下面  */
  /* 的 helper 生成新数组/新对象；任何绕过它们的原地写（push/sort/改字段）*/
  /* 都会在 strict mode 下当场抛错，而不是静默污染 undo 快照。           */
  /* 这是 undo 检查点能按引用共享 segments（免去 10 万条全量序列化）的前提。*/
  /* ---------------------------------------------------------------- */

  /** 生成一个片段的修改副本：patch 里值为 undefined 的字段会被真正删除（与 delete 语义一致） */
  private segCopy(r: Segment, patch: Partial<Segment>): Segment {
    const next = { ...r } as Record<string, unknown>;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    return Object.freeze(next) as unknown as Segment;
  }

  /** 替换单个片段（COW）：fork 一次数组，替换目标元素；返回替换后的新对象 */
  private patchSegment(id: string, patch: Partial<Segment>): Segment | null {
    return this.patchSegments([{ id, patch }]).get(id) ?? null;
  }

  /** 批量替换片段（COW）：一次 fork 数组；map 途中就地捕获结果，不二次扫描；返回 id → 新对象 */
  private patchSegments(patches: { id: string; patch: Partial<Segment> }[]): Map<string, Segment> {
    if (!patches.length) return new Map();
    const byId = new Map(patches.map((p) => [p.id, p.patch]));
    const out = new Map<string, Segment>();
    const arr = this.segments.map((r) => {
      const patch = byId.get(r.id);
      if (!patch) return r;
      const next = this.segCopy(r, patch);
      out.set(r.id, next);
      return next;
    });
    this.segments = arr;
    Object.freeze(arr);
    this.sanitizedSegArrays.add(arr);
    for (const [id, next] of out) this.segIndex.set(id, next);
    this.bumpSegments(patches.map((p) => p.id));
    return out;
  }

  /** 追加片段（COW）：元素就地冻结后挂到新数组上，并登记 id 索引 */
  private appendSegments(recs: Segment[]) {
    if (!recs.length) return;
    for (const r of recs) if (!Object.isFrozen(r)) Object.freeze(r);
    this.segments = this.segments.concat(recs);
    this.sanitizedSegArrays.add(this.segments);
    for (const r of recs) this.segIndex.set(r.id, r);
    this.bumpSegments(recs.map((r) => r.id));
  }

  /** 原地排序的 COW 替代：元素引用不变，只换数组；不改内容，不动脏标记 */
  private sortSegments() {
    const arr = this.segments.slice().sort((a, b) => a.startMs - b.startMs);
    Object.freeze(arr);
    this.segments = arr;
    this.sanitizedSegArrays.add(arr);
  }

  /** 测试 / 导入场景：整表替换片段（内部走冻结 + 排序 + 索引重建，维持 COW 不变量；不供 UI 调用） */
  seedSegments(recs: Segment[]) {
    this.replaceSegments(recs.map((r) => (Object.isFrozen(r) ? r : Object.freeze({ ...r }))));
    this.sortSegments();
    this.bumpSegments();
  }

  /** 取出需要存盘的 segments（增量），不清空脏标记。返回 null 表示全部重发。 */
  getDirtySegments(): Segment[] | null {
    if (this.dirtySegmentIds === null) return null;
    if (this.dirtySegmentIds.size === 0) return [];
    const out: Segment[] = [];
    for (const seg of this.segments) if (this.dirtySegmentIds.has(seg.id)) out.push(seg);
    return out;
  }

  /** 存盘成功后清空脏标记（失败时保留，下次重试仍会发）。 */
  clearDirtySegments() {
    this.dirtySegmentIds = new Set();
  }

  /** 任务 / 提醒版本：任何修改自增。存盘时对比，没变就不发对应字段（Rust 端跳过整表同步）。 */
  tasksEpoch = 0;
  alarmsEpoch = 0;
  private bumpTasks() { this.tasksEpoch++; }
  private bumpAlarms() { this.alarmsEpoch++; }

  private listeners = new Set<Listener>();

  constructor(private now: () => number = () => Date.now()) {}

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getVersion = (): number => this.version;
  /** 只反映「数据」变化：滚轮改展示位置这类不动数据的操作不涨，重视图据此跳过重渲染 */
  getDataVersion = (): number => this.dataVersion;

  private emit() {
    this.version += 1;
    if (!this.localOnly) this.dataVersion += 1;
    this.localOnly = false;
    this.listeners.forEach((fn) => fn());
  }

  /** 撤回快照只保留 8 秒；备注时间也随快照一起回滚 */
  private stampNoteAt(rec: { note?: string; attachments?: Attachment[]; noteAt?: number }) {
    const hasContent = !!rec.note?.trim() || (rec.attachments?.length ?? 0) > 0;
    if (hasContent) rec.noteAt = this.now();
    else delete rec.noteAt;
  }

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
            noteAt: item.note ? item.noteAt ?? (item.createdAt || this.now()) : undefined,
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

  /** 校验截止日期：只接受合法的本地 YYYY-MM-DD；否则返回 undefined（当作没设） */
  private cleanDueDate(v?: string | null): string | undefined {
    if (typeof v !== "string") return undefined;
    return /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(`${v}T00:00:00`).getTime())
      ? v
      : undefined;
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
      const actualMs =
        typeof t.actualMs === "number" && Number.isFinite(t.actualMs) && t.actualMs >= 0
          ? Math.round(t.actualMs)
          : undefined;
      const recur =
        t.recur?.kind === "weekly" && Array.isArray(t.recur.weekdays)
          ? (() => {
              const days = [...new Set(t.recur!.weekdays.filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort(
                (a, b) => a - b,
              );
              return days.length ? ({ kind: "weekly", weekdays: days } as TaskRecur) : undefined;
            })()
          : undefined;
      const remind = t.remind === false ? false : undefined;
      const dueDate = this.cleanDueDate(t.dueDate);
      const remindedAt =
        typeof t.remindedAt === "number" && Number.isFinite(t.remindedAt) && t.remindedAt > 0
          ? Math.round(t.remindedAt)
          : undefined;
      const noteAt =
        typeof t.noteAt === "number" && Number.isFinite(t.noteAt) && t.noteAt > 0
          ? Math.round(t.noteAt)
          : undefined;
      const tags = this.normalizeTags(t.tags);
      const checklist = Array.isArray(t.checklist)
        ? t.checklist
            .filter((it) => it && typeof it.id === "string" && it.id && typeof it.text === "string" && it.text.trim())
            .slice(0, MAX_CHECKLIST)
            .map((it) => ({
              id: it.id,
              text: it.text.trim(),
              done: !!it.done,
              doneAt:
                it.done && typeof it.doneAt === "number" && Number.isFinite(it.doneAt) && it.doneAt > 0
                  ? Math.round(it.doneAt)
                  : undefined,
            }))
        : undefined;
      const dependsOn =
        Array.isArray(t.dependsOn) && t.dependsOn.length
          ? [...new Set(t.dependsOn.filter((x) => typeof x === "string" && x && x !== t.id))]
          : undefined;
      out.push({
        ...t,
        text: t.text.trim(),
        categoryId,
        plannedDate,
        plannedMin,
        dueDate,
        actualMs,
        recur,
        remind,
        remindedAt,
        noteAt,
        tags: tags.length ? tags : undefined,
        checklist: checklist?.length ? checklist : undefined,
        dependsOn,
        done: !!t.done,
      });
    }
    // 依赖自愈：只保留仍存在的任务；去掉会形成环的边
    const byId = new Map(out.map((t) => [t.id, t]));
    const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
      if (from === target) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      const deps = byId.get(from)?.dependsOn ?? [];
      return deps.some((d) => reaches(d, target, seen));
    };
    for (const t of out) {
      if (!t.dependsOn) continue;
      const kept: string[] = [];
      for (const dep of t.dependsOn) {
        if (!byId.has(dep) || kept.includes(dep)) continue;
        // 当前图里 dep 已经能回到 t → 再加这条边就成环
        if (reaches(dep, t.id)) continue;
        kept.push(dep);
      }
      if (kept.length) t.dependsOn = kept;
      else delete t.dependsOn;
    }
    return out;
  }

  /** 标签规范化：去 #、去空、去重、限长限量 */
  private normalizeTags(raw?: string[]): string[] {
    if (!Array.isArray(raw)) return [];
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v !== "string") continue;
      const tag = v.trim().replace(/^#+/, "").slice(0, MAX_TAG_LEN);
      if (!tag || out.includes(tag)) continue;
      out.push(tag);
      if (out.length >= MAX_TAGS) break;
    }
    return out;
  }

  load(snapshot: Snapshot) {
    const notes: string[] = [];
    this.slots = snapshot.slots ?? [];
    const slotIds = new Set(this.slots.map((s) => s.id));
    this.tasks = snapshot.tasks ?? [];
    this.alarms = this.sanitizeAlarms(snapshot.alarms ?? []);
    const migrated = this.migrateLegacyPlans();
    if (migrated) notes.push(`已把 ${migrated} 条旧计划转为任务`);
    this.tasks = this.sanitizeTasks(this.tasks, slotIds);
    this.bumpTasks(); // sanitize 可能改过任务，确保落盘
    this.stack = snapshot.stack ?? [];
    this.segments = snapshot.segments ?? [];
    this.bumpSegments();
    this.dirtySegmentIds = new Set(); // 刚从库里读出来，全部已持久化，无需重发
    this.sessionSeq = snapshot.sessionSeq ?? 0;
    this.focusSessions = Array.isArray(snapshot.focusSessions)
      ? snapshot.focusSessions.filter(
          (f) =>
            f &&
            typeof f.id === "string" &&
            typeof f.startedAt === "number" &&
            typeof f.endedAt === "number" &&
            f.endedAt >= f.startedAt,
        )
      : [];
    // 专注：结束时间已过的直接收尾，避免重启后永远停在 00:00
    this.focus = null;
    const rawFocus = snapshot.focus;
    if (
      rawFocus &&
      typeof rawFocus.startedAt === "number" &&
      typeof rawFocus.endsAt === "number" &&
      rawFocus.endsAt > rawFocus.startedAt &&
      rawFocus.startedAt <= this.now()
    ) {
      if (rawFocus.endsAt <= this.now()) {
        this.focusSessions.push({
          id: uid("fs_"),
          label: rawFocus.label || "专注",
          taskId: rawFocus.taskId,
          startedAt: rawFocus.startedAt,
          endedAt: rawFocus.endsAt,
          plannedMin: Math.max(1, Math.round(rawFocus.plannedMin || (rawFocus.endsAt - rawFocus.startedAt) / MIN)),
          interruptCount: Math.max(0, Math.round(rawFocus.interruptCount || 0)),
          completed: true,
        });
      } else {
        this.focus = {
          startedAt: rawFocus.startedAt,
          endsAt: rawFocus.endsAt,
          plannedMin: Math.max(1, Math.round(rawFocus.plannedMin || (rawFocus.endsAt - rawFocus.startedAt) / MIN)),
          taskId: rawFocus.taskId,
          label: rawFocus.label || "专注",
          interruptCount: Math.max(0, Math.round(rawFocus.interruptCount || 0)),
        };
      }
    }

    // 自愈 1：片段层——丢弃无效/重复片段，重叠时保留早段、裁掉晚段的重叠部分。
    // COW：需要修正的片段生成新对象（原对象可能被 undo 快照按引用共享），其余原样保留。
    // 快路径：数组已净化过（undo 恢复共享引用），直接跳过 10 万条扫描。
    const alreadySanitized = this.sanitizedSegArrays.has(this.segments);
    let ordered = this.segments;
    if (!alreadySanitized) {
      let sorted = true;
      for (let i = 1; i < ordered.length; i++) {
        if (ordered[i - 1].startMs > ordered[i].startMs) {
          sorted = false;
          break;
        }
      }
      if (!sorted) ordered = ordered.slice().sort((a, b) => a.startMs - b.startMs);
    }
    const seen = new Set<string>();
    const segs: Segment[] = [];
    let segsChanged = false;
    for (const r of ordered) {
      if (alreadySanitized) {
        segs.push(r);
        continue;
      }
      if (typeof r?.startMs !== "number" || typeof r?.endMs !== "number" || r.endMs <= r.startMs) {
        notes.push(`丢弃无效片段「${r?.itemName ?? "?"}」`);
        segsChanged = true;
        continue;
      }
      if (seen.has(r.id)) {
        notes.push(`合并重复片段「${r.itemName}」`);
        segsChanged = true;
        continue;
      }
      seen.add(r.id);
      let cur = r;
      if (cur.noteAt !== undefined && (!Number.isFinite(cur.noteAt) || cur.noteAt <= 0)) {
        cur = this.segCopy(cur, { noteAt: undefined });
        segsChanged = true;
      } else if (typeof cur.noteAt === "number" && cur.noteAt !== Math.round(cur.noteAt)) {
        cur = this.segCopy(cur, { noteAt: Math.round(cur.noteAt) });
        segsChanged = true;
      }
      const prev = segs[segs.length - 1];
      if (prev && cur.startMs < prev.endMs) {
        if (cur.endMs <= prev.endMs) {
          notes.push(`移除被覆盖的片段「${cur.itemName}」`);
          segsChanged = true;
          continue;
        }
        cur = this.segCopy(cur, { startMs: prev.endMs });
        notes.push(`裁剪重叠片段「${cur.itemName}」`);
        segsChanged = true;
      }
      segs.push(cur);
    }
    // 从库里新读出的对象在此冻结（undo 按引用共享的前提）；冻结已冻结对象是无操作，无需逐个 isFrozen
    for (const s of segs) if (!alreadySanitized) Object.freeze(s);
    this.replaceSegments(segs);
    this.sanitizedSegArrays.add(segs);
    // 自愈真的改了片段才要求全量重发；没改就保持「无需重发」，避免启动后第一次存盘又传 10w 条
    this.bumpSegments(segsChanged ? undefined : []);

    // 自愈 2：挂起栈——引用已删除方块/任务的条目移除；任务栈项允许未分类
    const validSlotIds = new Set([...slotIds, UNCATEGORIZED_ID]);
    const stackBefore = this.stack.length;
    this.stack = this.stack.flatMap((e) => {
      if (!e) return [];
      if (e.taskId && this.getTask(e.taskId)) {
        return validSlotIds.has(e.slotId) ? [e] : [{ ...e, slotId: UNCATEGORIZED_ID, slotName: UNCATEGORIZED_NAME }];
      }
      return validSlotIds.has(e.slotId) ? [e] : [];
    });
    if (this.stack.length !== stackBefore) notes.push(`移除 ${stackBefore - this.stack.length} 条失效挂起`);

    // 自愈 3：计时状态——任务/方块没了就落空或转未分类；开始时间在未来则拉回现在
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
    if (this.active && this.active.startMs > this.now()) {
      this.active.startMs = this.now();
      notes.push("修正异常的开始时间");
    }

    this.sanitizeNotes = notes;
    this.emit();
  }

  toSnapshot(): Snapshot {
    return {
      slots: this.slots,
      tasks: this.tasks,
      alarms: this.alarms,
      active: this.active,
      stack: this.stack,
      segments: this.segments,
      sessionSeq: this.sessionSeq,
      focus: this.focus,
      focusSessions: this.focusSessions,
    };
  }

  /* ------------------------------------------------------------------ */
  /* 撤销                                                                */
  /* ------------------------------------------------------------------ */

  /** 破坏性操作前调用：记快照，8 秒内可 undo() */
  private snapshotUndoable(label: string) {
    // segments 走结构共享：数组与元素均已冻结（见 COW 基建），undo 前不可能被原地改写。
    // 其余实体量小（当前量级 <10ms），深拷贝保证后续 in-place 修改不影响快照。
    // 10 万段全量 JSON 序列化的做法已在 2026-12 移除（每次交互 64–106ms + 250MB Heap 峰值）。
    const snap: Snapshot = {
      slots: JSON.parse(JSON.stringify(this.slots)),
      tasks: JSON.parse(JSON.stringify(this.tasks)),
      alarms: JSON.parse(JSON.stringify(this.alarms)),
      active: this.active ? { ...this.active } : null,
      stack: JSON.parse(JSON.stringify(this.stack)),
      segments: this.segments,
      sessionSeq: this.sessionSeq,
      focus: this.focus ? { ...this.focus } : null,
      focusSessions: this.focusSessions.map((f) => ({ ...f })),
    };
    this.undoState = { snap, label, at: this.now() };
  }

  /** 当前可撤销的操作；过了窗口返回 null（UI 轮询这个来显示倒计时） */
  peekUndo(): { label: string; at: number } | null {
    if (!this.undoState || this.now() - this.undoState.at > UNDO_WINDOW_MS) return null;
    return { label: this.undoState.label, at: this.undoState.at };
  }

  /** 撤销最近一次破坏性操作，返回操作名；不可撤销时返回 null */
  undo(): string | null {
    const u = this.undoState;
    if (!u || this.now() - u.at > UNDO_WINDOW_MS) return null;
    const keep = this.sanitizeNotes;
    this.load(u.snap); // 快照本身是合法状态，不会引入新的自愈说明
    this.sanitizeNotes = keep;
    // load() 会清掉脏标记；撤销是把内存恢复到旧状态，下次存盘必须全量重发
    this.bumpSegments();
    this.undoState = null;
    return u.label;
  }

  /* ------------------------------------------------------------------ */
  /* 查询                                                                */
  /* ------------------------------------------------------------------ */

  getSlot(slotId: string): Slot | undefined {
    return this.slots.find((s) => s.id === slotId);
  }

  /** 滚轮里可见的未完成子项 */
  visibleItems(slot: Slot): SubItem[] {
    return slot.items.filter((it) => !it.done);
  }

  /** 某天计划里的子项（含已完成，供 UI 显示完成度）。
   *  排序：未完成在前；有具体时间的按时间升序，无时间的按方块顺序、子项顺序。 */
  plannedItems(date: string): { slot: Slot; item: SubItem }[] {
    const rows: Array<{ slot: Slot; item: SubItem; si: number; ii: number }> = [];
    this.slots.forEach((slot, si) => {
      slot.items.forEach((item, ii) => {
        if (item.plannedDate === date) rows.push({ slot, item, si, ii });
      });
    });
    rows.sort((a, b) => {
      if (a.item.done !== b.item.done) return a.item.done ? 1 : -1;
      const am = a.item.plannedMin;
      const bm = b.item.plannedMin;
      const aHas = typeof am === "number";
      const bHas = typeof bm === "number";
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas && am !== bm) return am - bm;
      if (a.si !== b.si) return a.si - b.si;
      return a.ii - b.ii;
    });
    return rows.map(({ slot, item }) => ({ slot, item }));
  }

  getTask(id: string): Task | undefined {
    return this.tasks.find((t) => t.id === id);
  }

  openTasks(): Task[] {
    return this.tasks.filter((t) => !t.done);
  }

  /** 已完成任务，按完成时间倒序；没有 doneAt 的旧数据排在后面 */
  doneTasks(): Task[] {
    return this.tasks
      .filter((t) => t.done)
      .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0) || b.createdAt - a.createdAt);
  }

  inboxTasks(): Task[] {
    return this.openTasks().filter((t) => !t.categoryId && !t.plannedDate);
  }

  plannedTasks(date: string): Task[] {
    return this.sortTasks(this.openTasks().filter((t) => t.plannedDate === date));
  }

  /** 某天「今日计划」：计划日期在当天，或只设了截止日期且截止在当天（未完成） */
  todayTasks(date: string): Task[] {
    return this.sortTasks(
      this.openTasks().filter((t) => t.plannedDate === date || t.dueDate === date),
    );
  }

  /** 某天计划的任务；甘特图要连已完成一起画（实际耗时都记在它们身上） */
  plannedTasksOn(date: string, opts: { includeDone?: boolean } = {}): Task[] {
    const src = opts.includeDone ? this.tasks : this.openTasks();
    return this.sortTasks(src.filter((t) => t.plannedDate === date));
  }

  /** 任务某天的实际计时段（裁剪到当天，含正在计时的那段）；用于「计划 vs 实际」叠加 */
  taskSegmentsOn(taskId: string, date: string): { startMs: number; endMs: number; active: boolean }[] {
    const start = new Date(`${date}T00:00:00`).getTime();
    if (!Number.isFinite(start)) return [];
    const end = addDays(start, 1);
    const out: { startMs: number; endMs: number; active: boolean }[] = [];
    // 走 taskId 索引：只扫这个任务的几十段，不再每次扫完 10w 条
    for (const seg of this.rangeIndex().byTask.get(taskId) ?? []) {
      if (seg.startMs >= end) break;
      const s = Math.max(seg.startMs, start);
      const e = Math.min(seg.endMs, end);
      if (e > s) out.push({ startMs: s, endMs: e, active: false });
    }
    if (this.active?.taskId === taskId) {
      const s = Math.max(this.active.startMs, start);
      const e = Math.min(this.now(), end);
      if (e > s) out.push({ startMs: s, endMs: e, active: true });
    }
    return out.sort((a, b) => a.startMs - b.startMs);
  }

  /** 分类某天的计划负载：计划分钟 / 任务数 / 已完成数 / 实际毫秒；月视图按格聚合用 */
  categoryDayLoad(categoryId: string | null, date: string): {
    plannedMin: number;
    taskCount: number;
    doneCount: number;
    actualMs: number;
  } {
    const list = this.tasks.filter(
      (t) => t.plannedDate === date && (t.categoryId ?? null) === categoryId,
    );
    let plannedMin = 0;
    let doneCount = 0;
    let actualMs = 0;
    for (const t of list) {
      plannedMin += t.estimateMin ?? 0;
      if (t.done) doneCount++;
      actualMs += this.taskSpentMs(t);
    }
    return { plannedMin, taskCount: list.length, doneCount, actualMs };
  }

  /** 逾期未做：有截止日期时只看截止日期；否则计划日期早于今天。今天列表会单独置顶展示 */
  carriedTasks(): Task[] {
    const today = dateKey(this.now());
    return this.sortTasks(
      this.tasks.filter(
        (t) => !t.done && (t.dueDate ? t.dueDate < today : !!t.plannedDate && t.plannedDate < today),
      ),
    );
  }

  tasksForCategory(categoryId: string | null): Task[] {
    return this.sortTasks(this.openTasks().filter((t) => (t.categoryId ?? null) === categoryId));
  }

  /** 方块内只展示「未排期 + 今天 + 逾期」的待办；未来计划留给周视图，避免把方块挤满 */
  tileTasks(categoryId: string | null): Task[] {
    const today = dateKey(this.now());
    return this.sortTasks(
      this.openTasks().filter(
        (t) => (t.categoryId ?? null) === categoryId && (!t.plannedDate || t.plannedDate <= today),
      ),
    );
  }

  /** 已归到这个方块、但排在未来的任务；方块里只显示一个计数提示 */
  futureTasksForCategory(categoryId: string | null): Task[] {
    const today = dateKey(this.now());
    return this.sortTasks(
      this.openTasks().filter(
        (t) => (t.categoryId ?? null) === categoryId && !!t.plannedDate && t.plannedDate > today,
      ),
    );
  }

  /** 任务实际耗时：taskId 片段合计 + 正在计时的当前段（用于计划 vs 实际对比） */
  taskActualMs(taskId: string): number {
    let ms = this.taskMsMap().get(taskId) ?? 0;
    if (this.active?.taskId === taskId) ms += Math.max(0, this.now() - this.active.startMs);
    return ms;
  }

  /** 任务已记录的耗时：完成时冻结过就直接用，否则按片段实时算 */
  taskSpentMs(task: Task): number {
    return typeof task.actualMs === "number" ? task.actualMs : this.taskActualMs(task.id);
  }

  /** 某天计划（含已完成）的实际耗时合计 */
  plannedActualMs(date: string): number {
    return this.tasks
      .filter((t) => t.plannedDate === date || t.dueDate === date)
      .reduce((s, t) => s + this.taskSpentMs(t), 0);
  }

  /** 某天计划的估时合计（分钟），没估的不计 */
  plannedEstimateMin(date: string): number {
    return this.todayTasks(date).reduce((s, t) => s + (t.estimateMin ?? 0), 0);
  }

  /** 计划 vs 实际汇总：计划日期落在 [startDate, endDate] 的任务 */
  planSummary(startDate: string, endDate: string): {
    planned: number;
    done: number;
    overtime: number;
    estimateMin: number;
    estimatedActualMs: number;
    actualMs: number;
    deviation: number | null;
  } {
    const list = this.tasks.filter(
      (t) => !!t.plannedDate && t.plannedDate >= startDate && t.plannedDate <= endDate,
    );
    let done = 0;
    let overtime = 0;
    let estimateMin = 0;
    let estimatedActualMs = 0;
    let actualMs = 0;
    for (const t of list) {
      const spent = this.taskSpentMs(t);
      if (t.done) done++;
      actualMs += spent;
      if (t.estimateMin != null && t.estimateMin > 0) {
        estimateMin += t.estimateMin;
        estimatedActualMs += spent;
        if (spent > t.estimateMin * 60000) overtime++;
      }
    }
    return {
      planned: list.length,
      done,
      overtime,
      estimateMin,
      estimatedActualMs,
      actualMs,
      deviation: estimateMin > 0 && estimatedActualMs > 0 ? estimatedActualMs / (estimateMin * 60000) - 1 : null,
    };
  }

  /** Jira 工单导入/更新：按 jiraKey 去重；标题与估时跟随 Jira，工单链接放备注 */
  upsertJiraTask(input: { key: string; text: string; estimateMin: number | null; url: string }): { task: Task; created: boolean } {
    const existing = this.tasks.find((t) => t.jiraKey === input.key);
    if (existing) {
      existing.text = input.text;
      existing.estimateMin = input.estimateMin ?? existing.estimateMin ?? null;
      if (input.url && existing.note !== input.url) {
        existing.note = input.url;
        this.stampNoteAt(existing);
      }
      this.bumpTasks();
      this.emit();
      return { task: existing, created: false };
    }
    const task: Task = {
      id: uid("tk_"),
      text: input.text,
      note: input.url || undefined,
      noteAt: input.url ? this.now() : undefined,
      categoryId: null,
      estimateMin: input.estimateMin,
      jiraKey: input.key,
      done: false,
      createdAt: this.now(),
    };
    this.tasks.push(task);
    this.bumpTasks();
    this.emit();
    return { task, created: true };
  }

  private sortTasks(list: Task[]): Task[] {
    return list.slice().sort((a, b) => {
      const am = a.plannedMin;
      const bm = b.plannedMin;
      const aHas = typeof am === "number";
      const bHas = typeof bm === "number";
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas && am !== bm) return am - bm;
      // 开始时间相同 / 都没有开始时间：先看截止日期，再按创建时间
      if (a.dueDate !== b.dueDate) {
        if (!a.dueDate) return 1;
        if (!b.dueDate) return -1;
        return a.dueDate.localeCompare(b.dueDate);
      }
      return a.createdAt - b.createdAt;
    });
  }

  addTask(input: {
    text: string;
    note?: string;
    categoryId?: string | null;
    plannedDate?: string;
    plannedMin?: number | null;
    dueDate?: string | null;
    estimateMin?: number;
    recur?: TaskRecur;
  }): Task | null {
    const text = input.text.trim();
    if (!text) return null;
    const categoryId = input.categoryId && this.getSlot(input.categoryId) ? input.categoryId : null;
    const dueDate = this.cleanDueDate(input.dueDate);
    const recurDate = input.recur && input.plannedDate === undefined
      ? nextWeekdayOnOrAfter(input.recur.weekdays, dateKey(this.now())) ?? undefined
      : input.plannedDate;
    const existing = this.tasks.find((t) => !t.done && t.text === text);
    if (existing) {
      if (categoryId) existing.categoryId = categoryId;
      if (recurDate !== undefined) {
        existing.plannedDate = recurDate;
        existing.plannedMin = input.plannedMin ?? null;
      }
      if (input.dueDate !== undefined) {
        if (dueDate) existing.dueDate = dueDate;
        else delete existing.dueDate;
      }
      if (input.estimateMin !== undefined) existing.estimateMin = input.estimateMin;
      if (input.recur !== undefined) existing.recur = input.recur;
      if (input.note) {
        existing.note = existing.note ? `${existing.note}\n${input.note}` : input.note;
        this.stampNoteAt(existing);
      }
      this.bumpTasks();
      this.emit();
      return existing;
    }
    const task: Task = {
      id: uid("tk_"),
      text,
      note: input.note || undefined,
      noteAt: input.note ? this.now() : undefined,
      categoryId,
      plannedDate: recurDate,
      plannedMin: recurDate ? input.plannedMin ?? null : undefined,
      dueDate,
      estimateMin: input.estimateMin,
      recur: input.recur,
      done: false,
      createdAt: this.now(),
    };
    this.tasks.push(task);
    this.bumpTasks();
    this.emit();
    return task;
  }

  /** 任务是否已过计划时间（当天排了点则给 5 分钟缓冲；正在计时的不算逾期） */
  isTaskOverdue(task: Task, nowMs = this.now()): boolean {
    if (this.active?.taskId === task.id) return false;
    return isTaskOverdueAt(task, nowMs);
  }

  /** 改估时（分钟）；null / <=0 表示清空。估时只影响负载与偏差，不参与计时。 */
  setTaskEstimate(id: string, estimateMin: number | null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (estimateMin == null || estimateMin <= 0) delete task.estimateMin;
    else task.estimateMin = Math.round(estimateMin);
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 设置 / 清空截止日期（只到天）；与计划日期、开始时间互不影响 */
  setTaskDue(id: string, dueDate: string | null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    const clean = this.cleanDueDate(dueDate);
    if (clean) task.dueDate = clean;
    else delete task.dueDate;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 重命名任务；空名或与其它未完成任务的名称重复时拒绝。 */
  renameTask(id: string, text: string): { ok: true; task: Task } | { ok: false; err: string } {
    const task = this.getTask(id);
    if (!task) return { ok: false, err: "任务不存在" };
    const clean = text.trim();
    if (!clean) return { ok: false, err: "任务名不能为空" };
    if (this.tasks.some((t) => t.id !== id && !t.done && t.text === clean)) {
      return { ok: false, err: "已有同名待办" };
    }
    task.text = clean;
    // 正在计时 / 挂起中的条目跟着改名，停止后写入的记录也是新名字
    if (this.active?.taskId === id) this.active.itemName = clean;
    for (const e of this.stack) if (e.taskId === id) e.itemName = clean;
    this.bumpTasks();
    this.emit();
    return { ok: true, task };
  }

  /** 任务备注：跟任务走，不写进时间片段；空字符串表示清空 */
  setTaskNote(id: string, note: string): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    const clean = note.trim();
    if ((task.note ?? "") === clean) return true;
    this.snapshotUndoable("修改任务备注");
    if (clean) task.note = clean;
    else delete task.note;
    this.stampNoteAt(task);
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 任务备注的图片附件；空数组表示清空 */
  setTaskAttachments(id: string, attachments: Attachment[]): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (JSON.stringify(task.attachments ?? []) === JSON.stringify(attachments)) return true;
    this.snapshotUndoable("修改任务附件");
    if (attachments.length) task.attachments = attachments;
    else delete task.attachments;
    this.stampNoteAt(task);
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 时间段备注 + 图片一起保存：只记一次撤销快照 */
  setNoteBundle(segId: string, note: string, attachments: Attachment[]) {
    const rec = segId === "ACTIVE" ? this.active : this.segments.find((r) => r.id === segId);
    if (!rec) return;
    const clean = note.trim();
    if ((rec.note ?? "") === clean && JSON.stringify(rec.attachments ?? []) === JSON.stringify(attachments)) return;
    this.snapshotUndoable("修改备注");
    rec.note = clean;
    if (attachments.length) rec.attachments = attachments;
    else delete rec.attachments;
    this.stampNoteAt(rec);
    this.bumpSegments(segId === "ACTIVE" ? [] : [segId]);
    this.emit();
  }

  /** 任务备注 + 图片一起保存：只记一次撤销快照 */
  setTaskNoteBundle(id: string, note: string, attachments: Attachment[]): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    const clean = note.trim();
    if ((task.note ?? "") === clean && JSON.stringify(task.attachments ?? []) === JSON.stringify(attachments)) return true;
    this.snapshotUndoable("修改任务备注");
    if (clean) task.note = clean;
    else delete task.note;
    if (attachments.length) task.attachments = attachments;
    else delete task.attachments;
    this.stampNoteAt(task);
    this.emit();
    return true;
  }

  /** 到点提醒是否开启：排了时间且没被手动关掉 */
  taskReminderOn(task: Task): boolean {
    return reminderEnabled(task);
  }

  /** 开关到点提醒：开着就不写字段（默认），关掉写 false */
  setTaskReminder(id: string, on: boolean): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (on) delete task.remind;
    else task.remind = false;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 记录提醒已发，跨重启不再重复提醒同一计划 */
  markTaskReminded(id: string, atMs = this.now()): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    task.remindedAt = Math.round(atMs);
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 开启/取消每周重复；开启时没排日期就排到最近一次 */
  setTaskRecur(id: string, recur: TaskRecur | null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (!recur) {
      delete task.recur;
      this.bumpTasks();
      this.emit();
      return true;
    }
    const days = [...new Set(recur.weekdays.filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort(
      (a, b) => a - b,
    );
    if (!days.length) return false;
    task.recur = { kind: "weekly", weekdays: days };
    if (!task.plannedDate) {
      const next = nextWeekdayOnOrAfter(days, dateKey(this.now()));
      if (next) {
        task.plannedDate = next;
        task.plannedMin = null;
      }
    }
    this.bumpTasks();
    this.emit();
    return true;
  }

  setTaskCategory(id: string, categoryId: string | null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (categoryId && !this.getSlot(categoryId)) return false;
    task.categoryId = categoryId;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /* ---------------------------- 标签 ---------------------------- */

  /** 全部标签及使用次数；标签是跨方块的项目维度，不替代分类 */
  allTags(): { name: string; count: number }[] {
    const map = new Map<string, number>();
    for (const t of this.tasks) {
      for (const tag of t.tags ?? []) map.set(tag, (map.get(tag) ?? 0) + 1);
    }
    return [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }

  /** 整体替换任务标签；空数组 = 清空 */
  setTaskTags(id: string, tags: string[]): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    const clean = this.normalizeTags(tags);
    if (clean.length) task.tags = clean;
    else delete task.tags;
    this.bumpTasks();
    this.emit();
    return true;
  }

  addTaskTag(id: string, tag: string): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    const clean = this.normalizeTags([...(task.tags ?? []), tag]);
    if (clean.length === (task.tags ?? []).length) return false;
    task.tags = clean;
    this.bumpTasks();
    this.emit();
    return true;
  }

  removeTaskTag(id: string, tag: string): boolean {
    const task = this.getTask(id);
    if (!task?.tags?.includes(tag)) return false;
    task.tags = task.tags.filter((t) => t !== tag);
    if (!task.tags.length) delete task.tags;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /* -------------------------- 检查清单 -------------------------- */

  checklistProgress(task: Task): { done: number; total: number } {
    const list = task.checklist ?? [];
    return { done: list.filter((it) => it.done).length, total: list.length };
  }

  addChecklistItem(taskId: string, text: string): ChecklistItem | null {
    const task = this.getTask(taskId);
    const clean = text.trim();
    if (!task || !clean) return null;
    if ((task.checklist?.length ?? 0) >= MAX_CHECKLIST) return null;
    const item: ChecklistItem = { id: uid("ck_"), text: clean, done: false };
    task.checklist = [...(task.checklist ?? []), item];
    this.bumpTasks();
    this.emit();
    return item;
  }

  setChecklistItemText(taskId: string, itemId: string, text: string): boolean {
    const task = this.getTask(taskId);
    const item = task?.checklist?.find((it) => it.id === itemId);
    const clean = text.trim();
    if (!task || !item || !clean) return false;
    item.text = clean;
    this.bumpTasks();
    this.emit();
    return true;
  }

  toggleChecklistItem(taskId: string, itemId: string, done?: boolean): boolean {
    const task = this.getTask(taskId);
    const item = task?.checklist?.find((it) => it.id === itemId);
    if (!task || !item) return false;
    item.done = done ?? !item.done;
    if (item.done) item.doneAt = this.now();
    else delete item.doneAt;
    this.bumpTasks();
    this.emit();
    return true;
  }

  removeChecklistItem(taskId: string, itemId: string): boolean {
    const task = this.getTask(taskId);
    if (!task?.checklist?.some((it) => it.id === itemId)) return false;
    task.checklist = task.checklist.filter((it) => it.id !== itemId);
    if (!task.checklist.length) delete task.checklist;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /* ---------------------------- 依赖 ---------------------------- */

  /** 直接依赖里尚未完成的任务；B 必须等这些 A 完成才能开始 */
  taskBlockedBy(id: string): Task[] {
    const task = this.getTask(id);
    if (!task?.dependsOn?.length) return [];
    return task.dependsOn
      .map((dep) => this.getTask(dep))
      .filter((t): t is Task => !!t && !t.done);
  }

  isTaskBlocked(id: string): boolean {
    return this.taskBlockedBy(id).length > 0;
  }

  /** 设置依赖；自依赖、未知任务、形成环都会被拒绝 */
  setTaskDependencies(id: string, ids: string[]): { ok: true } | { ok: false; err: string } {
    const task = this.getTask(id);
    if (!task) return { ok: false, err: "任务不存在" };
    const clean = [...new Set(ids.filter((x) => typeof x === "string" && x && x !== id))];
    for (const dep of clean) {
      const target = this.getTask(dep);
      if (!target) return { ok: false, err: "依赖的任务不存在" };
      if (this.reachesTask(dep, id)) return { ok: false, err: `会形成循环依赖：${target.text}` };
    }
    if (clean.length) task.dependsOn = clean;
    else delete task.dependsOn;
    this.bumpTasks();
    this.emit();
    return { ok: true };
  }

  addTaskDependency(id: string, depId: string): { ok: true } | { ok: false; err: string } {
    const task = this.getTask(id);
    if (!task) return { ok: false, err: "任务不存在" };
    if (id === depId) return { ok: false, err: "不能依赖自己" };
    if (task.dependsOn?.includes(depId)) return { ok: true };
    return this.setTaskDependencies(id, [...(task.dependsOn ?? []), depId]);
  }

  removeTaskDependency(id: string, depId: string): boolean {
    const task = this.getTask(id);
    if (!task?.dependsOn?.includes(depId)) return false;
    task.dependsOn = task.dependsOn.filter((x) => x !== depId);
    if (!task.dependsOn.length) delete task.dependsOn;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /** 从 from 沿依赖边能否走到 target（用于环检测） */
  private reachesTask(from: string, target: string, seen = new Set<string>()): boolean {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    return (this.getTask(from)?.dependsOn ?? []).some((d) => this.reachesTask(d, target, seen));
  }

  planTask(id: string, date: string | null, min: number | null = null): boolean {
    const task = this.getTask(id);
    if (!task) return false;
    if (date) {
      task.plannedDate = date;
      task.plannedMin = typeof min === "number" ? Math.max(0, Math.min(1439, Math.round(min))) : null;
    } else {
      // 「移出计划」= 计划日期、开始时间、截止日期一起清掉
      delete task.plannedDate;
      delete task.plannedMin;
      delete task.dueDate;
    }
    // 改了排期就让到点提醒重新计时，否则提前提醒过再改晚也不会再响
    delete task.remindedAt;
    this.bumpTasks();
    this.emit();
    return true;
  }

  /**
   * 把任务排到 date 起连续 days 天：原任务留在第一天，其余每天复制一条独立任务。
   * 每条任务各自开始/完成/计时，不再有「同一条任务跨多天」的联动；
   * 估时按天平均分摊，除不尽的余数优先给前几天。
   */
  planTaskRange(id: string, date: string, min: number | null, days: number): number {
    const task = this.getTask(id);
    if (!task) return 0;
    const n = Math.max(1, Math.min(14, Math.floor(days)));
    const startMs = new Date(`${date}T00:00:00`).getTime();
    if (!Number.isFinite(startMs)) return 0;
    const est = task.estimateMin != null && task.estimateMin > 0 ? task.estimateMin : null;
    const base = est != null ? Math.floor(est / n) : null;
    const rem = est != null && base != null ? est - base * n : 0;
    const plannedMin = typeof min === "number" ? Math.max(0, Math.min(1439, Math.round(min))) : null;
    // 多天排期：整件事的截止日期只挂在最后一天；单天保持原样
    const due = task.dueDate;
    if (n > 1) delete task.dueDate;

    task.plannedDate = date;
    task.plannedMin = plannedMin;
    delete task.remindedAt;
    if (base != null) task.estimateMin = base + (rem > 0 ? 1 : 0);

    for (let i = 1; i < n; i++) {
      this.tasks.push({
        id: uid("tk_"),
        text: task.text,
        note: task.note,
        noteAt: task.noteAt,
        categoryId: task.categoryId,
        plannedDate: dateKey(addDays(startMs, i)),
        plannedMin,
        dueDate: i === n - 1 ? due : undefined,
        estimateMin: base != null ? base + (i < rem ? 1 : 0) : task.estimateMin,
        done: false,
        createdAt: this.now(),
        attachments: task.attachments,
        tags: task.tags,
        checklist: task.checklist?.map((it) => ({ ...it, done: false, doneAt: undefined })),
      });
    }
    this.bumpTasks();
    this.emit();
    return n;
  }

  /**
   * 自动排程：把某天「只排了日期、没排具体时间」的任务按估时依次填进空档。
   * 已有固定时间的任务视为占用；没估时的按 30 分钟算。
   */
  autoScheduleDay(
    date: string,
    opts: { startMin?: number; endMin?: number; gapMin?: number } = {},
  ): number {
    const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)));
    const startMin = clamp(opts.startMin ?? 9 * 60, 0, 1439);
    const endMin = clamp(opts.endMin ?? 18 * 60, startMin + 1, 1439);
    const gapMin = clamp(opts.gapMin ?? 5, 0, 120);
    const sameDay = this.openTasks().filter((t) => t.plannedDate === date);
    const busy = sameDay
      .filter((t) => typeof t.plannedMin === "number")
      .map((t) => ({
        start: t.plannedMin as number,
        end: (t.plannedMin as number) + (t.estimateMin && t.estimateMin > 0 ? t.estimateMin : 30),
      }));
    const targets = this.sortTasks(sameDay.filter((t) => typeof t.plannedMin !== "number"));
    let cursor = startMin;
    let n = 0;
    for (const task of targets) {
      const dur = task.estimateMin && task.estimateMin > 0 ? Math.round(task.estimateMin) : 30;
      let start = cursor;
      // 跳过与固定任务重叠的位置
      for (let guard = 0; guard < 200; guard++) {
        const conflict = busy.find((b) => start < b.end + gapMin && start + dur + gapMin > b.start);
        if (!conflict) break;
        start = conflict.end + gapMin;
      }
      if (start + dur > endMin) break;
      task.plannedMin = start;
      delete task.remindedAt;
      busy.push({ start, end: start + dur });
      cursor = start + dur + gapMin;
      n++;
    }
    if (n) this.emit();
    return n;
  }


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
    // 完成即冻结实际耗时：之后历史片段即使被清理，计划 vs 实际仍可复盘
    task.actualMs = Math.round(this.taskActualMs(id));
    // 每周重复：完成这一条时生成下一周的同一天；今天或更早的任务从明天开始找
    if (task.recur?.weekdays.length) {
      const todayKey = dateKey(this.now());
      const base = task.plannedDate && task.plannedDate > todayKey ? task.plannedDate : todayKey;
      const nextDate = nextOccurrenceKey(task.recur.weekdays, base);
      const dup =
        !!nextDate &&
        this.tasks.some((t) => !t.done && t.text === task.text && t.plannedDate === nextDate);
      // 截止日期随计划日期一起平移；没有计划日期的重复任务，下一条截止 = 下一次计划日
      let nextDue: string | undefined;
      if (nextDate && task.dueDate) {
        const diff = task.plannedDate ? daysBetweenKeys(task.plannedDate, task.dueDate) : null;
        nextDue = diff == null ? nextDate : addDaysToKey(nextDate, diff);
      }
      if (nextDate && !dup) {
        this.tasks.push({
          ...task,
          id: uid("tk_"),
          plannedDate: nextDate,
          dueDate: nextDue,
          done: false,
          doneAt: undefined,
          actualMs: undefined,
          remindedAt: undefined,
          dependsOn: undefined,
          checklist: task.checklist?.map((it) => ({ ...it, done: false, doneAt: undefined })),
          createdAt: this.now(),
        });
      }
    }
    this.bumpTasks();
    this.emit();
    return task;
  }

  /**
   * 把误标完成的任务放回待办：保留原日期 / 固定时间 / 估时，不自动重新计时。
   * 清掉完成时冻结的 actualMs，之后继续计时还能正常累计。
   */
  unmarkTaskDone(id: string): Task | null {
    const task = this.getTask(id);
    if (!task || !task.done) return null;
    task.done = false;
    delete task.doneAt;
    delete task.actualMs;
    this.bumpTasks();
    this.emit();
    return task;
  }

  /** 到点提醒延后：固定时间往后推 minutes 分钟，跨午夜时日期一起滚到第二天 */
  postponeTask(id: string, minutes: number): Task | null {
    const task = this.getTask(id);
    if (!task || !task.plannedDate || typeof task.plannedMin !== "number") return null;
    const mins = Math.max(1, Math.round(minutes));
    const base = new Date(`${task.plannedDate}T00:00:00`).getTime();
    if (!Number.isFinite(base)) return null;
    const next = new Date(base + (task.plannedMin + mins) * MIN);
    task.plannedDate = dateKey(next.getTime());
    task.plannedMin = next.getHours() * 60 + next.getMinutes();
    delete task.remindedAt;
    this.bumpTasks();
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
    // 删掉的任务不再作为别的任务的依赖
    for (const t of this.tasks) {
      if (!t.dependsOn?.includes(id)) continue;
      t.dependsOn = t.dependsOn.filter((x) => x !== id);
      if (!t.dependsOn.length) delete t.dependsOn;
    }
    this.bumpTasks();
    this.emit();
    return task;
  }

  currentItem(slot: Slot): SubItem {
    const list = this.visibleItems(slot);
    const idx = Math.max(0, Math.min(slot.index, list.length - 1));
    slot.index = idx;
    return list[idx];
  }

  findInStack(slotId: string): number {
    return this.stack.findIndex((e) => e.slotId === slotId);
  }

  /** 运行中的方块是否正停在另一个子项上（预览态） */
  isPreviewingOther(slotId: string): boolean {
    if (!this.active || this.active.slotId !== slotId) return false;
    const slot = this.getSlot(slotId);
    return !!slot && this.currentItem(slot).text !== this.active.itemName;
  }

  /** 运行中的方块是否停在挂起栈里的某个子项上 */
  previewedStackIndex(slotId: string): number {
    const slot = this.getSlot(slotId);
    if (!slot || !this.active || this.active.slotId !== slotId) return -1;
    const name = this.currentItem(slot).text;
    if (name === this.active.itemName) return -1;
    return this.stack.findIndex((e) => e.slotId === slotId && e.itemName === name);
  }

  /** 结束时间不晚于 beforeMs 的最近一条记录 */
  previousRecord(beforeMs: number): Segment | null {
    let best: Segment | null = null;
    for (const r of this.segments) {
      if (r.endMs <= beforeMs + 2000 && (!best || r.endMs > best.endMs)) best = r;
    }
    return best;
  }

  /**
   * 片段查询索引（懒构建，按 segmentsEpoch 复用）：
   * - order：按 startMs 升序的引用（正常情况就是 this.segments 本身，零拷贝）
   * - prefixMaxEnd：前缀最大 endMs，二分即可跳过所有「在 startMs 前就结束」的片段
   * - byTask：taskId → 该任务的片段，供 taskSegmentsOn 从 O(10w) 降到 O(几十)
   */
  private rangeIndex() {
    const cached = this._rangeIndex;
    if (cached && cached.epoch === this.segmentsEpoch) return cached;
    const arr = this.segments;
    let sorted = true;
    for (let i = 1; i < arr.length; i++) {
      if (arr[i].startMs < arr[i - 1].startMs) {
        sorted = false;
        break;
      }
    }
    const order = sorted ? arr : arr.slice().sort((a, b) => a.startMs - b.startMs);
    const prefixMaxEnd = new Float64Array(order.length);
    const byTask = new Map<string, Segment[]>();
    let maxEnd = -Infinity;
    for (let i = 0; i < order.length; i++) {
      const seg = order[i];
      if (seg.endMs > maxEnd) maxEnd = seg.endMs;
      prefixMaxEnd[i] = maxEnd;
      if (!seg.taskId) continue;
      const list = byTask.get(seg.taskId);
      if (list) list.push(seg);
      else byTask.set(seg.taskId, [seg]);
    }
    const index = { epoch: this.segmentsEpoch, order, prefixMaxEnd, byTask };
    this._rangeIndex = index;
    return index;
  }

  /** 升序数组里第一个 startMs >= target 的下标 */
  private firstStartAtOrAfter(order: readonly Segment[], target: number): number {
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (order[mid].startMs < target) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** 前缀最大 endMs 里第一个 > startMs 的下标：它之前的片段全都结束于 startMs 或更早 */
  private firstPrefixEndingAfter(prefixMaxEnd: Float64Array, startMs: number): number {
    let lo = 0;
    let hi = prefixMaxEnd.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (prefixMaxEnd[mid] <= startMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** 已落盘片段中与 [startMs, endMs) 相交的部分；二分定位后只扫命中的那几条 */
  private segmentsInRange(startMs: number, endMs: number): Segment[] {
    const { order, prefixMaxEnd } = this.rangeIndex();
    const lo = this.firstPrefixEndingAfter(prefixMaxEnd, startMs);
    const hi = this.firstStartAtOrAfter(order, endMs);
    const out: Segment[] = [];
    for (let i = lo; i < hi; i++) {
      const r = order[i];
      if (r.endMs > startMs) out.push(r);
    }
    return out;
  }

  /** 已落盘片段中与 [startMs, endMs) 相交的部分（不含正在计时的 active） */
  committedSegmentsInRange(startMs: number, endMs: number): Segment[] {
    return this.segmentsInRange(startMs, endMs);
  }

  allSegmentsInRange(startMs: number, endMs: number): Segment[] {
    const out = this.segmentsInRange(startMs, endMs);
    if (this.active) {
      const end = Math.min(endMs, this.now());
      if (end > startMs && this.active.startMs < endMs) {
        out.push({
          id: "ACTIVE",
          startMs: this.active.startMs,
          endMs,
          slotId: this.active.slotId,
          slotName: this.active.slotName,
          itemName: this.active.itemName,
          sessionId: this.active.sessionId,
          note: this.active.note,
          noteAt: this.active.noteAt,
        });
      }
    }
    return out.sort((a, b) => a.startMs - b.startMs);
  }

  statsInRange(startMs: number, endMs: number): Stats {
    // 休息只统计「上班到下班」之间：按当天实际记录推断工作时段
    const list = clipRestToWorkWindows(this.allSegmentsInRange(startMs, endMs), startMs, endMs);
    const bySlot = new Map<string, number>();
    let totalMs = 0;
    let maxFocusMs = 0;
    for (const r of list) {
      const d = Math.max(0, Math.min(endMs, r.endMs) - Math.max(startMs, r.startMs));
      totalMs += d;
      if (!isRestSegment(r)) maxFocusMs = Math.max(maxFocusMs, d);
      bySlot.set(r.slotId, (bySlot.get(r.slotId) ?? 0) + d);
    }
    // 打断次数与报表同口径：countInterrupts（session 分段 + 挂起栈）
    return { totalMs, maxFocusMs, interruptCount: countInterrupts(list, this.stack.length), bySlot, segmentCount: list.length };
  }

  /** 某方块本周累计（周一为起点） */
  weekProgressMs(slotId: string): number {
    const now = this.now();
    const d = new Date(now);
    const dow = (d.getDay() + 6) % 7;
    const monday = new Date(d);
    monday.setHours(0, 0, 0, 0);
    const start = monday.getTime() - dow * 86_400_000;
    return this.statsInRange(start, now + 1).bySlot.get(slotId) ?? 0;
  }

  /* ------------------------------------------------------------------ */
  /* 计时主流程                                                          */
  /* ------------------------------------------------------------------ */

  private newSessionId(): string {
    this.sessionSeq += 1;
    return `S${this.sessionSeq}`;
  }

  /** 把滚轮同步定位到指定子项名（供编辑方块后恢复位置） */
  syncSlotToItem(slotId: string, itemName: string) {
    const slot = this.getSlot(slotId);
    if (!slot) return;
    const idx = this.visibleItems(slot).findIndex((it) => it.text === itemName);
    if (idx >= 0) slot.index = idx;
  }

  private pushCurrent(now: number): StackEntry | null {
    if (!this.active) return null;
    const cur = this.active;
    this.commitActive(now, false);
    if (this.stack.length >= MAX_STACK) this.stack.shift();
    const entry: StackEntry = {
      slotId: cur.slotId,
      slotName: cur.slotName,
      itemName: cur.itemName,
      sessionId: cur.sessionId,
      accumulatedMs: cur.accumulatedMs + (now - cur.startMs),
      suspendedAt: now,
      taskId: cur.taskId,
      note: cur.note,
      noteAt: cur.noteAt,
      attachments: cur.attachments,
    };
    this.stack.push(entry);
    return entry;
  }

  private resumeEntry(entry: StackEntry, now: number): ActiveTask {
    this.active = {
      slotId: entry.slotId,
      slotName: entry.slotName,
      itemName: entry.itemName,
      sessionId: entry.sessionId,
      startMs: now,
      accumulatedMs: entry.accumulatedMs,
      note: entry.note ?? "",
      noteAt: entry.noteAt,
      attachments: entry.attachments,
      suspendedAt: entry.suspendedAt,
      taskId: entry.taskId,
    };
    this.syncSlotToItem(entry.slotId, entry.itemName);
    return this.active;
  }

  private commitActive(now: number, allowDrop: boolean): Segment | null {
    if (!this.active) return null;
    const dur = now - this.active.startMs;
    if (allowDrop && dur < SHORT_TAP_MS) {
      this.active = null;
      return null;
    }
    const rec: Segment = {
      id: uid("R"),
      startMs: this.active.startMs,
      endMs: Math.max(now, this.active.startMs + 1000),
      slotId: this.active.slotId,
      slotName: this.active.slotName,
      itemName: this.active.itemName,
      sessionId: this.active.sessionId,
      note: this.active.note,
      noteAt: this.active.noteAt,
      attachments: this.active.attachments,
      taskId: this.active.taskId,
    };
    this.appendSegments([rec]);
    this.sortSegments();
    this.active = null;
    return rec;
  }

  /**
   * 点按方块。
   * switchMode 只在「运行中的方块预览到另一个子项后点击」时生效：
   *  - interrupt：旧子项挂起，新子项结束后自动恢复（默认，与跨方块打断一致）
   *  - switch：旧子项直接结束
   */
  tap(slotId: string, switchMode: "interrupt" | "switch" = "interrupt"): TapResult {
    const now = this.now();
    const slot = this.getSlot(slotId);
    if (!slot) return { type: "noop" };

    // 1. 点的是运行中的方块
    if (this.active && this.active.slotId === slotId) {
      const target = this.currentItem(slot).text;
      if (target !== this.active.itemName) {
        const elapsed = now - this.active.startMs;
        const oldName = this.active.itemName;
        if (elapsed < AMEND_WINDOW_MS) {
          this.active.itemName = target;
          this.emit();
          return { type: "amend", oldName, newName: target };
        }
        // 目标子项本身在挂起栈里 → 恢复它的 session，而不是新开一个
        const existing = this.stack.findIndex((e) => e.slotId === slotId && e.itemName === target);
        const existingEntry = existing >= 0 ? this.stack.splice(existing, 1)[0] : null;
        const interrupted = { ...this.active };
        // 目标子项自带备注（快速加任务时用 #xxx 写的）随计时带入片段
        const targetItem = slot.items.find((it) => !it.done && it.text === target);
        const targetNote = targetItem?.note ?? "";

        this.pushCurrent(now);
        this.active = {
          slotId,
          slotName: slot.name,
          itemName: target,
          sessionId: existingEntry ? existingEntry.sessionId : this.newSessionId(),
          startMs: now,
          accumulatedMs: existingEntry ? existingEntry.accumulatedMs : 0,
          note: targetNote,
          noteAt: targetNote ? targetItem?.noteAt : undefined,
        };
        this.emit();
        if (switchMode === "interrupt") return { type: "interrupt", interrupted, active: this.active };
        return {
          type: "split",
          oldName,
          newName: target,
          finished: this.segments[this.segments.length - 1] ?? null,
          active: this.active,
        };
      }

      // 正常停止；栈非空则自动恢复栈顶
      const finished = this.commitActive(now, true);
      if (this.stack.length > 0) {
        const resumed = this.resumeEntry(this.stack.pop()!, now);
        this.emit();
        return { type: "stop_and_resume", finished, resumed };
      }
      this.emit();
      return { type: "stop", finished };
    }

    // 2. 点的是挂起中的方块 → 恢复栈顶那一项，当前项压栈
    const idx = this.findInStack(slotId);
    if (idx !== -1) {
      this.pushCurrent(now);
      const resumed = this.resumeEntry(this.stack.splice(idx, 1)[0], now);
      this.emit();
      return { type: "resume", active: resumed };
    }

    // 3. 空闲方块
    const item = this.currentItem(slot);
    if (this.active) {
      this.noteFocusInterrupt();
      const interrupted = { ...this.active };
      this.pushCurrent(now);
      this.active = {
        slotId,
        slotName: slot.name,
        itemName: item.text,
        sessionId: this.newSessionId(),
        startMs: now,
        accumulatedMs: 0,
        note: item.note ?? "",
        noteAt: item.note ? item.noteAt : undefined,
      };
      this.emit();
      return { type: "interrupt", interrupted, active: this.active };
    }
    this.active = {
      slotId,
      slotName: slot.name,
      itemName: item.text,
      sessionId: this.newSessionId(),
      startMs: now,
      accumulatedMs: 0,
      note: item.note ?? "",
      noteAt: item.note ? item.noteAt : undefined,
    };
    this.emit();
    return { type: "start", active: this.active };
  }

  /**
   * 按「方块 + 子项名」精确开始/恢复，供迷你条多级菜单使用。
   * 与 tap 的区别：不依赖滚轮当前项，可以直接选中任意子项；
   * 仍沿用同一套语义：同方块不足 1 分钟原地改名、打断入栈、挂起项恢复原 session。
   */
  tapItem(slotId: string, itemName: string): TapResult {
    const now = this.now();
    const slot = this.getSlot(slotId);
    if (!slot) return { type: "noop" };
    const list = this.visibleItems(slot);
    const targetIdx = list.findIndex((it) => it.text === itemName);
    if (targetIdx < 0) return { type: "noop" };

    // 1. 选中的就是正在计时的同一项 → 按停止处理（菜单里该项是禁用的，这里只做兜底）
    if (this.active && this.active.slotId === slotId && this.active.itemName === itemName) {
      const finished = this.commitActive(now, true);
      if (this.stack.length > 0) {
        const resumed = this.resumeEntry(this.stack.pop()!, now);
        this.emit();
        return { type: "stop_and_resume", finished, resumed };
      }
      this.emit();
      return { type: "stop", finished };
    }

    // 2. 目标在挂起栈里 → 优先恢复它（即使同方块还挂着别的子项）
    const si = this.stack.findIndex((e) => e.slotId === slotId && e.itemName === itemName);
    if (si !== -1) {
      this.pushCurrent(now);
      const resumed = this.resumeEntry(this.stack.splice(si, 1)[0], now);
      this.emit();
      return { type: "resume", active: resumed };
    }

    // 滚轮跟着菜单选择走，主窗的方块状态与迷你条保持一致
    slot.index = targetIdx;

    // 3. 同方块、不足 1 分钟 → 原地改名，不产生切片（与 tap 一致）
    if (this.active && this.active.slotId === slotId) {
      const elapsed = now - this.active.startMs;
      if (elapsed < AMEND_WINDOW_MS) {
        const oldName = this.active.itemName;
        this.active.itemName = itemName;
        this.emit();
        return { type: "amend", oldName, newName: itemName };
      }
    }

    // 4. 开始目标子项；有其他任务在跑就先压栈
    const target = list[targetIdx];
    if (this.active) {
      this.noteFocusInterrupt();
      const interrupted = { ...this.active };
      this.pushCurrent(now);
      this.active = {
        slotId,
        slotName: slot.name,
        itemName,
        sessionId: this.newSessionId(),
        startMs: now,
        accumulatedMs: 0,
        note: target.note ?? "",
        noteAt: target.note ? target.noteAt : undefined,
      };
      this.emit();
      return { type: "interrupt", interrupted, active: this.active };
    }
    this.active = {
      slotId,
      slotName: slot.name,
      itemName,
      sessionId: this.newSessionId(),
      startMs: now,
      accumulatedMs: 0,
      note: target.note ?? "",
      noteAt: target.note ? target.noteAt : undefined,
    };
    this.emit();
    return { type: "start", active: this.active };
  }

  /** 专注期间切到别的事：打断计数 +1（同一任务内的停止/继续不算） */
  private noteFocusInterrupt() {
    if (this.focus) this.focus.interruptCount += 1;
  }

  private activeForTask(task: Task, now: number): ActiveTask {    const category = task.categoryId ? this.getSlot(task.categoryId) : undefined;
    return {
      slotId: category?.id ?? UNCATEGORIZED_ID,
      slotName: category?.name ?? UNCATEGORIZED_NAME,
      itemName: task.text,
      taskId: task.id,
      sessionId: this.newSessionId(),
      startMs: now,
      accumulatedMs: 0,
      note: "",
      attachments: [],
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

    const blockedBy = this.taskBlockedBy(taskId);
    if (blockedBy.length) return { type: "blocked", task, by: blockedBy };

    if (this.active) this.noteFocusInterrupt();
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

  /**
   * 把正在计时的任务在 atMs 处断开：[startMs, atMs] 落盘，计时从 resumeAtMs 继续（同 session）。
   * 用于「离座归来丢弃离开时间」：atMs = 离座时刻，resumeAtMs = 归来时刻。
   * 断开后同一 session 分成两段 → 打断统计自动 +1。
   * startMs 到 atMs 不足 1 分钟时不落盘，只把开始时间移到 resumeAtMs（误触保护）。
   * skipUndo：调用方已经自己留过撤销快照（见 recordAway）。
   */
  splitActiveAt(atMs: number, resumeAtMs: number = this.now(), skipUndo = false): { finished: Segment | null; resumed: ActiveTask } | null {
    if (!this.active) return null;
    const now = this.now();
    const startMs = this.active.startMs;
    const at = Math.max(startMs, Math.min(atMs, now));
    const resume = Math.max(at, Math.min(resumeAtMs, now));
    if (!skipUndo) this.snapshotUndoable("归档离开时间");
    let finished: Segment | null = null;
    if (at - startMs >= MIN) {
      finished = {
        id: uid("R"),
        startMs,
        endMs: at,
        slotId: this.active.slotId,
        slotName: this.active.slotName,
        itemName: this.active.itemName,
        sessionId: this.active.sessionId,
        note: this.active.note,
        noteAt: this.active.noteAt,
      };
      this.appendSegments([finished]);
      this.active.accumulatedMs += at - startMs;
    }
    this.active.startMs = resume;
    this.emit();
    return { finished, resumed: this.active };
  }

  /**
   * 离开的这段时间记成一条独立记录（离座 / 被叫去做别的事）：
   * 原任务在离开处切开、归来后继续；没有任务覆盖这段时间时只补记录。
   * 整步只留一个撤销快照：撤销时「切开」和「补记录」一起退回。
   */
  recordAway(input: { startMs: number; endMs: number; slotId: string; itemName: string }): Segment | null {
    const itemName = input.itemName.trim();
    if (!itemName) return null;
    this.snapshotUndoable("记录离开时间");
    if (this.active && this.active.startMs < input.endMs) {
      this.splitActiveAt(input.startMs, input.endMs, true);
    }
    return this.insertSegment({ ...input, itemName }, true);
  }

  /**
   * 挂起当前计时项（压栈），并自动恢复栈里「最近挂起」的那一项继续计时。
   * 快速切换面板用：回车选中正在执行的那一行 = 先挂起它，再把最近压栈的捞出来做。
   * 与 tap/tapItem 点同一项的区别：那是「停止」（结束该片段、不入栈），这里保留 session 可恢复。
   * 栈里没有别的项时就只挂起，不自动开始任何东西。
   */
  suspendActive(): TapResult {
    if (!this.active) return { type: "noop" };
    const now = this.now();
    // 压栈前先记住栈顶：pushCurrent 之后当前项会占住栈顶，不能再取 last
    const top = this.stack.length > 0 ? this.stack[this.stack.length - 1] : null;
    const suspended = this.pushCurrent(now);
    if (!suspended) return { type: "noop" };
    if (top) {
      const idx = this.stack.indexOf(top);
      if (idx !== -1) {
        const [entry] = this.stack.splice(idx, 1);
        const resumed = this.resumeEntry(entry, now);
        this.emit();
        return { type: "suspend", suspended, resumed };
      }
    }
    this.emit();
    return { type: "suspend", suspended, resumed: null };
  }

  /** 恢复挂起栈中指定的一项（顶栏面包屑点击，支持同方块多个挂起项） */
  resumeStackAt(idx: number): ActiveTask | null {
    const entry = this.stack[idx];
    if (!entry) return null;
    const now = this.now();
    this.stack.splice(idx, 1);
    this.pushCurrent(now);
    const resumed = this.resumeEntry(entry, now);
    this.emit();
    return resumed;
  }

  /** 长按：运行中 → 收工并清栈；挂起中 → 出栈；空闲 → 返回 null 由 UI 打开编辑 */
  longPress(slotId: string): { finished: Segment | null; cleared: number } | "edit" | null {
    const now = this.now();
    if (this.active && this.active.slotId === slotId) {
      this.snapshotUndoable("收工并清空挂起栈");
      const finished = this.commitActive(now, true);
      const cleared = this.stack.length;
      this.stack = [];
      this.emit();
      return { finished, cleared };
    }
    const idx = this.findInStack(slotId);
    if (idx !== -1) {
      this.stack.splice(idx, 1);
      this.emit();
      return { finished: null, cleared: 1 };
    }
    return "edit";
  }

  removeStackAt(idx: number): StackEntry | null {
    const entry = this.stack[idx];
    if (!entry) return null;
    this.snapshotUndoable(`移出挂起项「${entry.itemName}」`);
    this.stack.splice(idx, 1);
    this.emit();
    return entry;
  }

  /** 丢弃当前误触（栈非空则恢复栈顶） */
  discardActive(): string | null {
    if (!this.active) return null;
    const name = this.active.itemName;
    this.active = null;
    if (this.stack.length > 0) this.resumeEntry(this.stack.pop()!, this.now());
    this.emit();
    return name;
  }

  /* ------------------------------------------------------------------ */
  /* 子项与方块管理                                                      */
  /* ------------------------------------------------------------------ */

  /** 滚轮滚动。只改展示位置；运行中的方块由此进入「预览态」，由 UI 决定何时弹回 */
  scroll(slotId: string, delta: number): string | null {
    const slot = this.getSlot(slotId);
    if (!slot) return null;
    const list = this.visibleItems(slot);
    if (list.length <= 1) return null;
    slot.index = (slot.index + delta + list.length) % list.length;
    this.localOnly = true;
    this.emit();
    return list[slot.index].text;
  }

  /** 把滚轮直接定位到某个子项（手机外屏点拆分小方块时用） */
  setCurrentItemIndex(slotId: string, itemId: string): boolean {
    const slot = this.getSlot(slotId);
    if (!slot) return false;
    const list = this.visibleItems(slot);
    const idx = list.findIndex((it) => it.id === itemId);
    if (idx < 0) return false;
    slot.index = idx;
    this.emit();
    return true;
  }

  /** 预览超时后把滚轮拨回正在运行的子项 */
  bounceBack(slotId: string) {
    if (!this.active || this.active.slotId !== slotId) return;
    const slot = this.getSlot(slotId);
    if (!slot) return;
    const before = slot.index;
    this.syncSlotToItem(slotId, this.active.itemName);
    if (before !== slot.index) {
      this.localOnly = true;
      this.emit();
    }
  }

  /** 标记指定子项完成并归档；正在跑它时先停止。至少保留一条可见子项。 */
  markItemDone(slotId: string, itemId: string): SubItem | null {
    const slot = this.getSlot(slotId);
    if (!slot) return null;
    const list = this.visibleItems(slot);
    const target = list.find((it) => it.id === itemId);
    if (!target) return null;
    if (list.length <= 1) return null; // 至少留一条可计时的
    this.snapshotUndoable(`完成子项「${target.text}」`);
    if (this.active && this.active.slotId === slotId && this.active.itemName === target.text) this.tap(slotId);
    target.done = true;
    target.doneAt = this.now();
    slot.index = Math.max(0, Math.min(slot.index, this.visibleItems(slot).length - 1));
    // 挂起栈里对应该子项的条目一并移除
    const si = this.stack.findIndex((e) => e.slotId === slotId && e.itemName === target.text);
    if (si !== -1) this.stack.splice(si, 1);
    this.bumpTasks();
    this.emit();
    return target;
  }

  /** 标记当前子项完成并归档；正在跑它时先停止 */
  markCurrentDone(slotId: string): SubItem | null {
    const slot = this.getSlot(slotId);
    if (!slot) return null;
    if (this.active && this.active.slotId === slotId && this.isPreviewingOther(slotId)) {
      this.bounceBack(slotId);
      return null;
    }
    return this.markItemDone(slotId, this.currentItem(slot).id);
  }

  renameItem(slotId: string, itemId: string, text: string) {
    const clean = text.trim();
    if (!clean) return;
    const slot = this.getSlot(slotId);
    const item = slot?.items.find((it) => it.id === itemId);
    if (!slot || !item) return;
    const old = item.text;
    item.text = clean;
    // 正在跑或挂起的同名项跟着改名
    if (this.active && this.active.slotId === slotId && this.active.itemName === old) this.active.itemName = clean;
    for (const e of this.stack) if (e.slotId === slotId && e.itemName === old) e.itemName = clean;
    this.emit();
  }

  /** 把子项排进某天计划（date=null 表示清除）。min 为当天 0 点起的分钟数，null 表示不排具体时间。 */
  planItem(slotId: string, itemId: string, date: string | null, min: number | null = null): boolean {
    const slot = this.getSlot(slotId);
    const item = slot?.items.find((it) => it.id === itemId);
    if (!slot || !item) return false;
    if (date && item.done) return false;
    if (date) {
      item.plannedDate = date;
      item.plannedMin =
        typeof min === "number" && Number.isFinite(min) ? Math.max(0, Math.min(1439, Math.round(min))) : null;
    } else {
      delete item.plannedDate;
      delete item.plannedMin;
    }
    this.emit();
    return true;
  }

  /** 在方块里加一条子项。toFront 时放到滚轮最前并选中。
   *  返回 null 的情况：方块不存在 / 名字为空 / 与本方块现有未完成子项重名。
   *  重名必须拒绝：计时与挂起状态靠「方块 id + 子项名」识别，重名会串。 */
  addItem(slotId: string, text: string, opts: { source?: SubItem["source"]; toFront?: boolean; note?: string } = {}): SubItem | null {
    const slot = this.getSlot(slotId);
    const clean = text.trim();
    if (!slot || !clean) return null;
    if (this.visibleItems(slot).some((it) => it.text === clean)) return null;
    const item: SubItem = {
      id: uid("I"),
      text: clean,
      done: false,
      source: opts.source ?? "manual",
      createdAt: this.now(),
      note: opts.note?.trim() || undefined,
      noteAt: opts.note?.trim() ? this.now() : undefined,
    };
    if (opts.toFront) {
      slot.items.unshift(item);
      slot.index = 0;
    } else {
      slot.items.push(item);
    }
    this.emit();
    return item;
  }

  /** 给某条子项追加备注：多条用换行分隔，历史不覆盖。
   *  若这条子项正在计时，活动备注也同步追加，停下时一起落盘。 */
  appendItemNote(slotId: string, itemId: string, note: string): boolean {
    const slot = this.getSlot(slotId);
    const clean = note.trim();
    if (!slot || !clean) return false;
    const item = slot.items.find((it) => it.id === itemId);
    if (!item) return false;
    const join = (cur: string) => (cur ? `${cur}\n${clean}` : clean);
    item.note = join(item.note ?? "");
    item.noteAt = this.now();
    if (this.active && this.active.slotId === slotId && this.active.itemName === item.text) {
      this.active.note = join(this.active.note);
      this.stampNoteAt(this.active);
    }
    this.emit();
    return true;
  }

  addSlot(input: { name: string; accent: string; accentBg: string; items?: string[]; isMajor?: boolean; wide?: boolean; size?: Slot["size"]; spread?: Slot["spread"]; weeklyGoalMin?: number | null }): Slot {
    const slot: Slot = {
      id: uid("slot_"),
      name: input.name.trim() || "新方块",
      accent: input.accent,
      accentBg: input.accentBg,
      isMajor: !!input.isMajor,
      wide: input.isMajor ? false : !!input.wide,
      size: input.size ?? (input.isMajor ? "large" : input.wide ? "wide" : "normal"),
      weeklyGoalMin: input.weeklyGoalMin ?? null,
      spread: input.spread ?? "none",
      items: (input.items?.length ? input.items : [input.name]).map((text) => ({
        id: uid("I"),
        text,
        done: false,
        source: "manual" as const,
        createdAt: this.now(),
      })),
      index: 0,
    };
    this.slots.push(slot);
    this.emit();
    return slot;
  }

  updateSlot(slotId: string, patch: Partial<Pick<Slot, "name" | "accent" | "accentBg" | "isMajor" | "wide" | "size" | "weeklyGoalMin" | "spread">>) {
    const slot = this.getSlot(slotId);
    if (!slot) return;
    const nameChanged = patch.name !== undefined && patch.name.trim() && patch.name.trim() !== slot.name;
    Object.assign(slot, patch, patch.name !== undefined ? { name: patch.name.trim() || slot.name } : {});
    if (patch.size) {
      slot.isMajor = patch.size === "large";
      slot.wide = patch.size === "wide";
    } else if (patch.isMajor !== undefined || patch.wide !== undefined) {
      slot.size = slot.isMajor ? "large" : slot.wide ? "wide" : "normal";
    }
    if (slot.isMajor) slot.wide = false;
    if (patch.wide) slot.isMajor = false;
    if (nameChanged) {
      if (this.active && this.active.slotId === slotId) this.active.slotName = slot.name;
      for (const e of this.stack) if (e.slotId === slotId) e.slotName = slot.name;
    }
    this.emit();
  }

  deleteSlot(slotId: string): { ok: true; name: string } | { ok: false; err: string } {
    if (this.slots.length <= 2) return { ok: false, err: "至少保留 2 个方块" };
    const slot = this.getSlot(slotId);
    if (!slot) return { ok: false, err: "未找到方块" };
    this.snapshotUndoable(`删除方块「${slot.name}」`);
    for (const t of this.tasks) if (t.categoryId === slotId) t.categoryId = null;
    this.bumpTasks();
    if (this.active?.slotId === slotId && this.active.taskId) {
      this.active.slotId = UNCATEGORIZED_ID;
      this.active.slotName = UNCATEGORIZED_NAME;
    } else if (this.active && this.active.slotId === slotId) {
      this.commitActive(this.now(), true);
    }
    this.stack = this.stack.map((e) =>
      e.slotId === slotId && e.taskId ? { ...e, slotId: UNCATEGORIZED_ID, slotName: UNCATEGORIZED_NAME } : e,
    );
    this.stack = this.stack.filter((e) => e.slotId !== slotId);
    this.slots = this.slots.filter((s) => s.id !== slotId);
    this.emit();
    return { ok: true, name: slot.name };
  }

  moveSlot(slotId: string, dir: -1 | 1) {
    const idx = this.slots.findIndex((s) => s.id === slotId);
    const to = idx + dir;
    if (idx < 0 || to < 0 || to >= this.slots.length) return;
    [this.slots[idx], this.slots[to]] = [this.slots[to], this.slots[idx]];
    this.emit();
  }

  /** 拖动排序：把 slotId 精确移动到 slots 数组的 toIndex 位置（0 ~ length-1） */
  moveSlotTo(slotId: string, toIndex: number): boolean {
    const from = this.slots.findIndex((s) => s.id === slotId);
    if (from < 0) return false;
    const to = Math.max(0, Math.min(toIndex, this.slots.length - 1));
    if (from === to) return false;
    const [s] = this.slots.splice(from, 1);
    this.slots.splice(to, 0, s);
    this.emit();
    return true;
  }

  /** 按给定 id 顺序一次性重排方块（用于取消拖拽还原，避免多次 emit） */
  setSlotOrder(ids: string[]) {
    const byId = new Map(this.slots.map((s) => [s.id, s]));
    const next: Slot[] = [];
    for (const id of ids) {
      const s = byId.get(id);
      if (s) {
        next.push(s);
        byId.delete(id);
      }
    }
    for (const rest of byId.values()) next.push(rest);
    if (next.every((s, i) => s === this.slots[i])) return;
    this.slots = next;
    this.emit();
  }

  /** 拖动排序：把 slotId 移到 refSlotId 当前所在的位置 */
  insertSlotBefore(slotId: string, refSlotId: string) {
    if (slotId === refSlotId) return;
    const ri = this.slots.findIndex((x) => x.id === refSlotId);
    if (ri < 0) return;
    this.moveSlotTo(slotId, ri);
  }

  /** 组内重排子项（toVisIdx 是未完成子项列表里的目标下标） */
  reorderItem(slotId: string, itemId: string, toVisIdx: number): boolean {
    const slot = this.getSlot(slotId);
    if (!slot) return false;
    const vis = this.visibleItems(slot);
    const from = vis.findIndex((i) => i.id === itemId);
    if (from < 0) return false;
    const clamped = Math.max(0, Math.min(toVisIdx, vis.length - 1));
    if (from === clamped) return false;
    const curId = vis[Math.max(0, Math.min(slot.index, vis.length - 1))]?.id;
    const reordered = vis.filter((i) => i.id !== itemId);
    reordered.splice(clamped, 0, vis[from]);
    slot.items = [...reordered, ...slot.items.filter((i) => i.done)];
    // 重排后保持原来选中的子项不串位（运行中尤其不能飘到别的子项）
    const kept = curId ? reordered.findIndex((i) => i.id === curId) : -1;
    slot.index = kept >= 0 ? kept : Math.max(0, Math.min(slot.index, reordered.length - 1));
    this.emit();
    return true;
  }

  /**
   * 校验子项能否跨组移到目标方块（不改动状态，供拖拽实时预览提前判断）。
   */
  canMoveItemAcross(
    fromSlotId: string,
    itemId: string,
    toSlotId: string,
  ): "ok" | "running" | "missing" | "duplicate" | "last_item" {
    const from = this.getSlot(fromSlotId);
    const to = this.getSlot(toSlotId);
    if (!from || !to) return "missing";
    if (fromSlotId === toSlotId) return "ok";
    const visFrom = this.visibleItems(from);
    const target = visFrom.find((i) => i.id === itemId);
    if (!target) return "missing";
    if (this.active?.slotId === fromSlotId && this.active.itemName === target.text) return "running";
    if (this.stack.some((e) => e.slotId === fromSlotId && e.itemName === target.text)) return "running";
    if (visFrom.length <= 1) return "last_item";
    if (this.visibleItems(to).some((i) => i.text === target.text)) return "duplicate";
    return "ok";
  }

  /**
   * 把子项移到另一个方块（跨组拖拽）。
   * targetPos：true=插到开头并选中，false=插到未完成末尾，number=精确插到目标未完成列表的该下标。
   * 正在计时/挂起、源组只剩 1 条、或目标已有同名子项时拒绝。
   */
  moveItemAcross(
    fromSlotId: string,
    itemId: string,
    toSlotId: string,
    targetPos: boolean | number = true,
  ): "ok" | "running" | "missing" | "duplicate" | "last_item" {
    const check = this.canMoveItemAcross(fromSlotId, itemId, toSlotId);
    if (check !== "ok" || fromSlotId === toSlotId) return check;
    const from = this.getSlot(fromSlotId)!;
    const to = this.getSlot(toSlotId)!;
    const fromVisBefore = this.visibleItems(from);
    const fromCurId = fromVisBefore[Math.max(0, Math.min(from.index, fromVisBefore.length - 1))]?.id;
    const toVisBefore = this.visibleItems(to);
    const toCurId = toVisBefore[Math.max(0, Math.min(to.index, toVisBefore.length - 1))]?.id;

    const idx = from.items.findIndex((i) => i.id === itemId);
    const [target] = from.items.splice(idx, 1);

    const fromVisAfter = this.visibleItems(from);
    const fromKept = fromCurId ? fromVisAfter.findIndex((i) => i.id === fromCurId) : -1;
    from.index = fromKept >= 0 ? fromKept : Math.max(0, Math.min(from.index, fromVisAfter.length - 1));

    const toDone = to.items.filter((i) => i.done);
    const toVis = [...toVisBefore];
    let insertAt: number;
    if (typeof targetPos === "number") insertAt = Math.max(0, Math.min(targetPos, toVis.length));
    else insertAt = targetPos ? 0 : toVis.length;
    toVis.splice(insertAt, 0, target);
    to.items = [...toVis, ...toDone];

    // 目标方块正在计时时必须锁住它的运行项，避免移入新项把它顶进预览态
    const toRunning = this.active?.slotId === toSlotId;
    if (targetPos === true && !toRunning) {
      to.index = 0;
    } else {
      const toKept = toCurId ? toVis.findIndex((i) => i.id === toCurId) : -1;
      to.index = toKept >= 0 ? toKept : 0;
    }
    this.emit();
    return "ok";
  }

  /** 把滚轮定位到指定子项（列表布局里点某一行 = 选中它） */
  setSlotIndex(slotId: string, idx: number) {
    const slot = this.getSlot(slotId);
    if (!slot) return;
    slot.index = Math.max(0, Math.min(idx, this.visibleItems(slot).length - 1));
    this.localOnly = true;
    this.emit();
  }

  /** 用一套模板整体替换方块。正在计时/挂起的任务若属于被替换掉的方块则先落盘再清掉 */
  replaceSlots(newSlots: Slot[]) {
    this.snapshotUndoable("应用模板");
    const oldName = new Map(this.slots.map((s) => [s.id, s.name]));
    const newByName = new Map(newSlots.map((s) => [s.name, s.id]));
    for (const t of this.tasks) {
      const name = t.categoryId ? oldName.get(t.categoryId) : undefined;
      t.categoryId = name && newByName.has(name) ? newByName.get(name)! : null;
    }
    this.bumpTasks();
    // 尽量保住正在进行的计时：新方块里若有同名子项则接力，否则才落盘
    if (this.active) {
      if (this.active.taskId) {
        const nextId = newByName.get(this.active.slotName);
        if (nextId) {
          this.active.slotId = nextId;
        } else {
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
    // 挂起栈同理：找得到接力的就留着，找不到的直接丢弃（不落盘，因为它们本来就没结束）
    const byName = new Map(newSlots.map((s) => [s.name, s]));
    this.stack = this.stack
      .map((e) => {
        if (e.taskId) {
          const nextId = newByName.get(e.slotName);
          return nextId ? { ...e, slotId: nextId } : { ...e, slotId: UNCATEGORIZED_ID, slotName: UNCATEGORIZED_NAME };
        }
        const heir = byName.get(e.slotName);
        return heir && heir.items.some((it) => !it.done && it.text === e.itemName) ? { ...e, slotId: heir.id } : null;
      })
      .filter((x): x is StackEntry => x !== null);
    this.slots = newSlots;
    this.emit();
  }

  /* ------------------------------------------------------------------ */
  /* 时间校准                                                            */
  /* ------------------------------------------------------------------ */

  /** 把当前运行项的开始时间往前补 backMin 分钟时会碰到什么 */
  analyzeBackfill(backMin: number, borrowOverGap = false): BackfillPlan | null {
    if (!this.active) return null;
    const startMs = this.active.startMs;
    const req = Math.max(0, backMin) * MIN;
    const prev = this.previousRecord(startMs);
    const none: BackfillPlan = {
      mode: "free",
      effectiveMin: backMin,
      borrowMin: 0,
      prev: null,
      gapMin: Infinity,
      maxBorrowMin: 0,
      canBorrowOverGap: false,
      capped: false,
      hint: backMin > 0 ? `开始时间将提前至 ${fmtClock(startMs - req)}` : "滚轮或直接输入分钟数",
    };
    if (!prev) return none;

    const gapMs = Math.max(0, startMs - prev.endMs);
    const gapMin = Math.floor(gapMs / MIN);
    const maxBorrowMin = Math.max(0, Math.floor((prev.endMs - prev.startMs) / MIN) - 1);

    if (gapMs <= ADJACENT_GAP_MS) {
      const effectiveMin = Math.min(backMin, gapMin + maxBorrowMin);
      const borrowMin = Math.max(0, effectiveMin - gapMin);
      const capped = backMin > effectiveMin;
      return {
        mode: "adjacent_split",
        effectiveMin,
        borrowMin,
        prev,
        gapMin,
        maxBorrowMin,
        canBorrowOverGap: false,
        capped,
        hint:
          backMin === 0
            ? `与「${prev.itemName}」紧邻，补的时间会从它的尾段划过来（最多 ${gapMin + maxBorrowMin}m）`
            : `从「${prev.itemName}」尾段划出 ${borrowMin}m 给当前项${capped ? `（已到上限，给对方保留 1m）` : ""}`,
      };
    }

    if (backMin <= gapMin) {
      return {
        mode: "fill_gap",
        effectiveMin: backMin,
        borrowMin: 0,
        prev,
        gapMin,
        maxBorrowMin,
        canBorrowOverGap: false,
        capped: false,
        hint:
          backMin === 0
            ? `前面有 ${gapMin}m 空白（到 ${fmtClock(prev.endMs)}），可以直接补`
            : `填补空白 ${backMin}m，开始提前至 ${fmtClock(startMs - req)}，不改动上一条`,
      };
    }

    if (borrowOverGap) {
      const effectiveMin = Math.min(backMin, gapMin + maxBorrowMin);
      const borrowMin = Math.max(0, effectiveMin - gapMin);
      return {
        mode: "gap_plus_borrow",
        effectiveMin,
        borrowMin,
        prev,
        gapMin,
        maxBorrowMin,
        canBorrowOverGap: true,
        capped: backMin > effectiveMin,
        hint: `填满 ${gapMin}m 空白，再从「${prev.itemName}」尾段缩减 ${borrowMin}m`,
      };
    }
    return {
      mode: "gap_capped",
      effectiveMin: gapMin,
      borrowMin: 0,
      prev,
      gapMin,
      maxBorrowMin,
      canBorrowOverGap: maxBorrowMin > 0,
      capped: true,
      hint: `空白只有 ${gapMin}m，已按上限处理；再往前会动到「${prev.itemName}」`,
    };
  }

  applyBackfill(backMin: number, borrowOverGap = false): BackfillPlan | null {
    const plan = this.analyzeBackfill(backMin, borrowOverGap);
    if (!plan || plan.effectiveMin <= 0 || !this.active) return null;
    this.snapshotUndoable("补时");
    this.active.startMs -= plan.effectiveMin * MIN;
    if (plan.prev && plan.borrowMin > 0) {
      this.patchSegment(plan.prev.id, {
        endMs: Math.max(plan.prev.startMs + MIN, this.active.startMs),
      });
      const entry = this.stack.find((e) => e.sessionId === plan.prev!.sessionId);
      if (entry) entry.accumulatedMs = Math.max(MIN, entry.accumulatedMs - plan.borrowMin * MIN);
    }
    this.emit();
    return plan;
  }

  rollbackEnd(segId: string, minutes: number): Segment | null {
    const rec = this.findSegment(segId);
    if (!rec || minutes <= 0) return null;
    this.snapshotUndoable("扣减结束时间");
    const next = this.patchSegment(rec.id, {
      endMs: Math.max(rec.startMs + MIN, rec.endMs - minutes * MIN),
    });
    this.emit();
    return next;
  }

  /**
   * 调整结束时间：只动这一段，但碰到后面的片段时把它的起点一起推后（它跟着变短），
   * 保证区间永不重叠；后面的片段至少留 1 分钟，因此本段最多长到它结束前 1 分钟。
   * 正在计时的那段不能被压缩，最多贴到它的起点。
   * 拖动过程中传 recordUndo = false，只在第一帧记一次撤销快照。
   */
  setEnd(segId: string, endMs: number, recordUndo = true): Segment | null {
    const rec = this.findSegment(segId);
    if (!rec) return null;
    if (recordUndo) this.snapshotUndoable("调整结束时间");
    let end = Math.max(rec.startMs + MIN, Math.round(endMs));
    if (this.active && this.active.startMs > rec.startMs) {
      end = Math.min(end, Math.max(rec.startMs + MIN, this.active.startMs));
    }
    // 后面最近的一段：本段变长时推后它的起点（它少掉同样的时长）——单遍扫描，不建中间数组
    let next: Segment | null = null;
    for (const r of this.segments) {
      if (r.id !== rec.id && r.startMs > rec.startMs && (!next || r.startMs < next.startMs)) next = r;
    }
    const patches: { id: string; patch: Partial<Segment> }[] = [];
    if (next && end > next.startMs) {
      end = Math.min(end, Math.max(next.startMs, next.endMs - MIN));
      if (end > next.startMs) patches.push({ id: next.id, patch: { startMs: end } });
    }
    // 先完成对 end 的钳制，再记 rec 的补丁（rec.endMs 必须用钳制后的值）
    patches.unshift({ id: rec.id, patch: { endMs: end } });
    const patched = this.patchSegments(patches).get(rec.id) ?? null;
    this.sortSegments();
    this.emit();
    return patched;
  }

  /**
   * 补录一段记录（补空白 / 手动修正）。起点在未来时返回 null（不允许补录未来）。
   *
   * 重叠规则（与 cike-timer 同思路，新段优先）：
   *  - 与既有片段重叠的部分被裁掉：完全被覆盖的删除，部分重叠的截短，中间被穿过的一分为二
   *    （两段共用原 session，「被打断」统计仍把它们当同一事项）。
   *  - 命中正在计时的任务：在插入点断开——之前的部分当场落盘、计时从插入段末尾继续，不中断。
   *  - 挂起栈里对应 session 的累计时长按裁剪后的片段重算，避免显示虚高。
   * 整个操作 8 秒内可撤销。
   */
  insertSegment(input: { startMs: number; endMs: number; slotId: string; itemName: string; note?: string; noteAt?: number }, skipUndo = false): Segment | null {
    const now = this.now();
    const startMs = Math.max(0, input.startMs);
    if (startMs >= now) return null;
    const endMs = Math.min(Math.max(input.endMs, startMs + 1000), now);
    if (!skipUndo) this.snapshotUndoable("补录区间");
    const slot = this.getSlot(input.slotId);
    const rec: Segment = {
      id: uid("G"),
      startMs,
      endMs,
      slotId: input.slotId,
      slotName: slot?.name ?? "",
      itemName: input.itemName,
      sessionId: this.newSessionId(),
      note: input.note ?? "",
      noteAt: input.note?.trim() ? input.noteAt ?? this.now() : undefined,
    };
    this.appendSegments([rec]);
    this.resolveOverlaps(rec);
    this.sortSegments();
    this.emit();
    return rec;
  }

  /**
   * 让 rec 独占自己的 [startMs, endMs)：裁掉其它片段与之重叠的部分
   * （完全覆盖删、部分截短、穿过一分为二），并处理计时中任务与挂起栈累计。
   * 补录与编辑记录共用同一套让位规则（新范围优先）。
   */
  private resolveOverlaps(rec: Segment) {
    const kept: Segment[] = [];
    // rec 自身可能刚改过时间；被裁 / 被删 / 被拆的片段也要标记，存盘时只发这些
    const touched = [rec.id];
    const removedIds: string[] = [];
    for (const r of this.segments) {
      if (r === rec || r.endMs <= rec.startMs || r.startMs >= rec.endMs) {
        kept.push(r);
      } else if (r.startMs >= rec.startMs && r.endMs <= rec.endMs) {
        // 完全被覆盖 → 删除
        touched.push(r.id);
        removedIds.push(r.id);
      } else if (r.startMs < rec.startMs && r.endMs > rec.endMs) {
        // 跨覆盖 → 一分为二，session 保持
        touched.push(r.id);
        const a = this.segCopy(r, { id: uid("R"), endMs: rec.startMs });
        const b = this.segCopy(r, { id: uid("R"), startMs: rec.endMs });
        kept.push(a, b);
        touched.push(a.id, b.id);
        this.segIndex.delete(r.id);
        this.segIndex.set(a.id, a);
        this.segIndex.set(b.id, b);
      } else if (r.startMs < rec.startMs) {
        touched.push(r.id);
        const next = this.segCopy(r, { endMs: rec.startMs });
        kept.push(next);
        this.segIndex.set(next.id, next);
      } else {
        touched.push(r.id);
        const next = this.segCopy(r, { startMs: rec.endMs });
        kept.push(next);
        this.segIndex.set(next.id, next);
      }
    }
    for (const id of removedIds) this.segIndex.delete(id);
    Object.freeze(kept);
    this.segments = kept;
    this.sanitizedSegArrays.add(kept);
    this.bumpSegments(touched);
    // 正在计时的任务命中区间：在边界断开，计时不断
    if (this.active && this.active.startMs < rec.endMs && this.now() > rec.startMs) {
      if (this.active.startMs < rec.startMs) {
        const head: Segment = {
          id: uid("R"),
          startMs: this.active.startMs,
          endMs: rec.startMs,
          slotId: this.active.slotId,
          slotName: this.active.slotName,
          itemName: this.active.itemName,
          sessionId: this.active.sessionId,
          note: this.active.note,
          noteAt: this.active.noteAt,
        };
        this.appendSegments([head]);
        this.active.accumulatedMs += rec.startMs - this.active.startMs;
      }
      this.active.startMs = rec.endMs;
    }
    // 挂起栈 / 当前计时段的累计时长按现存片段重算（被裁掉的部分不再虚计）
    this.recalcAccumulated();
  }

  /**
   * 编辑既有记录：归属方块、事项名、起止时间、关联任务。时间改动沿用补录的让位规则
   * （新范围优先），8 秒内可撤销。时长不足一分钟时拒绝并返回 null。
   * taskId 传 null 表示解除任务关联（改名为别的事项时避免时长还算在原任务上）。
   */
  updateSegment(
    segId: string,
    patch: { slotId?: string; itemName?: string; startMs?: number; endMs?: number; taskId?: string | null },
  ): Segment | null {
    const rec = this.findSegment(segId);
    if (!rec) return null;
    const startMs = Math.max(0, patch.startMs ?? rec.startMs);
    // 结束时间不能晚于现在，避免凭空造出未来时长
    const endMs = Math.min(patch.endMs ?? rec.endMs, this.now());
    if (endMs - startMs < MIN) return null;
    if (patch.taskId !== undefined && patch.taskId !== null && !this.getTask(patch.taskId)) return null;
    this.snapshotUndoable("修改记录");
    const segPatch: Partial<Segment> = { startMs, endMs };
    if (patch.slotId !== undefined) {
      segPatch.slotId = patch.slotId;
      segPatch.slotName = patch.slotId === UNCATEGORIZED_ID ? UNCATEGORIZED_NAME : this.getSlot(patch.slotId)?.name ?? "";
    }
    if (patch.itemName !== undefined) segPatch.itemName = patch.itemName.trim() || rec.itemName;
    if (patch.taskId !== undefined) segPatch.taskId = patch.taskId ?? undefined;
    const next = this.patchSegment(rec.id, segPatch);
    if (!next) return null;
    this.resolveOverlaps(next);
    this.sortSegments();
    this.emit();
    return next;
  }

  /** 同一 session 的累计时长按现存片段重算（编辑 / 收回时间后防止重复计时） */
  private recalcAccumulated() {
    const sumOf = (sessionId: string) =>
      this.segments
        .filter((r) => r.sessionId === sessionId)
        .reduce((s, r) => s + Math.max(0, r.endMs - r.startMs), 0);
    if (this.active) this.active.accumulatedMs = sumOf(this.active.sessionId);
    for (const e of this.stack) e.accumulatedMs = sumOf(e.sessionId);
  }

  /**
   * 调整正在计时那段的开始时间（例如离座误选「丢弃」后用这里收回时间）。
   * 新范围优先：落在 [startMs, now) 里的既有片段会被裁掉；8 秒内可撤销。
   */
  updateActiveStart(startMs: number): boolean {
    if (!this.active) return false;
    const now = this.now();
    const next = Math.max(0, Math.min(Math.round(startMs), now - MIN));
    if (next === this.active.startMs) return true;
    this.snapshotUndoable("调整开始时间");
    const kept: Segment[] = [];
    for (const r of this.segments) {
      if (r.endMs <= next || r.startMs >= now) {
        kept.push(r);
      } else if (r.startMs >= next && r.endMs <= now) {
        // 完全被正在计时的段覆盖 → 删除
      } else if (r.startMs < next) {
        kept.push(this.segCopy(r, { id: uid("R"), endMs: next }));
      } else {
        kept.push(this.segCopy(r, { id: uid("R"), startMs: now }));
      }
    }
    this.replaceSegments(kept);
    this.bumpSegments();
    this.active.startMs = next;
    this.recalcAccumulated();
    this.emit();
    return true;
  }

  /** 修改正在计时那段的归属方块 / 事项名 / 关联任务（taskId 传 null 解除关联） */
  updateActive(patch: { slotId?: string; itemName?: string; taskId?: string | null }): boolean {
    if (!this.active) return false;
    if (patch.taskId !== undefined && patch.taskId !== null && !this.getTask(patch.taskId)) return false;
    if (patch.slotId !== undefined) {
      if (patch.slotId === UNCATEGORIZED_ID) {
        this.active.slotId = UNCATEGORIZED_ID;
        this.active.slotName = UNCATEGORIZED_NAME;
      } else {
        const slot = this.getSlot(patch.slotId);
        if (!slot) return false;
        this.active.slotId = slot.id;
        this.active.slotName = slot.name;
      }
    }
    if (patch.itemName !== undefined) {
      const name = patch.itemName.trim();
      if (name) this.active.itemName = name;
    }
    if (patch.taskId !== undefined) {
      if (patch.taskId === null) delete this.active.taskId;
      else this.active.taskId = patch.taskId;
    }
    this.emit();
    return true;
  }

  /**
   * 预览编辑 / 补录的影响：不落库，只算 [startMs, endMs) 会删除几段、截短几段。
   * segId 传 "ACTIVE" 时表示正在计时那段；传片段 id 时忽略它自身。
   */
  describeOverlap(segId: string, startMs: number, endMs: number): { removed: number; trimmed: number } {
    const start = Math.max(0, startMs);
    const end = Math.min(endMs, this.now());
    let removed = 0;
    let trimmed = 0;
    for (const r of this.segments) {
      if (r.id === segId) continue;
      if (r.endMs <= start || r.startMs >= end) continue;
      if (r.startMs >= start && r.endMs <= end) removed++;
      else trimmed++;
    }
    if (segId !== "ACTIVE" && this.active) {
      const activeEnd = this.now();
      if (this.active.startMs < end && activeEnd > start) trimmed++;
    }
    return { removed, trimmed };
  }

  setNote(segId: string, note: string) {
    const clean = note.trim();
    const rec = segId === "ACTIVE" ? this.active : this.findSegment(segId);
    if (!rec || (rec.note ?? "") === clean) return;
    this.snapshotUndoable("修改备注");
    if (segId === "ACTIVE") {
      this.active!.note = clean;
      this.stampNoteAt(this.active!);
      // ACTIVE 不是 segments 里的行，用空脏集合触发一次及时存盘
      this.bumpSegments([]);
    } else {
      // COW：片段对象已冻结，修改生成新对象
      const hasContent = !!clean || (rec.attachments?.length ?? 0) > 0;
      this.patchSegment(segId, { note: clean, noteAt: hasContent ? this.now() : undefined });
    }
    this.emit();
  }

  /** 时间段备注的图片附件；ACTIVE 表示当前计时段；空数组表示清空 */
  setNoteAttachments(segId: string, attachments: Attachment[]) {
    const rec = segId === "ACTIVE" ? this.active : this.findSegment(segId);
    if (!rec) return;
    if (JSON.stringify(rec.attachments ?? []) === JSON.stringify(attachments)) return;
    this.snapshotUndoable("修改备注附件");
    if (segId === "ACTIVE") {
      if (attachments.length) this.active!.attachments = attachments;
      else delete this.active!.attachments;
      this.stampNoteAt(this.active!);
      // ACTIVE 不是 segments 里的行，用空脏集合触发一次及时存盘
      this.bumpSegments([]);
    } else {
      const hasContent = !!rec.note?.trim() || attachments.length > 0;
      this.patchSegment(segId, {
        attachments: attachments.length ? attachments : undefined,
        noteAt: hasContent ? this.now() : undefined,
      });
    }
    this.emit();
  }

  /** 追加一条备注：多条用换行分隔，历史不覆盖（手机备注框 / 追加场景） */
  appendNote(segId: string, note: string) {
    const clean = note.trim();
    if (!clean) return;
    const join = (cur: string) => (cur ? `${cur}\n${clean}` : clean);
    if (segId === "ACTIVE" && this.active) {
      this.active.note = join(this.active.note);
      this.stampNoteAt(this.active);
      this.bumpSegments([]);
    } else {
      const rec = this.findSegment(segId);
      if (rec) {
        this.patchSegment(segId, { note: join(rec.note), noteAt: this.now() });
      }
    }
    this.emit();
  }

  deleteSegment(segId: string) {
    if (this.segIndex.has(segId)) this.snapshotUndoable("删除记录");
    this.replaceSegments(this.segments.filter((r) => r.id !== segId));
    this.bumpSegments([]);
    this.emit();
  }

  /** 清除一段区间内的记录：完整落在区间内的删除，跨边界的截短保留区间外部分，挂起栈累计随之重算 */
  clearRange(startMs: number, endMs: number) {
    this.snapshotUndoable("清除区间记录");
    const kept: Segment[] = [];
    for (const r of this.segments) {
      if (r.endMs <= startMs || r.startMs >= endMs) {
        kept.push(r);
      } else if (r.startMs >= startMs && r.endMs <= endMs) {
        // 完整落在区间内 → 删除
      } else if (r.startMs < startMs) {
        kept.push(this.segCopy(r, { id: uid("R"), endMs: startMs }));
      } else {
        kept.push(this.segCopy(r, { id: uid("R"), startMs: endMs }));
      }
    }
    this.replaceSegments(kept);
    this.bumpSegments();
    for (const e of this.stack) {
      e.accumulatedMs = this.segments
        .filter((r) => r.sessionId === e.sessionId)
        .reduce((s, r) => s + (r.endMs - r.startMs), 0);
    }
    this.emit();
  }

  clearAll() {
    this.snapshotUndoable("清空全部记录");
    this.active = null;
    this.stack = [];
    this.replaceSegments([]);
    this.bumpSegments();
    this.emit();
  }


  /* ------------------------------------------------------------------ */
  /* 专注模式：倒计时 + 打断计数 + 每日汇总                               */
  /* ------------------------------------------------------------------ */

  startFocus(input: { minutes: number; taskId?: string; label?: string }): FocusState | null {
    const minutes = Math.round(input.minutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 240) return null;
    const task = input.taskId ? this.getTask(input.taskId) : undefined;
    if (input.taskId && !task) return null;
    // 已有专注段先按提前结束归档，开始新的一段
    if (this.focus) this.endFocus(false);
    const now = this.now();
    this.focus = {
      startedAt: now,
      endsAt: now + minutes * MIN,
      plannedMin: minutes,
      taskId: task?.id,
      label: (input.label?.trim() || task?.text || "专注").slice(0, 60),
      interruptCount: 0,
    };
    this.emit();
    return this.focus;
  }

  /** 结束专注；跑满计划时长才算 completed。不足 1 分钟的直接丢弃 */
  endFocus(completed = false, nowMs = this.now()): FocusSession | null {
    const f = this.focus;
    if (!f) return null;
    this.focus = null;
    const endedAt = Math.max(f.startedAt, nowMs);
    if (endedAt - f.startedAt < MIN) {
      this.emit();
      return null;
    }
    const session: FocusSession = {
      id: uid("fs_"),
      label: f.label,
      taskId: f.taskId,
      startedAt: f.startedAt,
      endedAt,
      plannedMin: f.plannedMin,
      interruptCount: f.interruptCount,
      completed: completed || nowMs >= f.endsAt,
    };
    this.focusSessions.push(session);
    this.emit();
    return session;
  }

  /** 每秒 tick：到点自动收尾。返回 true 表示刚刚结束，UI 可播放提示音 */
  tickFocus(nowMs = this.now()): boolean {
    if (!this.focus || nowMs < this.focus.endsAt) return false;
    this.endFocus(true, nowMs);
    return true;
  }

  focusRemainingMs(nowMs = this.now()): number {
    return this.focus ? Math.max(0, this.focus.endsAt - nowMs) : 0;
  }

  /** 某天的专注汇总；包含正在进行的一段 */
  focusSummaryOn(date: string): {
    count: number;
    totalMs: number;
    completed: number;
    interruptCount: number;
    active: boolean;
  } {
    let count = 0;
    let totalMs = 0;
    let completed = 0;
    let interruptCount = 0;
    for (const f of this.focusSessions) {
      if (dateKey(f.startedAt) !== date) continue;
      count++;
      totalMs += Math.max(0, f.endedAt - f.startedAt);
      if (f.completed) completed++;
      interruptCount += f.interruptCount;
    }
    const now = this.now();
    if (this.focus && dateKey(this.focus.startedAt) === date) {
      count++;
      totalMs += Math.max(0, Math.min(now, this.focus.endsAt) - this.focus.startedAt);
      interruptCount += this.focus.interruptCount;
    }
    return { count, totalMs, completed, interruptCount, active: !!this.focus };
  }

  /* ------------------------------------------------------------------ */
  /* 提醒：只到点响，不记时长，不能点击计时                                */
  /* ------------------------------------------------------------------ */

  private sanitizeAlarms(list: Alarm[]): Alarm[] {
    return (Array.isArray(list) ? list : [])
      .filter((a) => {
        if (!a || typeof a.id !== "string" || !a.id) return false;
        if (!Number.isFinite(a.minute) || a.minute < 0 || a.minute > 1439) return false;
        if (typeof a.title !== "string" || !a.title.trim()) return false;
        if (!a.repeat || !isValidAlarmRepeat(a.repeat)) return false;
        return true;
      })
      .map((a) => {
        // 待处理与延后互斥：脏数据里两个都有时以「待处理」为准
        if (!Number.isFinite(a.pendingAt) || (a.pendingAt as number) <= 0) delete a.pendingAt;
        if (!Number.isFinite(a.snoozeUntil) || (a.snoozeUntil as number) <= 0) delete a.snoozeUntil;
        if (a.pendingAt != null) delete a.snoozeUntil;
        return a;
      });
  }

  addAlarm(input: { title: string; minute: number; repeat: Alarm["repeat"] }): Alarm | null {
    const title = input.title.trim();
    if (!title) return null;
    if (!Number.isFinite(input.minute) || input.minute < 0 || input.minute > 1439) return null;
    if (!isValidAlarmRepeat(input.repeat)) return null;
    const alarm: Alarm = {
      id: uid("al_"),
      title,
      minute: Math.round(input.minute),
      repeat: input.repeat,
      enabled: true,
      createdAt: this.now(),
    };
    this.alarms.push(alarm);
    this.bumpAlarms();
    this.emit();
    return alarm;
  }

  updateAlarm(id: string, patch: Partial<Pick<Alarm, "title" | "minute" | "repeat" | "enabled">>): Alarm | null {
    const a = this.alarms.find((x) => x.id === id);
    if (!a) return null;
    if (patch.title !== undefined) {
      const t = patch.title.trim();
      if (!t) return null;
      a.title = t;
    }
    if (patch.minute !== undefined) {
      if (!Number.isFinite(patch.minute) || patch.minute < 0 || patch.minute > 1439) return null;
      const minute = Math.round(patch.minute);
      // 只改标题、时间没变时，保留待处理状态和启用状态
      if (minute !== a.minute) {
        a.minute = minute;
        // 改到未来时间视为重新启用；一次性提醒自动挪到下一次未来时刻
        if (patch.enabled === undefined) a.enabled = true;
        if (a.repeat.kind === "once") {
          const nowMs = this.now();
          const key = dateKey(nowMs);
          const cur = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();
          // 未来日期保持不变；已经过期或当天已过点才挪到下一次未来时刻
          if (a.repeat.date < key || (a.repeat.date === key && a.minute <= cur)) {
            a.repeat = { kind: "once", date: a.minute > cur ? key : addDaysToKey(key, 1) };
          }
        }
        // 时间变了，当天的去重键失效：改了提醒就允许今天再响
        delete a.lastFiredDate;
        delete a.pendingAt;
        delete a.snoozeUntil;
      }
    }
    if (patch.repeat !== undefined) {
      if (!isValidAlarmRepeat(patch.repeat)) return null;
      // 频次没变就保留待处理状态；改了频次才清掉当天的去重与提醒卡
      if (!alarmRepeatEqual(a.repeat, patch.repeat)) {
        a.repeat = patch.repeat;
        delete a.lastFiredDate;
        delete a.pendingAt;
        delete a.snoozeUntil;
      }
    }
    if (patch.enabled !== undefined) {
      a.enabled = patch.enabled;
      if (!patch.enabled) {
        delete a.lastFiredDate;
        delete a.pendingAt;
        delete a.snoozeUntil;
      }
    }
    this.bumpAlarms();
    this.emit();
    return a;
  }

  removeAlarm(id: string): boolean {
    const before = this.alarms.length;
    this.alarms = this.alarms.filter((a) => a.id !== id);
    if (this.alarms.length === before) return false;
    this.bumpAlarms();
    this.emit();
    return true;
  }

  /**
   * 每秒 tick 调一次：返回这一秒刚到点（或延后到点）的提醒。
   * 到点后写入 pendingAt 常驻，直到 acknowledgeAlarm / snoozeAlarm。
   * 正常到点按天去重；一次性提醒响完自动关闭（延后仍可生效）。
   */
  checkAlarms(nowMs: number): Alarm[] {
    const d = new Date(nowMs);
    const cur = d.getHours() * 60 + d.getMinutes();
    const fired: Alarm[] = [];
    for (const a of this.alarms) {
      // 延后分支优先：延后期间不再走正常的整点判断
      if (a.snoozeUntil != null) {
        if (a.snoozeUntil <= nowMs) {
          delete a.snoozeUntil;
          a.pendingAt = nowMs;
          fired.push(a);
        }
        continue;
      }
      // 允许错过精确分钟：睡眠/重启后在补偿窗口内仍补响一次（跨午夜也支持）
      const elapsedMin = cur >= a.minute ? cur - a.minute : 1440 + cur - a.minute;
      if (elapsedMin * MIN > ALARM_GRACE_MS) continue;
      const fireAtMs = nowMs - elapsedMin * MIN;
      const fireKey = dateKey(fireAtMs);
      const due =
        a.enabled &&
        a.lastFiredDate !== fireKey &&
        alarmRepeatOccursOn(a.repeat, fireKey);
      if (!due) continue;
      a.lastFiredDate = fireKey;
      a.pendingAt = nowMs;
      if (a.repeat.kind === "once") a.enabled = false;
      fired.push(a);
    }
    if (fired.length) {
      this.bumpAlarms();
      this.emit();
    }
    return fired;
  }

  /** 到点后再改时间：自动重新启用并排到下一次未来时刻 */
  rescheduleAlarm(id: string, minute: number, nowMs = this.now()): Alarm | null {
    const a = this.alarms.find((x) => x.id === id);
    if (!a) return null;
    if (!Number.isFinite(minute) || minute < 0 || minute > 1439) return null;
    a.minute = Math.round(minute);
    a.enabled = true;
    if (a.repeat.kind === "once") {
      const key = dateKey(nowMs);
      const cur = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();
      a.repeat = { kind: "once", date: a.minute > cur ? key : addDaysToKey(key, 1) };
    }
    delete a.lastFiredDate;
    delete a.pendingAt;
    delete a.snoozeUntil;
    this.bumpAlarms();
    this.emit();
    return a;
  }

  /** 用户已处理：撤掉常驻提醒卡 */
  acknowledgeAlarm(id: string): boolean {
    const a = this.alarms.find((x) => x.id === id);
    if (!a) return false;
    const had = a.pendingAt != null || a.snoozeUntil != null;
    delete a.pendingAt;
    delete a.snoozeUntil;
    if (had) {
      this.bumpAlarms();
      this.emit();
    }
    return true;
  }

  /** 延后：先撤掉当前提醒卡，到点后由 checkAlarms 重新置为待处理 */
  snoozeAlarm(id: string, minutes: number, nowMs = this.now()): Alarm | null {
    const a = this.alarms.find((x) => x.id === id);
    if (!a) return null;
    if (!Number.isFinite(minutes) || minutes <= 0) return null;
    delete a.pendingAt;
    a.snoozeUntil = nowMs + Math.round(minutes) * 60_000;
    this.bumpAlarms();
    this.emit();
    return a;
  }
}

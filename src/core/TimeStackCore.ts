import {
  ActiveTask,
  BackfillPlan,
  Segment,
  Slot,
  Snapshot,
  StackEntry,
  Stats,
  SubItem,
  TapResult,
} from "./types";
import { MIN, fmtClock } from "./format";

export const uid = (prefix = ""): string =>
  prefix + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

const SHORT_TAP_MS = 5_000;
const AMEND_WINDOW_MS = MIN;
const MAX_STACK = 4;
/** 与上一条间隔不超过这个值，视为「上一条忘按停就直接开始了当前事」 */
const ADJACENT_GAP_MS = 2 * MIN;

export type Listener = () => void;

/**
 * 纯状态机：不依赖 React、Tauri、存储。
 * 输入事件，输出新状态；所有时间戳由调用方注入的 now() 提供。
 */
export class TimeStackCore {
  slots: Slot[] = [];
  active: ActiveTask | null = null;
  stack: StackEntry[] = [];
  segments: Segment[] = [];
  sessionSeq = 0;
  /** 每次状态变化自增，供 React 的 useSyncExternalStore 使用 */
  version = 0;

  private listeners = new Set<Listener>();

  constructor(private now: () => number = () => Date.now()) {}

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };

  getVersion = (): number => this.version;

  private emit() {
    this.version += 1;
    this.listeners.forEach((fn) => fn());
  }

  load(snapshot: Snapshot) {
    this.slots = snapshot.slots ?? [];
    this.active = snapshot.active ?? null;
    this.stack = snapshot.stack ?? [];
    this.segments = snapshot.segments ?? [];
    this.sessionSeq = snapshot.sessionSeq ?? 0;
    this.emit();
  }

  toSnapshot(): Snapshot {
    return {
      slots: this.slots,
      active: this.active,
      stack: this.stack,
      segments: this.segments,
      sessionSeq: this.sessionSeq,
    };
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

  allSegmentsInRange(startMs: number, endMs: number): Segment[] {
    const out: Segment[] = [];
    for (const r of this.segments) {
      if (r.endMs > startMs && r.startMs < endMs) out.push(r);
    }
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
        });
      }
    }
    return out.sort((a, b) => a.startMs - b.startMs);
  }

  statsInRange(startMs: number, endMs: number): Stats {
    const list = this.allSegmentsInRange(startMs, endMs);
    const bySlot = new Map<string, number>();
    const sessions = new Map<string, number>();
    let totalMs = 0;
    let maxFocusMs = 0;
    for (const r of list) {
      const d = Math.max(0, Math.min(endMs, r.endMs) - Math.max(startMs, r.startMs));
      totalMs += d;
      if (r.slotId !== "rest") maxFocusMs = Math.max(maxFocusMs, d);
      bySlot.set(r.slotId, (bySlot.get(r.slotId) ?? 0) + d);
      sessions.set(r.sessionId, (sessions.get(r.sessionId) ?? 0) + 1);
    }
    let interruptCount = this.stack.length;
    for (const cnt of sessions.values()) if (cnt > 1) interruptCount += cnt - 1;
    return { totalMs, maxFocusMs, interruptCount, bySlot, segmentCount: list.length };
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

  private pushCurrent(now: number) {
    if (!this.active) return;
    const cur = this.active;
    this.commitActive(now, false);
    if (this.stack.length >= MAX_STACK) this.stack.shift();
    this.stack.push({
      slotId: cur.slotId,
      slotName: cur.slotName,
      itemName: cur.itemName,
      sessionId: cur.sessionId,
      accumulatedMs: cur.accumulatedMs + (now - cur.startMs),
    });
  }

  private resumeEntry(entry: StackEntry, now: number): ActiveTask {
    this.active = {
      slotId: entry.slotId,
      slotName: entry.slotName,
      itemName: entry.itemName,
      sessionId: entry.sessionId,
      startMs: now,
      accumulatedMs: entry.accumulatedMs,
      note: "",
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
    };
    this.segments.push(rec);
    this.segments.sort((a, b) => a.startMs - b.startMs);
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

        this.pushCurrent(now);
        this.active = {
          slotId,
          slotName: slot.name,
          itemName: target,
          sessionId: existingEntry ? existingEntry.sessionId : this.newSessionId(),
          startMs: now,
          accumulatedMs: existingEntry ? existingEntry.accumulatedMs : 0,
          note: "",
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
      const interrupted = { ...this.active };
      this.pushCurrent(now);
      this.active = {
        slotId,
        slotName: slot.name,
        itemName: item.text,
        sessionId: this.newSessionId(),
        startMs: now,
        accumulatedMs: 0,
        note: "",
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
      note: "",
    };
    this.emit();
    return { type: "start", active: this.active };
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
    this.emit();
    return list[slot.index].text;
  }

  /** 预览超时后把滚轮拨回正在运行的子项 */
  bounceBack(slotId: string) {
    if (!this.active || this.active.slotId !== slotId) return;
    const slot = this.getSlot(slotId);
    if (!slot) return;
    const before = slot.index;
    this.syncSlotToItem(slotId, this.active.itemName);
    if (before !== slot.index) this.emit();
  }

  /** 标记当前子项完成并归档；正在跑它时先停止 */
  markCurrentDone(slotId: string): SubItem | null {
    const slot = this.getSlot(slotId);
    if (!slot) return null;
    const list = this.visibleItems(slot);
    if (list.length <= 1) return null; // 至少留一条可计时的
    if (this.active && this.active.slotId === slotId && this.isPreviewingOther(slotId)) {
      this.bounceBack(slotId);
      return null;
    }
    if (this.active && this.active.slotId === slotId) this.tap(slotId);
    const target = this.currentItem(slot);
    target.done = true;
    target.doneAt = this.now();
    slot.index = Math.max(0, Math.min(slot.index, this.visibleItems(slot).length - 1));
    // 挂起栈里对应该子项的条目一并移除
    const si = this.stack.findIndex((e) => e.slotId === slotId && e.itemName === target.text);
    if (si !== -1) this.stack.splice(si, 1);
    this.emit();
    return target;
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

  /** 在方块里加一条子项。toFront 时放到滚轮最前并选中。
   *  返回 null 的情况：方块不存在 / 名字为空 / 与本方块现有未完成子项重名。
   *  重名必须拒绝：计时与挂起状态靠「方块 id + 子项名」识别，重名会串。 */
  addItem(slotId: string, text: string, opts: { source?: SubItem["source"]; toFront?: boolean } = {}): SubItem | null {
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

  addSlot(input: { name: string; accent: string; accentBg: string; items?: string[]; isMajor?: boolean; spread?: Slot["spread"]; weeklyGoalMin?: number | null }): Slot {
    const slot: Slot = {
      id: uid("slot_"),
      name: input.name.trim() || "新方块",
      accent: input.accent,
      accentBg: input.accentBg,
      isMajor: !!input.isMajor,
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

  updateSlot(slotId: string, patch: Partial<Pick<Slot, "name" | "accent" | "accentBg" | "isMajor" | "weeklyGoalMin" | "spread">>) {
    const slot = this.getSlot(slotId);
    if (!slot) return;
    const nameChanged = patch.name !== undefined && patch.name.trim() && patch.name.trim() !== slot.name;
    Object.assign(slot, patch, patch.name !== undefined ? { name: patch.name.trim() || slot.name } : {});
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
    if (this.active && this.active.slotId === slotId) this.commitActive(this.now(), true);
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
    this.emit();
  }

  /** 用一套模板整体替换方块。正在计时/挂起的任务若属于被替换掉的方块则先落盘再清掉 */
  replaceSlots(newSlots: Slot[]) {
    // 尽量保住正在进行的计时：新方块里若有同名子项则接力，否则才落盘
    if (this.active) {
      const heir = newSlots.find((s) => s.name === this.active!.slotName && s.items.some((it) => !it.done && it.text === this.active!.itemName));
      if (heir) {
        this.active.slotId = heir.id;
        this.syncSlotToItem(heir.id, this.active.itemName);
      } else {
        this.commitActive(this.now(), false);
      }
    }
    // 挂起栈同理：找得到接力的就留着，找不到的直接丢弃（不落盘，因为它们本来就没结束）
    const byName = new Map(newSlots.map((s) => [s.name, s]));
    this.stack = this.stack
      .map((e) => {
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
    this.active.startMs -= plan.effectiveMin * MIN;
    if (plan.prev && plan.borrowMin > 0) {
      plan.prev.endMs = Math.max(plan.prev.startMs + MIN, this.active.startMs);
      const entry = this.stack.find((e) => e.sessionId === plan.prev!.sessionId);
      if (entry) entry.accumulatedMs = Math.max(MIN, entry.accumulatedMs - plan.borrowMin * MIN);
    }
    this.emit();
    return plan;
  }

  rollbackEnd(segId: string, minutes: number): Segment | null {
    const rec = this.segments.find((r) => r.id === segId);
    if (!rec || minutes <= 0) return null;
    rec.endMs = Math.max(rec.startMs + MIN, rec.endMs - minutes * MIN);
    this.emit();
    return rec;
  }

  setEnd(segId: string, endMs: number) {
    const rec = this.segments.find((r) => r.id === segId);
    if (!rec) return;
    rec.endMs = Math.max(rec.startMs + MIN, endMs);
    this.emit();
  }

  insertSegment(input: { startMs: number; endMs: number; slotId: string; itemName: string; note?: string }): Segment {
    const slot = this.getSlot(input.slotId);
    const rec: Segment = {
      id: uid("G"),
      startMs: input.startMs,
      endMs: Math.max(input.endMs, input.startMs + MIN),
      slotId: input.slotId,
      slotName: slot?.name ?? "",
      itemName: input.itemName,
      sessionId: this.newSessionId(),
      note: input.note ?? "",
    };
    this.segments.push(rec);
    this.segments.sort((a, b) => a.startMs - b.startMs);
    this.emit();
    return rec;
  }

  setNote(segId: string, note: string) {
    const clean = note.trim();
    if (segId === "ACTIVE" && this.active) this.active.note = clean;
    else {
      const rec = this.segments.find((r) => r.id === segId);
      if (rec) rec.note = clean;
    }
    this.emit();
  }

  deleteSegment(segId: string) {
    this.segments = this.segments.filter((r) => r.id !== segId);
    this.emit();
  }

  clearAll() {
    this.active = null;
    this.stack = [];
    this.segments = [];
    this.emit();
  }
}

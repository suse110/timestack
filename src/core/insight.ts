import { Segment, Slot } from "./types";

/**
 * 打断洞察：TimeStack 独有数据的统一口径。
 * core.statsInRange 与 report.buildRangeReport 的打断计数都用 countInterrupts，
 * 禁止各自再数一遍（口径分叉会让报表之间对不上）。
 */

/** 打断次数：同一 session 的片段数 - 1 之和，加上当前还在挂起栈里的条目数。 */
export function countInterrupts(list: Segment[], stackDepth = 0): number {
  const sessions = new Map<string, number>();
  for (const r of list) sessions.set(r.sessionId, (sessions.get(r.sessionId) ?? 0) + 1);
  let n = stackDepth;
  for (const c of sessions.values()) if (c > 1) n += c - 1;
  return n;
}

export interface InterruptEvent {
  /** 打断发生时刻（打断段开始，裁剪到统计区间内） */
  atMs: number;
  /** 打断结束时刻 */
  byMs: number;
  victimSlotId: string;
  victimSlotName: string;
  interruptorSlotId: string;
  interruptorSlotName: string;
  /** 打断占用时长 = 打断段时长（裁剪到统计区间内） */
  interruptMs: number;
  /** 打断结束后多久回到被打断的事；null = 到区间结束都没回去 */
  returnMs: number | null;
}

export interface SlotInterruptStat {
  slotId: string;
  slotName: string;
  count: number;
  ms: number;
}

export interface InterruptInsight {
  /** 与 countInterrupts 同口径的总打断次数 */
  count: number;
  /** 打断段总时长 */
  interruptedMs: number;
  /** 区间内完成回归的打断次数 */
  returnedCount: number;
  /** 平均回归耗时（打断结束 → 回到原任务）；没有回归样本时为 null */
  avgReturnMs: number | null;
  /** 被打断最多的方块 */
  victims: SlotInterruptStat[];
  /** 打断来源 */
  interruptors: SlotInterruptStat[];
  events: InterruptEvent[];
}

/**
 * 从时间轴上识别完整的打断事件：
 * 片段 A（session X）后面紧跟片段 B（别的 session），且 X 在 B 结束后又有片段 → 一次打断。
 * 归因：受害者 = A 的方块，来源 = B 的方块，占用 = B 的时长，回归 = X 的下一个片段开始 - B 结束。
 */
export function buildInterruptInsight(
  list: Segment[],
  slots: Slot[],
  startMs: number,
  endMs: number,
  stackDepth = 0,
): InterruptInsight {
  const name = (id: string) => slots.find((s) => s.id === id)?.name || id;
  const clip = (s: number, e: number) => Math.max(0, Math.min(endMs, e) - Math.max(startMs, s));
  const sorted = list.slice().sort((a, b) => a.startMs - b.startMs);
  const bySession = new Map<string, number[]>();
  sorted.forEach((r, i) => {
    const arr = bySession.get(r.sessionId) ?? [];
    arr.push(i);
    bySession.set(r.sessionId, arr);
  });

  const events: InterruptEvent[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const r = sorted[i];
    const p = sorted[i - 1];
    if (r.sessionId === p.sessionId) continue;
    const resumes = (bySession.get(p.sessionId) ?? []).filter((j) => sorted[j].startMs >= r.endMs);
    if (!resumes.length) continue;
    const back = sorted[resumes[0]];
    events.push({
      atMs: Math.max(r.startMs, startMs),
      byMs: Math.min(r.endMs, endMs),
      victimSlotId: p.slotId,
      victimSlotName: p.slotName || name(p.slotId),
      interruptorSlotId: r.slotId,
      interruptorSlotName: r.slotName || name(r.slotId),
      interruptMs: clip(r.startMs, r.endMs),
      returnMs: Math.max(0, back.startMs - r.endMs),
    });
  }

  const agg = (idKey: "victimSlotId" | "interruptorSlotId", nameKey: "victimSlotName" | "interruptorSlotName"): SlotInterruptStat[] => {
    const m = new Map<string, SlotInterruptStat>();
    for (const e of events) {
      const id = e[idKey];
      const s = m.get(id) ?? { slotId: id, slotName: e[nameKey], count: 0, ms: 0 };
      s.count += 1;
      s.ms += e.interruptMs;
      m.set(id, s);
    }
    return [...m.values()].sort((a, b) => b.count - a.count || b.ms - a.ms);
  };

  const returned = events.filter((e) => e.returnMs !== null);
  return {
    count: countInterrupts(list, stackDepth),
    interruptedMs: events.reduce((s, e) => s + e.interruptMs, 0),
    returnedCount: returned.length,
    avgReturnMs: returned.length ? Math.round(returned.reduce((s, e) => s + (e.returnMs ?? 0), 0) / returned.length) : null,
    victims: agg("victimSlotId", "victimSlotName"),
    interruptors: agg("interruptorSlotId", "interruptorSlotName"),
    events,
  };
}

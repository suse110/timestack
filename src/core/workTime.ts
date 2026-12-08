import { DAY, dateKey, startOfDay } from "./format";
import type { Segment } from "./types";

/** 休息类方块：内置 rest，以及模板/自定义里名字带「休息 / 睡眠 / 睡觉」的方块。 */
export function isRestSegment(r: Pick<Segment, "slotId" | "slotName">): boolean {
  return /(^|[_-])rest($|[_-])|休息|睡眠|睡觉/i.test(`${r.slotId} ${r.slotName}`);
}

/**
 * 只保留「上班到下班」之间的休息：
 * 每天的工作时段 = 当天第一段非休息记录 → 最后一 段非休息记录；
 * 休息段裁到这个区间内，上班前 / 下班后的休息不再进入统计。
 * 非休息段原样保留；返回的休息段 id 会带日期后缀，避免拆分后重复。
 */
export function clipRestToWorkWindows(segments: Segment[], startMs: number, endMs: number): Segment[] {
  const windows = new Map<string, { startMs: number; endMs: number }>();

  for (const r of segments) {
    if (isRestSegment(r)) continue;
    let cursor = Math.max(r.startMs, startMs);
    const stop = Math.min(r.endMs, endMs);
    while (cursor < stop) {
      const dayEnd = startOfDay(cursor) + DAY;
      const key = dateKey(cursor);
      const partEnd = Math.min(dayEnd, stop);
      const w = windows.get(key);
      if (w) {
        w.startMs = Math.min(w.startMs, cursor);
        w.endMs = Math.max(w.endMs, partEnd);
      } else {
        windows.set(key, { startMs: cursor, endMs: partEnd });
      }
      cursor = dayEnd;
    }
  }

  const out: Segment[] = [];
  for (const r of segments) {
    if (!isRestSegment(r)) {
      out.push(r);
      continue;
    }
    let cursor = Math.max(r.startMs, startMs);
    const stop = Math.min(r.endMs, endMs);
    while (cursor < stop) {
      const dayEnd = startOfDay(cursor) + DAY;
      const key = dateKey(cursor);
      const w = windows.get(key);
      if (w) {
        const s = Math.max(cursor, w.startMs);
        const e = Math.min(Math.min(dayEnd, stop), w.endMs);
        if (e > s) {
          const clipped = s !== r.startMs || e !== r.endMs;
          out.push(clipped ? { ...r, id: `${r.id}@${key}`, startMs: s, endMs: e } : r);
        }
      }
      cursor = dayEnd;
    }
  }
  return out.sort((a, b) => a.startMs - b.startMs);
}

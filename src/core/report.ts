import { Segment, Slot, UNCATEGORIZED_ID, UNCATEGORIZED_NAME } from "./types";
import { DAY, MIN, dateKey, eachDay, fmtClock, fmtDur, startOfDay } from "./format";
import { countInterrupts } from "./insight";
import { clipRestToWorkWindows, isRestSegment } from "./workTime";

export type RangeMode = "day" | "week" | "month" | "year" | "custom";

export interface DayStat {
  dayStart: number;
  key: string;
  totalMs: number;
  bySlot: Map<string, number>;
  interruptCount: number;
}

export interface ItemSummary {
  itemName: string;
  slotId: string;
  slotName: string;
  totalMs: number;
  segments: number;
  interrupts: number;
  notes: string[];
  firstStart: number;
  lastEnd: number;
}

export interface RangeReport {
  startMs: number;
  endMs: number;
  totalMs: number;
  maxFocusMs: number;
  interruptCount: number;
  days: DayStat[];
  slotTotals: { slotId: string; slotName: string; ms: number; pct: number }[];
  items: ItemSummary[];
  notes: { segId: string; time: number; itemName: string; slotName: string; note: string }[];
}

function clip(r: Segment, startMs: number, endMs: number) {
  return Math.max(0, Math.min(endMs, r.endMs) - Math.max(startMs, r.startMs));
}

export function resolveRange(mode: RangeMode, anchor: number, custom?: { startMs: number; endMs: number }) {
  const day0 = startOfDay(anchor);
  switch (mode) {
    case "day":
      return { startMs: day0, endMs: day0 + DAY };
    case "week": {
      const dow = (new Date(day0).getDay() + 6) % 7;
      const startMs = day0 - dow * DAY;
      return { startMs, endMs: startMs + 7 * DAY };
    }
    case "month": {
      const d = new Date(day0);
      const startMs = new Date(d.getFullYear(), d.getMonth(), 1).getTime();
      return { startMs, endMs: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() };
    }
    case "year": {
      const d = new Date(day0);
      const startMs = new Date(d.getFullYear(), 0, 1).getTime();
      return { startMs, endMs: new Date(d.getFullYear() + 1, 0, 1).getTime() };
    }
    case "custom":
      return custom ?? { startMs: day0, endMs: day0 + DAY };
  }
}

export function buildRangeReport(
  segments: Segment[],
  slots: Slot[],
  startMs: number,
  endMs: number,
  stackDepth = 0,
): RangeReport {
  const slotName = (id: string) =>
    slots.find((s) => s.id === id)?.name ?? (id === UNCATEGORIZED_ID ? UNCATEGORIZED_NAME : id);
  const list = clipRestToWorkWindows(
    segments.filter((r) => r.endMs > startMs && r.startMs < endMs),
    startMs,
    endMs,
  );
  const sessions = new Map<string, number>();

  const dayMap = new Map<string, DayStat>();
  for (const d of eachDay(startMs, endMs)) {
    dayMap.set(dateKey(d), { dayStart: d, key: dateKey(d), totalMs: 0, bySlot: new Map(), interruptCount: 0 });
  }

  let totalMs = 0;
  let maxFocusMs = 0;
  const bySlot = new Map<string, number>();
  for (const r of list) {
    const d = clip(r, startMs, endMs);
    totalMs += d;
    if (!isRestSegment(r)) maxFocusMs = Math.max(maxFocusMs, d);
    bySlot.set(r.slotId, (bySlot.get(r.slotId) ?? 0) + d);
    sessions.set(r.sessionId, (sessions.get(r.sessionId) ?? 0) + 1);
    // 跨零点的片段按天切分
    let cursor = Math.max(r.startMs, startMs);
    const stop = Math.min(r.endMs, endMs);
    while (cursor < stop) {
      const dayEnd = startOfDay(cursor) + DAY;
      const part = Math.min(dayEnd, stop) - cursor;
      const ds = dayMap.get(dateKey(cursor));
      if (ds) {
        ds.totalMs += part;
        ds.bySlot.set(r.slotId, (ds.bySlot.get(r.slotId) ?? 0) + part);
      }
      cursor = dayEnd;
    }
  }

  // 总打断次数用统一口径（与 core.statsInRange 一致）；每个 session 的片段数在下面逐项统计时顺带算出
  const interruptCount = countInterrupts(list, stackDepth);
  const perItem = new Map<string, ItemSummary>();
  const notes: RangeReport["notes"] = [];
  for (const r of list) {
    const cnt = sessions.get(r.sessionId) ?? 0;
    const g = perItem.get(r.sessionId) ?? {
      itemName: r.itemName,
      slotId: r.slotId,
      slotName: r.slotName || slotName(r.slotId),
      totalMs: 0,
      segments: 0,
      interrupts: 0,
      notes: [],
      firstStart: r.startMs,
      lastEnd: r.endMs,
    };
    if (g.segments === 0) g.interrupts = Math.max(0, cnt - 1);
    g.totalMs += clip(r, startMs, endMs);
    g.segments += 1;
    if (r.note) {
      g.notes.push(r.note);
      notes.push({ segId: r.id, time: r.startMs, itemName: r.itemName, slotName: r.slotName, note: r.note });
    }
    g.firstStart = Math.min(g.firstStart, r.startMs);
    g.lastEnd = Math.max(g.lastEnd, r.endMs);
    perItem.set(r.sessionId, g);
  }
  // 同一事项的多个 session 合并到一行，备注和段数累加
  const merged = new Map<string, ItemSummary>();
  for (const g of perItem.values()) {
    const k = g.slotId + "\u0000" + g.itemName;
    const m = merged.get(k);
    if (m) {
      m.totalMs += g.totalMs;
      m.segments += g.segments;
      m.interrupts += g.interrupts;
      m.notes.push(...g.notes);
      m.firstStart = Math.min(m.firstStart, g.firstStart);
      m.lastEnd = Math.max(m.lastEnd, g.lastEnd);
    } else merged.set(k, { ...g });
  }

  const slotTotals = [...bySlot.entries()]
    .map(([id, ms]) => ({ slotId: id, slotName: slotName(id), ms, pct: totalMs ? ms / totalMs : 0 }))
    .sort((a, b) => b.ms - a.ms);

  const days = [...dayMap.values()];
  for (const ds of days) {
    // 当天内的打断次数：统计当天每个 session 的片段数
    const c = new Map<string, number>();
    for (const r of list) {
      if (r.startMs < ds.dayStart + DAY && r.endMs > ds.dayStart) c.set(r.sessionId, (c.get(r.sessionId) ?? 0) + 1);
    }
    for (const n of c.values()) if (n > 1) ds.interruptCount += n - 1;
  }

  return {
    startMs,
    endMs,
    totalMs,
    maxFocusMs,
    interruptCount,
    days,
    slotTotals,
    items: [...merged.values()].sort((a, b) => b.totalMs - a.totalMs),
    notes,
  };
}

export function toMarkdown(report: RangeReport, verbose: boolean): string {
  const range = `${dateKey(report.startMs)} ~ ${dateKey(report.endMs - 1)}`;
  const lines = [
    `# 时间复盘（${range}）`,
    ``,
    `- 总投入：${fmtDur(report.totalMs)}`,
    `- 最长连续专注：${fmtDur(report.maxFocusMs)}`,
    `- 被打断：${report.interruptCount} 次`,
    ``,
    `## 分类占比`,
  ];
  for (const s of report.slotTotals) lines.push(`- ${s.slotName}：${fmtDur(s.ms)}（${Math.round(s.pct * 100)}%）`);
  lines.push("", "## 做了什么");
  for (const it of report.items) {
    lines.push(`- **${it.slotName}** / ${it.itemName}：${fmtDur(it.totalMs)}${it.interrupts ? `，被打断 ${it.interrupts} 次` : ""}`);
    if (verbose && it.notes.length) for (const n of it.notes) lines.push(`  - ${n}`);
  }
  if (verbose && report.notes.length) {
    lines.push("", "## 备注流水");
    for (const n of report.notes) lines.push(`- [${dateKey(n.time)} ${fmtClock(n.time)}] ${n.slotName} / ${n.itemName}：${n.note}`);
  }
  return lines.join("\n");
}

export function toCsv(segments: Segment[]): string {
  const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const head = ["日期", "开始", "结束", "时长(分钟)", "方块", "事项", "会话", "备注"];
  const rows = segments
    .slice()
    .sort((a, b) => a.startMs - b.startMs)
    .map((r) =>
      [
        dateKey(r.startMs),
        fmtClock(r.startMs),
        fmtClock(r.endMs),
        String(Math.round((r.endMs - r.startMs) / MIN)),
        r.slotName,
        r.itemName,
        r.sessionId,
        r.note,
      ]
        .map(esc)
        .join(","),
    );
  // UTF-8 BOM：Excel 直接打开不乱码
  return "\uFEFF" + [head.join(","), ...rows].join("\r\n");
}

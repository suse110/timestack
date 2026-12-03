import type { Segment } from "../core/types";

export interface DayRibbonProps {
  /** 当天（或与当天相交）的时间片段 */
  segments: Segment[];
  /** 当前时刻 */
  now: number;
  /** 当天 00:00 的时间戳 */
  dayStart: number;
  /** 一整天毫秒数 */
  dayMs: number;
  /** 片段 → 方块强调色 */
  accentOf: (seg: Segment) => string;
}

/**
 * 只读的「今日时间带」：横轴为 00:00–24:00，用当天片段给一条 4px 的细带着色，
 * 当前时刻画一条 1px 竖线。纯展示，不接收点击，也不参与任何计时逻辑。
 */
export function DayRibbon({ segments, now, dayStart, dayMs, accentOf }: DayRibbonProps) {
  const dayEnd = dayStart + dayMs;
  const nowPct = now >= dayStart && now <= dayEnd ? ((now - dayStart) / dayMs) * 100 : null;

  return (
    <div className="day-ribbon" role="presentation" aria-hidden="true">
      {segments.map((seg) => {
        const start = Math.max(seg.startMs, dayStart);
        const end = Math.min(seg.endMs, dayEnd);
        if (end <= start) return null;
        const left = ((start - dayStart) / dayMs) * 100;
        const width = Math.max(0.12, ((end - start) / dayMs) * 100);
        return (
          <i
            key={seg.id}
            className="day-ribbon-seg"
            style={{ left: `${left}%`, width: `${width}%`, background: accentOf(seg) }}
          />
        );
      })}
      {nowPct !== null && <b className="day-ribbon-now" style={{ left: `${nowPct}%` }} />}
    </div>
  );
}

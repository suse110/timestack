import { useEffect, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from "react";
import { DAY, addDays, dateKey, startOfWeek } from "../core/format";
import { fmtActualMs, fmtEstimate, fmtPlanMin } from "../core/plan";
import type { Task } from "../core/types";
import { tapTaskAction } from "../store/actions";
import { useCore, useNow, useUi } from "./hooks";

type Scale = "day" | "week" | "month";
type Lane = "task" | "category";

const WEEK_HEAD = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const WEEK_SHORT = ["一", "二", "三", "四", "五", "六", "日"];
/** 月视图里一天排满多少分钟算满负荷（8 小时）；以后要能配置就换成设置项 */
const DAY_FULL_MIN = 480;
/** 条最短占一天的比例，保证极短任务也有可点击的宽度 */
const MIN_BAR_PCT = 1.2;
const MIN_BAR_MIN = 10;

const startMsOf = (key: string) => new Date(`${key}T00:00:00`).getTime();

function addDaysKey(key: string, n: number): string {
  return dateKey(addDays(startMsOf(key), n));
}

function addMonthsKey(key: string, n: number): string {
  const [y, m, d] = key.split("-").map(Number);
  const x = new Date(y, m - 1 + n, 1);
  const last = new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate();
  return dateKey(new Date(x.getFullYear(), x.getMonth(), Math.min(d, last)).getTime());
}

function monthDayKeys(key: string): string[] {
  const [y, m] = key.split("-").map(Number);
  const n = new Date(y, m, 0).getDate();
  return Array.from({ length: n }, (_, i) => dateKey(new Date(y, m - 1, i + 1).getTime()));
}

const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00`;
const dayLabel = (key: string) => {
  const d = new Date(startMsOf(key));
  return `${key} 周${WEEK_SHORT[(d.getDay() + 6) % 7]}`;
};

/**
 * 计划视图：日 / 周 / 月三档缩放。
 * - 日：24 小时 × 任务行，适合执行某一天
 * - 周：7 天 × 任务行（可切分类泳道），适合安排一周
 * - 月：每天 × 分类行，只看负载与超载，适合判断这个月会不会崩
 * 条 = 计划（虚线框）+ 实际计时段（实心），一眼看出偏差。
 */
export function PlanView({ date, initialScale = "week" }: { date: string; initialScale?: Scale }) {
  const c = useCore();
  const ui = useUi();
  const nowMs = useNow(30000);
  const [scale, setScale] = useState<Scale>(initialScale);
  const [anchorKey, setAnchorKey] = useState(date);
  const [lane, setLane] = useState<Lane>("task");
  const [dragOver, setDragOver] = useState<string | null>(null);

  // 跨天时跟到当天；用户自己翻到的位置在面板重开前保留
  useEffect(() => setAnchorKey(date), [date]);

  const todayKey = dateKey(nowMs);
  const weekStart = startOfWeek(startMsOf(anchorKey));
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const weekKeys = weekDays.map(dateKey);
  const dayKeys = monthDayKeys(anchorKey);

  const dayTasks = c.plannedTasksOn(anchorKey, { includeDone: true });
  const weekTaskMap = new Map(weekKeys.map((k) => [k, c.plannedTasksOn(k, { includeDone: true })] as const));
  const weekTasks = weekKeys.flatMap((k) => weekTaskMap.get(k) ?? []);
  const monthTasks = dayKeys.flatMap((k) => c.plannedTasksOn(k, { includeDone: true }));
  /** 待排：还没定日期的未完成任务，底部抽屉里当作拖拽源 */
  const unplanned = c.openTasks().filter((t) => !t.plannedDate);

  const catList: { id: string | null; name: string; accent: string }[] = [
    ...c.slots.map((s) => ({ id: s.id, name: s.name, accent: s.accent })),
    { id: null, name: "未分类", accent: "var(--text-dim)" },
  ];
  const weekCats = catList.filter((cat) => weekTasks.some((t) => (t.categoryId ?? null) === cat.id));
  const monthCats = catList.filter((cat) => monthTasks.some((t) => (t.categoryId ?? null) === cat.id));

  const est = (list: Task[]) => list.reduce((s, t) => s + (t.estimateMin ?? 0), 0);
  const doneCount = (list: Task[]) => list.filter((t) => t.done).length;

  const actualMsOn = (key: string) => {
    const start = startMsOf(key);
    const end = start + DAY;
    return c.allSegmentsInRange(start, end).reduce((sum, r) => {
      const a = Math.max(start, r.startMs);
      const b = Math.min(end, r.endMs, nowMs);
      return sum + Math.max(0, b - a);
    }, 0);
  };

  const loadCache = new Map<string, ReturnType<typeof c.categoryDayLoad>>();
  const loadOf = (catId: string | null, key: string) => {
    const cacheKey = `${catId ?? "∅"}|${key}`;
    let v = loadCache.get(cacheKey);
    if (!v) {
      v = c.categoryDayLoad(catId, key);
      loadCache.set(cacheKey, v);
    }
    return v;
  };

  const atNow =
    scale === "day"
      ? anchorKey === todayKey
      : scale === "week"
        ? weekKeys.includes(todayKey)
        : anchorKey.slice(0, 7) === todayKey.slice(0, 7);

  const rangeLabel =
    scale === "day"
      ? `${dayLabel(anchorKey)}${anchorKey === todayKey ? " · 今天" : ""}`
      : scale === "week"
        ? `${weekKeys[0]} ~ ${weekKeys[6]}${atNow ? " · 本周" : ""}`
        : `${anchorKey.slice(0, 4)} 年 ${Number(anchorKey.slice(5, 7))} 月`;

  const step = (dir: number) => {
    if (scale === "day") setAnchorKey((k) => addDaysKey(k, dir));
    else if (scale === "week") setAnchorKey((k) => addDaysKey(k, dir * 7));
    else setAnchorKey((k) => addMonthsKey(k, dir));
  };

  const zoomTo = (next: Scale, key?: string) => {
    if (key) setAnchorKey(key);
    setScale(next);
  };

  const nowPct = (() => {
    const d = new Date(nowMs);
    return ((d.getHours() * 60 + d.getMinutes()) / 1440) * 100;
  })();

  /**
   * 落点排期：日/周按横向位置定时间（15 分钟取整）；
   * 月视图格子太窄定不了时间，保留原时间，只改日期。
   */
  const dropAt = (e: DragEvent<HTMLElement>, key: string, keepTime = false) => {
    e.preventDefault();
    setDragOver(null);
    const id = e.dataTransfer.getData("text/plain");
    const t = id ? c.getTask(id) : undefined;
    if (!t) return;
    if (keepTime) {
      c.planTask(t.id, key, t.plannedMin ?? null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0;
    const min = Math.max(0, Math.min(1439, Math.round((ratio * 1440) / 15) * 15));
    c.planTask(t.id, key, min);
  };

  const accentOf = (t: Task) =>
    (t.categoryId ? c.getSlot(t.categoryId)?.accent : undefined) ?? "var(--text-dim)";

  /** 拖拽源：待排签和甘特条共用 */
  const dragSource = (t: Task) => ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.dataTransfer.setData("text/plain", t.id);
      e.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => setDragOver(null),
  });

  const dragProps = (t: Task) => ({
    ...dragSource(t),
    onClick: (e: ReactMouseEvent) => {
      e.stopPropagation();
      tapTaskAction(c, ui, t.id);
    },
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      ui.openPlanTask(t.id);
    },
  });

  /** 一条任务：外框是计划 + 实际时长的并集，虚线框出计划，实心画出实际 */
  const bar = (t: Task, dayKey: string, opts: { mini?: boolean; index?: number } = {}) => {
    const dayStart = startMsOf(dayKey);
    const overdue = c.isTaskOverdue(t, nowMs);
    const accent = accentOf(t);
    const estMin = t.estimateMin != null && t.estimateMin > 0 ? t.estimateMin : 0;
    const segs = c.taskSegmentsOn(t.id, dayKey);
    const segMin = segs.map((r) => ({
      start: (r.startMs - dayStart) / 60000,
      end: (r.endMs - dayStart) / 60000,
      active: r.active,
    }));
    const planStart = t.plannedMin ?? null;
    const planSpanMin = Math.max(estMin, MIN_BAR_MIN);
    const planEnd = planStart != null ? planStart + planSpanMin : null;

    const starts = [planStart, ...segMin.map((s) => s.start)].filter((n): n is number => n != null);
    const ends = [planEnd, ...segMin.map((s) => s.end)].filter((n): n is number => n != null);

    const actualMs = segs.reduce((s, r) => s + (r.endMs - r.startMs), 0);
    const live = segs.some((s) => s.active);
    const title = [
      t.text,
      planStart != null
        ? `计划 ${fmtPlanMin(planStart)}${estMin ? ` · ~${fmtEstimate(estMin)}` : ""}`
        : "不排点",
      actualMs > 0 ? `实际 ${fmtActualMs(actualMs)}${live ? "（进行中）" : ""}` : "",
      t.done ? "已完成" : overdue ? "已逾期" : "",
    ]
      .filter(Boolean)
      .join(" · ");

    const miniStyle = opts.mini
      ? { top: 3 + (opts.index ?? 0) * 9, bottom: "auto", height: 7 }
      : undefined;

    if (!starts.length) {
      return (
        <div
          className={`plan-bar allday${overdue ? " overdue" : ""}${t.done ? " done" : ""}`}
          style={{ ...miniStyle, ["--bar-accent" as string]: accent }}
          title={`${title}\n点击开始计时 · 右键调整排期`}
          {...dragProps(t)}
        >
          {!opts.mini && <span className="plan-allday-label">全天</span>}
        </div>
      );
    }

    const lo = Math.max(0, Math.min(...starts));
    const hi = Math.min(1440, Math.max(...ends));
    const span = Math.max(hi - lo, MIN_BAR_MIN);
    const left = Math.min((lo / 1440) * 100, 100 - MIN_BAR_PCT);
    const width = Math.max((span / 1440) * 100, MIN_BAR_PCT);
    const rel = (min: number) => Math.max(0, Math.min(100, ((min - lo) / span) * 100));

    const planned =
      planStart != null
        ? {
            left: rel(planStart),
            width: Math.max(rel(planStart + planSpanMin) - rel(planStart), 0.8),
          }
        : null;
    const actuals = segMin.map((s) => ({
      left: rel(s.start),
      width: Math.max(rel(s.end) - rel(s.start), 0.6),
      live: s.active,
    }));

    return (
      <div
        className={`plan-bar${overdue ? " overdue" : ""}${t.done ? " done" : ""}${opts.mini ? " mini" : ""}`}
        style={{ left: `${left}%`, width: `${width}%`, ...miniStyle, ["--bar-accent" as string]: accent }}
        title={`${title}\n点击开始计时 · 右键调整排期`}
        {...dragProps(t)}
      >
        {planned && <i className="plan-planned" style={{ left: `${planned.left}%`, width: `${planned.width}%` }} />}
        {actuals.map((r, i) => (
          <i
            key={i}
            className={`plan-actual${r.live ? " live" : ""}`}
            style={{ left: `${r.left}%`, width: `${r.width}%` }}
          />
        ))}
      </div>
    );
  };

  const empty = (msg: string) => <div className="task-empty"><span>{msg}</span></div>;

  /* ── 日：24 小时 × 任务行 ───────────────────────────────── */
  const dayView = dayTasks.length === 0 ? (
    empty("这一天还没有排期。把下面「待排」里的任务拖进日历，或点任务行的「排期」。")
  ) : (
    <div className="gantt scale-day">
      <div className="gantt-head day">
        <div className="gantt-corner">任务</div>
        <div className="gantt-hours">
          {Array.from({ length: 8 }, (_, i) => i * 3).map((h) => (
            <span key={h} style={{ left: `${(h / 24) * 100}%` }}>{hourLabel(h)}</span>
          ))}
        </div>
      </div>
      {dayTasks.map((t) => (
        <div key={t.id} className={`gantt-row day${t.done ? " done" : ""}`}>
          <div className="gantt-label">
            <button className="gantt-name" onClick={() => tapTaskAction(c, ui, t.id)} title="点击开始计时">{t.text}</button>
            <span className="gantt-meta">
              {t.plannedMin != null ? fmtPlanMin(t.plannedMin) : "全天"}
              {t.estimateMin ? ` · ~${fmtEstimate(t.estimateMin)}` : ""}
              {t.recur ? " · ↻" : ""}
            </span>
            <button className="gantt-edit" onClick={() => ui.openPlanTask(t.id)} title="精确调整日期和时间">✎</button>
          </div>
          <div
            className={`gantt-cell track${anchorKey === todayKey ? " is-today" : ""}${dragOver === "day" ? " over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dragOver !== "day") setDragOver("day");
            }}
            onDrop={(e) => dropAt(e, anchorKey)}
          >
            {anchorKey === todayKey && <i className="gantt-now" style={{ left: `${nowPct}%` }} />}
            {bar(t, anchorKey)}
          </div>
        </div>
      ))}
    </div>
  );

  /* ── 周：7 天 × 任务行 / 分类泳道 ───────────────────────── */
  const weekView = weekTasks.length === 0 ? (
    empty("这一周还没有排期。把下面「待排」里的任务拖到任意一天，或点任务行的「排期」。")
  ) : lane === "category" ? (
    <div className="gantt scale-week">
      <div className="gantt-head">
        <div className="gantt-corner">分类</div>
        {weekDays.map((ms, i) => {
          const key = dateKey(ms);
          return (
            <button
              key={key}
              className={`gantt-dayhead${key === todayKey ? " is-today" : ""}`}
              onClick={() => zoomTo("day", key)}
              title="看这一天的 24 小时"
            >
              <b>{WEEK_HEAD[i]}</b><span>{key.slice(5)}</span>
            </button>
          );
        })}
      </div>
      {weekCats.map((cat) => {
        const catTasks = weekTasks.filter((t) => (t.categoryId ?? null) === cat.id);
        return (
          <div key={cat.id ?? "__none__"} className="gantt-row">
            <div className="gantt-label">
              <i className="gantt-dot" style={{ background: cat.accent }} />
              <span className="gantt-lane-name" title={cat.name}>{cat.name}</span>
              <span className="gantt-meta">{fmtEstimate(est(catTasks)) || "—"}</span>
            </div>
            {weekDays.map((ms) => {
              const key = dateKey(ms);
              const cellTasks = weekTaskMap.get(key) ?? [];
              const allDay = cellTasks.filter((t) => (t.categoryId ?? null) === cat.id && t.plannedMin == null);
              const timed = cellTasks.filter((t) => (t.categoryId ?? null) === cat.id && t.plannedMin != null);
              const shown = [...timed, ...allDay];
              return (
                <div
                  key={key}
                  className={`gantt-cell lane${key === todayKey ? " is-today" : ""}${dragOver === key ? " over" : ""}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dragOver !== key) setDragOver(key);
                  }}
                  onDrop={(e) => dropAt(e, key)}
                >
                  {shown.slice(0, 3).map((t, i) => bar(t, key, { mini: true, index: i }))}
                  {shown.length > 3 && <span className="plan-more">+{shown.length - 3}</span>}
                </div>
              );
            })}
          </div>
        );
      })}
    </div>
  ) : (
    <div className="gantt scale-week">
      <div className="gantt-head">
        <div className="gantt-corner">任务</div>
        {weekDays.map((ms, i) => {
          const key = dateKey(ms);
          return (
            <button
              key={key}
              className={`gantt-dayhead${key === todayKey ? " is-today" : ""}`}
              onClick={() => zoomTo("day", key)}
              title="看这一天的 24 小时"
            >
              <b>{WEEK_HEAD[i]}</b><span>{key.slice(5)}</span>
            </button>
          );
        })}
      </div>
      {weekTasks.map((t) => (
        <div key={t.id} className={`gantt-row${t.done ? " done" : ""}`}>
          <div className="gantt-label">
            <button className="gantt-name" onClick={() => tapTaskAction(c, ui, t.id)} title="点击开始计时">{t.text}</button>
            <span className="gantt-meta">
              {t.plannedMin != null ? fmtPlanMin(t.plannedMin) : "全天"}
              {t.estimateMin ? ` · ~${fmtEstimate(t.estimateMin)}` : ""}
              {t.recur ? " · ↻" : ""}
            </span>
            <button className="gantt-edit" onClick={() => ui.openPlanTask(t.id)} title="精确调整日期和时间">✎</button>
          </div>
          {weekDays.map((ms) => {
            const key = dateKey(ms);
            return (
              <div
                key={key}
                className={`gantt-cell${key === todayKey ? " is-today" : ""}${dragOver === key ? " over" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.dataTransfer.dropEffect = "move";
                  if (dragOver !== key) setDragOver(key);
                }}
                onDrop={(e) => dropAt(e, key)}
              >
                {key === todayKey && <i className="gantt-now" style={{ left: `${nowPct}%` }} />}
                {t.plannedDate === key && bar(t, key)}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );

  /* ── 月：每天 × 分类行，只看负载 ────────────────────────── */
  const monthDayTotals = dayKeys.map((key) =>
    monthCats.reduce((sum, cat) => sum + loadOf(cat.id, key).plannedMin, 0),
  );
  const overloadDays = monthDayTotals.filter((m) => m > DAY_FULL_MIN).length;
  const monthCols = `148px repeat(${dayKeys.length}, minmax(26px, 1fr))`;

  const monthTooltip = (catId: string | null, key: string) => {
    const list = c.plannedTasksOn(key, { includeDone: true }).filter((t) => (t.categoryId ?? null) === catId);
    if (!list.length) return `${key} · 没有计划`;
    const lines = list.map(
      (t) =>
        `${t.plannedMin != null ? fmtPlanMin(t.plannedMin) : "全天"} ${t.text}${t.estimateMin ? ` (~${fmtEstimate(t.estimateMin)})` : ""}${t.done ? " ✓" : ""}`,
    );
    return [`${key} · ${list.length} 项`, ...lines].join("\n");
  };

  const monthView = monthCats.length === 0 ? (
    empty("这个月还没有排期。切到「周」把任务排进来。")
  ) : (
    <div className="gantt scale-month">
      <div className="gantt-head month" style={{ gridTemplateColumns: monthCols }}>
        <div className="gantt-corner">分类</div>
        {dayKeys.map((key) => {
          const d = new Date(startMsOf(key));
          const wd = (d.getDay() + 6) % 7;
          return (
            <div
              key={key}
              className={`gantt-dayhead month${key === todayKey ? " is-today" : ""}${wd >= 5 ? " weekend" : ""}`}
              title={dayLabel(key)}
            >
              <b>{WEEK_SHORT[wd]}</b><span>{Number(key.slice(8))}</span>
            </div>
          );
        })}
      </div>
      {monthCats.map((cat) => {
        const total = dayKeys.reduce((s, key) => s + loadOf(cat.id, key).plannedMin, 0);
        return (
          <div key={cat.id ?? "__none__"} className="gantt-row month" style={{ gridTemplateColumns: monthCols }}>
            <div className="gantt-label">
              <i className="gantt-dot" style={{ background: cat.accent }} />
              <span className="gantt-lane-name" title={cat.name}>{cat.name}</span>
              <span className="gantt-meta">{fmtEstimate(total) || "—"}</span>
            </div>
            {dayKeys.map((key) => {
              const load = loadOf(cat.id, key);
              const pct = Math.min(100, (load.plannedMin / DAY_FULL_MIN) * 100);
              const over = load.plannedMin > DAY_FULL_MIN;
              return (
                <div
                  key={key}
                  className={`gantt-cell load${key === todayKey ? " is-today" : ""}${over ? " over" : ""}${
                    dragOver === key ? " drop" : ""
                  }`}
                  style={{ ["--load-pct" as string]: `${pct}%` }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = "move";
                    if (dragOver !== key) setDragOver(key);
                  }}
                  onDragLeave={() => setDragOver((k) => (k === key ? null : k))}
                  onDrop={(e) => dropAt(e, key, true)}
                  onClick={() => zoomTo("week", key)}
                  title={`${monthTooltip(cat.id, key)}\n拖任务到这里可排到 ${key}`}
                >
                  {load.plannedMin > 0 && (
                    <span className="gantt-load">
                      {fmtEstimate(load.plannedMin)}
                      {load.doneCount > 0 && <em>{load.doneCount}/{load.taskCount}</em>}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
      <div className="gantt-row month total" style={{ gridTemplateColumns: monthCols }}>
        <div className="gantt-label">
          合计
          <span className="gantt-meta">{fmtEstimate(monthDayTotals.reduce((s, m) => s + m, 0)) || "—"}</span>
        </div>
        {dayKeys.map((key, i) => (
          <div
            key={key}
            className={`gantt-cell load total${monthDayTotals[i] > DAY_FULL_MIN ? " over" : ""}${
              dragOver === key ? " drop" : ""
            }`}
            style={{ ["--load-pct" as string]: `${Math.min(100, (monthDayTotals[i] / DAY_FULL_MIN) * 100)}%` }}
            onDragOver={(e) => {
              e.preventDefault();
              e.dataTransfer.dropEffect = "move";
              if (dragOver !== key) setDragOver(key);
            }}
            onDragLeave={() => setDragOver((k) => (k === key ? null : k))}
            onDrop={(e) => dropAt(e, key, true)}
            onClick={() => zoomTo("week", key)}
            title={`${key} · 当天合计 ${fmtEstimate(monthDayTotals[i]) || "0m"}\n拖任务到这里可排到这一天`}
          >
            {monthDayTotals[i] > 0 && <span className="gantt-load">{fmtEstimate(monthDayTotals[i])}</span>}
          </div>
        ))}
      </div>
    </div>
  );

  const weekActual = weekKeys.reduce((s, k) => s + actualMsOn(k), 0);
  const dayActual = actualMsOn(anchorKey);
  const summary =
    scale === "day"
      ? `${dayTasks.length} 项${doneCount(dayTasks) ? ` · 完成 ${doneCount(dayTasks)}` : ""}${est(dayTasks) ? ` · 预计 ${fmtEstimate(est(dayTasks))}` : ""}${dayActual >= 60000 ? ` · 实际 ${fmtActualMs(dayActual)}` : ""}`
      : scale === "week"
        ? `${weekTasks.length} 项${doneCount(weekTasks) ? ` · 完成 ${doneCount(weekTasks)}` : ""}${est(weekTasks) ? ` · 预计 ${fmtEstimate(est(weekTasks))}` : ""}${weekActual >= 60000 ? ` · 实际 ${fmtActualMs(weekActual)}` : ""}`
        : `${monthTasks.length} 项${est(monthTasks) ? ` · 预计 ${fmtEstimate(est(monthTasks))}` : ""}${overloadDays ? ` · 超载 ${overloadDays} 天` : ""}`;

  return (
    <div className="plan-wrap">
      <div className="plan-nav">
        <div className="plan-zoom" role="group" aria-label="时间粒度">
          {(["day", "week", "month"] as Scale[]).map((s) => (
            <button key={s} className={scale === s ? "on" : ""} onClick={() => setScale(s)}>
              {s === "day" ? "日" : s === "week" ? "周" : "月"}
            </button>
          ))}
        </div>
        <button className="mini" onClick={() => step(-1)} title="上一段">‹</button>
        <span className="plan-range">{rangeLabel}</span>
        <button className="mini" onClick={() => step(1)} title="下一段">›</button>
        {!atNow && <button className="mini" onClick={() => setAnchorKey(todayKey)}>回到今天</button>}
        {scale === "week" && (
          <button className="mini" onClick={() => setLane((l) => (l === "task" ? "category" : "task"))} title="切换行分组">
            {lane === "task" ? "按分类" : "按任务"}
          </button>
        )}
        {scale === "day" && (
          <button className="mini" onClick={() => ui.go("today", startMsOf(anchorKey))} title="看这一天的实际记录">
            回顾这天
          </button>
        )}
        <span className="plan-sum">{summary}</span>
      </div>

      {scale === "day" ? dayView : scale === "week" ? weekView : monthView}

      {unplanned.length > 0 && (
        <div className="plan-tray">
          <span className="plan-tray-label">待排 {unplanned.length}</span>
          <div className="plan-tray-list">
            {unplanned.map((t) => (
              <span
                key={t.id}
                className="plan-chip"
                style={{ ["--bar-accent" as string]: accentOf(t) }}
                title={`${t.text}${t.estimateMin ? ` · ~${fmtEstimate(t.estimateMin)}` : ""}\n拖到上面的任意一天即可排期 · 点击开始计时 · 右键精确调整`}
                {...dragSource(t)}
                onClick={(e) => {
                  e.stopPropagation();
                  tapTaskAction(c, ui, t.id);
                }}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  ui.openPlanTask(t.id);
                }}
              >
                <i className="plan-chip-dot" />
                <span className="plan-chip-name">{t.text}</span>
                {t.estimateMin ? <em>{fmtEstimate(t.estimateMin)}</em> : null}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="plan-hint">
        {scale === "day"
          ? "横向位置 = 当天时间，实心块 = 已计时；拖动任务条可改具体时间（15 分钟取整），右键精确调整。"
          : scale === "week"
            ? "点日期表头进到当天；把「待排」拖到任意一天即可排期，落点决定时间（15 分钟取整）。实心块是实际计时，虚线框是计划。"
            : "格子 = 当天该分类的计划总时长，越深越满，超过 8 小时标红；点格子进到那一周，把任务拖进格子只改日期。"
        }
      </div>
    </div>
  );
}

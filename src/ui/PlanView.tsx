import { memo, useEffect, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from "react";
import { DAY, addDays, dateKey, startOfWeek } from "../core/format";
import { fmtActualMs, fmtEstimate, fmtPlanMin, isoWeekdayOfKey } from "../core/plan";
import type { Task } from "../core/types";
import { tapTaskAction } from "../store/actions";
import { tasksToIcs } from "../core/calendar";
import { saveText } from "./save";
import { useCoreData, useNow, useUi } from "./hooks";

type Scale = "day" | "week" | "month";
type Lane = "task" | "category";
type Cat = { id: string | null; name: string; accent: string };
type PlanTask = Task & { virtual?: boolean; baseId?: string };

const WEEK_HEAD = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const WEEK_SHORT = ["一", "二", "三", "四", "五", "六", "日"];
/** 「待排」抽屉最多渲染几条：未排期任务可能上千，全画出来会把页面拖死 */
const TRAY_LIMIT = 80;
/** 一天排满多少分钟算满负荷；由设置里的每日计划容量控制，默认 8 小时 */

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

const dayLabel = (key: string) => {
  const d = new Date(startMsOf(key));
  return `${key} 周${WEEK_SHORT[(d.getDay() + 6) % 7]}`;
};

/**
 * 计划视图：日 / 周 / 月三档。
 * 排期以「天」为单位：拖拽只改日期，不指定几点——当天先做哪件是临场决定的。
 * - 周：7 列，每列是当天要做的任务卡堆叠，列头显示当天计划总时长（超过 8 小时标黄）
 * - 日：当天执行清单，顶部一条容量条；时刻只对「固定时间」（如会议）有意义
 * - 月：分类行 × 天列的负载格，看这个月会不会崩
 * 计划 vs 实际：每张卡显示估时与当天实际耗时，卡片底部细条是「实际 / 估时」进度。
 */
export const PlanView = memo(function PlanView({ date, initialScale = "week", capacityMin = 480 }: { date: string; initialScale?: Scale; capacityMin?: number }) {
  const c = useCoreData();
  const ui = useUi();
  const nowMs = useNow(30000);
  const DAY_FULL_MIN = Math.max(60, capacityMin);
  const [scale, setScale] = useState<Scale>(initialScale);
  const [anchorKey, setAnchorKey] = useState(date);
  const [lane, setLane] = useState<Lane>("task");
  const [dragOver, setDragOver] = useState<string | null>(null);

  // 跨天时跟到当天；用户自己翻到的位置在面板重开前保留
  useEffect(() => setAnchorKey(date), [date]);

  const todayKey = dateKey(nowMs);
  const weekStart = startOfWeek(startMsOf(anchorKey));
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  // 只展开当前粒度的日期列表：三种视图全建一遍是这个页面最大的开销
  const weekKeys = scale === "week" ? weekDays.map(dateKey) : [];
  const dayKeys = scale === "month" ? monthDayKeys(anchorKey) : [];

  const virtualForDay = (key: string): PlanTask[] => {
    const existing = c.plannedTasksOn(key, { includeDone: true });
    return c.openTasks()
      .filter((t) => {
        if (!t.recur?.weekdays.length) return false;
        if (t.plannedDate && t.plannedDate > key) return false;
        if (!t.recur.weekdays.includes(isoWeekdayOfKey(key))) return false;
        return !existing.some((x) => x.text === t.text && (x.categoryId ?? null) === (t.categoryId ?? null));
      })
      .map((t) => ({
        ...t,
        id: `virtual:${t.id}:${key}`,
        baseId: t.id,
        plannedDate: key,
        virtual: true,
      }));
  };
  const dayPlanTasks: PlanTask[] =
    scale === "day" ? [...c.plannedTasksOn(anchorKey, { includeDone: true }), ...virtualForDay(anchorKey)] : [];
  const weekTaskMap = new Map< string, PlanTask[]>(
    weekKeys.map((k) => [k, [...c.plannedTasksOn(k, { includeDone: true }), ...virtualForDay(k)] ] as const),
  );
  const weekTasks: PlanTask[] = weekKeys.flatMap((k) => weekTaskMap.get(k) ?? []);
  const monthTasks = scale === "month" ? dayKeys.flatMap((k) => c.plannedTasksOn(k, { includeDone: true })) : [];
  /** 待排：还没定日期的未完成任务，底部抽屉里当作拖拽源 */
  const unplanned = c.openTasks().filter((t) => !t.plannedDate);

  const catList: Cat[] = [
    ...c.slots.map((s) => ({ id: s.id, name: s.name, accent: s.accent })),
    { id: null, name: "未分类", accent: "var(--text-dim)" },
  ];
  const weekCats = catList.filter((cat) => weekTasks.some((t) => (t.categoryId ?? null) === cat.id));
  const monthCats = catList.filter((cat) => monthTasks.some((t) => (t.categoryId ?? null) === cat.id));

  const est = (list: Task[]) => list.reduce((s, t) => s + (t.estimateMin ?? 0), 0);
  const unestimated = (list: Task[]) => list.filter((t) => !t.done && !(t.estimateMin && t.estimateMin > 0)).length;
  /** 重复任务在未来的预计负载：只为负载计算，不创建真实任务/卡片 */
  const recurEstimate = (key: string) => {
    const existing = c.plannedTasksOn(key, { includeDone: true });
    return c.openTasks()
      .filter((t) => {
        if (!t.recur?.weekdays.length) return false;
        if (t.plannedDate && t.plannedDate > key) return false;
        if (!t.recur.weekdays.includes(isoWeekdayOfKey(key))) return false;
        return !existing.some(
          (x) => x.text === t.text && (x.categoryId ?? null) === (t.categoryId ?? null),
        );
      })
      .reduce((s, t) => s + (t.estimateMin ?? 0), 0);
  };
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
  const actualMsOfTask = (t: Task, key: string) =>
    c.taskSegmentsOn(t.id, key).reduce((s, r) => s + (r.endMs - r.startMs), 0);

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

  /** 拖拽只决定日期：当天几点做由用户临时安排；已经有固定时间的（会议）原样保留 */
  const dropAt = (e: DragEvent<HTMLElement>, key: string) => {
    e.preventDefault();
    setDragOver(null);
    const id = e.dataTransfer.getData("text/plain");
    const t = id ? c.getTask(id) : undefined;
    if (!t) return;
    c.planTask(t.id, key, t.plannedMin ?? null);
  };

  const accentOf = (t: Task) =>
    (t.categoryId ? c.getSlot(t.categoryId)?.accent : undefined) ?? "var(--text-dim)";

  /** 拖拽源：待排签、任务卡、清单行共用；重复任务的虚拟实例不可拖 */
  const dragSource = (t: PlanTask) => t.virtual ? { draggable: false as const } : ({
    draggable: true,
    onDragStart: (e: DragEvent<HTMLElement>) => {
      e.dataTransfer.setData("text/plain", t.id);
      e.dataTransfer.effectAllowed = "move";
    },
    onDragEnd: () => setDragOver(null),
  });

  const dragProps = (t: PlanTask) => t.virtual ? ({
    onClick: (e: ReactMouseEvent) => {
      e.stopPropagation();
      if (t.baseId) ui.openPlanTask(t.baseId);
    },
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (t.baseId) ui.openPlanTask(t.baseId);
    },
  }) : ({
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

  const metaOf = (t: PlanTask, key: string) => {
    const actualMs = actualMsOfTask(t, key);
    return {
      actualMs,
      estMin: t.estimateMin ?? 0,
      pct: (t.estimateMin ?? 0) > 0 ? Math.min(100, (actualMs / ((t.estimateMin ?? 0) * 60000)) * 100) : 0,
    };
  };

  /** 周视图的一张小卡：名称 + 估时 + 当天实际，底部细条是实际/估时 */
  const card = (t: PlanTask, key: string) => {
    const { actualMs, estMin, pct } = metaOf(t, key);
    const overdue = !t.virtual && c.isTaskOverdue(t, nowMs);
    return (
      <div
        key={t.id}
        data-task-id={t.id}
        className={`plan-card${t.done ? " done" : ""}${overdue ? " overdue" : ""}${t.virtual ? " virtual" : ""}`}
        style={{ ["--bar-accent" as string]: accentOf(t) }}
        title={`${t.text}${t.estimateMin ? ` · ~${fmtEstimate(t.estimateMin)}` : ""}${
          actualMs > 0 ? ` · 实际 ${fmtActualMs(actualMs)}` : ""
        }${t.done ? " · 已完成" : overdue ? " · 已逾期" : t.virtual ? " · 重复任务（点开调整系列）" : ""}\n${
          t.virtual ? "这是未来实例，不可直接拖动" : "点击开始计时 · 右键调整日期"
        }`}
        {...dragProps(t)}
      >
        <span className="plan-card-name">
          {t.recur ? <em className="plan-recur">↻</em> : null}
          {t.text}
        </span>
        <span className="plan-card-meta">
          {t.plannedMin != null && <b className="plan-card-time">{fmtPlanMin(t.plannedMin)}</b>}
          <span>{estMin ? `~${fmtEstimate(estMin)}` : "未估"}</span>
          {actualMs > 0 && <em>{fmtActualMs(actualMs)}</em>}
        </span>
        {estMin > 0 && actualMs > 0 && (
          <span className={`plan-card-bar${actualMs > estMin * 60000 ? " over" : ""}`}>
            <i style={{ width: `${pct}%` }} />
          </span>
        )}
      </div>
    );
  };

  const empty = (msg: string) => <div className="task-empty"><span>{msg}</span></div>;

  /* ── 日：当天执行清单 ──────────────────────────────────── */
  const dayTotal = est(dayPlanTasks);
  const dayActual = actualMsOn(anchorKey);
  const dayOver = dayTotal > DAY_FULL_MIN;
  const dayView = scale !== "day" ? null : dayPlanTasks.length === 0 ? (
    empty("这天还没有排期。把下面「待排」里的任务拖进来，或点任务行的「排期」。")
  ) : (
    <div className="plan-agenda">
      <div className="plan-agenda-head">
        <span>计划 {fmtEstimate(dayTotal) || "0m"} / {fmtEstimate(DAY_FULL_MIN)}</span>
        {unestimated(dayPlanTasks) > 0 && <span className="plan-unest">未估 {unestimated(dayPlanTasks)} 项</span>}
        {dayActual >= 60000 && <span>实际 {fmtActualMs(dayActual)}</span>}
        <span className={`plan-cap${dayOver ? " over" : ""}`}>
          <i style={{ width: `${Math.min(100, (dayTotal / DAY_FULL_MIN) * 100)}%` }} />
        </span>
        {dayOver && <span className="plan-over">超 {fmtEstimate(dayTotal - DAY_FULL_MIN)}</span>}
      </div>
      {dayPlanTasks.map((t, i) => {
        const { actualMs } = metaOf(t, anchorKey);
        const overdue = !t.virtual && c.isTaskOverdue(t, nowMs);
        return (
          <div
            key={t.id}
            data-task-id={t.id}
            className={`plan-item${t.done ? " done" : ""}${t.virtual ? " virtual" : ""}`}
            title={t.virtual ? "重复任务未来实例 · 点开调整系列" : `${t.text}\n点击开始计时 · 右键调整日期`}
            {...dragProps(t)}
          >
            <span className="plan-item-no">{i + 1}</span>
            <i className="plan-item-dot" style={{ background: accentOf(t) }} />
            <span className="plan-item-main">
              <span className="plan-item-name">
                {t.recur ? <em className="plan-recur">↻</em> : null}
                {t.text}
              </span>
              <span className="plan-item-meta">
                {t.plannedMin != null && <b>{fmtPlanMin(t.plannedMin)}</b>}
                <span>{t.estimateMin ? `~${fmtEstimate(t.estimateMin)}` : "未估"}</span>
                {actualMs > 0 && <em>实际 {fmtActualMs(actualMs)}</em>}
                {t.done ? <em>已完成</em> : overdue ? <em className="warn">已逾期</em> : null}
              </span>
            </span>
            <button
              className="gantt-edit"
              onClick={(e) => {
                e.stopPropagation();
                ui.openPlanTask(t.id);
              }}
              title="调整日期 / 固定时间"
            >
              ✎
            </button>
          </div>
        );
      })}
    </div>
  );

  /* ── 周：7 列 × 当天任务卡 ─────────────────────────────── */
  const dayColumns = scale !== "week" ? [] : weekKeys.map((key, i) => {
    const list = weekTaskMap.get(key) ?? [];
    const total = est(list);
    const actual = actualMsOn(key);
    const over = total > DAY_FULL_MIN;
    // 按分类时先按分类聚一下，扫的时候能看出这天被哪类事占满
    const groups: { cat: Cat | null; list: Task[] }[] =
      lane === "category"
        ? weekCats
            .map((cat) => ({ cat, list: list.filter((t) => (t.categoryId ?? null) === cat.id) }))
            .filter((g) => g.list.length > 0)
        : [{ cat: null, list }];
    return (
      <div
        key={key}
        className={`plan-daycol${key === todayKey ? " is-today" : ""}${dragOver === key ? " drop" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          if (dragOver !== key) setDragOver(key);
        }}
        onDragLeave={() => setDragOver((k) => (k === key ? null : k))}
        onDrop={(e) => dropAt(e, key)}
      >
        <button className="plan-daycol-head" onClick={() => zoomTo("day", key)} title="看这一天的清单">
          <b>{WEEK_HEAD[i]}</b>
          <span>{key.slice(5)}</span>
          <em className={over ? "over" : ""}>
            {total ? fmtEstimate(total) : list.length ? "未估" : "—"}
            {unestimated(list) > 0 && total ? ` +${unestimated(list)} 未估` : ""}
          </em>
        </button>
        <div className="plan-daycol-list">
          {list.length === 0 && <span className="plan-daycol-empty">空</span>}
          {groups.map((g) => (
            <div key={g.cat?.id ?? "__all__"} className="plan-cat-group">
              {g.cat && (
                <span className="plan-daycat">
                  <i style={{ background: g.cat.accent }} />
                  {g.cat.name}
                </span>
              )}
              {g.list.map((t) => card(t, key))}
            </div>
          ))}
        </div>
        {actual >= 60000 && <span className="plan-daycol-actual">实际 {fmtActualMs(actual)}</span>}
      </div>
    );
  });

  const weekView = scale !== "week" ? null : weekTasks.length === 0 ? (
    empty("这周还没有排期。把下面「待排」里的任务拖到某一天，或点任务行的「排期」。")
  ) : (
    <div className="plan-week">{dayColumns}</div>
  );

  /* ── 月：分类行 × 天列，只看负载 ────────────────────────── */
  const monthDayTotals = scale !== "month" ? [] : dayKeys.map((key) =>
    monthCats.reduce((sum, cat) => sum + loadOf(cat.id, key).plannedMin, 0) + recurEstimate(key),
  );
  const overloadDays = monthDayTotals.filter((m) => m > DAY_FULL_MIN).length;
  const monthCols = `148px repeat(${dayKeys.length}, minmax(26px, 1fr))`;

  const monthTooltip = (catId: string | null, key: string) => {
    const list = c.plannedTasksOn(key, { includeDone: true }).filter((t) => (t.categoryId ?? null) === catId);
    if (!list.length) return `${key} · 没有计划`;
    const lines = list.map(
      (t) =>
        `${t.plannedMin != null ? `${fmtPlanMin(t.plannedMin)} ` : ""}${t.text}${
          t.estimateMin ? ` (~${fmtEstimate(t.estimateMin)})` : ""
        }${t.done ? " ✓" : ""}`,
    );
    return [`${key} · ${list.length} 项`, ...lines].join("\n");
  };

  const monthView = scale !== "month" ? null : monthCats.length === 0 ? (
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
                  onDrop={(e) => dropAt(e, key)}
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
            onDrop={(e) => dropAt(e, key)}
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
  const summary =
    scale === "day"
      ? `${dayPlanTasks.length} 项${doneCount(dayPlanTasks) ? ` · 完成 ${doneCount(dayPlanTasks)}` : ""}${dayTotal ? ` · 预计 ${fmtEstimate(dayTotal)}` : ""}${unestimated(dayPlanTasks) ? ` · 未估 ${unestimated(dayPlanTasks)} 项` : ""}${dayActual >= 60000 ? ` · 实际 ${fmtActualMs(dayActual)}` : ""}`
      : scale === "week"
        ? `${weekTasks.length} 项${doneCount(weekTasks) ? ` · 完成 ${doneCount(weekTasks)}` : ""}${est(weekTasks) ? ` · 预计 ${fmtEstimate(est(weekTasks))}` : ""}${unestimated(weekTasks) ? ` · 未估 ${unestimated(weekTasks)} 项` : ""}${weekActual >= 60000 ? ` · 实际 ${fmtActualMs(weekActual)}` : ""}`
        : `${monthTasks.length} 项${est(monthTasks) ? ` · 预计 ${fmtEstimate(est(monthTasks))}` : ""}${unestimated(monthTasks) ? ` · 未估 ${unestimated(monthTasks)} 项` : ""}${overloadDays ? ` · 超载 ${overloadDays} 天` : ""}`;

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
          <button className="mini" onClick={() => setLane((l) => (l === "task" ? "category" : "task"))} title="切换分组">
            {lane === "task" ? "按分类" : "按任务"}
          </button>
        )}
        {scale === "day" && (
          <button className="mini" onClick={() => ui.go("today", startMsOf(anchorKey))} title="看这一天的实际记录">
            回顾这天
          </button>
        )}
        <button
          className="mini"
          onClick={() => {
            const n = c.autoScheduleDay(anchorKey);
            ui.toast(n ? `已自动排好 ${anchorKey} 的 ${n} 项任务（9:00–18:00，避开固定时间）` : "这一天没有需要排具体时间的任务");
          }}
          title="把这一天只排了日期、没排时间的任务按估时依次填进空档"
        >
          自动排程
        </button>
        <button
          className="mini"
          onClick={async () => {
            const base: PlanTask[] = scale === "day" ? dayPlanTasks : scale === "week" ? weekTasks : monthTasks;
            const list = base.filter((t) => !t.virtual);
            if (!list.length) {
              ui.toast("这一区间还没有可导出的排期");
              return;
            }
            const path = await saveText(`timestack-${anchorKey}.ics`, tasksToIcs(list), "text/calendar");
            ui.toast(path ? `日历已导出到 ${path}` : "已导出日历文件（.ics）");
          }}
          title="把当前日 / 周 / 月视图里的任务导出为 .ics，可导入系统日历"
        >
          导出日历
        </button>
        <span className="plan-sum">{summary}</span>
      </div>

      {scale === "day" ? dayView : scale === "week" ? weekView : monthView}

      {unplanned.length > 0 && (
        <div className="plan-tray">
          <span className="plan-tray-label">
            待排 {unplanned.length}
            {unplanned.length > TRAY_LIMIT ? `（显示前 ${TRAY_LIMIT} 条）` : ""}
          </span>
          <div className="plan-tray-list">
            {unplanned.slice(0, TRAY_LIMIT).map((t) => (
              <span
                key={t.id}
                data-task-id={t.id}
                className="plan-chip"
                style={{ ["--bar-accent" as string]: accentOf(t) }}
                title={`${t.text}${t.estimateMin ? ` · ~${fmtEstimate(t.estimateMin)}` : ""}\n拖到上面的任意一天即可排期 · 点击开始计时 · 右键调整`}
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
          ? "一天一张清单：数字是顺序，`~1h` 是估时，后面是当天实际计时。拖拽可换到别的日子，时间留给需要固定点的会议。"
          : scale === "week"
            ? "按天排：把任务拖到某一天就行，不用指定几点；列头是本天合计，超过 8 小时会标黄。点列头进当天清单。"
            : "格子 = 当天该分类的计划总时长，越深越满，超过 8 小时标红；点格子进到那一周，把任务拖进格子只改日期。"
        }
      </div>
    </div>
  );
});

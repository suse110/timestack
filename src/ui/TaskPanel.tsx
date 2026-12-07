import { useEffect, useRef, useState } from "react";
import type { Task } from "../core/types";
import { fmtActualMs, fmtEstimate, fmtPlanMin, remainingWakingMin } from "../core/plan";
import { addDays, dateKey, startOfWeek } from "../core/format";
import { tapTaskAction } from "../store/actions";
import { useCore, useNow, useUi } from "./hooks";
import { TaskRow } from "./TaskRow";

type Tab = "inbox" | "today" | "week" | "all";
const WEEK_HEAD = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

/** 任务卡：方块面板三筛选；今天页只显示今日计划。 */
export function TaskPanel({
  date,
  variant,
  initialTab = "today",
}: {
  date: string;
  variant: "grid" | "today";
  initialTab?: Tab;
}) {
  const c = useCore();
  const ui = useUi();
  const nowMs = useNow(30000);
  const [tab, setTab] = useState<Tab>(initialTab);
  const [showDone, setShowDone] = useState(false);
  const [weekOffset, setWeekOffset] = useState(0);
  const [dragOver, setDragOver] = useState<string | null>(null);
  // 网格上方的任务卡默认收成单行摘要条，把空间还给方块；今天页常开
  const [open, setOpen] = useState(variant === "today" || initialTab !== "today");
  // 方块面板里的任务列表是浮层：展开只盖住方块，不参与布局，任务再多也不会把方块挤下去
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!open || variant !== "grid") return;
    const onPointerDown = (e: PointerEvent) => {
      if (!panelRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, variant]);

  const todayKey = dateKey(nowMs);
  const inbox = c.inboxTasks();
  const planned = c.plannedTasks(date);
  const carried = c.carriedTasks();
  const all = c.openTasks();
  const todayCount = planned.length + carried.length;
  const doneToday = c.tasks.filter((t) => t.done && t.plannedDate === date);
  const estimateMin = c.plannedEstimateMin(date);
  const actualMs = c.plannedActualMs(date);
  const isToday = date === todayKey;
  const remainingMin = remainingWakingMin(nowMs);
  const overbooked = isToday && estimateMin > 0 && estimateMin > remainingMin;
  const capacityHint =
    remainingMin <= 0 ? "今天到 23:00 了，排不下" : `今天只剩 ${fmtEstimate(remainingMin)}，可能排不下`;

  const baseMs = new Date(`${date}T00:00:00`).getTime();
  const weekStartMs = addDays(startOfWeek(baseMs), weekOffset * 7);
  const weekDays = Array.from({ length: 7 }, (_, i) => addDays(weekStartMs, i));
  const weekKeys = weekDays.map((ms) => dateKey(ms));
  const weekTasks = c.openTasks().filter((t) => !!t.plannedDate && weekKeys.includes(t.plannedDate));
  const weekEstimate = weekTasks.reduce((s, t) => s + (t.estimateMin ?? 0), 0);
  const weekRange = `${dateKey(weekStartMs)} ~ ${dateKey(addDays(weekStartMs, 6))}`;

  const groups = [
    ...c.slots.map((s) => ({ key: s.id, name: s.name, accent: s.accent, tasks: c.tasksForCategory(s.id) })),
    { key: "__none__", name: "未分类", accent: "var(--text-dim)", tasks: c.tasksForCategory(null) },
  ].filter((g) => g.tasks.length);

  const empty = (msg: string) => (
    <div className="task-empty">
      <span>{msg}</span>
    </div>
  );

  const list = (tasks: Task[]) => (
    <div className="task-list">
      {tasks.map((t) => <TaskRow key={t.id} task={t} variant="full" />)}
    </div>
  );

  const todayContent = planned.length || doneToday.length || carried.length ? (
    <>
      {carried.length > 0 && (
        <div className="task-carry-group">
          <div className="task-group-head warn">
            <i style={{ background: "var(--accent-amber-text)" }} />
            逾期未做
            <span>{carried.length}</span>
          </div>
          {list(carried)}
        </div>
      )}
      {planned.length ? list(planned) : carried.length ? null : (
        <div className="task-empty"><span>今天的计划都完成了。</span></div>
      )}
      {doneToday.length > 0 && (
        <button className="mini task-done-toggle" onClick={() => setShowDone((v) => !v)}>
          {showDone ? "收起已完成" : `已完成 ${doneToday.length}`}
        </button>
      )}
      {showDone && doneToday.map((t) => (
        <div key={t.id} className="task-row done"><span>✓</span><span className="task-name">{t.text}</span></div>
      ))}
    </>
  ) : empty("今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00 / 明天 9:00。");

  const weekChip = (t: Task) => {
    const overdue = c.isTaskOverdue(t);
    return (
      <div
        key={t.id}
        className={`week-task${overdue ? " overdue" : ""}`}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData("text/plain", t.id);
          e.dataTransfer.effectAllowed = "move";
        }}
        onClick={() => tapTaskAction(c, ui, t.id)}
        title={`${fmtPlanMin(t.plannedMin) || "不排点"} · ${t.text}${
          t.estimateMin ? ` · 预计 ~${fmtEstimate(t.estimateMin)}` : ""
        }${overdue ? " · 已逾期" : ""}`}
      >
        <span className="week-task-time">{fmtPlanMin(t.plannedMin) || "—"}</span>
        <span className="week-task-name">{t.text}</span>
        {t.estimateMin ? <span className="week-task-est">~{fmtEstimate(t.estimateMin)}</span> : null}
        {t.recur && <span className="week-task-badge">↻</span>}
        {overdue && <span className="week-task-badge warn">逾期</span>}
      </div>
    );
  };

  const weekContent = (
    <div className="week-wrap">
      <div className="week-nav">
        <button className="mini" onClick={() => setWeekOffset((o) => o - 1)} title="上一周">‹</button>
        <span className="week-range">{weekRange}{weekOffset === 0 ? " · 本周" : ""}</span>
        <button className="mini" onClick={() => setWeekOffset((o) => o + 1)} title="下一周">›</button>
        {weekOffset !== 0 && <button className="mini" onClick={() => setWeekOffset(0)}>回到本周</button>}
        <span className="week-sum">
          {weekTasks.length} 项{weekEstimate > 0 ? ` · 预计 ${fmtEstimate(weekEstimate)}` : ""}
        </span>
      </div>
      <div className="week-board">
        {weekDays.map((ms, i) => {
          const key = dateKey(ms);
          const tasks = c.plannedTasks(key);
          return (
            <div
              key={key}
              className={`week-col${key === todayKey ? " today" : ""}${dragOver === key ? " over" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
              }}
              onDragEnter={() => setDragOver(key)}
              onDragLeave={() => setDragOver((d) => (d === key ? null : d))}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(null);
                const id = e.dataTransfer.getData("text/plain");
                const t = id ? c.getTask(id) : undefined;
                if (t) c.planTask(t.id, key, t.plannedMin ?? null);
              }}
            >
              <div className="week-col-head"><b>{WEEK_HEAD[i]}</b><span>{key.slice(5)}</span></div>
              <div className="week-col-body">{tasks.map(weekChip)}</div>
            </div>
          );
        })}
      </div>
      <div className="week-hint">拖到另一列即可改日期，原计划时间保留；到点未完成会标逾期。</div>
    </div>
  );

  const content = variant === "today" ? todayContent : tab === "inbox" ? (
    inbox.length ? list(inbox) : empty("收件箱是空的。在上方输入框写一件事，回车就先放这里。")
  ) : tab === "today" ? (
    todayContent
  ) : tab === "week" ? (
    weekContent
  ) : groups.length ? (
    <div className="task-groups">
      {groups.map((g) => (
        <div key={g.key} className="task-group">
          <div className="task-group-head"><i style={{ background: g.accent }} />{g.name}<span>{g.tasks.length}</span></div>
          {list(g.tasks)}
        </div>
      ))}
    </div>
  ) : empty("还没有任务。");

  return (
    <section ref={panelRef} className={`task-panel${variant === "today" ? " task-panel-today" : ""}`} aria-label={variant === "today" ? "今日计划" : "任务"}>
      <div className="task-panel-head">
        <div className="task-panel-title">
          {variant === "today" ? "今日计划" : "任务"}
          <span className="muted">
            {variant === "today"
              ? todayCount
                ? `${todayCount} 条待办${carried.length ? ` · 逾期 ${carried.length}` : ""}${estimateMin > 0 ? ` · 预计 ${fmtEstimate(estimateMin)}` : ""}${actualMs >= 60000 ? ` · 实际 ${fmtActualMs(actualMs)}` : ""}`
                : "今天没有计划"
              : tab === "week"
                ? `${weekRange} · ${weekTasks.length} 项${carried.length ? ` · 逾期 ${carried.length}` : ""}${weekEstimate > 0 ? ` · 预计 ${fmtEstimate(weekEstimate)}` : ""}`
                : [
                    `收件箱 ${inbox.length} · 今日 ${planned.length} · 全部 ${all.length}`,
                    carried.length ? ` · 逾期 ${carried.length}` : "",
                    estimateMin > 0 ? ` · 预计合计 ${fmtEstimate(estimateMin)}` : "",
                    actualMs >= 60000 ? ` · 实际 ${fmtActualMs(actualMs)}` : "",
                    planned.length ? ` · 下一件 ${fmtPlanMin(planned[0].plannedMin) || "今天"} ${planned[0].text}` : "",
                  ].join("")}
          </span>
          {overbooked && <span className="task-cap" title={`今天到 23:00 还剩 ${fmtEstimate(remainingMin) || "0m"}`}>⚠ {capacityHint}</span>}
        </div>
        <div className="task-panel-tools">
          {variant === "grid" && (
            <button className="mini" onClick={() => setOpen((v) => !v)}>{open ? "收起" : "展开"}</button>
          )}
          <button className="mini accent" onClick={() => ui.focusQuickAdd()}>＋</button>
        </div>
      </div>

      {variant === "grid" && (
        <div className="task-tabs">
          <button className={tab === "inbox" ? "on" : ""} onClick={() => { setTab("inbox"); setOpen(true); }}>收件箱 {inbox.length}</button>
          <button className={tab === "today" ? "on" : ""} onClick={() => { setTab("today"); setOpen(true); }}>今日计划 {planned.length}</button>
          <button className={tab === "week" ? "on" : ""} onClick={() => { setTab("week"); setOpen(true); }}>本周 {weekTasks.length}</button>
          <button className={tab === "all" ? "on" : ""} onClick={() => { setTab("all"); setOpen(true); }}>全部 {all.length}</button>
        </div>
      )}

      {open && <div className="task-panel-body">{content}</div>}
    </section>
  );
}

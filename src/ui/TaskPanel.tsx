import { useState } from "react";
import type { Task } from "../core/types";
import { fmtActualMs, fmtEstimate, fmtPlanMin, remainingWakingMin } from "../core/plan";
import { dateKey } from "../core/format";
import { useCore, useNow, useUi } from "./hooks";
import { TaskRow } from "./TaskRow";

type Tab = "inbox" | "today" | "all";

/** 任务卡：方块面板三筛选；今天页只显示今日计划。 */
export function TaskPanel({ date, variant }: { date: string; variant: "grid" | "today" }) {
  const c = useCore();
  const ui = useUi();
  const nowMs = useNow(30000);
  const [tab, setTab] = useState<Tab>("today");
  const [showDone, setShowDone] = useState(false);
  // 网格上方的任务卡默认收成单行摘要条，把空间还给方块；今天页常开
  const [open, setOpen] = useState(variant === "today");

  const inbox = c.inboxTasks();
  const planned = c.plannedTasks(date);
  const all = c.openTasks();
  const doneToday = c.tasks.filter((t) => t.done && t.plannedDate === date);
  const estimateMin = c.plannedEstimateMin(date);
  const actualMs = c.plannedActualMs(date);
  const isToday = date === dateKey(nowMs);
  const remainingMin = remainingWakingMin(nowMs);
  const overbooked = isToday && estimateMin > 0 && estimateMin > remainingMin;
  const capacityHint =
    remainingMin <= 0 ? "今天到 23:00 了，排不下" : `今天只剩 ${fmtEstimate(remainingMin)}，可能排不下`;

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

  const todayContent = planned.length || doneToday.length ? (
    <>
      {planned.length ? list(planned) : <div className="task-empty"><span>今天的计划都完成了。</span></div>}
      {doneToday.length > 0 && (
        <button className="mini task-done-toggle" onClick={() => setShowDone((v) => !v)}>
          {showDone ? "收起已完成" : `已完成 ${doneToday.length}`}
        </button>
      )}
      {showDone && doneToday.map((t) => (
        <div key={t.id} className="task-row done"><span>✓</span><span className="task-name">{t.text}</span></div>
      ))}
    </>
  ) : empty("今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00。");

  const content = variant === "today" ? todayContent : tab === "inbox" ? (
    inbox.length ? list(inbox) : empty("收件箱是空的。在上方输入框写一件事，回车就先放这里。")
  ) : tab === "today" ? (
    todayContent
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
    <section className={`task-panel${variant === "today" ? " task-panel-today" : ""}`} aria-label={variant === "today" ? "今日计划" : "任务"}>
      <div className="task-panel-head">
        <div className="task-panel-title">
          {variant === "today" ? "今日计划" : "任务"}
          <span className="muted">
            {variant === "today"
              ? planned.length
                ? `${planned.length} 条待办${estimateMin > 0 ? ` · 预计 ${fmtEstimate(estimateMin)}` : ""}${actualMs >= 60000 ? ` · 实际 ${fmtActualMs(actualMs)}` : ""}`
                : "今天没有计划"
              : [
                  `收件箱 ${inbox.length} · 今日 ${planned.length} · 全部 ${all.length}`,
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
          <button className={tab === "inbox" ? "on" : ""} onClick={() => setTab("inbox")}>收件箱 {inbox.length}</button>
          <button className={tab === "today" ? "on" : ""} onClick={() => setTab("today")}>今日计划 {planned.length}</button>
          <button className={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>全部 {all.length}</button>
        </div>
      )}

      {open && <div className="task-panel-body">{content}</div>}
    </section>
  );
}

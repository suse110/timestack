import { useState } from "react";
import type { Task } from "../core/types";
import { useCore, useUi } from "./hooks";
import { TaskRow } from "./TaskRow";

type Tab = "inbox" | "today" | "all";

/** 任务卡：方块面板三筛选；今天页只显示今日计划。 */
export function TaskPanel({ date, variant }: { date: string; variant: "grid" | "today" }) {
  const c = useCore();
  const ui = useUi();
  const [tab, setTab] = useState<Tab>("today");
  const [showDone, setShowDone] = useState(false);
  const [open, setOpen] = useState(true);

  const inbox = c.inboxTasks();
  const planned = c.plannedTasks(date);
  const all = c.openTasks();
  const doneToday = c.tasks.filter((t) => t.done && t.plannedDate === date);

  const groups = [
    ...c.slots.map((s) => ({ key: s.id, name: s.name, accent: s.accent, tasks: c.tasksForCategory(s.id) })),
    { key: "__none__", name: "未分类", accent: "var(--text-dim)", tasks: c.tasksForCategory(null) },
  ].filter((g) => g.tasks.length);

  const empty = (msg: string) => (
    <div className="task-empty">
      <span>{msg}</span>
      <button className="mini" onClick={() => ui.focusQuickAdd()}>去加任务</button>
    </div>
  );

  const list = (tasks: Task[]) => (
    <div className="task-list">
      {tasks.map((t) => <TaskRow key={t.id} task={t} variant="full" />)}
    </div>
  );

  const content = variant === "today" ? (
    planned.length ? list(planned) : empty("今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00。")
  ) : tab === "inbox" ? (
    inbox.length ? list(inbox) : empty("收件箱是空的。在上方输入框写一件事，回车就先放这里。")
  ) : tab === "today" ? (
    planned.length || (showDone && doneToday.length) ? (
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
    ) : empty("今天还没有计划。给收件箱里的任务点「今天」，或在输入时写 14:00。")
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
              ? planned.length ? `${planned.length} 条待办` : "今天没有计划"
              : `收件箱 ${inbox.length} · 今日 ${planned.length} · 全部 ${all.length}`}
          </span>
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

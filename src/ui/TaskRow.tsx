import { useState, type MouseEvent } from "react";
import { dateKey } from "../core/format";
import { fmtActualMs, fmtEstimate, fmtPlanMin, fmtRecur, isoWeekdayOfKey } from "../core/plan";
import type { Task } from "../core/types";
import { deleteTaskAction, markTaskDoneAction, tapTaskAction } from "../store/actions";
import { useCore, useUi, type CtxItem } from "./hooks";

/** 任务行：任务卡用完整版，方块 tile 用简化版。 */
export function TaskRow({ task, variant = "full" }: { task: Task; variant?: "full" | "tile" }) {
  const c = useCore();
  const ui = useUi();
  const [editingTime, setEditingTime] = useState(false);
  const today = dateKey(Date.now());
  const planDate = task.plannedDate ?? today;
  const active = c.active?.taskId === task.id;
  const overdue = c.isTaskOverdue(task);
  const remindOn = c.taskReminderOn(task);

  const saveTime = (value: string) => {
    setEditingTime(false);
    if (!value) {
      c.planTask(task.id, planDate, null);
      return;
    }
    const [h, m] = value.split(":").map(Number);
    c.planTask(task.id, planDate, Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null);
  };

  const editTime = () => {
    if (!task.plannedDate) c.planTask(task.id, today, null);
    setEditingTime(true);
  };

  const ctx = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (variant === "tile") return;
    const items: (CtxItem | "sep")[] = [
      active
        ? { label: "⏹ 停止", fn: () => tapTaskAction(c, ui, task.id) }
        : { label: "▶ 开始计时", fn: () => tapTaskAction(c, ui, task.id) },
      { label: "今天做（不排点）", fn: () => c.planTask(task.id, today, null) },
    ];
    if (task.plannedDate) items.push({ label: "移出今日计划", fn: () => c.planTask(task.id, null) });
    const weekday = task.recur?.weekdays[0] ?? isoWeekdayOfKey(task.plannedDate ?? today);
    items.push({
      label: task.recur ? "取消每周重复" : "设为每周重复",
      fn: () => c.setTaskRecur(task.id, task.recur ? null : { kind: "weekly", weekdays: [weekday] }),
    });
    if (typeof task.plannedMin === "number") {
      items.push({
        label: remindOn ? "关闭到点提醒" : "开启到点提醒",
        fn: () => c.setTaskReminder(task.id, !remindOn),
      });
    }
    items.push("sep", { label: "删除任务", danger: true, fn: () => deleteTaskAction(c, ui, task.id) });
    ui.openCtx(e.clientX, e.clientY, task.text, items);
  };

  return (
    <div className={`task-row${active ? " live" : ""}${variant === "tile" ? " tile-task-row" : ""}`} onContextMenu={ctx}>
      {variant === "full" && (
        <select
          className="task-cat"
          value={task.categoryId ?? ""}
          onChange={(e) => c.setTaskCategory(task.id, e.target.value || null)}
          title="归类到方块"
        >
          <option value="">未分类</option>
          {c.slots.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
      )}

      <button className="task-check" title="完成任务" onClick={() => markTaskDoneAction(c, ui, task.id)}>○</button>

      {editingTime ? (
        <input
          type="time"
          className="task-time-input"
          autoFocus
          defaultValue={fmtPlanMin(task.plannedMin)}
          onBlur={(e) => saveTime(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            if (e.key === "Escape") setEditingTime(false);
          }}
        />
      ) : (
        <button className="task-time" title="计划时间" onClick={editTime}>
          {fmtPlanMin(task.plannedMin) || "—"}
        </button>
      )}

      <button
        className="task-name"
        title={active ? "点击停止" : `开始计时：${task.text}`}
        onClick={() => tapTaskAction(c, ui, task.id)}
      >
        {task.text}
      </button>

      {task.estimateMin != null && task.estimateMin > 0 && (
        <span className="task-est" title="预计耗时">~{fmtEstimate(task.estimateMin)}</span>
      )}
      {task.recur && (
        <span className="task-recur" title={fmtRecur(task.recur)}>↻ {fmtRecur(task.recur)}</span>
      )}
      {remindOn && <span className="task-remind" title="到点提醒">🔔</span>}
      {overdue && <span className="task-overdue" title="已过计划时间">逾期</span>}
      {(() => {
        const actual = c.taskSpentMs(task);
        if (actual < 60000) return null;
        const over = task.estimateMin != null && task.estimateMin > 0 && actual > task.estimateMin * 60000;
        return (
          <span className={`task-actual${over ? " over" : ""}`} title={over ? "超过预估" : active ? "实际耗时（进行中）" : "实际耗时"}>
            实际 {fmtActualMs(actual)}
          </span>
        );
      })()}

      {variant === "full" && !task.plannedDate && (
        <button className="task-today" onClick={() => c.planTask(task.id, today, null)}>今天</button>
      )}
      {variant === "full" && overdue && task.plannedDate && task.plannedDate < today && (
        <button
          className="task-today"
          title="保留原计划时间，移到今天"
          onClick={() => c.planTask(task.id, today, task.plannedMin ?? null)}
        >
          移到今天
        </button>
      )}

      {active ? <span className="task-live">●</span> : <button className="task-play" title="开始计时" onClick={() => tapTaskAction(c, ui, task.id)}>▶</button>}

      {variant === "full" && task.plannedDate && (
        <button className="task-remove" title="移出今日计划" onClick={() => c.planTask(task.id, null)}>×</button>
      )}
    </div>
  );
}

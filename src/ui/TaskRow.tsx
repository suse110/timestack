import type { MouseEvent } from "react";
import { dateKey } from "../core/format";
import { fmtActualMs, fmtEstimate, fmtPlanMin, fmtRecur, isoWeekdayOfKey } from "../core/plan";
import type { Task } from "../core/types";
import { deleteTaskAction, markTaskDoneAction, tapTaskAction } from "../store/actions";
import { useCore, useUi, type CtxItem } from "./hooks";

/** 任务行：任务卡用完整版，方块 tile 用简化版。 */
export function TaskRow({ task, variant = "full" }: { task: Task; variant?: "full" | "tile" }) {
  const c = useCore();
  const ui = useUi();
  const today = dateKey(Date.now());
  const active = c.active?.taskId === task.id;
  const overdue = c.isTaskOverdue(task);
  const remindOn = c.taskReminderOn(task);
  const planTime = fmtPlanMin(task.plannedMin);
  const planLabel = !task.plannedDate
    ? variant === "tile" ? "—" : "排期"
    : variant === "tile"
      ? planTime || task.plannedDate.slice(5)
      : `${task.plannedDate === today ? "今天" : task.plannedDate.slice(5)}${planTime ? ` ${planTime}` : ""}`;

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

      <button
        className={`task-time${task.plannedDate ? "" : " unplanned"}`}
        title={task.plannedDate ? "调整日期与时间（可连排多天）" : "安排日期与时间（可连排多天）"}
        onClick={(e) => {
          e.stopPropagation();
          ui.openPlanTask(task.id);
        }}
      >
        {planLabel}
      </button>

      <button
        className="task-name"
        title={active ? "点击停止" : `开始计时：${task.text}`}
        onClick={() => tapTaskAction(c, ui, task.id)}
      >
        {task.text}
      </button>

      {task.estimateMin != null && task.estimateMin > 0 && (
        variant === "full" ? (
          <button
            className="task-est"
            title="修改估时"
            onClick={(e) => {
              e.stopPropagation();
              ui.openPlanTask(task.id);
            }}
          >
            ~{fmtEstimate(task.estimateMin)}
          </button>
        ) : (
          <span className="task-est" title="预计耗时">~{fmtEstimate(task.estimateMin)}</span>
        )
      )}
      {variant === "full" && !(task.estimateMin != null && task.estimateMin > 0) && (
        <button
          className="task-est empty"
          title="估算要多久"
          onClick={(e) => {
            e.stopPropagation();
            ui.openPlanTask(task.id);
          }}
        >
          估时
        </button>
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

      {active && <span className="task-live" title="正在计时">●</span>}

      {variant === "full" && task.plannedDate && (
        <button className="task-remove" title="移出今日计划" onClick={() => c.planTask(task.id, null)}>×</button>
      )}
    </div>
  );
}

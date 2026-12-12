import { memo, type MouseEvent } from "react";
import { dateKey } from "../core/format";
import { fmtActualMs, fmtEstimate, fmtPlanMin, fmtRecur, isoWeekdayOfKey } from "../core/plan";
import type { Task } from "../core/types";
import { deleteTaskAction, markTaskDoneAction, tapTaskAction, unmarkTaskDoneAction } from "../store/actions";
import { useCoreData, useUi, type CtxItem } from "./hooks";

/** 任务行：任务卡用完整版，方块 tile 用简化版。 */
export const TaskRow = memo(function TaskRow({
  task,
  variant = "full",
  nowMs,
}: {
  task: Task;
  variant?: "full" | "tile";
  /** 由上层统一传入的时钟：既能让「逾期」按时刷新，也能让 memo 在无关重渲染时跳过 */
  nowMs?: number;
}) {
  // 订阅「数据」版本：任务对象是原地改的，只靠 props 比较会漏掉改动
  const c = useCoreData();
  const ui = useUi();
  const now = nowMs ?? Date.now();
  const today = dateKey(now);
  const active = c.active?.taskId === task.id;
  const overdue = c.isTaskOverdue(task, now);
  const remindOn = c.taskReminderOn(task);
  const checklist = c.checklistProgress(task);
  // 只有真有依赖才查一次全表：多数任务没有 dependsOn，省掉每行一次线性扫描
  const blockedBy = task.dependsOn?.length ? c.taskBlockedBy(task.id) : [];
  const tags = task.tags ?? [];
  const planTime = fmtPlanMin(task.plannedMin);
  const dueToday = task.dueDate === today;
  const dueState = task.dueDate ? (task.dueDate < today ? "over" : dueToday ? "today" : "") : "";
  const dueChip = task.dueDate ? (
    <span
      className={`task-due ${dueState}`}
      title={`截止日期 ${task.dueDate}${dueState === "over" ? "（已过期）" : dueToday ? "（今天）" : ""}`}
    >
      {dueToday ? "今天截止" : `截止 ${task.dueDate.slice(5)}`}
    </span>
  ) : null;
  const planLabel = !task.plannedDate
    ? variant === "tile" ? "排期" : "排期"
    : variant === "tile"
      ? planTime || task.plannedDate.slice(5)
      : `${task.plannedDate === today ? "今天" : task.plannedDate.slice(5)}${planTime ? ` ${planTime}` : ""}`;

  const ctx = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const items: (CtxItem | "sep")[] = [
      active
        ? { label: "⏹ 停止", fn: () => tapTaskAction(c, ui, task.id) }
        : { label: "▶ 开始计时", fn: () => tapTaskAction(c, ui, task.id) },
      { label: "今天做（不排点）", fn: () => c.planTask(task.id, today, null) },
    ];
    if (task.plannedDate || task.dueDate) items.push({ label: "移出今日计划", fn: () => c.planTask(task.id, null) });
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
    items.push("sep", { label: "⚙ 任务设置…（名称/分类/排期/标签/清单/依赖）", fn: () => ui.openTaskDetail(task.id) });
    items.push({ label: "删除任务", danger: true, fn: () => deleteTaskAction(c, ui, task.id) });
    ui.openCtx(e.clientX, e.clientY, task.text, items);
  };

  const setPlan = (e: MouseEvent) => {
    e.stopPropagation();
    ui.openPlanTask(task.id);
  };

  const check = (
    <button className="task-check" title="完成任务" onClick={() => markTaskDoneAction(c, ui, task.id)}>○</button>
  );

  const time = (
    <button
      className={`task-time${task.plannedDate ? "" : " unplanned"}`}
      title={task.plannedDate ? "调整日期与时间（可连排多天）" : "安排日期与时间（可连排多天）"}
      onClick={setPlan}
    >
      {planLabel}
    </button>
  );

  const name = (
    <button
      className="task-name"
      title={
        blockedBy.length
          ? `等待「${blockedBy.map((t) => t.text).join("」「")}」完成后才能开始`
          : active
            ? "点击停止"
            : `开始计时：${task.text}`
      }
      onClick={() => tapTaskAction(c, ui, task.id)}
    >
      {task.text}
    </button>
  );

  const estimate = task.estimateMin != null && task.estimateMin > 0
    ? variant === "full"
      ? (
          <button className="task-est" title="修改估时" onClick={setPlan}>
            ~{fmtEstimate(task.estimateMin)}
          </button>
        )
      : <span className="task-est" title="预计耗时">~{fmtEstimate(task.estimateMin)}</span>
    : variant === "full"
      ? (
          <button className="task-est empty" title="估算要多久" onClick={setPlan}>
            估时
          </button>
        )
      : null;

  const actual = (() => {
    const spent = c.taskSpentMs(task);
    if (spent < 60000) return null;
    const over = task.estimateMin != null && task.estimateMin > 0 && spent > task.estimateMin * 60000;
    return (
      <span className={`task-actual${over ? " over" : ""}`} title={over ? "超过预估" : active ? "实际耗时（进行中）" : "实际耗时"}>
        实际 {fmtActualMs(spent)}
      </span>
    );
  })();

  const remind = remindOn ? <span className="task-remind" title="到点提醒">🔔</span> : null;
  const tagChips = tags.length ? (
    <span className="task-tags" title={tags.map((t) => `#${t}`).join(" ")}>
      {tags.slice(0, 3).map((t) => (
        <span key={t} className="task-tag">#{t}</span>
      ))}
      {tags.length > 3 ? <span className="task-tag">+{tags.length - 3}</span> : null}
    </span>
  ) : null;
  const checkBadge = checklist.total > 0 ? (
    <button
      className={`task-check-progress${checklist.done === checklist.total ? " all" : ""}`}
      title={`检查清单 ${checklist.done}/${checklist.total}`}
      onClick={(e) => {
        e.stopPropagation();
        ui.openTaskDetail(task.id);
      }}
    >
      ☑ {checklist.done}/{checklist.total}
    </button>
  ) : null;
  const blockedBadge = blockedBy.length > 0 ? (
    <span className="task-blocked" title={`等待：${blockedBy.map((t) => t.text).join("、")}`}>
      ⏳ 等 {blockedBy[0].text}
    </span>
  ) : null;
  const taskNoteCount = (task.note?.trim() ? 1 : 0) + (task.attachments?.length ?? 0);
  const taskNote = taskNoteCount > 0
    ? (
        <button
          className="task-note-mark"
          title={`任务备注${task.attachments?.length ? ` · ${task.attachments.length} 张图片` : ""}${task.note ? `：${task.note}` : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            ui.openTaskDetail(task.id);
          }}
        >
          📝{taskNoteCount > 1 ? ` ${taskNoteCount}` : ""}
        </button>
      )
    : null;
  const overdueBadge = overdue ? <span className="task-overdue" title="已过计划时间">逾期</span> : null;
  const liveDot = active ? <span className="task-live" title="正在计时">●</span> : null;

  if (variant === "tile") {
    return (
      <div className="task-row tile-task-row" onContextMenu={ctx}>
        {check}
        {name}
        <div className="task-meta">
          {time}
          {tagChips}
          {blockedBadge}
          {checkBadge}
          {dueChip}
          {estimate}
          {actual}
          {taskNote}
          {remind}
          {overdueBadge}
          {liveDot}
        </div>
      </div>
    );
  }

  return (
    <div className={`task-row${active ? " live" : ""}`} onContextMenu={ctx}>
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

      {check}
      {time}
      {name}
      {tagChips}
      {blockedBadge}
      {checkBadge}
      {dueChip}
      {taskNote}
      <button
        className="task-rename"
        title="任务设置（名称/分类/排期/标签/清单/依赖）"
        onClick={(e) => {
          e.stopPropagation();
          ui.openTaskDetail(task.id);
        }}
      >
        ⚙
      </button>
      {estimate}
      {task.recur && (
        <span className="task-recur" title={fmtRecur(task.recur)}>↻ {fmtRecur(task.recur)}</span>
      )}
      {remind}
      {overdueBadge}
      {actual}

      {!task.plannedDate && (
        <button className="task-today" onClick={() => c.planTask(task.id, today, null)}>今天</button>
      )}
      {overdue && task.plannedDate && task.plannedDate < today && (
        <button
          className="task-today"
          title="保留原计划时间，移到今天"
          onClick={() => c.planTask(task.id, today, task.plannedMin ?? null)}
        >
          移到今天
        </button>
      )}

      {liveDot}

      {(task.plannedDate || task.dueDate) && (
        <button className="task-remove" title="移出今日计划" onClick={() => c.planTask(task.id, null)}>×</button>
      )}
    </div>
  );
});

/** 已完成行：点 ✓ / 名称 / 恢复都能把任务放回待办。 */
export const DoneTaskRow = memo(function DoneTaskRow({
  task,
  showDate = false,
  today: todayProp,
}: {
  task: Task;
  showDate?: boolean;
  today?: string;
}) {
  const c = useCoreData();
  const ui = useUi();
  const today = todayProp ?? dateKey(Date.now());
  const doneDay = task.doneAt ? dateKey(task.doneAt) : task.plannedDate;
  const dateLabel = !doneDay
    ? ""
    : doneDay === today
      ? "今天"
      : doneDay.slice(5);
  const planTime = fmtPlanMin(task.plannedMin);
  const spent = c.taskSpentMs(task);
  const restore = () => unmarkTaskDoneAction(c, ui, task.id);
  return (
    <div className="task-row done done-task-row">
      <button className="task-check" title="恢复为待办" onClick={restore}>✓</button>
      <button className="task-name" title={`恢复为待办：${task.text}`} onClick={restore}>
        {task.text}
      </button>
      {showDate && <span className="task-done-date">{dateLabel}{planTime ? ` ${planTime}` : ""}</span>}
      {task.estimateMin != null && task.estimateMin > 0 && (
        <span className="task-est">~{fmtEstimate(task.estimateMin)}</span>
      )}
      {spent >= 60000 && <span className="task-actual">实际 {fmtActualMs(spent)}</span>}
      <button className="mini task-restore" onClick={restore}>恢复</button>
    </div>
  );
});

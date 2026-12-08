import { dateKey } from "../core/format";
import { fmtEstimate, fmtPlanMin, taskPlanStartMs } from "../core/plan";
import type { Task } from "../core/types";
import { markTaskDoneAction, tapTaskAction } from "../store/actions";
import { useCore, useUi } from "./hooks";

/**
 * 到点提醒卡：不自动消失，给「开始 / 延后 / 明天 / 完成」四个出口。
 * 只延后当前任务；跨午夜由 core.postponeTask 自动滚到第二天。
 */
export function ReminderCard({
  items,
  now,
  onDismiss,
}: {
  items: Task[];
  now: number;
  onDismiss: (taskId?: string) => void;
}) {
  const c = useCore();
  const ui = useUi();
  if (!items.length) return null;

  const later = (task: Task, minutes: number) => {
    const r = c.postponeTask(task.id, minutes);
    if (!r) return;
    ui.toast(`已延后到 ${fmtPlanMin(r.plannedMin)}：${task.text}`);
    onDismiss(task.id);
  };

  const tomorrow = (task: Task) => {
    if (!task.plannedDate) return;
    const d = new Date(`${task.plannedDate}T00:00:00`);
    d.setDate(d.getDate() + 1);
    c.planTask(task.id, dateKey(d.getTime()), task.plannedMin ?? null);
    ui.toast(`已挪到明天：${task.text}`);
    onDismiss(task.id);
  };

  return (
    <div className="reminder-card" role="alert" aria-label="到点提醒">
      <div className="reminder-head">
        <span>到点提醒</span>
        <button className="mini" title="本次不再提醒" onClick={() => onDismiss()}>×</button>
      </div>
      <div className="reminder-list">
        {items.map((t) => {
          const start = taskPlanStartMs(t);
          const late = start != null ? Math.max(0, Math.round((now - start) / 60000)) : 0;
          return (
            <div className="reminder-item" key={t.id}>
              <div className="reminder-title">
                <b className="mono">{fmtPlanMin(t.plannedMin)}</b>
                <span title={t.text}>{t.text}</span>
              </div>
              <div className="reminder-meta">
                {late > 0 ? `已过 ${late} 分钟` : "到点了"}
                {t.estimateMin != null && t.estimateMin > 0 ? ` · 估时 ~${fmtEstimate(t.estimateMin)}` : ""}
              </div>
              <div className="reminder-actions">
                <button
                  className="mini accent"
                  onClick={() => {
                    tapTaskAction(c, ui, t.id);
                    onDismiss(t.id);
                  }}
                >
                  开始
                </button>
                <button className="mini" onClick={() => later(t, 15)}>+15m</button>
                <button className="mini" onClick={() => later(t, 30)}>+30m</button>
                <button className="mini" onClick={() => later(t, 60)}>+1h</button>
                <button className="mini" onClick={() => tomorrow(t)}>明天</button>
                <button
                  className="mini"
                  onClick={() => {
                    markTaskDoneAction(c, ui, t.id);
                    onDismiss(t.id);
                  }}
                >
                  完成
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

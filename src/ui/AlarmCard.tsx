import { useState } from "react";
import { describeAlarmRepeat, minutesToAlarmTime } from "../core/alarms";
import { dateKey } from "../core/format";
import type { Alarm, AlarmRepeat } from "../core/types";
import { TimeField, timeToMinutes } from "./DateTimeFields";

const DAY_LABELS = "一二三四五六日";

/** 提醒频次选择：一次 / 每天 / 按周几 / 每 N 天 */
export function AlarmRepeatPicker({
  value,
  onChange,
}: {
  value: AlarmRepeat;
  onChange: (repeat: AlarmRepeat) => void;
}) {
  const kind = value.kind;
  const setKind = (next: string) => {
    if (next === kind) return;
    if (next === "once") onChange({ kind: "once", date: dateKey(Date.now()) });
    else if (next === "daily") onChange({ kind: "daily" });
    else if (next === "weekdays") {
      onChange({ kind: "weekdays", weekdays: value.kind === "weekdays" ? value.weekdays : [1, 2, 3, 4, 5] });
    } else {
      onChange({ kind: "interval", days: value.kind === "interval" ? value.days : 2, anchor: value.kind === "interval" ? value.anchor : dateKey(Date.now()) });
    }
  };
  return (
    <>
      <select className="input" style={{ flex: "0 0 auto", width: 92 }} value={kind} onChange={(e) => setKind(e.target.value)} aria-label="提醒频次">
        <option value="once">仅一次</option>
        <option value="daily">每天</option>
        <option value="weekdays">按周几</option>
        <option value="interval">每 N 天</option>
      </select>
      {value.kind === "weekdays" && (
        <div className="row" style={{ gap: 3, flexBasis: "100%" }}>
          {[1, 2, 3, 4, 5, 6, 7].map((d) => (
            <button
              key={d}
              type="button"
              className={`mini${value.weekdays.includes(d) ? " on" : ""}`}
              onClick={() => {
                const days = value.weekdays.includes(d) ? value.weekdays.filter((x) => x !== d) : [...value.weekdays, d];
                if (days.length) onChange({ kind: "weekdays", weekdays: days.sort((a, b) => a - b) });
              }}
              aria-label={`周${DAY_LABELS[d - 1]}`}
            >
              {DAY_LABELS[d - 1]}
            </button>
          ))}
        </div>
      )}
      {value.kind === "interval" && (
        <label className="row" style={{ gap: 4, flexBasis: "100%", fontSize: 12 }}>
          每
          <input
            className="input"
            type="number"
            min={1}
            max={365}
            style={{ width: 64 }}
            value={value.days}
            onChange={(e) => {
              const days = Math.max(1, Math.min(365, Math.round(Number(e.target.value) || 1)));
              onChange({ kind: "interval", days, anchor: value.anchor });
            }}
            aria-label="每隔几天"
          />
          天提醒一次
        </label>
      )}
    </>
  );
}

/** 提醒时间与事项的行内编辑，设置页、任务卡、到点提醒卡共用。 */
export function AlarmEditor({
  alarm,
  onSave,
  onCancel,
}: {
  alarm: Alarm;
  onSave: (title: string, minute: number, repeat: AlarmRepeat) => void;
  onCancel: () => void;
}) {
  const [title, setTitle] = useState(alarm.title);
  const [time, setTime] = useState(minutesToAlarmTime(alarm.minute));
  const [repeat, setRepeat] = useState<AlarmRepeat>(alarm.repeat);
  const submit = () => {
    const minute = timeToMinutes(time);
    if (minute == null) return;
    onSave(title.trim() || "提醒", minute, repeat);
  };
  return (
    <div className="alarm-editor">
      <input
        className="input"
        value={title}
        placeholder="提醒事项"
        onChange={(e) => setTitle(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && submit()}
        aria-label="提醒事项"
      />
      <TimeField value={time} onChange={setTime} hint={false} ariaLabel="提醒时间" />
      <AlarmRepeatPicker value={repeat} onChange={setRepeat} />
      <button type="button" className="mini on" onClick={submit}>
        保存
      </button>
      <button type="button" className="mini" onClick={onCancel}>
        取消
      </button>
    </div>
  );
}

/**
 * 提醒到点强提示：全屏遮罩 + 居中大卡 + 呼吸动画，必须处理才能回到界面。
 * 处理方式：延后 5/15 分、改事项或时间、知道了。pendingAt 落库，重启也不丢。
 */
export function AlarmCard({
  items,
  onDismiss,
  onSnooze,
  onEdit,
}: {
  items: Alarm[];
  now: number;
  onDismiss: (id: string) => void;
  onSnooze: (id: string, minutes: number) => void;
  onEdit: (id: string, title: string, minute: number, repeat: AlarmRepeat) => void;
}) {
  const [editId, setEditId] = useState<string | null>(null);
  if (!items.length) return null;

  return (
    <div className="alarm-layer" role="alertdialog" aria-modal="true" aria-label="提醒时间到了">
      <div className="alarm-stack">
        {items.map((a) => {
          const editing = editId === a.id;
          return (
            <div key={a.id} className="alarm-card" role="alert">
              <div className="alarm-card-kicker">提醒时间到了</div>
              <div className="alarm-card-head">
                <span className="alarm-card-bell">🔔</span>
                <b>{minutesToAlarmTime(a.minute)}</b>
                <span className="alarm-card-repeat">{describeAlarmRepeat(a.repeat)}</span>
              </div>
              <div className="alarm-card-title">{a.title}</div>
              <div className="alarm-card-hint">不处理会一直保留在这里，并反复提醒</div>
              {editing ? (
                <AlarmEditor
                  alarm={a}
                  onSave={(title, minute, repeat) => {
                    onEdit(a.id, title, minute, repeat);
                    setEditId(null);
                  }}
                  onCancel={() => setEditId(null)}
                />
              ) : (
                <div className="alarm-card-actions">
                  <button type="button" className="mini" onClick={() => onSnooze(a.id, 5)}>
                    延后 5 分
                  </button>
                  <button type="button" className="mini" onClick={() => onSnooze(a.id, 15)}>
                    延后 15 分
                  </button>
                  <button type="button" className="mini" onClick={() => setEditId(a.id)}>
                    改事项/时间
                  </button>
                  <button type="button" className="alarm-ok" onClick={() => onDismiss(a.id)}>
                    知道了
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

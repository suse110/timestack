import { useState, type ReactNode } from "react";
import { core } from "../store";
import { PALETTE, item } from "../core/defaults";
import { fmtClock, fmtDateTime, fmtDur, addDays, dateKey } from "../core/format";
import { fmtEstimate, fmtPlanMin, parseEstimateInput } from "../core/plan";
import { parseTasks, type ImportRow } from "../core/import";
import { UNCATEGORIZED_ID, UNCATEGORIZED_NAME, type Slot } from "../core/types";
import { sfx } from "../core/sound";
import { useUi } from "./hooks";
import { AttachmentEditor } from "./attachments";
import { DateField, TimeField, combineDateTime, minutesToTime, splitDateTime, timeToMinutes } from "./DateTimeFields";

export type ModalState =
  | { kind: "note"; segId: string }
  | { kind: "editseg"; segId: string }
  | { kind: "slot"; slotId: string | null }
  | { kind: "item"; slotId: string }
  | { kind: "import"; prefill?: string }
  | { kind: "gap"; startMs: number; endMs: number }
  | { kind: "idle"; awayBeganAt: number; returnAt: number; minutes: number }
  | { kind: "template"; name: string | null; fromCurrent?: boolean; slots?: import("../core/types").Slot[]; existingNames?: string[] }
  | { kind: "plan"; taskId: string }
  | { kind: "renametask"; taskId: string }
  | { kind: "tasknote"; taskId: string }
  | null;

function Modal({ title, desc, children, footer, saveText, onSave, wide }: {
  title: string;
  desc?: string;
  children: ReactNode;
  footer?: ReactNode;
  saveText: string;
  /** 返回 false（或假值）= 校验未过，弹窗保留；其余视为保存成功并自动关闭 */
  onSave: () => void | boolean;
  wide?: boolean;
}) {
  const ui = useUi();
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && ui.closeModal()}>
      <div className={`modal ${wide ? "wide" : ""}`}>
        <div className="modal-head">
          <span>{title}</span>
          <button className="mini" onClick={ui.closeModal}>
            ×
          </button>
        </div>
        {desc && <div className="modal-desc">{desc}</div>}
        <div className="modal-body">{children}</div>
        <div className="modal-foot">
          <div>{footer}</div>
          <div className="row">
            <button className="mini" onClick={ui.closeModal}>
              取消
            </button>
            <button
              className="primary"
              onClick={() => {
                // onSave 返回 false = 校验未过，弹窗保留让用户修改；否则保存后自动关闭
                if (onSave() === false) return;
                ui.closeModal();
              }}
            >
              {saveText}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Modals({ state, legacyMajor = false, accountId = "owner" }: { state: ModalState; legacyMajor?: boolean; accountId?: string }) {
  if (!state) return null;
  switch (state.kind) {
    case "note":
      return <NoteModal segId={state.segId} accountId={accountId} />;
    case "editseg":
      return <EditSegModal segId={state.segId} />;
    case "slot":
      return <SlotModal slotId={state.slotId} legacyMajor={legacyMajor} />;
    case "item":
      return <ItemModal slotId={state.slotId} />;
    case "import":
      return <ImportModal prefill={state.prefill} />;
    case "gap":
      return <GapModal startMs={state.startMs} endMs={state.endMs} />;
    case "template":
      return <TemplateModal name={state.name} fromCurrent={state.fromCurrent} slots={state.slots} existingNames={state.existingNames} />;
    case "idle":
      return <IdleModal awayBeganAt={state.awayBeganAt} returnAt={state.returnAt} minutes={state.minutes} />;
    case "plan":
      return <PlanModal taskId={state.taskId} />;
    case "renametask":
      return <RenameTaskModal taskId={state.taskId} />;
    case "tasknote":
      return <TaskNoteModal taskId={state.taskId} accountId={accountId} />;
  }
}

/** 归座弹窗：键鼠无输入超过阈值，归来后问这段时间怎么算（提示而非猜测） */
function IdleModal({ awayBeganAt, returnAt, minutes }: { awayBeganAt: number; returnAt: number; minutes: number }) {
  const ui = useUi();
  const rest = core.getSlot("rest");
  const awayDur = minutes * 60000;
  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && ui.closeModal()}>
      <div className="modal">
        <div className="modal-head">
          <span>离开了一会儿？</span>
          <button className="mini" onClick={ui.closeModal}>
            ×
          </button>
        </div>
        <div className="modal-desc">
          {fmtClock(awayBeganAt)}–{fmtClock(returnAt)} 键鼠无输入 {fmtDur(awayDur)}。这段时间怎么算？
        </div>
        <div className="modal-body idle-choices">
          <button
            className="idle-choice primary"
            onClick={() => {
              const r = core.splitActiveAt(awayBeganAt, returnAt);
              sfx.stop();
              ui.toast(
                `${r?.finished ? `已丢弃离开的 ${fmtDur(awayDur)}，记为一次打断，计时从归来继续` : "离开时间已丢弃"}（8 秒内可撤销；选错了可在逐段明细里改时间）`,
              );
              ui.closeModal();
            }}
          >
            算打断，丢弃离开时间
            <span className="muted">当前任务只记离开前的部分，打断统计 +1</span>
          </button>
          <button
            className="idle-choice"
            onClick={() => {
              ui.closeModal();
              ui.toast("离开时间保留在原任务里（8 秒内可撤销；选错了可在逐段明细里改时间）");
            }}
          >
            保留在原任务
            <span className="muted">离开也照算工作（适合想事情、看白板）</span>
          </button>
          {rest && (
            <button
              className="idle-choice"
              onClick={() => {
                core.splitActiveAt(awayBeganAt, returnAt);
                core.insertSegment({ startMs: awayBeganAt, endMs: returnAt, slotId: rest.id, itemName: "离座" });
                sfx.done();
                ui.toast(`离开的 ${fmtDur(awayDur)} 已记入「${rest.name} / 离座」（8 秒内可撤销；选错了可在逐段明细里改时间）`);
                ui.closeModal();
              }}
            >
              记为离座（{rest.name}）
              <span className="muted">把这段时间归到休息方块</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

/** 估时 + 排期：默认只排到天；固定时间留给会议 / 约好的事。 */
function PlanModal({ taskId }: { taskId: string }) {
  const ui = useUi();
  const task = core.getTask(taskId);
  const today = dateKey(Date.now());
  // 只设了截止日期的任务不要默认补上"今天"排期，否则打开弹窗保存就会多出计划日期
  const [date, setDate] = useState(task?.plannedDate ?? (task?.dueDate ? "" : today));
  const [estimate, setEstimate] = useState(task?.estimateMin ? fmtEstimate(task.estimateMin) : "");
  // 固定时间一律默认不勾：排期默认只到天，只有会议 / 约好的事才手动勾上
  const [fixed, setFixed] = useState(false);
  const [time, setTime] = useState(task?.plannedMin != null ? fmtPlanMin(task.plannedMin) : "09:00");
  const [days, setDays] = useState("1");
  const [due, setDue] = useState(task?.dueDate ?? "");
  if (!task) return null;

  const dayCount = Math.max(1, Math.min(14, Math.floor(Number(days) || 1)));
  const startMs = date ? new Date(`${date}T00:00:00`).getTime() : NaN;
  const previewDates = Number.isFinite(startMs)
    ? Array.from({ length: dayCount }, (_, i) => dateKey(addDays(startMs, i)))
    : [];
  const estMin = estimate.trim() ? parseEstimateInput(estimate) : null;
  const perDay = estMin != null ? Math.max(1, Math.round(estMin / dayCount)) : null;

  const removePlan = () => {
    core.planTask(taskId, null);
    sfx.done();
    ui.toast(`已移出计划：${task.text}`);
    ui.closeModal();
  };

  return (
    <Modal
      title="估时与排期"
      desc="排期按天：只选日期就行，当天几点做由你临场决定。日期、开始时间、截止日期三者独立：可以只设截止日期，不设开始时间；只设截止的任务会在截止当天进入今日计划。"
      saveText={dayCount > 1 && date ? `排 ${dayCount} 天` : "保存"}
      footer={task.plannedDate ? <button className="mini" onClick={removePlan}>移出计划</button> : undefined}
      onSave={() => {
        if (estimate.trim() && estMin == null) {
          ui.toast("估时看不懂，用 45m / 1h30 / 90 这样的写法");
          return false;
        }
        if (!date) {
          core.setTaskEstimate(taskId, estMin);
          if (task.plannedDate) core.planTask(taskId, null);
          core.setTaskDue(taskId, due || null);
          sfx.done();
          const dueNote = due ? ` · 截止 ${due.slice(5)}` : "";
          if (task.plannedDate) ui.toast(`已移出计划：${task.text}`);
          else
            ui.toast(
              estMin != null
                ? `已保存估时 ${fmtEstimate(estMin)}${dueNote}：${task.text}`
                : `已保存${dueNote}：${task.text}`,
            );
          return;
        }
        const matched = /^(\d{1,2}):(\d{2})$/.exec(time);
        const min = fixed && matched ? Number(matched[1]) * 60 + Number(matched[2]) : null;
        if (fixed && min == null) {
          ui.toast("固定时间没填好，请重新选择");
          return false;
        }
        if (min != null && (min < 0 || min > 1439)) {
          ui.toast("时间不合法，请重新选择");
          return false;
        }
        core.setTaskEstimate(taskId, estMin);
        if (dayCount > 1) {
          // 多天只把截止日期挂到最后一天：先写回任务，planTaskRange 会分发
          core.setTaskDue(taskId, due || null);
          core.planTaskRange(taskId, date, min, dayCount);
          sfx.done();
          ui.toast(
            `已安排 ${date} 起 ${dayCount} 天，每天一条「${task.text}」${min != null ? ` ${fmtPlanMin(min)}` : ""}${due ? `；截止 ${due.slice(5)}` : ""}`,
          );
        } else {
          core.planTask(taskId, date, min);
          core.setTaskDue(taskId, due || null);
          sfx.done();
          ui.toast(
            `已安排 ${date}${min != null ? ` ${fmtPlanMin(min)}` : "（当天做，不排点）"}${due ? ` · 截止 ${due.slice(5)}` : ""}${
              estMin != null ? ` · 估时 ${fmtEstimate(estMin)}` : ""
            }：${task.text}`,
          );
        }
      }}
    >
      <div className="field">
        日期（不填 = 先不排期，只记估时 / 截止日期）
        <DateField
          value={date}
          onChange={(v) => {
            setDate(v);
            if (!v) setDays("1");
          }}
          allowEmpty
          emptyLabel="不排期"
          quick="future"
          ariaLabel="排期日期"
        />
      </div>
      <div className="field">
        截止日期（可选，只到天）
        <DateField value={due} onChange={setDue} allowEmpty emptyLabel="不设" quick="future" ariaLabel="截止日期" hint={false} />
        <span className="muted" style={{ fontSize: 11 }}>
          截止日期与开始时间互不影响；只设截止日期也会在当天进入今日计划。
        </span>
      </div>
      <div className="field">
        估时（做这件事大概要多久）
        <div className="row">
          <input
            className="input"
            value={estimate}
            onChange={(e) => setEstimate(e.target.value)}
            placeholder="如 45m / 1h30 / 90"
            style={{ maxWidth: 180 }}
          />
          {[30, 60, 90, 120].map((m) => (
            <button key={m} type="button" className="mini" onClick={() => setEstimate(fmtEstimate(m))}>
              {fmtEstimate(m)}
            </button>
          ))}
          {estimate && (
            <button type="button" className="mini" onClick={() => setEstimate("")}>
              清空
            </button>
          )}
        </div>
      </div>
      <div className="field">
        持续天数（选了日期才生效）
        <div className="row">
          <input
            type="number"
            className="input"
            min={1}
            max={14}
            value={days}
            disabled={!date}
            onChange={(e) => setDays(e.target.value)}
            style={{ maxWidth: 90 }}
          />
          <span className="muted" style={{ alignSelf: "center" }}>天（1–14）</span>
        </div>
      </div>
      {date && (
        <label className="chk">
          <input
            type="checkbox"
            checked={fixed}
            onChange={(e) => {
              const on = e.target.checked;
              setFixed(on);
              if (on && !time) setTime("09:00");
            }}
          />
          开始时间（可选，只有会议 / 约好的事才需要）
        </label>
      )}
      {date && task.plannedMin != null && !fixed && (
        <div className="muted" style={{ fontSize: 11 }}>
          这条原本固定在 {fmtPlanMin(task.plannedMin)}；不勾选并保存会改成只按天排。
        </div>
      )}
      {date && fixed && (
        <div className="field">
          开始时间
          <TimeField value={time} onChange={setTime} ariaLabel="计划开始时间" />
        </div>
      )}
      {dayCount > 1 && previewDates.length > 0 && (
        <div className="plan-preview">
          将生成 {dayCount} 条独立任务：{previewDates.map((d) => (d === today ? "今天" : d.slice(5))).join("、")}
          {perDay != null ? `；预计约 ${fmtEstimate(perDay)}/天` : ""}
        </div>
      )}
    </Modal>
  );
}

/** 只改任务名；历史记录、排期、估时都不动。 */
function RenameTaskModal({ taskId }: { taskId: string }) {
  const ui = useUi();
  const task = core.getTask(taskId);
  const [text, setText] = useState(task?.text ?? "");
  if (!task) return null;
  return (
    <Modal
      title="重命名任务"
      desc="只改这条任务的名字，排期、估时和历史时间记录都不受影响。"
      saveText="保存"
      onSave={() => {
        const r = core.renameTask(taskId, text);
        if (!r.ok) {
          ui.toast(r.err);
          return false;
        }
        ui.toast(`已重命名为「${r.task.text}」`);
      }}
    >
      <label className="field">
        任务名称
        <input
          className="input"
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={(e) => e.currentTarget.select()}
          placeholder="输入新的任务名"
        />
      </label>
    </Modal>
  );
}

/** 任务备注跟任务走，不写进时间流水；洞察的「按事项」里显示。 */
function TaskNoteModal({ taskId, accountId }: { taskId: string; accountId: string }) {
  const ui = useUi();
  const task = core.getTask(taskId);
  const [text, setText] = useState(task?.note ?? "");
  const [atts, setAtts] = useState(task?.attachments ?? []);
  if (!task) return null;
  return (
    <Modal
      title={`任务备注：${task.text}`}
      desc="这条备注跟着任务走，不会写进时间流水；洞察页切到「按事项」时显示在事项顶部。"
      saveText="保存备注"
      wide
      onSave={() => {
        core.setTaskNoteBundle(taskId, text, atts);
        ui.toast(text.trim() || atts.length ? "任务备注已保存" : "任务备注已清空");
      }}
    >
      <div className="note-meta">
        {task.noteAt ? `备注记录于 ${fmtDateTime(task.noteAt)}` : "保存后会自动记录备注时间，之后每次修改都会更新"}
      </div>
      <textarea
        className="textarea"
        autoFocus
        rows={4}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="例如：等后端联调 / 依赖设计确认 / 下周继续跟进"
      />
      <AttachmentEditor accountId={accountId} value={atts} onChange={setAtts} />
    </Modal>
  );
}

interface TplTileDraft {
  name: string;
  itemsText: string;
}

/** 时间输入框 <-> 当天时间戳（补录空白用） */
function toTimeInput(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function fromTimeInput(v: string, fallback: number): number {
  const m = /^(\d{2}):(\d{2})$/.exec(v);
  if (!m) return fallback;
  const d = new Date(fallback);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return d.getTime();
}

/** 模板编辑器：可编辑任意模板（内置模板编辑后会保存为同名用户模板并优先生效） */
function TemplateModal({ name, fromCurrent, slots, existingNames }: {
  name: string | null;
  fromCurrent?: boolean;
  slots?: import("../core/types").Slot[];
  existingNames?: string[];
}) {
  const ui = useUi();
  const source = slots ?? (fromCurrent ? core.slots : undefined);
  const [tplName, setTplName] = useState(name ?? "");
  const [tiles, setTiles] = useState<TplTileDraft[]>(() => {
    if (source?.length) return source.map((s) => ({ name: s.name, itemsText: s.items.map((it) => it.text).join("\n") }));
    return [{ name: "新方块", itemsText: "子项 1\n子项 2" }];
  });

  const update = (i: number, patch: Partial<TplTileDraft>) => {
    setTiles((ts) => ts.map((t, j) => (j === i ? { ...t, ...patch } : t)));
  };

  return (
    <Modal
      wide
      title={name ? `编辑模板「${name}」` : "新建模板"}
      desc="每个方块一行名称 + 每行一条子项。同名模板会覆盖，不会出现两个同名模板。"
      saveText="保存模板"
      footer={
        <button
          className="mini"
          onClick={() => setTiles((ts) => [...ts, { name: `新方块 ${ts.length + 1}`, itemsText: "子项 1" }])}
        >
          ＋ 加一个方块
        </button>
      }
      onSave={() => {
        const n = tplName.trim();
        if (!n) {
          ui.toast("请填写模板名称");
          return false;
        }
        const slots = tiles
          .filter((t) => t.name.trim())
          .map((t, i) => {
            const p = PALETTE[i % PALETTE.length];
            const lines = t.itemsText.split("\n").map((s) => s.trim()).filter(Boolean);
            return {
              id: `tpl_${n}_${i}_${Math.random().toString(36).slice(2, 6)}`,
              name: t.name.trim(),
              accent: p.accent,
              accentBg: p.bg,
              isMajor: false,
              size: "normal" as const,
              weeklyGoalMin: null,
              spread: "none" as const,
              items: (lines.length ? lines : [t.name.trim()]).map((text) => ({ id: `tpli_${Math.random().toString(36).slice(2, 8)}`, text, done: false, source: "manual" as const, createdAt: Date.now() })),
              index: 0,
            };
          });
        if (!slots.length) {
          ui.toast("至少保留一个有名字的方块");
          return false;
        }
        const isNewName = !name || name.trim() !== n;
        if (isNewName && existingNames?.includes(n)) {
          if (!window.confirm(`已有同名模板「${n}」，保存会覆盖它，继续？`)) return false;
        }
        ui.saveUserTemplate({ name: n, slots });
        ui.toast(`已保存模板「${n}」（${slots.length} 个方块）`);
      }}
    >
      <label className="field">
        模板名称
        <input className="input" autoFocus value={tplName} onChange={(e) => setTplName(e.target.value)} placeholder="例如：工作日 / 休息日 / 备考周" />
      </label>
      <div className="tpl-edit-list">
        {tiles.map((t, i) => (
          <div key={i} className="tpl-edit-row">
            <div className="tpl-edit-head">
              <input className="input" value={t.name} onChange={(e) => update(i, { name: e.target.value })} placeholder="方块名" />
              {tiles.length > 1 && (
                <button className="mini danger" onClick={() => setTiles((ts) => ts.filter((_, j) => j !== i))}>
                  删
                </button>
              )}
            </div>
            <textarea className="textarea" value={t.itemsText} onChange={(e) => update(i, { itemsText: e.target.value })} placeholder="每行一条子项" />
          </div>
        ))}
      </div>
    </Modal>
  );
}

function NoteModal({ segId, accountId }: { segId: string; accountId: string }) {
  const ui = useUi();
  const live = segId === "ACTIVE";
  const seg = live ? null : core.segments.find((r) => r.id === segId);
  const init = live ? core.active?.note ?? "" : seg?.note ?? "";
  const initAtt = live ? core.active?.attachments ?? [] : seg?.attachments ?? [];
  const name = live ? core.active?.itemName : seg?.itemName;
  const noteAt = live ? core.active?.noteAt : seg?.noteAt;
  const [val, setVal] = useState(init);
  const [atts, setAtts] = useState(initAtt);
  const save = () => {
    core.setNoteBundle(segId, val, atts);
    ui.toast("备注已保存");
  };

  return (
    <Modal
      title={`备注：${name ?? ""}`}
      desc={live ? "趁还记得，记几句关键上下文；可以只写文字、也可以只放图片" : seg ? `${fmtClock(seg.startMs)}–${fmtClock(seg.endMs)}（${fmtDur(seg.endMs - seg.startMs)}）` : undefined}
      saveText="保存备注"
      wide
      onSave={() => {
        save();
      }}
    >
      <div className="note-meta">
        {noteAt ? `备注记录于 ${fmtDateTime(noteAt)}` : "保存后会自动记录备注时间，之后每次修改都会更新"}
      </div>
      <textarea
        className="textarea"
        autoFocus
        rows={5}
        value={val}
        onChange={(e) => setVal(e.target.value)}
        placeholder="可写多行，例如：&#10;定位到 DMA 抢占根因&#10;已验证 3 种复现场景"
        onKeyDown={(e) => {
          // Ctrl/Cmd+Enter = 保存并关闭；普通 Enter 用来换行
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            save();
            ui.closeModal();
          }
        }}
      />
      <AttachmentEditor accountId={accountId} value={atts} onChange={setAtts} />
    </Modal>
  );
}

/** 编辑既有记录：改归属方块、事项名、起止时间与备注；正在计时的那段也能改开始时间。 */
function EditSegModal({ segId }: { segId: string }) {
  const ui = useUi();
  const live = segId === "ACTIVE";
  const seg = live
    ? core.active
      ? { ...core.active, id: "ACTIVE", endMs: Date.now() }
      : null
    : core.segments.find((r) => r.id === segId) ?? null;
  if (!seg) return null;
  const [slotId, setSlotId] = useState(seg.slotId);
  const [itemName, setItemName] = useState(seg.itemName);
  const nowMs = Date.now();
  const todayK = dateKey(nowMs);
  const initStart = splitDateTime(seg.startMs);
  const initEnd = splitDateTime(live ? nowMs : seg.endMs);
  const [startDateV, setStartDateV] = useState(initStart.date);
  const [startTimeV, setStartTimeV] = useState(initStart.time);
  const [endDateV, setEndDateV] = useState(initEnd.date);
  const [endTimeV, setEndTimeV] = useState(initEnd.time);
  const [note, setNoteV] = useState(seg.note ?? "");
  const startMs = combineDateTime(startDateV, startTimeV, seg.startMs);
  const endMs = live ? nowMs : combineDateTime(endDateV, endTimeV, seg.endMs);
  const overlap = startMs < endMs && endMs <= nowMs ? core.describeOverlap(segId, startMs, endMs) : null;
  // 时间字段的边界：同一天时不能让开始≥结束；结束最晚停到现在
  const startMin = timeToMinutes(startTimeV) ?? 0;
  const endMin = timeToMinutes(endTimeV) ?? 0;
  const sameDay = startDateV === endDateV;
  const nowMin = new Date(nowMs).getHours() * 60 + new Date(nowMs).getMinutes();
  const startMaxMin = sameDay ? Math.max(0, endMin - 1) : 1439;
  const endMinBound = sameDay ? Math.min(1439, startMin + 1) : 0;
  const endMaxBound = endDateV === todayK ? Math.max(endMinBound, nowMin) : 1439;
  const setStartAt = (t: number) => {
    const p = splitDateTime(t);
    setStartDateV(p.date);
    setStartTimeV(p.time);
  };
  const setEndAt = (t: number) => {
    const p = splitDateTime(t);
    setEndDateV(p.date);
    setEndTimeV(p.time);
  };
  const shift = (which: "start" | "end", minutes: number) => {
    if (which === "start") {
      const t = startMs + minutes * 60000;
      if (t >= 0 && t < endMs) setStartAt(t);
    } else if (!live) {
      const t = Math.min(nowMs, endMs + minutes * 60000);
      if (t > startMs) setEndAt(t);
    }
  };
  const shifts = (which: "start" | "end") => (
    <div className="row" style={{ marginTop: 4 }}>
      {[-15, -5, 5, 15].map((m) => (
        <button
          key={m}
          type="button"
          className="mini"
          disabled={which === "end" && live}
          onClick={() => shift(which, m)}
        >
          {m > 0 ? `+${m}` : m} 分
        </button>
      ))}
    </div>
  );
  return (
    <Modal
      title={`编辑：${seg.itemName}`}
      desc={`${fmtClock(seg.startMs)}–${live ? "进行中" : fmtClock(seg.endMs)}。可以改日期与起止时间；与其他记录重叠时按「这次改动优先」裁切，8 秒内可撤销。`}
      saveText="保存修改"
      onSave={() => {
        if (!itemName.trim()) {
          ui.toast("事项名称不能为空");
          return false;
        }
        if (!Number.isFinite(startMs) || !Number.isFinite(seg.startMs)) {
          ui.toast("开始时间没填好，请重新选择");
          return false;
        }
        if (endMs <= startMs) {
          ui.toast("结束时间要晚于开始时间");
          return false;
        }
        if (endMs > nowMs) {
          ui.toast("结束时间不能晚于现在");
          return false;
        }
        if (endMs - startMs < 60000) {
          ui.toast("改不了：时长至少要有一分钟");
          return false;
        }
        if (live) {
          if (!core.updateActive({ slotId, itemName })) {
            ui.toast("方块不存在，改不了");
            return false;
          }
          if (!core.updateActiveStart(startMs)) {
            ui.toast("开始时间改不了");
            return false;
          }
        } else {
          const r = core.updateSegment(segId, { slotId, itemName, startMs, endMs });
          if (!r) {
            ui.toast("改不了：时长至少要有一分钟，且结束不能晚于现在");
            return false;
          }
        }
        core.setNote(segId, note);
        ui.toast("记录已更新，8 秒内可撤销");
      }}
    >
      <div className="field">
        开始时间
        <div className="dt-line">
          <DateField
            value={startDateV}
            onChange={setStartDateV}
            quick="past"
            maxKey={endDateV}
            hint={false}
            ariaLabel="开始日期"
          />
          <TimeField value={startTimeV} onChange={setStartTimeV} maxMinute={startMaxMin} ariaLabel="开始时间" />
        </div>
        {shifts("start")}
      </div>
      <div className="field">
        结束时间{live ? "（进行中，停止计时后可改）" : ""}
        {live ? (
          <div className="mono muted">进行中 · 目前 {fmtDur(Math.max(0, nowMs - startMs))}</div>
        ) : (
          <>
            <div className="dt-line">
              <DateField
                value={endDateV}
                onChange={(v) => {
                  setEndDateV(v);
                  if (v === todayK && endMin > nowMin) setEndTimeV(minutesToTime(Math.max(startMin + 1, nowMin)));
                }}
                quick="past"
                minKey={startDateV}
                maxKey={todayK}
                hint={false}
                ariaLabel="结束日期"
              />
              <TimeField
                value={endTimeV}
                onChange={setEndTimeV}
                minMinute={endMinBound}
                maxMinute={endMaxBound}
                hint={false}
                ariaLabel="结束时间"
              />
            </div>
            {shifts("end")}
          </>
        )}
        <div className="mono muted" style={{ marginTop: 4 }}>
          {endMs > startMs ? `时长 ${fmtDur(endMs - startMs)}` : "结束需晚于开始"}
        </div>
      </div>
      {overlap && (overlap.removed > 0 || overlap.trimmed > 0) && (
        <div className="field" style={{ color: "var(--accent-amber-text, #d9a441)" }}>
          保存后会{overlap.removed ? `删除 ${overlap.removed} 段` : ""}
          {overlap.removed && overlap.trimmed ? "、" : ""}
          {overlap.trimmed ? `截短 ${overlap.trimmed} 段` : ""}（这次改动优先，8 秒内可撤销）
        </div>
      )}
      <div className="field">
        所属方块
        <select className="input" value={slotId} onChange={(e) => setSlotId(e.target.value)}>
          <option value={UNCATEGORIZED_ID}>{UNCATEGORIZED_NAME}</option>
          {core.slots.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        事项名称
        <input className="input" value={itemName} onChange={(e) => setItemName(e.target.value)} />
      </div>
      <div className="field">
        备注（可写多行，每行一条）
        <textarea className="textarea" rows={3} value={note} onChange={(e) => setNoteV(e.target.value)} placeholder="可空" />
      </div>
    </Modal>
  );
}

const SAMPLE = `核心研发\t修复 I2C 超时重试死锁
核心研发\t补充驱动单元测试
方案文档\t整理 Q4 架构评审材料
会议同步\t下午 3 点硬件联调对齐会
学习充电\t精读 RTOS 调度器源码第 4 章`;

function ImportModal({ prefill }: { prefill?: string }) {
  const ui = useUi();
  const [raw, setRaw] = useState(prefill ?? "");
  const [rows, setRows] = useState<ImportRow[]>(() => (prefill ? parseTasks(prefill, core.slots) : []));

  const rebuild = (text: string) => {
    setRaw(text);
    setRows(parseTasks(text, core.slots));
  };

  // 预览里把「会新建几个方块」说清楚，别让用户点完才发现面板多了一堆方块
  const newSlots = [...new Set(rows.filter((r) => r.targetSlotId.startsWith("__NEW__:")).map((r) => r.category))];

  return (
    <Modal
      wide
      title="导入任务"
      desc="直接从 Excel / WPS / 飞书粘贴。支持两列「分类 + 任务」，或每行一条纯任务。导入的任务会进入对应分类待办。"
      saveText={`导入 ${rows.length} 条任务`}
      onSave={() => {
        if (!rows.length) {
          ui.toast("没有可导入的任务");
          return false;
        }
        if (newSlots.length && !window.confirm(`有 ${newSlots.length} 个分类在现有方块里找不到，将自动新建方块：\n${newSlots.join("、")}\n\n继续？`)) return false;
        const created = new Map<string, string>();
        let skipped = 0;
        // 倒序插到最前，保持粘贴时的上下顺序；与目标方块现有子项重名的条目会被跳过
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i];
          let id = r.targetSlotId;
          if (id.startsWith("__NEW__:")) {
            const name = id.slice(8);
            if (!created.has(name)) {
              const p = PALETTE[core.slots.length % PALETTE.length];
              // 新分类至少留一个常用动作，避免 tile 没有任何可计时项
              created.set(name, core.addSlot({ name, accent: p.accent, accentBg: p.bg, items: ["其他"] }).id);
            }
            id = created.get(name)!;
          }
          if (core.tasks.some((t) => !t.done && t.text === r.task)) {
            skipped++;
            continue;
          }
          if (!core.addTask({ text: r.task, categoryId: id })) skipped++;
        }
        sfx.done();
        ui.toast(
          skipped
            ? `导入 ${rows.length - skipped} 条任务，${skipped} 条与已有任务重名被跳过`
            : `已导入 ${rows.length} 条任务${created.size ? `，新建 ${created.size} 个分类` : ""}`,
        );
      }}
      footer={
        <button className="mini" onClick={() => rebuild(SAMPLE)}>
          填入示例表格
        </button>
      }
    >
      <textarea className="textarea" value={raw} onChange={(e) => rebuild(e.target.value)} placeholder={"在这里 Ctrl+V 粘贴\n核心研发<Tab>排查 SPI DMA 丢包\n会议同步<Tab>需求评审会"} />
      {rows.length > 0 && newSlots.length > 0 && (
        <div className="imp-notice">
          <span>
            有 <b>{newSlots.length}</b> 个分类在现有方块里找不到，会自动新建：{newSlots.join("、")}
          </span>
          <button
            className="mini"
            onClick={() => setRows(rows.map((r) => (r.targetSlotId.startsWith("__NEW__:") ? { ...r, targetSlotId: core.slots[0]?.id ?? "" } : r)))}
            title={`把这些任务全部归入「${core.slots[0]?.name ?? ""}」`}
          >
            不新建，全部归入「{core.slots[0]?.name ?? "第一个方块"}」
          </button>
        </div>
      )}
      <div className="imp-list">
        {rows.length === 0 && <span className="muted pad">粘贴后这里会显示每条任务将进入哪个方块</span>}
        {rows.map((r, i) => (
          <div key={i} className="imp-row">
            <select
              value={r.targetSlotId}
              onChange={(e) => {
                const next = [...rows];
                next[i] = { ...r, targetSlotId: e.target.value };
                setRows(next);
              }}
            >
              {r.targetSlotId.startsWith("__NEW__:") && <option value={r.targetSlotId}>＋ 新建「{r.category}」</option>}
              {core.slots.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <span className="imp-task">{r.task}</span>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function GapModal({ startMs, endMs }: { startMs: number; endMs: number }) {
  const ui = useUi();
  const [slotId, setSlotId] = useState(core.slots[0]?.id ?? "");
  const [item, setItem] = useState(() => (core.slots[0] ? core.currentItem(core.slots[0]).text : ""));
  const [note, setNote] = useState("");
  // 空白段往往不是整段都在干活（比如 40 分钟空白里只有 25 分钟在做事），允许微调起止
  const [start, setStart] = useState(startMs);
  const [end, setEnd] = useState(endMs);
  const clampStart = (v: number) => setStart(Math.max(startMs, Math.min(v, end - 60000)));
  const clampEnd = (v: number) => setEnd(Math.max(start + 60000, Math.min(v, endMs)));
  const startMinRaw = timeToMinutes(toTimeInput(startMs)) ?? 0;
  const endMinRaw = timeToMinutes(toTimeInput(endMs)) ?? 0;
  const curStartMin = timeToMinutes(toTimeInput(start)) ?? 0;
  const curEndMin = timeToMinutes(toTimeInput(end)) ?? 0;
  return (
    <Modal
      title={`补录 ${fmtClock(startMs)}–${fmtClock(endMs)} 的空白`}
      desc={`这段共 ${fmtDur(endMs - startMs)} 没有记录。补进来多少由下面的起止时间决定：`}
      saveText="补录"
      onSave={() => {
        if (!item.trim()) return false;
        const rec = core.insertSegment({ startMs: start, endMs: end, slotId, itemName: item.trim(), note });
        if (!rec) {
          ui.toast("补录的时间在未来，未保存");
          return false;
        }
        sfx.done();
        ui.toast(`已补录 ${fmtDur(rec.endMs - rec.startMs)} 的「${item.trim()}」`);
      }}
    >
      <div className="field">
        实际时间段（可拖动微调；空白里没做事的部分留空即可）
        <div className="dt-line">
          <TimeField
            value={toTimeInput(start)}
            onChange={(v) => clampStart(fromTimeInput(v, start))}
            minMinute={startMinRaw}
            maxMinute={Math.max(startMinRaw, curEndMin - 1)}
            ariaLabel="补录开始时间"
          />
          <span className="muted" style={{ alignSelf: "center" }}>
            至
          </span>
          <TimeField
            value={toTimeInput(end)}
            onChange={(v) => clampEnd(fromTimeInput(v, end))}
            minMinute={Math.min(endMinRaw, curStartMin + 1)}
            maxMinute={endMinRaw}
            hint={false}
            ariaLabel="补录结束时间"
          />
          <span className="mono muted" style={{ alignSelf: "center", whiteSpace: "nowrap" }}>
            {fmtDur(end - start)}
          </span>
        </div>
      </div>
      <select
        className="input"
        value={slotId}
        onChange={(e) => {
          setSlotId(e.target.value);
          const s = core.getSlot(e.target.value);
          if (s) setItem(core.currentItem(s).text);
        }}
      >
        {core.slots.map((s) => (
          <option key={s.id} value={s.id}>
            {s.name}
          </option>
        ))}
      </select>
      <input className="input" value={item} onChange={(e) => setItem(e.target.value)} placeholder="事项名" />
      <input className="input" value={note} onChange={(e) => setNote(e.target.value)} placeholder="备注（可选），例如：去吃午饭" />
    </Modal>
  );
}

/** 右键「快速新增一条子项」：只填一个名字，放到滚轮最前并选中 */
function ItemModal({ slotId }: { slotId: string }) {
  const ui = useUi();
  const slot = core.getSlot(slotId);
  const [text, setText] = useState("");
  const [toFront, setToFront] = useState(true);
  const add = (): boolean => {
    if (!text.trim()) return false;
    if (!core.addItem(slotId, text, { toFront })) {
      ui.toast(`「${slot?.name}」里已经有一条「${text.trim()}」了，换个名字`);
      return false;
    }
    sfx.done();
    ui.toast(`已添加到「${slot?.name}」`);
    return true;
  };
  return (
    <Modal
      title={`给「${slot?.name ?? ""}」新增一条子项`}
      saveText="添加"
      onSave={add}
    >
      <input
        className="input"
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="输入具体任务名，回车确认"
        onKeyDown={(e) => {
          if (e.key === "Enter" && add()) ui.closeModal();
        }}
      />
      <label className="chk">
        <input type="checkbox" checked={toFront} onChange={(e) => setToFront(e.target.checked)} />
        放到滚轮最前并选中
      </label>
    </Modal>
  );
}

function SlotModal({ slotId, legacyMajor }: { slotId: string | null; legacyMajor: boolean }) {
  const ui = useUi();
  const slot = slotId ? core.getSlot(slotId) : undefined;
  const isNew = !slot;
  const [name, setName] = useState(slot?.name ?? "");
  const [color, setColor] = useState(slot ? { accent: slot.accent, bg: slot.accentBg } : PALETTE[core.slots.length % PALETTE.length]);
  const [size, setSize] = useState<"normal" | "wide" | "tall" | "large">(
    slot?.size ?? (slot?.isMajor && legacyMajor ? "large" : slot?.wide ? "wide" : "normal"),
  );
  const [spread, setSpread] = useState<Slot["spread"]>(slot?.spread ?? "none");
  const [goal, setGoal] = useState(slot?.weeklyGoalMin?.toString() ?? "");
  const [itemsText, setItemsText] = useState(slot ? slot.items.filter((it) => !it.done).map((it) => it.text).join("\n") : "子项 1\n子项 2\n子项 3");

  const save = () => {
    const n = name.trim();
    if (!n) {
      ui.toast("请填写方块名称");
      return false;
    }
    const lines = itemsText.split("\n").map((s) => s.trim()).filter(Boolean);
    if (!lines.length) {
      ui.toast("至少保留一条子项");
      return false;
    }
    // 子项重名会导致计时/挂起状态无法区分，直接拒绝
    const dup = lines.find((t, i) => lines.indexOf(t) !== i);
    if (dup) {
      ui.toast(`子项「${dup}」重复了，请改成不同的名字`);
      return false;
    }
    const weeklyGoalMin = goal.trim() ? Math.max(1, Number(goal) || 0) : null;
    if (isNew) {
      core.addSlot({ name: n, accent: color.accent, accentBg: color.bg, items: lines, size: spread === "none" ? size : "normal", isMajor: spread === "none" && size === "large", wide: spread === "none" && size === "wide", spread, weeklyGoalMin });
      ui.toast(`已新增「${n}」`);
    } else {
      // 同名行复用旧对象（保留完成状态以外的信息）；被删掉的行若正在计时/挂起则拒绝保存
      const old = new Map(slot!.items.filter((it) => !it.done).map((it) => [it.text, it]));
      const removed = slot!.items.filter((it) => !it.done && !lines.includes(it.text));
      const busy = removed.find((it) => (core.active?.slotId === slotId && core.active.itemName === it.text) || core.stack.some((e) => e.slotId === slotId && e.itemName === it.text));
      if (busy) {
        ui.toast(`「${busy.text}」正在计时或挂起中，先停止再删除`);
        return false;
      }
      const next = lines.map((t) => old.get(t) ?? item(t));
      slot!.items = [...next, ...slot!.items.filter((it) => it.done)];
      core.updateSlot(slotId!, { name: n, accent: color.accent, accentBg: color.bg, size: spread === "none" ? size : "normal", isMajor: spread === "none" && size === "large", wide: spread === "none" && size === "wide", weeklyGoalMin, spread });
      // 编辑后滚轮停回正在运行的那条；没有运行项则停在原来的位置
      core.syncSlotToItem(slotId!, core.active?.slotId === slotId ? core.active.itemName : next[Math.min(slot!.index, next.length - 1)].text);
      ui.toast(`已更新「${n}」`);
    }
    return undefined;
  };

  return (
    <Modal
      title={isNew ? "新增方块" : `编辑「${slot!.name}」`}
      desc="子项每行一条。左滑完成、右滑备注/调时间，具体动作可以在设置里改。"
      saveText={isNew ? "创建" : "保存"}
      onSave={save}
      footer={
        slot ? (
          <button
            className="mini danger"
            onClick={() => {
              // 删除不可撤销，二次确认；正在计时或挂起时提示先处理
              const busy = (core.active?.slotId === slot.id ? 1 : 0) + core.stack.filter((e) => e.slotId === slot.id).length;
              const msg = busy
                ? `「${slot.name}」有 ${busy} 项正在计时或挂起，删除会先把这些记录落盘。确定删除吗？`
                : `确定删除「${slot.name}」？历史记录会保留，但方块本身无法恢复。`;
              if (!window.confirm(msg)) return;
              const r = core.deleteSlot(slot.id);
              ui.toast(r.ok ? `已删除「${r.name}」` : r.err);
              if (r.ok) ui.closeModal();
            }}
          >
            删除此方块
          </button>
        ) : undefined
      }
    >
      <label className="field">
        方块名称
        <input className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：核心研发" />
      </label>
      <div className="field">
        配色
        <div className="swatches">
          {PALETTE.map((p) => (
            <i key={p.accent} className={p.accent === color.accent ? "on" : ""} style={{ background: p.accent }} onClick={() => setColor(p)} />
          ))}
        </div>
      </div>
      <div className="field">
        方块尺寸
        <div className="seg">
          {([["normal", "标准"], ["wide", "宽版 2×1"], ["tall", "竖版 1×2"], ["large", "大格 2×2"]] as ["normal" | "wide" | "tall" | "large", string][]).map(
            ([m, label]) => (
              <button
                key={m}
                className={size === m ? "on" : ""}
                onClick={() => setSize(m)}
                disabled={spread !== "none" && m !== "normal"}
                title={spread !== "none" ? "拆分展示的方块由拆分方向决定占格" : m === "wide" ? "占 2 列：左边当前事项，右边计划任务" : m === "tall" ? "占 2 行：适合任务多的方块" : m === "large" ? "占 2×2 大格" : "普通 1×1"}
              >
                {label}
              </button>
            ),
          )}
        </div>
        <span className="muted" style={{ fontSize: 11 }}>
          {spread !== "none" ? "拆分展示时尺寸由拆分方向决定。" : "宽版适合任务名较长、待办较多的方块。"}
        </span>
      </div>
      <div className="field">
        子项拆分展示
        <div className="seg">
          {([["none", "不拆分"], ["h", "横向平铺"], ["v", "竖向平铺"]] as [Slot["spread"], string][]).map(([m, label]) => (
            <button key={m} className={spread === m ? "on" : ""} onClick={() => setSpread(m)} title={m === "none" ? "单个滚轮方块" : m === "h" ? "每个子项拆成独立小方块，横排一组" : "每个子项拆成独立小方块，竖排一组"}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <label className="field">
        每周目标（分钟，留空为不设）
        <input className="input" type="number" min={1} value={goal} onChange={(e) => setGoal(e.target.value)} placeholder="例如 900" />
      </label>
      <label className="field">
        子项
        <textarea className="textarea" value={itemsText} onChange={(e) => setItemsText(e.target.value)} />
      </label>
    </Modal>
  );
}

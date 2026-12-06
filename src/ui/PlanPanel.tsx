import { useEffect, useRef, useState, type FormEvent, type MouseEvent } from "react";
import { markItemDone, tapItemSlot } from "../store/actions";
import { fmtPlanMin, parsePlanInput } from "../core/plan";
import type { SubItem } from "../core/types";
import { useCore, useUi, type CtxItem } from "./hooks";

/** 今日计划卡：方块面板（grid）和今天页（today）共用。
 *  添加输入始终可见；列表可折叠；行内只保留完成、时间 chip、开始、移除。 */
export function PlanPanel({ date, variant, focusToken = 0 }: {
  date: string;
  variant: "grid" | "today";
  /** 外部请求聚焦输入框时递增 */
  focusToken?: number;
}) {
  const c = useCore();
  const ui = useUi();
  const [text, setText] = useState("");
  const [slotId, setSlotId] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [listOpen, setListOpen] = useState(true);
  const [editingTimeId, setEditingTimeId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusToken > 0) inputRef.current?.focus();
  }, [focusToken]);

  const planned = c.plannedItems(date);
  const open = planned.filter(({ item }) => !item.done);
  const done = planned.filter(({ item }) => item.done);

  /** 默认归属方块：上次选的 → 正在计时的 → 杂务 → 第一个 */
  const effectiveSlotId =
    (slotId && c.getSlot(slotId) ? slotId : "") ||
    (c.active && c.getSlot(c.active.slotId) ? c.active.slotId : "") ||
    (c.getSlot("chore") ? "chore" : "") ||
    c.slots[0]?.id ||
    "";

  const add = (e: FormEvent) => {
    e.preventDefault();
    const parsed = parsePlanInput(text);
    if (!parsed.text) return;
    const slot = effectiveSlotId ? c.getSlot(effectiveSlotId) : undefined;
    if (!slot) {
      ui.toast("先在方块面板创建一个方块");
      return;
    }
    const existing = c.visibleItems(slot).find((it) => it.text === parsed.text);
    const item = existing ?? c.addItem(slot.id, parsed.text);
    if (!item) {
      ui.toast("添加失败，请重试");
      return;
    }
    const keepTime = existing?.plannedDate === date ? existing.plannedMin ?? null : null;
    c.planItem(slot.id, item.id, date, parsed.min ?? keepTime);
    setText("");
    ui.toast(parsed.min == null ? `已加入今日计划：${item.text}` : `已加入今日计划：${item.text} · ${fmtPlanMin(parsed.min)}`);
    inputRef.current?.focus();
  };

  const setTime = (targetSlotId: string, item: SubItem, value: string) => {
    setEditingTimeId(null);
    if (!value) {
      c.planItem(targetSlotId, item.id, date, null);
      return;
    }
    const [h, m] = value.split(":").map(Number);
    c.planItem(targetSlotId, item.id, date, Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null);
  };

  const remove = (targetSlotId: string, item: SubItem) => {
    c.planItem(targetSlotId, item.id, null);
    ui.toast(`已从今日计划移除「${item.text}」`);
  };

  const rowCtx = (e: MouseEvent, targetSlotId: string, item: SubItem) => {
    e.preventDefault();
    e.stopPropagation();
    const slot = c.getSlot(targetSlotId);
    if (!slot) return;
    const ctx: (CtxItem | "sep")[] = [];
    if (item.plannedMin != null) {
      ctx.push({ label: "清除计划时间", fn: () => c.planItem(targetSlotId, item.id, date, null) });
    }
    if (!item.done) {
      if (c.visibleItems(slot).length > 1) {
        ctx.push({ label: "✓ 标记完成", fn: () => markItemDone(c, ui, targetSlotId, item.id) });
      }
      ctx.push({ label: "▶ 开始计时", fn: () => tapItemSlot(c, ui, targetSlotId, item.text) });
    }
    if (ctx.length) ctx.push("sep");
    ctx.push({ label: "从今日计划移除", fn: () => remove(targetSlotId, item) });
    ui.openCtx(e.clientX, e.clientY, item.text, ctx);
  };

  const rows = [...open, ...(showDone ? done : [])];

  return (
    <section className={`plan plan-${variant}`} aria-label="今日计划">
      <div className="plan-head">
        <div className="plan-title">
          今日计划
          <span className="muted">
            {planned.length ? `${done.length}/${planned.length} 已完成` : "写一条想做的事"}
          </span>
        </div>
        <div className="plan-tools">
          {done.length > 0 && (
            <button className="mini" onClick={() => setShowDone((v) => !v)}>
              {showDone ? "收起已完成" : `已完成 ${done.length}`}
            </button>
          )}
          {variant === "grid" && (
            <button className="mini" onClick={() => setListOpen((v) => !v)} aria-label="折叠计划列表">
              {listOpen ? "收起" : "展开"}
            </button>
          )}
        </div>
      </div>

      <form className="plan-new" onSubmit={add}>
        <input
          ref={inputRef}
          className="plan-input"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="写报告 14:00，或只写任务名回车"
          maxLength={80}
          aria-label="新计划内容"
        />
        <select
          className="plan-slot-pick"
          value={effectiveSlotId}
          onChange={(e) => setSlotId(e.target.value)}
          aria-label="归属方块"
          title="开始计时时记到哪个方块"
        >
          {c.slots.map((s) => (
            <option key={s.id} value={s.id}>{s.name}</option>
          ))}
        </select>
        <button className="mini accent" type="submit" disabled={!text.trim()}>加入</button>
      </form>

      {listOpen && (planned.length === 0 ? (
        <div className="plan-empty">今天还没有计划。在上面写一条，到点直接开始计时。</div>
      ) : rows.length === 0 ? (
        <div className="plan-empty">今天的计划都完成了。</div>
      ) : (
        <div className="plan-list">
          {rows.map(({ slot, item }) => {
            const live = c.active?.slotId === slot.id && c.active.itemName === item.text;
            const canComplete = c.visibleItems(slot).length > 1;
            return (
              <div
                key={item.id}
                className={`plan-row${item.done ? " done" : ""}${live ? " live" : ""}`}
                onContextMenu={(e) => rowCtx(e, slot.id, item)}
              >
                {!item.done ? (
                  <button
                    className="plan-check"
                    disabled={!canComplete}
                    title={canComplete ? "标记完成" : "方块至少保留一条子项"}
                    aria-label={`完成 ${item.text}`}
                    onClick={() => markItemDone(c, ui, slot.id, item.id)}
                  >✓</button>
                ) : (
                  <span className="plan-check-space" />
                )}

                {editingTimeId === item.id ? (
                  <input
                    type="time"
                    className="plan-time"
                    autoFocus
                    defaultValue={fmtPlanMin(item.plannedMin)}
                    onBlur={(e) => setTime(slot.id, item, e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") (e.target as HTMLInputElement).blur();
                      if (e.key === "Escape") setEditingTimeId(null);
                    }}
                  />
                ) : (
                  <button
                    className="plan-time-chip"
                    disabled={item.done}
                    title="点击修改计划时间"
                    onClick={() => setEditingTimeId(item.id)}
                  >
                    {fmtPlanMin(item.plannedMin) || "—"}
                  </button>
                )}

                <i className="plan-dot" style={{ background: slot.accent }} />
                <button
                  className="plan-name"
                  disabled={item.done}
                  title={item.done ? item.text : `开始计时：${item.text}`}
                  onClick={() => tapItemSlot(c, ui, slot.id, item.text)}
                >{item.text}</button>
                <span className="plan-slot">{slot.name}</span>

                {item.done ? (
                  <span className="plan-done-tag">已完成</span>
                ) : live ? (
                  <span className="plan-live">● 进行中</span>
                ) : (
                  <button className="plan-start" title="开始计时" onClick={() => tapItemSlot(c, ui, slot.id, item.text)}>▶</button>
                )}

                <button
                  className="plan-remove"
                  title="从今日计划移除"
                  aria-label={`从今日计划移除 ${item.text}`}
                  onClick={() => remove(slot.id, item)}
                >×</button>
              </div>
            );
          })}
        </div>
      ))}
    </section>
  );
}

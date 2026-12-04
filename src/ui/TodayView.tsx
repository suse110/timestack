import { useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { core } from "../store";
import { markItemDone, tapItemSlot } from "../store/actions";
import { DAY, dateKey, fmtClock, fmtDur, fmtDurShort, startOfDay } from "../core/format";
import type { Segment } from "../core/types";
import { copyText } from "./copy";
import { useCore, useNow, useUi, type CtxItem } from "./hooks";

interface Gap {
  startMs: number;
  endMs: number;
}

/** 找出时间轴上 ≥2 分钟的未记录空白 */
function findGaps(list: Segment[], spanStart: number, spanEnd: number): Gap[] {
  const gaps: Gap[] = [];
  let cursor = spanStart;
  for (const r of list) {
    if (r.startMs - cursor >= 2 * 60000) gaps.push({ startMs: cursor, endMs: r.startMs });
    if (r.endMs > cursor) cursor = r.endMs;
  }
  if (spanEnd - cursor >= 2 * 60000) gaps.push({ startMs: cursor, endMs: spanEnd });
  return gaps;
}

export function TodayView({ dayStart, onPrevDay, onNextDay, onToday }: { dayStart: number; onPrevDay: () => void; onNextDay: () => void; onToday: () => void }) {
  const c = useCore();
  const ui = useUi();
  const now = useNow();
  const [detailOpen, setDetailOpen] = useState(false);
  const [flashId, setFlashId] = useState<string | null>(null);
  const [showPlanDone, setShowPlanDone] = useState(false);
  const [planText, setPlanText] = useState("");
  const [planSlotId, setPlanSlotId] = useState("");
  const planInputRef = useRef<HTMLInputElement>(null);

  const isToday = dayStart === startOfDay(now);
  const rangeEnd = isToday ? now : dayStart + DAY;
  const planDate = dateKey(dayStart);
  const planned = isToday ? c.plannedItems(planDate) : [];
  const plannedOpen = planned.filter(({ item }) => !item.done);
  const plannedDone = planned.filter(({ item }) => item.done);
  const list = c.allSegmentsInRange(dayStart, rangeEnd);
  const gaps = findGaps(list, list[0]?.startMs ?? dayStart, rangeEnd);
  const gapMs = gaps.reduce((s, g) => s + (g.endMs - g.startMs), 0);
  const recorded = list.reduce((s, r) => s + (r.endMs - r.startMs), 0);
  const spanStart = list[0]?.startMs ?? dayStart;
  const span = Math.max(60000, rangeEnd - spanStart);
  const pct = (a: number, b: number) => ({
    left: `${((a - spanStart) / span) * 100}%`,
    width: `${Math.max(0.5, ((b - a) / span) * 100)}%`,
  });
  const slotColor = (id: string) => c.getSlot(id)?.accent ?? "#666";
  const slotName = (r: Segment) => r.slotName || c.getSlot(r.slotId)?.name || "";

  // 按事项合并；同一 session 被切成多段说明被打断过
  const groups = new Map<string, { seg: Segment; ms: number; count: number; notes: string[]; sessions: Map<string, number>; lastEnd: number }>();
  for (const r of list) {
    const k = r.slotId + "|" + r.itemName;
    const g = groups.get(k) ?? { seg: r, ms: 0, count: 0, notes: [] as string[], sessions: new Map<string, number>(), lastEnd: r.endMs };
    g.ms += r.endMs - r.startMs;
    g.count += 1;
    if (r.note) g.notes.push(r.note);
    if (r.startMs < g.seg.startMs) g.seg = { ...r };
    if (r.endMs > g.lastEnd) g.lastEnd = r.endMs;
    g.sessions.set(r.sessionId, (g.sessions.get(r.sessionId) ?? 0) + 1);
    groups.set(k, g);
  }
  const interruptsOf = (g: { sessions: Map<string, number> }) => [...g.sessions.values()].reduce((s, n) => s + Math.max(0, n - 1), 0);
  const bySlot = new Map<string, number>();
  for (const r of list) bySlot.set(r.slotId, (bySlot.get(r.slotId) ?? 0) + (r.endMs - r.startMs));
  const slotOrder = [...bySlot.entries()].sort((a, b) => b[1] - a[1]);

  const jump = (id: string) => {
    setDetailOpen(true);
    setFlashId(id);
    window.setTimeout(() => setFlashId(null), 1400);
  };

  const copy = (text: string) => {
    void copyText(text).then((ok) => ui.toast(ok ? "已复制到剪贴板" : "复制失败，请手动选择文本"));
  };

  /** 同一事项最近的一段（用于补备注 / 改时间；ACTIVE 表示正在计时） */
  const lastSegOf = (g: { seg: Segment }) => {
    let best: Segment | null = null;
    for (const r of list) {
      if (r.slotId === g.seg.slotId && r.itemName === g.seg.itemName && (!best || r.endMs >= best.endMs)) best = r;
    }
    return best;
  };

  /** 计划时间：分钟数 ↔ <input type="time"> 的 HH:MM */
  const planTimeValue = (min?: number | null) => {
    if (typeof min !== "number" || !Number.isFinite(min) || min < 0 || min > 1439) return "";
    return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
  };
  const setPlanTime = (slotId: string, itemId: string, value: string) => {
    if (!value) {
      c.planItem(slotId, itemId, planDate, null);
      return;
    }
    const [h, m] = value.split(":").map(Number);
    c.planItem(slotId, itemId, planDate, Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null);
  };

  /** 新计划的默认归属方块：上次选的 → 正在计时的 → 杂务 → 第一个 */
  const effectivePlanSlotId =
    (planSlotId && c.getSlot(planSlotId) ? planSlotId : "") ||
    (c.active && c.getSlot(c.active.slotId) ? c.active.slotId : "") ||
    (c.getSlot("chore") ? "chore" : "") ||
    c.slots[0]?.id ||
    "";

  /** 直接输入一条计划：同方块下同名未完成子项直接复用，否则新建后立即排进今天 */
  const addPlan = (e: FormEvent) => {
    e.preventDefault();
    const text = planText.trim();
    if (!text) return;
    const slot = effectivePlanSlotId ? c.getSlot(effectivePlanSlotId) : undefined;
    if (!slot) {
      ui.toast("先在方块面板创建一个方块");
      return;
    }
    const existing = c.visibleItems(slot).find((it) => it.text === text);
    const item = existing ?? c.addItem(slot.id, text);
    if (!item) {
      ui.toast("添加失败，请重试");
      return;
    }
    const keepTime = existing?.plannedDate === planDate ? existing.plannedMin ?? null : null;
    c.planItem(slot.id, item.id, planDate, keepTime);
    setPlanText("");
    ui.toast(`已加入今日计划：${item.text}`);
    planInputRef.current?.focus();
  };

  /** 今天页空白处右键：补录空白 / 清空这一天；具体行和片段有自己的菜单 */
  const todayCtx = (e: MouseEvent) => {
    e.preventDefault();
    const el = e.target as HTMLElement;
    if (el.closest(".sum-row, .seg-row, .ribbon, .gap-tip, .sum-slot, .pane-head, .plan, button, input, select, textarea, a")) return;
    const items: (CtxItem | "sep")[] = [];
    const lastGap = gaps[gaps.length - 1];
    if (lastGap) {
      items.push({ label: "＋ 补录最近一段空白", fn: () => ui.openGap(lastGap.startMs, lastGap.endMs) });
    }
    if (list.length) {
      if (items.length) items.push("sep");
      items.push({
        label: `🗑 清空${isToday ? "今天" : fmtDate(dayStart)}的记录…`,
        danger: true,
        fn: () => {
          if (!window.confirm(`清空${isToday ? "今天的" : fmtDate(dayStart) + "的"}全部 ${list.length} 段记录？\n8 秒内可撤销。`)) return;
          core.clearRange(dayStart, rangeEnd);
          ui.toast("已清空这一天的记录，8 秒内可撤销");
        },
      });
    }
    if (!items.length) return;
    ui.openCtx(e.clientX, e.clientY, isToday ? "今天" : fmtDate(dayStart), items);
  };

  return (
    <div className="today" onContextMenu={todayCtx}>
      <div className="pane-head">
        <div className="pane-title">
          {isToday ? "今天做了什么" : `${fmtDate(dayStart)} 做了什么`}
          <span className="muted">
            {list.length ? `${fmtClock(spanStart)}–${fmtClock(rangeEnd)} · 已记 ${fmtDur(recorded)}` : ""}
            {gapMs >= 2 * 60000 ? ` · 空白 ${fmtDur(gapMs)}` : ""}
          </span>
        </div>
        <div className="pane-tools">
          <button className="mini" onClick={onPrevDay}>
            ‹ 前一天
          </button>
          <button className="mini" disabled={isToday} onClick={onNextDay}>
            后一天 ›
          </button>
          {!isToday && (
            <button className="mini accent" onClick={onToday}>
              回到今天
            </button>
          )}
          <button className="mini" onClick={() => setDetailOpen((v) => !v)}>
            {detailOpen ? "收起明细" : "逐段明细"}
          </button>
          {list.length > 0 && (
            <button
              className="mini danger"
              onClick={() => {
                // 清一整天是重操作：确认 + 8 秒内可撤销
                if (!window.confirm(`清空${isToday ? "今天的" : fmtDate(dayStart) + "的"}全部 ${list.length} 段记录？\n8 秒内可撤销。`)) return;
                core.clearRange(dayStart, rangeEnd);
                ui.toast("已清空这一天的记录，8 秒内可撤销");
              }}
            >
              清空这一天
            </button>
          )}
        </div>
      </div>

      <div className="ribbon-wrap">
        <div className="ribbon">
          {gaps.map((g) => (
            <button
              key={g.startMs}
              className="gap"
              style={pct(g.startMs, g.endMs)}
              title={`未记录 ${fmtDur(g.endMs - g.startMs)}，点击补录`}
              onClick={() => ui.openGap(g.startMs, g.endMs)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                ui.openCtx(e.clientX, e.clientY, "未记录空白", [
                  { label: "＋ 补录这一段", fn: () => ui.openGap(g.startMs, g.endMs) },
                ]);
              }}
            />
          ))}
          {list.map((r) => (
            <button
              key={r.id}
              className={`blk ${r.id === "ACTIVE" ? "live" : ""}`}
              style={{ ...pct(r.startMs, r.endMs), background: slotColor(r.slotId) }}
              title={`${r.itemName} ${fmtClock(r.startMs)}–${fmtClock(r.endMs)}`}
              onClick={() => jump(r.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                ui.openCtx(e.clientX, e.clientY, r.itemName, [
                  { label: "☰ 查看这一段", fn: () => jump(r.id) },
                  { label: "📝 补备注…", fn: () => ui.openNote(r.id) },
                ]);
              }}
            />
          ))}
          {!list.length && <span className="ribbon-empty">这一天还没有记录</span>}
        </div>
        <div className="ticks">
          {[0, 0.25, 0.5, 0.75, 1].map((f) => (
            <span key={f} style={{ left: `${f * 100}%` }}>
              {fmtClock(spanStart + span * f)}
            </span>
          ))}
        </div>
      </div>

      <div className="today-scroll">
        {isToday && (
          <section className="plan" aria-label="今日计划">
            <div className="plan-head">
              <div className="plan-title">
                今日计划
                <span className="muted">
                  {planned.length ? `${plannedDone.length}/${planned.length} 已完成` : "写一条想做的事"}
                </span>
              </div>
              <div className="plan-tools">
                {plannedDone.length > 0 && (
                  <button className="mini" onClick={() => setShowPlanDone((v) => !v)}>
                    {showPlanDone ? "收起已完成" : `已完成 ${plannedDone.length}`}
                  </button>
                )}
              </div>
            </div>

            <form className="plan-new" onSubmit={addPlan}>
              <input
                ref={planInputRef}
                className="plan-input"
                value={planText}
                onChange={(e) => setPlanText(e.target.value)}
                placeholder="写一条今天想做的事，回车添加"
                maxLength={80}
                aria-label="新计划内容"
              />
              <select
                className="plan-slot-pick"
                value={effectivePlanSlotId}
                onChange={(e) => setPlanSlotId(e.target.value)}
                aria-label="归属方块"
                title="开始计时时记到哪个方块"
              >
                {c.slots.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <button className="mini accent" type="submit" disabled={!planText.trim()}>
                加入计划
              </button>
            </form>

            {planned.length === 0 ? (
              <div className="plan-empty">今天还没有计划。在上面写一条，到点直接开始计时。</div>
            ) : plannedOpen.length === 0 && !showPlanDone ? (
              <div className="plan-empty">今天的计划都完成了。</div>
            ) : (
              <div className="plan-list">
                {[...plannedOpen, ...(showPlanDone ? plannedDone : [])].map(({ slot, item }) => {
                  const live = c.active?.slotId === slot.id && c.active.itemName === item.text;
                  const canComplete = c.visibleItems(slot).length > 1;
                  return (
                    <div
                      key={item.id}
                      className={`plan-row${item.done ? " done" : ""}${live ? " live" : ""}`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const ctx: (CtxItem | "sep")[] = [];
                        if (item.plannedMin != null) {
                          ctx.push({ label: "清除计划时间", fn: () => c.planItem(slot.id, item.id, planDate, null) });
                        }
                        if (!item.done) {
                          if (canComplete) {
                            ctx.push({ label: "✓ 标记完成", fn: () => markItemDone(c, ui, slot.id, item.id) });
                          }
                          ctx.push({ label: "▶ 开始计时", fn: () => tapItemSlot(c, ui, slot.id, item.text) });
                        }
                        if (ctx.length) ctx.push("sep");
                        ctx.push({ label: "从今日计划移除", fn: () => c.planItem(slot.id, item.id, null) });
                        ui.openCtx(e.clientX, e.clientY, item.text, ctx);
                      }}
                    >
                      <input
                        type="time"
                        className="plan-time"
                        value={planTimeValue(item.plannedMin)}
                        disabled={item.done}
                        onChange={(e) => setPlanTime(slot.id, item.id, e.target.value)}
                        title="计划开始时间，可留空"
                      />
                      <i className="plan-dot" style={{ background: slot.accent }} />
                      <span className="plan-name" title={item.text}>
                        {item.text}
                      </span>
                      <span className="plan-slot">{slot.name}</span>
                      {!item.done && (
                        <button
                          className="plan-check"
                          disabled={!canComplete}
                          title={canComplete ? "标记完成" : "方块至少保留一条子项"}
                          aria-label={`完成 ${item.text}`}
                          onClick={() => markItemDone(c, ui, slot.id, item.id)}
                        >
                          ✓
                        </button>
                      )}
                      {item.done ? (
                        <span className="plan-done-tag">已完成</span>
                      ) : live ? (
                        <span className="plan-live">● 进行中</span>
                      ) : (
                        <button className="mini accent" onClick={() => tapItemSlot(c, ui, slot.id, item.text)}>
                          开始
                        </button>
                      )}
                      <button
                        className="plan-remove"
                        title="从今日计划移除"
                        aria-label={`从今日计划移除 ${item.text}`}
                        onClick={() => c.planItem(slot.id, item.id, null)}
                      >
                        ×
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {gapMs >= 5 * 60000 && (
          <div className="gap-tip">
            <span>有 {fmtDur(gapMs)} 未记录（斜纹处）</span>
            <button className="mini accent" onClick={() => ui.openGap(gaps[gaps.length - 1].startMs, gaps[gaps.length - 1].endMs)}>
              补录最近一段空白
            </button>
          </div>
        )}

        {slotOrder.map(([slotId, ms]) => {
          const slot = c.getSlot(slotId);
          const name = slot?.name ?? list.find((r) => r.slotId === slotId)?.slotName ?? slotId;
          return (
            <div key={slotId} className="sum-slot">
              <div className="sum-head">
                <span>{name}</span>
                <b className="mono">{fmtDur(ms)}</b>
              </div>
              {[...groups.values()]
                .filter((g) => g.seg.slotId === slotId)
                .sort((a, b) => b.ms - a.ms)
                .map((g) => {
                  const live = g.seg.id === "ACTIVE" || c.active?.slotId === slotId && c.active.itemName === g.seg.itemName;
                  const it = interruptsOf(g);
                  const last = lastSegOf(g);
                  return (
                    <div
                      key={g.seg.slotId + g.seg.itemName}
                      className={`sum-row ${live ? "live" : ""}`}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const items: (CtxItem | "sep")[] = [];
                        if (last) items.push({ label: "📝 补备注…", fn: () => ui.openNote(last.id) });
                        if (last && last.id !== "ACTIVE") items.push({ label: "✎ 改最近一段…", fn: () => ui.openSegEdit(last.id) });
                        items.push({
                          label: "📋 复制「事项 时长」",
                          fn: () => copy(`${name} / ${g.seg.itemName}\t${fmtDur(g.ms)}`),
                        });
                        items.push("sep", { label: "☰ 查看逐段明细", fn: () => jump(g.seg.id) });
                        ui.openCtx(e.clientX, e.clientY, g.seg.itemName, items);
                      }}
                    >
                      <i className="sum-dot" style={{ background: slotColor(slotId) }} />
                      <div className="sum-body">
                        <div className="sum-name">{g.seg.itemName}</div>
                        <div className="sum-meta">
                          {live && <span className="live-tag">● 进行中</span>}
                          {fmtClock(g.seg.startMs)}–{live ? "现在" : fmtClock(g.lastEnd)}
                          {g.count > 1 && <span>共 {g.count} 段</span>}
                          {it > 0 && <b className="tag">被打断 {it} 次</b>}
                        </div>
                        {g.notes.length > 0 && <div className="sum-note">{g.notes.join("；")}</div>}
                      </div>
                      <span className="sum-dur">{fmtDur(g.ms)}</span>
                    </div>
                  );
                })}
            </div>
          );
        })}
        {!list.length && <div className="muted pad">回到方块面板点一个方块开始计时。</div>}

        {detailOpen && (
          <div className="detail">
            <div className="box-title">
              <span>逐段明细</span>
              <span className="muted">拖动卡片底边可改结束时间</span>
            </div>
            {list.map((r) => (
              <SegmentRow key={r.id} seg={r} color={slotColor(r.slotId)} slotLabel={slotName(r)} flash={flashId === r.id} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function fmtDate(ms: number) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

function SegmentRow({ seg, color, slotLabel, flash }: { seg: Segment; color: string; slotLabel: string; flash: boolean }) {
  const ui = useUi();
  const now = useNow();
  const live = seg.id === "ACTIVE";
  const dur = live ? now - (core.active?.startMs ?? now) : seg.endMs - seg.startMs;
  const [drag, setDrag] = useState<number | null>(null);

  let body: ReactNode;
  if (live) body = <span className="mono">{fmtDurShort(dur)}</span>;
  else if (drag !== null) body = <span className="mono">{fmtDurShort(drag)}</span>;
  else body = <span className="mono">{fmtDur(dur)}</span>;

  const remove = () => {
    // 删除的是一条真实的时间记录，不可撤销，确认一下
    if (!window.confirm(`删除这段记录？\n${fmtClock(seg.startMs)}–${fmtClock(seg.endMs)} ${seg.itemName}（${fmtDur(seg.endMs - seg.startMs)}）`)) return;
    core.deleteSegment(seg.id);
    ui.toast("已删除这段记录");
  };

  const copySeg = () => {
    const text = `${fmtDate(seg.startMs)} ${fmtClock(seg.startMs)}–${live ? "进行中" : fmtClock(seg.endMs)} ${slotLabel} / ${seg.itemName}\t${fmtDur(dur)}`;
    void copyText(text).then((ok) => ui.toast(ok ? "已复制到剪贴板" : "复制失败，请手动选择文本"));
  };

  return (
    <div
      className={`seg-row ${flash ? "flash" : ""}`}
      style={{ ["--c" as string]: color }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const items: (CtxItem | "sep")[] = live
          ? [
              { label: "📝 补备注…", fn: () => ui.openNote("ACTIVE") },
              { label: "📋 复制当前耗时", fn: copySeg },
            ]
          : [
              { label: "✎ 改这条记录…", fn: () => ui.openSegEdit(seg.id) },
              { label: "📝 补备注…", fn: () => ui.openNote(seg.id) },
              { label: "📋 复制时间段", fn: copySeg },
              "sep",
              { label: "🗑 删除这段…", danger: true, fn: remove },
            ];
        ui.openCtx(e.clientX, e.clientY, seg.itemName, items);
      }}
    >
      <i className="seg-color" />
      <div className="seg-time">
        <span className="mono muted">
          {fmtClock(seg.startMs)}–{live ? "进行中" : fmtClock(seg.endMs)}
        </span>
        {body}
      </div>
      <div className="seg-main">
        <div className="seg-name">
          {live && "● "}
          {seg.itemName}
          <span className="muted"> {slotLabel}</span>
        </div>
        <div className={`seg-note ${seg.note ? "" : "empty"}`}>{seg.note || "点「备注」补一句…"}</div>
      </div>
      <div className="seg-actions">
        <button className="mini" onClick={() => ui.openSegEdit(seg.id)} title="改归属方块、事项名、起止时间">
          改
        </button>
        <button className="mini" onClick={() => ui.openNote(seg.id)}>
          备注
        </button>
        {!live && (
          <button className="mini danger" onClick={remove}>
            删
          </button>
        )}
      </div>
      {!live && (
        <div
          className="seg-handle"
          title="上下拖动调整结束时间（8px = 1 分钟）"
          onPointerDown={(e) => {
            e.currentTarget.setPointerCapture(e.pointerId);
            const y0 = e.clientY;
            const orig = seg.endMs - seg.startMs;
            setDrag(orig);
            const move = (ev: PointerEvent) => {
              const next = Math.max(60000, orig + Math.round((ev.clientY - y0) / 8) * 60000);
              setDrag(next);
              core.setEnd(seg.id, seg.startMs + next);
            };
            const up = () => {
              setDrag(null);
              e.currentTarget.removeEventListener("pointermove", move);
              e.currentTarget.removeEventListener("pointerup", up);
            };
            e.currentTarget.addEventListener("pointermove", move);
            e.currentTarget.addEventListener("pointerup", up);
          }}
        />
      )}
    </div>
  );
}

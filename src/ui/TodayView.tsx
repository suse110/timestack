import { useState, type ReactNode } from "react";
import { core } from "../store";
import { DAY, fmtClock, fmtDur, fmtDurShort, startOfDay } from "../core/format";
import type { Segment } from "../core/types";
import { useCore, useNow, useUi } from "./hooks";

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

  const isToday = dayStart === startOfDay(now);
  const rangeEnd = isToday ? now : dayStart + DAY;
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

  return (
    <div className="today">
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
            />
          ))}
          {list.map((r) => (
            <button
              key={r.id}
              className={`blk ${r.id === "ACTIVE" ? "live" : ""}`}
              style={{ ...pct(r.startMs, r.endMs), background: slotColor(r.slotId) }}
              title={`${r.itemName} ${fmtClock(r.startMs)}–${fmtClock(r.endMs)}`}
              onClick={() => jump(r.id)}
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
                  return (
                    <div key={g.seg.slotId + g.seg.itemName} className={`sum-row ${live ? "live" : ""}`}>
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

  return (
    <div className={`seg-row ${flash ? "flash" : ""}`} style={{ ["--c" as string]: color }}>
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
          <button
            className="mini danger"
            onClick={() => {
              // 删除的是一条真实的时间记录，不可撤销，确认一下
              if (!window.confirm(`删除这段记录？\n${fmtClock(seg.startMs)}–${fmtClock(seg.endMs)} ${seg.itemName}（${fmtDur(seg.endMs - seg.startMs)}）`)) return;
              core.deleteSegment(seg.id);
              ui.toast("已删除这段记录");
            }}
          >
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

import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import { core } from "../store";
import { longPressSlot, markDone, tapSlot } from "../store/actions";
import { fmtClock, fmtDur, fmtDurShort } from "../core/format";
import { sfx } from "../core/sound";
import type { Slot } from "../core/types";
import { useCore, useNow, useUi, type CtxItem } from "./hooks";

const PREVIEW_BOUNCE_MS = 4500;
const SWIPE_X = 42;
const SWIPE_Y = 20;

interface GestureState {
  dx: number;
  dy: number;
  pressing: boolean;
  /** 左右拖动时露出的提示方向 */
  swipe: null | "left" | "right";
  /** 最近一次滚轮方向，用于入场动画 */
  animDir: 0 | 1 | -1;
}

const IDLE_G = { dx: 0, dy: 0, pressing: false, swipe: null, animDir: 0 } as GestureState;

/**
 * 单个方块的全部手势：
 *  - 上下拖 / 滚轮：浏览子项（运行中只预览，不切走）
 *  - 左右拖：右滑备注 / 调时间，左滑标记完成
 *  - 单击：开始 / 打断 / 停止 / 确认切换
 *  - 长按：收工清栈 / 出栈 / 编辑
 *  - 右键：菜单
 */
function useGestures(slotId: string) {
  const ui = useUi();
  const ref = useRef<HTMLDivElement>(null);
  const [g, setG] = useState<GestureState>(IDLE_G);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let pid = -1;
    let x0 = 0;
    let y0 = 0;
    let axis: "x" | "y" | null = null;
    let dx = 0;
    let dy = 0;
    let lpTimer = 0;
    let lastWheel = 0;

    const down = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if ((e.target as HTMLElement).closest("button")) return; // 底栏按钮自己处理点击
      pid = e.pointerId;
      x0 = e.clientX;
      y0 = e.clientY;
      axis = null;
      dx = dy = 0;
      el.setPointerCapture(pid);
      setG({ ...IDLE_G, pressing: true });
      lpTimer = window.setTimeout(() => {
        if (pid === e.pointerId && !axis) {
          pid = -1;
          setG(IDLE_G);
          longPressSlot(core, ui, slotId);
        }
      }, 550);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      dx = e.clientX - x0;
      dy = e.clientY - y0;
      if (!axis && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) {
        axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
        setG((s) => ({ ...s, pressing: false }));
      }
      if (axis === "y") setG((s) => ({ ...s, dy: Math.max(-30, Math.min(30, dy * 0.6)) }));
      else if (axis === "x")
        setG((s) => ({ ...s, dx: Math.max(-64, Math.min(64, dx * 0.55)), swipe: dx > 14 ? "right" : dx < -14 ? "left" : null }));
    };
    const browse = (delta: 1 | -1) => {
      sfx.wheel();
      if (core.scroll(slotId, delta)) setG({ ...IDLE_G, animDir: delta });
      else setG(IDLE_G);
    };
    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (e.pointerId !== pid) return;
      pid = -1;
      clearTimeout(lpTimer);
      const a = axis;
      setG((s) => ({ ...IDLE_G, animDir: s.animDir }));
      if (cancelled) return;
      if (a === "y") {
        if (Math.abs(dy) >= SWIPE_Y) browse(dy < 0 ? 1 : -1);
      } else if (a === "x") {
        if (dx >= SWIPE_X) {
          sfx.ui();
          if (core.active?.slotId === slotId) ui.openBackfill();
          else {
            const last = [...core.segments].reverse().find((r) => r.slotId === slotId);
            if (last) ui.openNote(last.id);
            else ui.toast("这个方块还没有记录");
          }
        } else if (dx <= -SWIPE_X) {
          if (core.isPreviewingOther(slotId)) core.bounceBack(slotId);
          else markDone(core, ui, slotId);
        }
      } else tapSlot(core, ui, slotId);
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const t = performance.now();
      if (t - lastWheel < 110) return;
      lastWheel = t;
      browse(e.deltaY > 0 ? 1 : -1);
    };
    const ctx = (e: MouseEvent) => {
      e.preventDefault();
      const slot = core.getSlot(slotId);
      if (!slot) return;
      const cur = core.currentItem(slot);
      const running = core.active?.slotId === slotId;
      const items: (CtxItem | "sep")[] = [];
      if (running) {
        items.push(
          { label: `⏹ 停止「${core.active!.itemName}」`, fn: () => tapSlot(core, ui, slotId) },
          { label: "⏪ 调整开始时间（早开始了…）", fn: () => ui.openBackfill() },
          { label: "📝 给当前计时补备注…", fn: () => ui.openNote("ACTIVE") },
          { label: "⏹ 收工并清空挂起栈", fn: () => longPressSlot(core, ui, slotId) },
          {
            label: "🗑 丢弃本次误触记录",
            danger: true,
            fn: () => {
              const n = core.discardActive();
              if (n) {
                sfx.stop();
                ui.toast(`已丢弃「${n}」`);
              }
            },
          },
        );
      } else {
        items.push(
          { label: `▶ 开始「${cur.text}」`, fn: () => tapSlot(core, ui, slotId) },
          { label: "⏪ 开始并提前补记时间…", fn: () => ui.startWithBackfill(slotId) },
        );
        if (core.findInStack(slotId) !== -1) items.push({ label: "× 从挂起栈移出", fn: () => void core.longPress(slotId) });
        const last = [...core.segments].reverse().find((r) => r.slotId === slotId);
        if (last) items.push({ label: "📝 给最近一段补备注…", fn: () => ui.openNote(last.id) });
      }
      items.push(
        "sep",
        { label: `✓ 标记「${cur.text}」完成`, fn: () => markDone(core, ui, slotId) },
        { label: "➕ 快速新增一条子项…", fn: () => ui.openItemAdd(slotId) },
        { label: "✎ 编辑方块（改名 / 配色 / 子项）", fn: () => ui.openSlotEditor(slotId) },
        "sep",
        { label: "⬅ 前移一位", fn: () => core.moveSlot(slotId, -1) },
        { label: "➡ 后移一位", fn: () => core.moveSlot(slotId, 1) },
        {
          label: `🗑 删除方块「${slot.name}」`,
          danger: true,
          fn: () => {
            if (!window.confirm(`确定删除「${slot.name}」？历史记录会保留，但方块本身无法恢复。`)) return;
            const r = core.deleteSlot(slotId);
            ui.toast(r.ok ? `已删除「${r.name}」` : r.err);
          },
        },
      );
      ui.openCtx(e.clientX, e.clientY, `${slot.name} · ${cur.text}`, items);
    };

    el.addEventListener("pointerdown", down);
    el.addEventListener("pointermove", move);
    const up = (e: PointerEvent) => finish(e, false);
    const cancel = (e: PointerEvent) => finish(e, true);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", cancel);
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("contextmenu", ctx);
    return () => {
      clearTimeout(lpTimer);
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", cancel);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("contextmenu", ctx);
    };
  }, [slotId, ui]);

  return { ref, ...g };
}

interface TileProps {
  slot: Slot;
  asym: boolean;
}

export const Tile = memo(function Tile({
  slotId,
  asym,
  hoverKey,
  dropHint,
}: {
  slotId: string;
  asym: boolean;
  hoverKey?: string;
  dropHint?: (key: string, cls: string) => string;
}) {
  const slot = useCore().getSlot(slotId);
  if (!slot) return null;
  return <TileBody slot={slot} asym={asym} hoverKey={hoverKey} dropHint={dropHint} />;
});
function TileBody({ slot, asym, hoverKey, dropHint }: TileProps & { hoverKey?: string; dropHint?: (key: string, cls: string) => string }) {
  const slotId = slot.id;
  const ui = useUi();
  const now = useNow();
  const g = useGestures(slotId);

  const active = core.active;
  const running = active?.slotId === slotId;
  const stackIdx = core.findInStack(slotId);
  const suspended = stackIdx !== -1;
  const items = core.visibleItems(slot);
  const idx = Math.max(0, Math.min(slot.index, items.length - 1));
  const cur = items[idx];
  const prev = items.length > 1 ? items[(idx - 1 + items.length) % items.length] : null;
  const next = items.length > 1 ? items[(idx + 1) % items.length] : null;
  const elapsed = running ? now - active!.startMs : 0;
  const previewing = running && cur.text !== active!.itemName;
  const previewStackIdx = previewing ? core.stack.findIndex((e) => e.slotId === slotId && e.itemName === cur.text) : -1;
  const weekMin = Math.round(core.weekProgressMs(slotId) / 60000);
  const goalPct = slot.weeklyGoalMin ? Math.min(100, (weekMin / slot.weeklyGoalMin) * 100) : 0;
  const slotTotal = core.statsInRange(startOfToday(now), now + 1).bySlot.get(slotId) ?? 0;

  // 预览态超时自动弹回正在运行的子项
  useEffect(() => {
    if (!previewing) return;
    const t = window.setTimeout(() => core.bounceBack(slotId), PREVIEW_BOUNCE_MS);
    return () => clearTimeout(t);
  }, [previewing, idx, slotId]);

  let foot: ReactNode;
  if (previewing && previewStackIdx >= 0)
    foot = (
      <button className="act" onClick={() => core.resumeStackAt(previewStackIdx)}>
        ▶ 恢复挂起的「{cur.text}」
      </button>
    );
  else if (previewing)
    // 无论计时多久，都给出明确的两个选择；直接点方块本体才走「不足 1 分钟原地改名」
    foot = (
      <>
        <button className="act" onClick={() => tapSlot(core, ui, slotId, "interrupt")}>
          打断(挂起旧项)
        </button>
        <button className="act sub" onClick={() => tapSlot(core, ui, slotId, "switch")}>
          切走(结束旧项)
        </button>
      </>
    );
  else if (running && core.stack.length > 0) foot = <span>再按返回「{core.stack[core.stack.length - 1].itemName}」</span>;
  else if (running && active!.accumulatedMs > 0) foot = <span>{fmtClock(active!.startMs)} 弹栈续计 · 右滑备注</span>;
  else if (running) foot = <span>{fmtClock(active!.startMs)} 开始 · 右滑备注</span>;
  else if (suspended) foot = <span>点按恢复 · 长按出栈</span>;
  else foot = <span>左滑完成 · ↕ 切项 · 右键管理</span>;

  const cls = ["tile", running && "running", previewing && "previewing", suspended && "suspended", g.pressing && "pressing"].filter(Boolean).join(" ");

  return (
    <div
      className={`tile-wrap${dropHint && hoverKey ? dropHint(hoverKey, "drop-hint") : ""}`}
      data-drop-slot={slotId}
      style={asym && slot.isMajor ? { gridColumn: "span 1", gridRow: "span 2", height: "calc(2 * var(--tile-h) + 9px)" } : undefined}
    >
      <div className={`swipe-bg ${g.swipe === "right" ? "right" : g.swipe === "left" ? "left" : ""}`}>
        {g.swipe === "right" ? (
          <>
            <span>📝 备注 / 调时间</span>
            <span />
          </>
        ) : (
          <>
            <span />
            <span>✓ 标记完成</span>
          </>
        )}
      </div>
      <div
        ref={g.ref}
        className={cls}
        style={{
          ["--accent" as string]: slot.accent,
          ["--accent-bg" as string]: slot.accentBg,
          transform: g.dx ? `translateX(${g.dx}px)` : undefined,
        }}
        onDoubleClick={(e) => {
          e.stopPropagation();
          ui.openSlotEditor(slotId);
        }}
      >
        <div className="tile-head">
          <i className="grip" title="按住这里拖动可调整方块位置" />
          <span className="tile-cat">
            {slot.name}
            {slot.weeklyGoalMin && (
              <span className="goal" title="本周累计 / 每周目标">
                {" "}
                {weekMin}/{slot.weeklyGoalMin}m
              </span>
            )}
          </span>
          <span className="tile-badge">
            {running ? (
              <>
                <i className="dot" />
                {previewing ? active!.itemName + " " : ""}
                {fmtDurShort(active!.accumulatedMs + elapsed)}
              </>
            ) : suspended ? (
              <>⏸ 挂起 {fmtDurShort(core.stack[stackIdx].accumulatedMs)}</>
            ) : (
              <>
                {idx + 1}/{items.length}
              </>
            )}
          </span>
        </div>
        <div className="wheel">
          <div key={idx} className={`wheel-track wheel-anim ${g.animDir < 0 ? "down" : ""}`} style={{ transform: g.dy ? `translateY(${g.dy}px)` : undefined }}>
            <div className="neighbor top">{prev?.text ?? ""}</div>
            <div className="current">{cur.text}</div>
            <div className="neighbor bottom">{next?.text ?? ""}</div>
          </div>
          <div className="dots">
            {items.map((it, i) => (
              <i key={it.id} className={i === idx ? "on" : ""} />
            ))}
          </div>
        </div>
        <div className={`tile-foot ${previewing ? "preview" : ""}`}>
          {foot}
          {!previewing && slotTotal > 0 && <span className="foot-right">{fmtDur(slotTotal)}</span>}
        </div>
        {slot.weeklyGoalMin && (
          <div className="goal-bar">
            <i style={{ width: `${goalPct}%` }} />
          </div>
        )}
        <div className="lp-bar" style={{ width: g.pressing && !g.dx && !g.dy ? "100%" : "0%", transition: g.pressing ? "width 0.55s linear" : "none" }} />
      </div>
    </div>
  );
}

function startOfToday(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 拆分组：把一个方块的子项拆成独立的小方块，横排（h）或竖排（v）摆在网格里。
 * 所有小方块仍属于同一个方块（slot）：点某个小方块 = 对该子项开始 / 打断切换 / 停止恢复；
 * 运行中的小方块高亮；左滑小方块标记完成；右键出该子项的菜单。
 */
export function SpreadGroup({
  slot,
  dir,
  hoverKey,
  dropHint,
}: {
  slot: Slot;
  dir: "h" | "v";
  hoverKey?: string;
  dropHint?: (key: string, cls: string) => string;
}) {
  const ui = useUi();
  const now = useNow();
  const items = core.visibleItems(slot);
  const running = core.active?.slotId === slot.id;
  const activeName = running ? core.active!.itemName : null;
  const elapsed = running ? now - core.active!.startMs : 0;
  const slotTotal = core.statsInRange(startOfToday(now), now + 1).bySlot.get(slot.id) ?? 0;
  const weekMin = Math.round(core.weekProgressMs(slot.id) / 60000);
  const goalPct = slot.weeklyGoalMin ? Math.min(100, (weekMin / slot.weeklyGoalMin) * 100) : 0;

  const tapItem = (idx: number) => {
    const it = items[idx];
    if (!it) return;
    core.setSlotIndex(slot.id, idx);
    const runningThis = core.active?.slotId === slot.id && core.active.itemName === it.text;
    if (core.active?.slotId === slot.id && !runningThis) tapSlot(core, ui, slot.id, "interrupt");
    else tapSlot(core, ui, slot.id);
  };

  const doneItem = (idx: number) => {
    core.setSlotIndex(slot.id, idx);
    const it = core.visibleItems(slot)[idx];
    if (!it) return;
    if (core.active?.slotId === slot.id && core.active.itemName === it.text) {
      ui.toast("正在计时的任务先停止再标记完成");
      return;
    }
    markDone(core, ui, slot.id);
  };

  const itemCtx = (e: React.MouseEvent, idx: number) => {
    e.preventDefault();
    const it = items[idx];
    if (!it) return;
    const runningThis = running && activeName === it.text;
    const last = [...core.segments].reverse().find((r) => r.slotId === slot.id && r.itemName === it.text);
    ui.openCtx(e.clientX, e.clientY, `${slot.name} · ${it.text}`, [
      runningThis
        ? { label: `⏹ 停止「${it.text}」`, fn: () => tapItem(idx) }
        : { label: `▶ 开始「${it.text}」`, fn: () => tapItem(idx) },
      { label: `✓ 标记「${it.text}」完成`, fn: () => doneItem(idx) },
      ...(last ? [{ label: "📝 给最近一段补备注…", fn: () => ui.openNote(last.id) } as CtxItem] : []),
      "sep" as const,
      { label: "✎ 编辑整个方块", fn: () => ui.openSlotEditor(slot.id) },
    ]);
  };

  return (
    <div
      className={`spread-group ${dir === "h" ? "sh" : "sv"}${dropHint && hoverKey ? dropHint(hoverKey, "drop-hint") : ""}`}
      data-drop-group={slot.id}
      style={{ ["--accent" as string]: slot.accent, ["--accent-bg" as string]: slot.accentBg }}
    >
      <div className="spread-head" onDoubleClick={() => ui.openSlotEditor(slot.id)} onContextMenu={(e) => {
        e.preventDefault();
        ui.openCtx(e.clientX, e.clientY, `${slot.name}（组）`, [
          { label: "✎ 编辑方块（增删子项 / 拆分方向）", fn: () => ui.openSlotEditor(slot.id) },
        ]);
      }}>
        <i className="grip" title="按住这里拖动可整组移动" />
        <i className="spread-strip" />
        <span className="spread-name">
          {slot.name}
          {slot.weeklyGoalMin && (
            <span className="goal" title="本周累计 / 每周目标">
              {" "}
              {weekMin}/{slot.weeklyGoalMin}m
            </span>
          )}
        </span>
        <span className="spread-total mono">{slotTotal > 0 ? fmtDur(slotTotal) : ""}</span>
      </div>
      <div className="spread-body">
        {items.map((it, i) => {
          const runningThis = running && activeName === it.text;
          const suspendedThis = core.stack.findIndex((e2) => e2.slotId === slot.id && e2.itemName === it.text) !== -1;
          const dur = runningThis ? core.active!.accumulatedMs + elapsed : 0;
          return (
            <div
              key={it.id}
              className={`spread-tile ${runningThis ? "running" : ""} ${suspendedThis && !runningThis ? "suspended" : ""}${dropHint && hoverKey ? dropHint(`item:${slot.id}:${i}`, "drop-hint") : ""}`}
              data-drop-item={slot.id}
              data-idx={i}
              onClick={() => {
                if (suppressClick.v) return;
                tapItem(i);
              }}
              onContextMenu={(e) => itemCtx(e, i)}
              title={runningThis ? "点击停止 · 拖动可移到其他组" : "点击开始 · 拖动可重排 / 移到其他组"}
            >
              <div className="spread-item-name">
                <i className="grip sm" title="按住拖动：组内重排，或拖到其他组" />
                <span className="spread-item-text">{it.text}</span>
              </div>
              <div className="spread-item-foot">
                {runningThis ? (
                  <>
                    <i className="dot" /> {fmtDurShort(dur)}
                  </>
                ) : suspendedThis ? (
                  <>⏸ 挂起</>
                ) : (
                  ""
                )}
              </div>
            </div>
          );
        })}
        {items.length === 0 && <span className="muted pad">没有子项</span>}
      </div>
      {slot.weeklyGoalMin && (
        <div className="goal-bar">
          <i style={{ width: `${goalPct}%` }} />
        </div>
      )}
    </div>
  );
}

/** 拖拽后短暂抑制小方块的 click（防止拖完松手误触发计时） */
const suppressClick = { v: false };

type DropTarget =
  | { type: "slot"; slotId: string }
  | { type: "group"; slotId: string }
  | { type: "item"; slotId: string; idx: number };

interface DragInfo {
  kind: "slot" | "item";
  slotId: string;
  itemId?: string;
  idx?: number;
  label: string;
  accent: string;
}

export function TileGrid({ asym }: { asym: boolean }) {
  const ui = useUi();
  const slots = useCore().slots;
  const gridRef = useRef<HTMLDivElement>(null);
  const [ghost, setGhost] = useState<{ x: number; y: number; info: DragInfo } | null>(null);
  const [hover, setHover] = useState<string | null>(null); // 用于高亮：'slot:ID' / 'item:ID:idx'
  const drag = useRef<null | (DragInfo & { startX: number; startY: number; moved: boolean })>(null);
  const hoverRef = useRef<DropTarget | null>(null);

  useEffect(() => {
    const findTarget = (x: number, y: number): DropTarget | null => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const item = el.closest("[data-drop-item]");
      if (item) {
        const slotId = item.getAttribute("data-drop-item")!;
        const idx = Number(item.getAttribute("data-idx"));
        return { type: "item", slotId, idx };
      }
      const group = el.closest("[data-drop-group]");
      if (group) return { type: "group", slotId: group.getAttribute("data-drop-group")! };
      const tile = el.closest("[data-drop-slot]");
      if (tile) return { type: "slot", slotId: tile.getAttribute("data-drop-slot")! };
      return null;
    };

    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      if (!d.moved) {
        if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 8) return;
        d.moved = true;
      }
      setGhost({ x: e.clientX, y: e.clientY, info: d });
      const t = findTarget(e.clientX, e.clientY);
      hoverRef.current = t;
      const key = t?.type === "item" ? `item:${t.slotId}:${t.idx}` : t ? `${t.type}:${t.slotId}` : null;
      setHover(key);
      e.preventDefault();
    };

    const onUp = () => {
      const d = drag.current;
      drag.current = null;
      setGhost(null);
      setHover(null);
      if (!d || !d.moved) return;
      suppressClick.v = true;
      setTimeout(() => (suppressClick.v = false), 150);
      const t = hoverRef.current;
      hoverRef.current = null;
      if (!t) return;
      if (d.kind === "slot") {
        if ((t.type === "slot" || t.type === "group") && t.slotId !== d.slotId) {
          core.insertSlotBefore(d.slotId, t.slotId);
          sfx.ui();
        }
      } else if (d.itemId !== undefined) {
        if (t.type === "item") {
          if (t.slotId === d.slotId) {
            core.reorderItem(d.slotId, d.itemId, t.idx);
            sfx.ui();
          } else {
            const r = core.moveItemAcross(d.slotId, d.itemId, t.slotId, false);
            if (r === "ok") sfx.done();
            else ui.toast("正在计时或挂起中的子项不能移动");
          }
        } else if ((t.type === "slot" || t.type === "group") && t.slotId !== d.slotId) {
          const r = core.moveItemAcross(d.slotId, d.itemId, t.slotId, true);
          if (r === "ok") sfx.done();
          else ui.toast("正在计时或挂起中的子项不能移动");
        }
      }
    };

    // 捕获阶段：拖拽手柄（方块头部 / 组头）抢先接管，屏蔽方块自身的手势
    const onDownCapture = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const head = (e.target as HTMLElement).closest(".tile-head, .spread-head") as HTMLElement | null;
      const sub = (e.target as HTMLElement).closest(".spread-tile") as HTMLElement | null;
      if (!head && !sub) return;
      let info: DragInfo | null = null;
      if (head) {
        // data-drop-slot 在 .tile-wrap 上（组头在 .spread-group 上，data-drop-group 同值）
        const host = head.closest("[data-drop-slot], [data-drop-group]") as HTMLElement | null;
        const slotId = host?.getAttribute("data-drop-slot") ?? host?.getAttribute("data-drop-group");
        const name = slotId ? core.getSlot(slotId)?.name : undefined;
        if (!slotId || !name) return;
        info = { kind: "slot", slotId, label: name, accent: core.getSlot(slotId)!.accent };
        e.stopPropagation(); // 头部拖动不触发方块自身的开始/浏览手势
      } else if (sub) {
        const slotId = sub.getAttribute("data-drop-item")!;
        const idx = Number(sub.getAttribute("data-idx"));
        const slot = core.getSlot(slotId);
        const it = slot ? core.visibleItems(slot)[idx] : undefined;
        if (!slot || !it) return;
        info = { kind: "item", slotId, itemId: it.id, idx, label: it.text, accent: slot.accent };
      }
      drag.current = { ...info!, startX: e.clientX, startY: e.clientY, moved: false };
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    gridRef.current?.addEventListener("pointerdown", onDownCapture, true);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      gridRef.current?.removeEventListener("pointerdown", onDownCapture, true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  });

  const dropHint = (key: string, cls: string) => (hover === key ? ` ${cls}` : "");

  return (
    <div
      ref={gridRef}
      className="tile-grid"
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest(".tile") || (e.target as HTMLElement).closest(".spread-group")) return;
        e.preventDefault();
        ui.openCtx(e.clientX, e.clientY, "面板", [
          { label: "＋ 新增一个方块", fn: () => ui.openSlotEditor(null) },
          { label: "📥 导入今日任务（表格 / CSV / MD）", fn: () => ui.openImport() },
        ]);
      }}
    >
      {slots.map((s) =>
        s.spread === "h" || s.spread === "v" ? (
          <SpreadGroup key={s.id} slot={s} dir={s.spread} hoverKey={`group:${s.id}`} dropHint={dropHint} />
        ) : (
          <Tile key={s.id} slotId={s.id} asym={asym} hoverKey={`slot:${s.id}`} dropHint={dropHint} />
        ),
      )}
      {slots.length < 12 && (
        <button className="tile-add" onClick={() => ui.openSlotEditor(null)}>
          <span>＋</span>新增方块
        </button>
      )}
      {ghost && (
        <div className="drag-ghost" style={{ left: ghost.x + 10, top: ghost.y + 8, borderColor: ghost.info.accent }}>
          {ghost.info.label}
        </div>
      )}
    </div>
  );
}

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

export type TileMode = "wheel" | "vlist" | "hlist";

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
 * 单个方块的全部手势（wheel 模式）：
 *  - 上下拖 / 滚轮：浏览子项（运行中只预览，不切走）
 *  - 左右拖：右滑备注 / 调时间，左滑标记完成
 *  - 单击：开始 / 打断 / 停止 / 确认切换
 *  - 长按：收工清栈 / 出栈 / 编辑
 *  - 右键：菜单
 * vlist / hlist 模式：拖动和滚轮交给原生列表滚动，点某一行 = 选中该子项
 */
function useGestures(slotId: string, mode: TileMode) {
  const ui = useUi();
  const ref = useRef<HTMLDivElement>(null);
  const [g, setG] = useState<GestureState>(IDLE_G);
  const modeRef = useRef(mode);
  modeRef.current = mode;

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
      // 列表模式不捕获指针，把拖动让位给原生滚动；滚轮模式照旧
      if (modeRef.current === "wheel") el.setPointerCapture(pid);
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
      if (e.pointerId !== pid || modeRef.current !== "wheel") return;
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
      const row = (e.target as HTMLElement).closest(".tile-item") as HTMLElement | null;
      setG((s) => ({ ...IDLE_G, animDir: s.animDir }));
      if (cancelled) return;
      // 列表模式里点某一行 = 选中该子项（配合底栏确认按钮生效）
      if (row?.dataset.idx !== undefined) {
        const idx = Number(row.dataset.idx);
        if (!Number.isNaN(idx)) core.setSlotIndex(slotId, idx);
        return;
      }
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
      if (modeRef.current !== "wheel") return; // 列表模式交给原生滚动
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
  mode: TileMode;
}

export const Tile = memo(function Tile({ slotId, asym, mode }: { slotId: string; asym: boolean; mode: TileMode }) {
  const slot = useCore().getSlot(slotId);
  if (!slot) return null;
  return <TileBody slot={slot} asym={asym} mode={mode} />;
});
function TileBody({ slot, asym, mode }: TileProps) {
  const slotId = slot.id;
  const ui = useUi();
  const now = useNow();
  const g = useGestures(slotId, mode);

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

  // 预览态超时自动弹回正在运行的子项（仅滚轮模式；列表模式保留选中位置）
  useEffect(() => {
    if (!previewing || mode !== "wheel") return;
    const t = window.setTimeout(() => core.bounceBack(slotId), PREVIEW_BOUNCE_MS);
    return () => clearTimeout(t);
  }, [previewing, idx, slotId, mode]);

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
  else foot = <span>{mode === "wheel" ? "左滑完成 · ↕ 切项 · 右键管理" : "点子项选中 · 右键管理"}</span>;

  const cls = ["tile", running && "running", previewing && "previewing", suspended && "suspended", g.pressing && "pressing", mode !== "wheel" && `mode-${mode}`]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className="tile-wrap"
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
          {mode === "wheel" ? (
            <>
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
            </>
          ) : mode === "vlist" ? (
            <div className="tile-items vlist">
              {items.map((it, i) => (
                <button key={it.id} data-idx={i} className={`tile-item ${i === idx ? "sel" : ""} ${running && it.text === active!.itemName ? "run" : ""}`}>
                  {running && it.text === active!.itemName && <i className="dot" />}
                  {it.text}
                </button>
              ))}
            </div>
          ) : (
            <div className="tile-items hlist">
              {items.map((it, i) => (
                <button key={it.id} data-idx={i} className={`tile-item ${i === idx ? "sel" : ""} ${running && it.text === active!.itemName ? "run" : ""}`}>
                  {running && it.text === active!.itemName && <i className="dot" />}
                  {it.text}
                </button>
              ))}
            </div>
          )}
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

export function TileGrid({ asym, tileMode }: { asym: boolean; tileMode: TileMode }) {
  const ui = useUi();
  const slots = useCore().slots;
  const n = slots.length + (slots.length < 12 ? 1 : 0);
  const cols = n <= 2 ? n : n <= 4 ? 2 : n <= 6 ? 3 : n <= 9 ? 4 : 5;
  const rows = Math.ceil(n / cols);
  return (
    <div
      className="tile-grid"
      style={{ gridTemplateColumns: `repeat(${cols}, var(--tile-w))`, ["--rows" as string]: rows }}
      onContextMenu={(e) => {
        if ((e.target as HTMLElement).closest(".tile")) return;
        e.preventDefault();
        ui.openCtx(e.clientX, e.clientY, "面板", [
          { label: "＋ 新增一个方块", fn: () => ui.openSlotEditor(null) },
          { label: "📥 导入今日任务（表格 / CSV / MD）", fn: () => ui.openImport() },
        ]);
      }}
    >
      {slots.map((s) => (
        <Tile key={s.id} slotId={s.id} asym={asym} mode={tileMode} />
      ))}
      {slots.length < 12 && (
        <button className="tile-add" onClick={() => ui.openSlotEditor(null)}>
          <span>＋</span>新增方块
        </button>
      )}
    </div>
  );
}

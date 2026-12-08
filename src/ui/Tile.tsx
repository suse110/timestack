import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { core } from "../store";
import { longPressSlot, tapSlot } from "../store/actions";
import { fmtDur, fmtDurShort } from "../core/format";
import { fmtPlanMin } from "../core/plan";
import { sfx } from "../core/sound";
import type { Slot } from "../core/types";
import { useCore, useNow, useUi, type CtxItem } from "./hooks";
import { TaskRow } from "./TaskRow";
import { TILE_SWIPE_LABELS, type TileSwipeAction, type TileSwipeMap } from "./tileConfig";
import {
  FlipAnimator,
  applyAutoScroll,
  createDragOverlay,
  findItemDropAction,
  findSlotTargetIndex,
  getRestRect,
  type OverlayHandle,
  type SwapStamp,
} from "./dragEngine";

const PREVIEW_BOUNCE_MS = 4500;
const SWIPE_X = 42;
const SWIPE_Y = 20;
const DRAG_THRESHOLD = 6;
const LONG_PRESS_MS = 680;
/** 方块拖拽已重新启用，但只允许从左上角手柄开始 */
const DRAG_ENABLED = true;

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function swipeLabel(action: TileSwipeAction, text: string, running: boolean): string {
  switch (action) {
    case "complete":
      return `✓ 完成「${text}」`;
    case "note":
      return running ? "📝 备注当前进行中" : "📝 备注最近一段";
    case "backfill":
      return "⏪ 调整开始时间";
    case "prev":
      return "↑ 上一项";
    case "next":
      return "↓ 下一项";
    case "toggle":
      return running ? "⏹ 停止" : "▶ 开始";
    default:
      return TILE_SWIPE_LABELS[action] ?? "";
  }
}

/** 拖拽后短暂抑制 click（防止拖完松手误触发计时） */
const suppressClick = { v: false };

interface DragBridge {
  draggingSlotId: string | null;
  draggingItemId: string | null;
  absorbSlotId: string | null;
  activeGroupId: string | null;
  justReceivedId: string | null;
  startSlotDrag: (slotId: string, sourceEl: HTMLElement, e: PointerEvent, startX: number, startY: number) => void;
  captureFlip: () => void;
}

const NOOP_DRAG: DragBridge = {
  draggingSlotId: null,
  draggingItemId: null,
  absorbSlotId: null,
  activeGroupId: null,
  justReceivedId: null,
  startSlotDrag: () => {},
  captureFlip: () => {},
};

const DragContext = createContext<DragBridge>(NOOP_DRAG);

interface GestureState {
  dx: number;
  dy: number;
  pressing: boolean;
  /** 长按 240ms 后的轻浮拎起预备态 */
  liftReady: boolean;
  /** 当前正处于跟手左右/上下滑动（为 true 时禁用回弹 transition 保证 0 延迟） */
  swiping: boolean;
  /** 左右拖动时露出的提示方向 */
  swipe: null | "left" | "right";
  /** 最近一次滚轮方向，用于入场动画 */
  animDir: 0 | 1 | -1;
}

const IDLE_G: GestureState = { dx: 0, dy: 0, pressing: false, liftReady: false, swiping: false, swipe: null, animDir: 0 };

/**
 * 单个方块的全部手势 + 左上角手柄拖拽接入：
 *  - 左上角手柄按住拖动（>6px）：拎起整块自由拖动
 *  - 主体轻扫上下 / 滚轮：浏览子项（运行中只预览，不切走）
 *  - 主体轻扫左右：按设置执行快捷动作（默认右滑备注/调时，左滑完成）
 *  - 单击：开始 / 打断 / 停止 / 确认切换
 *  - 长按（680ms 不动）：收工清栈 / 出栈 / 编辑
 *  - 右键：完整快捷菜单
 */
function useGestures(slotId: string, dragRef: React.MutableRefObject<DragBridge>, tileSwipe: TileSwipeMap) {
  const ui = useUi();
  const ref = useRef<HTMLDivElement>(null);
  const [g, setG] = useState<GestureState>(IDLE_G);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let pid = -1;
    let x0 = 0;
    let y0 = 0;
    let onGrip = false;
    let axis: "x" | "y" | null = null;
    let dx = 0;
    let dy = 0;
    let lpTimer = 0;
    let lastWheel = 0;

    const clearTimers = () => {
      clearTimeout(lpTimer);
      lpTimer = 0;
    };

    const promoteToSlotDrag = (e: PointerEvent) => {
      if (!DRAG_ENABLED) return;
      clearTimers();
      const capId = pid;
      pid = -1;
      axis = null;
      setG(IDLE_G);
      if (capId !== -1) {
        try {
          el.releasePointerCapture(capId);
        } catch {
          /* ignore */
        }
      }
      dragRef.current.startSlotDrag(slotId, el, e, x0, y0);
    };

    const down = (e: PointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // 任务列表 / 表单控件自己处理点击与滚动，不启动方块手势
      if ((e.target as HTMLElement).closest("button, input, select, textarea, .tile-tasks")) return;
      pid = e.pointerId;
      x0 = e.clientX;
      y0 = e.clientY;
      // 只有左上角手柄可以拖动整块；其余位置只做点按 / 切换 / 左右滑
      onGrip = !!(e.target as HTMLElement).closest(".grip");
      axis = null;
      dx = dy = 0;
      try {
        el.setPointerCapture(pid);
      } catch {
        /* ignore */
      }

      setG({ ...IDLE_G, pressing: true });
      if (onGrip) return;

      lpTimer = window.setTimeout(() => {
        if (pid === e.pointerId && !axis) {
          clearTimers();
          pid = -1;
          setG(IDLE_G);
          longPressSlot(core, ui, slotId);
        }
      }, LONG_PRESS_MS);
    };

    const move = (e: PointerEvent) => {
      if (e.pointerId !== pid) return;
      dx = e.clientX - x0;
      dy = e.clientY - y0;
      const dist = Math.hypot(dx, dy);

      // 左上角手柄：移动超过阈值才开始拖整块
      if (onGrip) {
        if (dist >= DRAG_THRESHOLD) promoteToSlotDrag(e);
        return;
      }

      // 方块内部轻扫手势（上下浏览 / 左右快捷操作）
      if (!axis && (Math.abs(dx) > 10 || Math.abs(dy) > 10)) {
        axis = Math.abs(dy) >= Math.abs(dx) ? "y" : "x";
        clearTimers();
        setG((s) => ({ ...s, pressing: false, liftReady: false, swiping: true }));
      }
      if (axis === "y") {
        setG((s) => ({ ...s, swiping: true, dy: Math.max(-30, Math.min(30, dy * 0.58)) }));
      } else if (axis === "x") {
        const dir = dx > 14 ? "right" : dx < -14 ? "left" : null;
        const bound = dir ? tileSwipe[dir] : null;
        setG((s) => ({
          ...s,
          swiping: true,
          dx: Math.max(-68, Math.min(68, dx * 0.55)),
          swipe: bound && bound !== "none" ? dir : null,
        }));
      }
    };

    const browse = (delta: 1 | -1) => {
      sfx.wheel();
      if (core.scroll(slotId, delta)) setG({ ...IDLE_G, animDir: delta });
      else setG(IDLE_G);
    };

    const runSwipe = (dir: "left" | "right") => {
      const action: TileSwipeAction = tileSwipe[dir];
      if (action === "none") return;
      sfx.ui();
      switch (action) {
        case "complete": {
          const done = core.markCurrentDone(slotId);
          if (done) ui.toast(`已完成「${done.text}」，8 秒内可撤销`);
          else ui.toast("没有可完成的子项");
          break;
        }
        case "note":
          if (core.active?.slotId === slotId) ui.openNote("ACTIVE");
          else {
            const last = [...core.segments].reverse().find((r) => r.slotId === slotId);
            if (last) ui.openNote(last.id);
            else ui.toast("这个方块还没有记录");
          }
          break;
        case "backfill":
          if (core.active?.slotId === slotId) ui.openBackfill();
          else ui.startWithBackfill(slotId);
          break;
        case "prev":
          browse(-1);
          break;
        case "next":
          browse(1);
          break;
        case "toggle":
          tapSlot(core, ui, slotId);
          break;
        default:
          break;
      }
    };

    const finish = (e: PointerEvent, cancelled: boolean) => {
      if (e.pointerId !== pid) return;
      pid = -1;
      clearTimers();
      const a = axis;
      setG((s) => ({ ...IDLE_G, animDir: s.animDir }));
      if (onGrip) return;
      if (cancelled || suppressClick.v) return;
      if (a === "y") {
        if (Math.abs(dy) >= SWIPE_Y) browse(dy < 0 ? 1 : -1);
      } else if (a === "x") {
        if (dx >= SWIPE_X) runSwipe("right");
        else if (dx <= -SWIPE_X) runSwipe("left");
      } else {
        tapSlot(core, ui, slotId);
      }
    };

    const wheel = (e: WheelEvent) => {
      // 指针在方块内的任务列表上时交给原生滚动，任务再多也能滚
      if ((e.target as HTMLElement).closest(".tile-tasks")) return;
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
        { label: "➕ 快速新增一条子项…", fn: () => ui.openItemAdd(slotId) },
        { label: "✎ 编辑方块（改名 / 配色 / 子项）", fn: () => ui.openSlotEditor(slotId) },
        "sep",
        {
          label: "⬅ 前移一位",
          fn: () => {
            dragRef.current.captureFlip();
            core.moveSlot(slotId, -1);
          },
        },
        {
          label: "➡ 后移一位",
          fn: () => {
            dragRef.current.captureFlip();
            core.moveSlot(slotId, 1);
          },
        },
        {
          label: `🗑 删除方块「${slot.name}」`,
          danger: true,
          fn: () => {
            if (!window.confirm(`确定删除「${slot.name}」？历史记录会保留，但方块本身无法恢复。`)) return;
            dragRef.current.captureFlip();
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
      clearTimers();
      el.removeEventListener("pointerdown", down);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", cancel);
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("contextmenu", ctx);
    };
  }, [slotId, ui, dragRef, tileSwipe]);

  return { ref, ...g };
}

export const Tile = memo(function Tile({ slotId, tileSwipe, legacyMajor }: { slotId: string; tileSwipe: TileSwipeMap; legacyMajor: boolean }) {
  const slot = useCore().getSlot(slotId);
  if (!slot) return null;
  return <TileBody slot={slot} tileSwipe={tileSwipe} legacyMajor={legacyMajor} />;
});

function TileBody({ slot, tileSwipe, legacyMajor }: { slot: Slot; tileSwipe: TileSwipeMap; legacyMajor: boolean }) {
  const slotId = slot.id;
  /** 方块编号按 core.slots 当前顺序派生（不写入数据），加任务时可用「编号 任务」直达 */
  const slotNo = core.slots.findIndex((s) => s.id === slotId) + 1;
  const ui = useUi();
  const now = useNow();
  const drag = useContext(DragContext);
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const g = useGestures(slotId, dragRef, tileSwipe);
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const tasks = core.tileTasks(slot.id);
  const futureTasks = core.futureTasksForCategory(slot.id);
  const shownTasks = tasksExpanded ? tasks : tasks.slice(0, 2);

  const active = core.active;
  const running = active?.slotId === slotId;
  const isLarge = slot.size ? slot.size === "large" : legacyMajor && slot.isMajor;
  const isWide = slot.size ? slot.size === "wide" : !!slot.wide;
  const isTall = slot.size === "tall";
  const stackIdx = core.findInStack(slotId);
  const suspended = stackIdx !== -1;
  const items = core.visibleItems(slot);
  const idx = Math.max(0, Math.min(slot.index, items.length - 1));
  const cur = items[idx];
  const prev = items.length > 1 ? items[(idx - 1 + items.length) % items.length] : null;
  const next = items.length > 1 ? items[(idx + 1) % items.length] : null;
  const elapsed = running ? now - active!.startMs : 0;
  const previewing = running && !!cur && cur.text !== active!.itemName;
  const previewStackIdx = previewing ? core.stack.findIndex((e) => e.slotId === slotId && e.itemName === cur.text) : -1;
  const weekMin = Math.round(core.weekProgressMs(slotId) / 60000);
  const goalPct = slot.weeklyGoalMin ? Math.min(100, (weekMin / slot.weeklyGoalMin) * 100) : 0;
  const slotTotal = core.statsInRange(startOfToday(now), now + 1).bySlot.get(slotId) ?? 0;

  const isSource = drag.draggingSlotId === slotId;
  const isAbsorb = drag.absorbSlotId === slotId;
  const justReceived = drag.justReceivedId === slotId;

  // 预览态超时自动弹回正在运行的子项
  useEffect(() => {
    if (!previewing) return;
    const t = window.setTimeout(() => core.bounceBack(slotId), PREVIEW_BOUNCE_MS);
    return () => clearTimeout(t);
  }, [previewing, idx, slotId]);

  let foot: ReactNode = null;
  if (previewing && previewStackIdx >= 0)
    foot = (
      <button className="act" onClick={() => core.resumeStackAt(previewStackIdx)}>
        ▶ 恢复挂起的「{cur.text}」
      </button>
    );
  else if (previewing)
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

  const swipeText = g.swipe ? swipeLabel(tileSwipe[g.swipe], cur?.text ?? "", running) : "";
  const hasFoot = !!foot || slotTotal > 0;

  const wrapCls = [
    "tile-wrap",
    isLarge && "major",
    isWide && "wide",
    isTall && "tall",
    isSource && "is-dragging-source",
    isAbsorb && "is-drop-absorb",
    justReceived && "just-received",
  ]
    .filter(Boolean)
    .join(" ");

  const tileCls = [
    "tile",
    running && "running",
    previewing && "previewing",
    suspended && "suspended",
    g.pressing && "pressing",
    g.liftReady && "lift-ready",
    g.swiping && "swiping",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={wrapCls}
      data-slot-id={slotId}
      data-flip-id={`slot:${slotId}`}
      style={{
        ["--accent" as string]: slot.accent,
        ["--accent-bg" as string]: slot.accentBg,
        ...(isLarge
          ? { gridColumn: "span 2", gridRow: "span 2" }
          : isWide
            ? { gridColumn: "span 2" }
            : isTall
              ? { gridRow: "span 2" }
              : {}),
      }}
    >
      <div className={`swipe-bg ${g.swipe ?? ""}`}>
        <span>{g.swipe === "right" ? swipeText : ""}</span>
        <span>{g.swipe === "left" ? swipeText : ""}</span>
      </div>
      <div
        ref={g.ref}
        className={tileCls}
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
        <div className="tile-head" title="单击开始计时；左上角手柄拖动排序">
          <i className="grip" title="按住拖动方块" />
          <span className="tile-cat">
            <span className="tile-no" title={`${slotNo} 号方块 · 加任务时输入「${slotNo} 任务名」`}>
              {slotNo}
            </span>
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
                {tasks.length > 0 ? `待办 ${tasks.length}` : `${idx + 1}/${items.length}`}
              </>
            )}
          </span>
        </div>
        <div className="tile-main">
          <div className="wheel">
          <div
            key={idx}
            className={`wheel-track wheel-anim ${g.animDir < 0 ? "down" : ""}${g.swiping ? " no-anim" : ""}`}
            style={{ transform: g.dy ? `translateY(${g.dy}px)` : undefined }}
          >
            <div className="neighbor top">{prev?.text ?? ""}</div>
            <div className="current">{cur?.text ?? ""}</div>
            <div className="neighbor bottom">{next?.text ?? ""}</div>
          </div>
          <div className="dots">
            {items.map((it, i) => (
              <i key={it.id} className={i === idx ? "on" : ""} />
            ))}
          </div>
        </div>
        {(tasks.length > 0 || futureTasks.length > 0) && (
          <div className={`tile-tasks${tasksExpanded ? " open" : ""}`}>
            {shownTasks.map((t) => (
              <TaskRow key={t.id} task={t} variant="tile" />
            ))}
            {tasks.length > 2 && (
              <button
                className="tile-more"
                onClick={(e) => {
                  e.stopPropagation();
                  setTasksExpanded((v) => !v);
                }}
              >
                {tasksExpanded ? "收起待办" : `还有 ${tasks.length - 2} 条 · 查看全部`}
              </button>
            )}
            {futureTasks.length > 0 && (
              <button
                className="tile-future"
                title="查看未来计划"
                onClick={(e) => {
                  e.stopPropagation();
                  const shown = futureTasks.slice(0, 12);
                  ui.openCtx(e.clientX, e.clientY, `${slot.name} · 未来计划`, [
                    ...shown.map((t) => ({
                      label: `${t.plannedDate?.slice(5) ?? ""} ${fmtPlanMin(t.plannedMin)} ${t.text}`.trim(),
                      fn: () => ui.openPlanTask(t.id),
                    })),
                    ...(futureTasks.length > shown.length
                      ? [{ label: `…还有 ${futureTasks.length - shown.length} 项`, fn: () => {} }]
                      : []),
                  ]);
                }}
              >
                未来 {futureTasks.length} 项计划
              </button>
            )}
          </div>
          )}
        </div>
        {hasFoot && (
          <div className={`tile-foot ${previewing ? "preview" : ""}`}>
            {foot}
            {!previewing && slotTotal > 0 && <span className="foot-right">{fmtDur(slotTotal)}</span>}
          </div>
        )}
        {slot.weeklyGoalMin && (
          <div className="goal-bar">
            <i style={{ width: `${goalPct}%` }} />
          </div>
        )}
        <div
          className="lp-bar"
          style={{
            width: g.pressing || g.liftReady ? "100%" : "0%",
            transition: g.pressing || g.liftReady ? `width ${LONG_PRESS_MS}ms linear` : "none",
          }}
        />
      </div>
      {isAbsorb && <div className="absorb-badge">＋ 移入「{slot.name}」</div>}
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
 * 组头左上角手柄拖动整组排序；小方块左上角手柄组内重排、跨组精准插入、或拖进折叠方块吸入。
 */
export function SpreadGroup({ slot, dir }: { slot: Slot; dir: "h" | "v" }) {
  const ui = useUi();
  const slotNo = core.slots.findIndex((s) => s.id === slot.id) + 1;
  const now = useNow();
  const drag = useContext(DragContext);
  const items = core.visibleItems(slot);
  const tasks = core.tileTasks(slot.id);
  const running = core.active?.slotId === slot.id;
  const activeName = running ? core.active!.itemName : null;
  const elapsed = running ? now - core.active!.startMs : 0;
  const slotTotal = core.statsInRange(startOfToday(now), now + 1).bySlot.get(slot.id) ?? 0;
  const weekMin = Math.round(core.weekProgressMs(slot.id) / 60000);
  const goalPct = slot.weeklyGoalMin ? Math.min(100, (weekMin / slot.weeklyGoalMin) * 100) : 0;

  const isSource = drag.draggingSlotId === slot.id;
  const isDropActive = drag.activeGroupId === slot.id;

  const tapItem = (idx: number) => {
    const it = items[idx];
    if (!it) return;
    core.setSlotIndex(slot.id, idx);
    const runningThis = core.active?.slotId === slot.id && core.active.itemName === it.text;
    if (core.active?.slotId === slot.id && !runningThis) tapSlot(core, ui, slot.id, "interrupt");
    else tapSlot(core, ui, slot.id);
  };

  const itemCtx = (e: React.MouseEvent, idx: number) => {
    e.preventDefault();
    const it = items[idx];
    if (!it) return;
    const runningThis = running && activeName === it.text;
    const last = [...core.segments].reverse().find((r) => r.slotId === slot.id && r.itemName === it.text);
    ui.openCtx(e.clientX, e.clientY, `${slot.name} · ${it.text}`, [
      runningThis ? { label: `⏹ 停止「${it.text}」`, fn: () => tapItem(idx) } : { label: `▶ 开始「${it.text}」`, fn: () => tapItem(idx) },
      ...(last ? [{ label: "📝 给最近一段补备注…", fn: () => ui.openNote(last.id) } as CtxItem] : []),
      "sep" as const,
      { label: "✎ 编辑整个方块", fn: () => ui.openSlotEditor(slot.id) },
    ]);
  };

  const groupCls = [
    "spread-group",
    dir === "h" ? "sh" : "sv",
    tasks.length > 0 && "has-tasks",
    isSource && "is-dragging-source",
    isDropActive && "is-drop-group-active",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={groupCls}
      data-slot-id={slot.id}
      data-flip-id={`slot:${slot.id}`}
      style={{ ["--accent" as string]: slot.accent, ["--accent-bg" as string]: slot.accentBg }}
    >
      <div
        className="spread-head"
        title="双击编辑"
        onDoubleClick={() => ui.openSlotEditor(slot.id)}
        onContextMenu={(e) => {
          e.preventDefault();
          ui.openCtx(e.clientX, e.clientY, `${slot.name}（组）`, [
            { label: "✎ 编辑方块（增删子项 / 拆分方向）", fn: () => ui.openSlotEditor(slot.id) },
            "sep",
            {
              label: "⬅ 前移一位",
              fn: () => {
                drag.captureFlip();
                core.moveSlot(slot.id, -1);
              },
            },
            {
              label: "➡ 后移一位",
              fn: () => {
                drag.captureFlip();
                core.moveSlot(slot.id, 1);
              },
            },
          ]);
        }}
      >
        <i className="grip" title="按住拖动整组" />
        <i className="spread-strip" />
        <span className="spread-name">
          <span className="tile-no" title={`${slotNo} 号方块 · 加任务时输入「${slotNo} 任务名」`}>
            {slotNo}
          </span>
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
          const itemDragging = drag.draggingItemId === it.id;
          return (
            <div
              key={it.id}
              className={[
                "spread-tile",
                runningThis && "running",
                suspendedThis && !runningThis && "suspended",
                itemDragging && "is-dragging-source",
              ]
                .filter(Boolean)
                .join(" ")}
              data-item-slot={slot.id}
              data-item-id={it.id}
              data-item-idx={i}
              data-flip-id={`item:${it.id}`}
              onClick={(e) => {
                if (suppressClick.v || (e.target as HTMLElement).closest(".grip")) return;
                tapItem(i);
              }}
              onContextMenu={(e) => itemCtx(e, i)}
              title={runningThis ? "点击停止" : "点击开始"}
            >
              <div className="spread-item-name">
                <i className="grip sm" />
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
      {tasks.length > 0 && (
        <div className="tile-tasks spread-tasks">
          {tasks.map((t) => (
            <TaskRow key={t.id} task={t} variant="tile" />
          ))}
        </div>
      )}
      {slot.weeklyGoalMin && (
        <div className="goal-bar">
          <i style={{ width: `${goalPct}%` }} />
        </div>
      )}
    </div>
  );
}

interface PendingDrag {
  kind: "slot" | "item";
  slotId: string;
  itemId?: string;
  sourceEl: HTMLElement;
  startX: number;
  startY: number;
}

interface ActiveDragSession {
  kind: "slot" | "item";
  /** 正在拖动的 slotId；item 模式下跨组后会随之更新为最新所在组 */
  slotId: string;
  itemId?: string;
  itemText?: string;
  origSlotOrder?: string[];
  origFromSlotId?: string;
  origFromIdx?: number;
  grabX: number;
  grabY: number;
  px: number;
  py: number;
  prevPx: number;
  velX: number;
  overlay: OverlayHandle;
  lastSwap: SwapStamp | null;
  absorbSlotId: string | null;
  activeGroupId: string | null;
  rejectReason: string | null;
  rafId: number;
}

function rejectMessage(code: "running" | "missing" | "duplicate" | "last_item", targetName: string): string {
  if (code === "running") return "正在计时或挂起中的子项不能跨组移动";
  if (code === "last_item") return "每个方块至少保留 1 条子项，不能移空";
  if (code === "duplicate") return `「${targetName}」里已有同名子项`;
  return "无法移动该子项";
}

function shortRejectBadge(code: "running" | "missing" | "duplicate" | "last_item"): string {
  if (code === "running") return "计时/挂起中不可跨组";
  if (code === "last_item") return "组内至少保留 1 项";
  if (code === "duplicate") return "目标组已有同名项";
  return "不可移入";
}

export function TileGrid({ tileMinWidth, tileSwipe, legacyMajor }: { tileMinWidth: number; tileSwipe: TileSwipeMap; legacyMajor: boolean }) {
  const ui = useUi();
  const uiRef = useRef(ui);
  uiRef.current = ui;

  const slots = useCore().slots;
  const gridRef = useRef<HTMLDivElement>(null);
  const flipRef = useRef<FlipAnimator | null>(null);
  if (!flipRef.current) flipRef.current = new FlipAnimator();

  const [draggingSlotId, setDraggingSlotId] = useState<string | null>(null);
  const [draggingItemId, setDraggingItemId] = useState<string | null>(null);
  const [absorbSlotId, setAbsorbSlotId] = useState<string | null>(null);
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null);
  const [justReceivedId, setJustReceivedId] = useState<string | null>(null);

  const pendingRef = useRef<PendingDrag | null>(null);
  const sessionRef = useRef<ActiveDragSession | null>(null);
  const settleCancelRef = useRef<(() => void) | null>(null);
  const receivedTimerRef = useRef(0);

  // 布局指纹：方块顺序 / 拆分方向 / 每个方块的可见子项顺序变化时，自动播放 FLIP 过渡
  const layoutSig = slots
    .map((s) => `${s.id}:${s.spread}:${s.items.filter((i) => !i.done).map((i) => i.id).join(",")}`)
    .join("|");

  useIsomorphicLayoutEffect(() => {
    const active = sessionRef.current;
    const skipId = active ? (active.kind === "slot" ? `slot:${active.slotId}` : `item:${active.itemId}`) : null;
    flipRef.current?.play(gridRef.current, skipId);
  }, [layoutSig]);

  useEffect(() => {
    return () => {
      flipRef.current?.dispose();
      clearTimeout(receivedTimerRef.current);
      if (sessionRef.current) {
        cancelAnimationFrame(sessionRef.current.rafId);
        sessionRef.current.overlay.destroy();
        document.body.classList.remove("is-dragging");
      }
      settleCancelRef.current?.();
    };
  }, []);

  const captureFlip = useCallback(() => {
    flipRef.current?.capture(gridRef.current, null);
  }, []);

  const evaluateHit = useCallback((s: ActiveDragSession) => {
    const gridEl = gridRef.current;
    if (!gridEl) return;

    if (s.kind === "slot") {
      const slotIds = core.slots.map((x) => x.id);
      const hit = findSlotTargetIndex(gridEl, s.slotId, slotIds, s.px, s.py, s.lastSwap);
      if (hit) {
        flipRef.current?.capture(gridEl, `slot:${s.slotId}`);
        if (core.moveSlotTo(s.slotId, hit.toIndex)) {
          s.lastSwap = { id: hit.swappedId, px: s.px, py: s.py, time: performance.now() };
          sfx.wheel();
        }
      }
      return;
    }

    // item 拖拽：同组重排 / 跨拆分组精准插槽 / 折叠方块吸入
    const act = findItemDropAction(gridEl, s.slotId, s.itemId!, s.px, s.py, s.lastSwap);
    if (act.type === "reorder") {
      if (s.absorbSlotId !== null) {
        s.absorbSlotId = null;
        setAbsorbSlotId(null);
      }
      if (s.rejectReason !== null) {
        s.rejectReason = null;
        s.overlay.setReject(false);
      }
      flipRef.current?.capture(gridEl, `item:${s.itemId}`);
      if (core.reorderItem(act.slotId, s.itemId!, act.toIdx)) {
        s.lastSwap = { id: act.swappedId, px: s.px, py: s.py, time: performance.now() };
        sfx.wheel();
      }
      return;
    }

    if (act.type === "move_into_group") {
      if (s.absorbSlotId !== null) {
        s.absorbSlotId = null;
        setAbsorbSlotId(null);
      }
      const targetName = core.getSlot(act.toSlotId)?.name ?? "";
      const check = core.canMoveItemAcross(s.slotId, s.itemId!, act.toSlotId);
      if (check === "ok") {
        s.rejectReason = null;
        s.overlay.setReject(false);
        flipRef.current?.capture(gridEl, `item:${s.itemId}`);
        const res = core.moveItemAcross(s.slotId, s.itemId!, act.toSlotId, act.toIdx);
        if (res === "ok") {
          s.slotId = act.toSlotId;
          s.lastSwap = { id: act.toSlotId, px: s.px, py: s.py, time: performance.now() };
          if (s.activeGroupId !== act.toSlotId) {
            s.activeGroupId = act.toSlotId;
            setActiveGroupId(act.toSlotId);
          }
          sfx.ui();
        }
      } else {
        s.rejectReason = rejectMessage(check, targetName);
        s.overlay.setReject(true, shortRejectBadge(check));
      }
      return;
    }

    if (act.type === "absorb_tile") {
      if (s.activeGroupId !== null) {
        s.activeGroupId = null;
        setActiveGroupId(null);
      }
      const targetName = core.getSlot(act.toSlotId)?.name ?? "";
      const check = core.canMoveItemAcross(s.slotId, s.itemId!, act.toSlotId);
      if (check === "ok") {
        s.rejectReason = null;
        s.overlay.setReject(false);
        if (s.absorbSlotId !== act.toSlotId) {
          s.absorbSlotId = act.toSlotId;
          setAbsorbSlotId(act.toSlotId);
        }
      } else {
        if (s.absorbSlotId !== null) {
          s.absorbSlotId = null;
          setAbsorbSlotId(null);
        }
        s.rejectReason = rejectMessage(check, targetName);
        s.overlay.setReject(true, shortRejectBadge(check));
      }
      return;
    }

    // none
    if (s.absorbSlotId !== null) {
      s.absorbSlotId = null;
      setAbsorbSlotId(null);
    }
    if (s.rejectReason !== null) {
      s.rejectReason = null;
      s.overlay.setReject(false);
    }
    if (s.activeGroupId !== null && s.activeGroupId !== s.slotId) {
      s.activeGroupId = null;
      setActiveGroupId(null);
    }
  }, []);

  const beginDrag = useCallback(
    (
      kind: "slot" | "item",
      slotId: string,
      sourceEl: HTMLElement,
      curX: number,
      curY: number,
      startX: number,
      startY: number,
      itemId?: string,
    ) => {
      // 如果上一次松手飞回动画还在进行，立刻结束并清场
      if (settleCancelRef.current) {
        settleCancelRef.current();
        settleCancelRef.current = null;
      }
      const slot = core.getSlot(slotId);
      if (!slot) return;

      let itemText: string | undefined;
      let origFromIdx: number | undefined;
      if (kind === "item") {
        const vis = core.visibleItems(slot);
        origFromIdx = vis.findIndex((i) => i.id === itemId);
        if (origFromIdx < 0) return;
        itemText = vis[origFromIdx].text;
      }

      const rect = sourceEl.getBoundingClientRect();
      const grabX = Math.max(0, Math.min(rect.width, startX - rect.left));
      const grabY = Math.max(0, Math.min(rect.height, startY - rect.top));
      const overlay = createDragOverlay(sourceEl, rect, slot.accent, grabX, grabY);

      const session: ActiveDragSession = {
        kind,
        slotId,
        itemId,
        itemText,
        origSlotOrder: kind === "slot" ? core.slots.map((s) => s.id) : undefined,
        origFromSlotId: kind === "item" ? slotId : undefined,
        origFromIdx,
        grabX,
        grabY,
        px: curX,
        py: curY,
        prevPx: curX,
        velX: 0,
        overlay,
        lastSwap: null,
        absorbSlotId: null,
        activeGroupId: null,
        rejectReason: null,
        rafId: 0,
      };
      sessionRef.current = session;
      document.body.classList.add("is-dragging");
      if (kind === "slot") setDraggingSlotId(slotId);
      else setDraggingItemId(itemId!);

      const tick = () => {
        const s = sessionRef.current;
        if (!s || s !== session) return;
        const deltaX = s.px - s.prevPx;
        s.prevPx = s.px;
        s.velX = s.velX * 0.72 + deltaX * 0.28;
        const tilt = Math.max(-4.5, Math.min(4.5, s.velX * 0.36));
        s.overlay.setPose(s.px - s.grabX, s.py - s.grabY, tilt);

        const gridEl = gridRef.current;
        if (gridEl) {
          const prevScroll = gridEl.scrollTop;
          applyAutoScroll(gridEl, s.px, s.py);
          if (gridEl.scrollTop !== prevScroll) evaluateHit(s);
        }
        s.rafId = requestAnimationFrame(tick);
      };
      session.rafId = requestAnimationFrame(tick);
      evaluateHit(session);
    },
    [evaluateHit],
  );

  const finishDrag = useCallback((cancelled: boolean) => {
    pendingRef.current = null;
    const s = sessionRef.current;
    if (!s) return;
    sessionRef.current = null;
    cancelAnimationFrame(s.rafId);
    document.body.classList.remove("is-dragging");
    setAbsorbSlotId(null);
    setActiveGroupId(null);

    suppressClick.v = true;
    window.setTimeout(() => (suppressClick.v = false), 160);

    const gridEl = gridRef.current;

    // 1. Esc / cancel：丝滑恢复到拖拽前原位
    if (cancelled) {
      if (s.kind === "slot" && s.origSlotOrder) {
        flipRef.current?.capture(gridEl, `slot:${s.slotId}`);
        core.setSlotOrder(s.origSlotOrder);
      } else if (s.kind === "item" && s.origFromSlotId && s.itemId) {
        flipRef.current?.capture(gridEl, `item:${s.itemId}`);
        if (s.slotId !== s.origFromSlotId) {
          core.moveItemAcross(s.slotId, s.itemId, s.origFromSlotId, s.origFromIdx ?? 0);
        } else {
          core.reorderItem(s.origFromSlotId, s.itemId, s.origFromIdx ?? 0);
        }
      }
    }

    // 2. 小方块吸入普通折叠方块
    if (!cancelled && s.kind === "item" && s.absorbSlotId && s.itemId) {
      const targetId = s.absorbSlotId;
      const targetName = core.getSlot(targetId)?.name ?? "";
      const targetEl = gridEl?.querySelector<HTMLElement>(`.tile-wrap[data-slot-id="${targetId}"]`);
      const targetRect = targetEl ? getRestRect(targetEl) : null;
      flipRef.current?.capture(gridEl, `item:${s.itemId}`);
      const res = core.moveItemAcross(s.slotId, s.itemId, targetId, true);
      if (res === "ok") {
        sfx.done();
        uiRef.current.toast(`已将「${s.itemText}」移入「${targetName}」`);
        setJustReceivedId(targetId);
        clearTimeout(receivedTimerRef.current);
        receivedTimerRef.current = window.setTimeout(() => setJustReceivedId(null), 420);
        const clearDone = () => {
          settleCancelRef.current = null;
          setDraggingItemId(null);
        };
        if (targetRect) {
          settleCancelRef.current = () => {
            s.overlay.destroy();
            clearDone();
          };
          s.overlay.settle(targetRect, "absorb", clearDone);
        } else {
          s.overlay.destroy();
          clearDone();
        }
        return;
      }
    }

    // 3. 若松手时停在不可跨组的目标上，轻声提示并弹回原位
    if (!cancelled && s.rejectReason) {
      uiRef.current.toast(s.rejectReason);
    }

    // 4. 常规松手：卡片弹簧滑翔精准落入占位槽
    const clearDone = () => {
      settleCancelRef.current = null;
      setDraggingSlotId(null);
      setDraggingItemId(null);
    };

    const landNow = () => {
      const targetEl =
        s.kind === "slot"
          ? gridRef.current?.querySelector<HTMLElement>(`[data-slot-id="${s.slotId}"]`)
          : gridRef.current?.querySelector<HTMLElement>(`.spread-tile[data-item-id="${s.itemId}"]`);
      if (!targetEl) {
        s.overlay.destroy();
        clearDone();
        return;
      }
      const targetRect = getRestRect(targetEl);
      settleCancelRef.current = () => {
        s.overlay.destroy();
        clearDone();
      };
      s.overlay.settle(targetRect, "land", clearDone);
    };

    // 若刚触发了 Esc 还原，等 React 提交新 DOM 后再测落点坐标
    if (cancelled) requestAnimationFrame(landNow);
    else landNow();
  }, []);

  const startSlotDrag = useCallback(
    (slotId: string, sourceEl: HTMLElement, e: PointerEvent, startX: number, startY: number) => {
      if (!DRAG_ENABLED) return;
      pendingRef.current = null;
      beginDrag("slot", slotId, sourceEl, e.clientX, e.clientY, startX, startY);
    },
    [beginDrag],
  );

  // 稳定的全局指针事件监听（依赖项稳定，绝不在拖拽时反复解绑重绑）
  useEffect(() => {
    const gridEl = gridRef.current;

    const onDownGrid = (e: PointerEvent) => {
      if (!DRAG_ENABLED) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const target = e.target as HTMLElement;
      // 只有每个方块/组/子项左上角的手柄可以开始拖动
      if (!target.closest(".grip")) return;
      // 拆分组组头 → 整组拖拽
      const sHead = target.closest(".spread-head") as HTMLElement | null;
      if (sHead) {
        const group = sHead.closest(".spread-group[data-slot-id]") as HTMLElement | null;
        const slotId = group?.getAttribute("data-slot-id");
        if (!group || !slotId) return;
        pendingRef.current = { kind: "slot", slotId, sourceEl: group, startX: e.clientX, startY: e.clientY };
        return;
      }
      // 拆分组小方块 → 0 延迟组内/跨组拖拽
      const sTile = target.closest(".spread-tile[data-item-id]") as HTMLElement | null;
      if (sTile) {
        const slotId = sTile.getAttribute("data-item-slot");
        const itemId = sTile.getAttribute("data-item-id");
        if (!slotId || !itemId) return;
        pendingRef.current = { kind: "item", slotId, itemId, sourceEl: sTile, startX: e.clientX, startY: e.clientY };
      }
    };

    const onMove = (e: PointerEvent) => {
      const s = sessionRef.current;
      if (s) {
        s.px = e.clientX;
        s.py = e.clientY;
        evaluateHit(s);
        e.preventDefault();
        return;
      }
      const p = pendingRef.current;
      if (!p) return;
      if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) >= DRAG_THRESHOLD) {
        pendingRef.current = null;
        beginDrag(p.kind, p.slotId, p.sourceEl, e.clientX, e.clientY, p.startX, p.startY, p.itemId);
        e.preventDefault();
      }
    };

    const onUp = () => finishDrag(false);
    const onCancel = () => finishDrag(true);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && sessionRef.current) {
        e.preventDefault();
        e.stopPropagation();
        finishDrag(true);
      }
    };

    gridEl?.addEventListener("pointerdown", onDownGrid);
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      gridEl?.removeEventListener("pointerdown", onDownGrid);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [beginDrag, evaluateHit, finishDrag]);

  const bridge = useMemo<DragBridge>(
    () => ({
      draggingSlotId,
      draggingItemId,
      absorbSlotId,
      activeGroupId,
      justReceivedId,
      startSlotDrag,
      captureFlip,
    }),
    [draggingSlotId, draggingItemId, absorbSlotId, activeGroupId, justReceivedId, startSlotDrag, captureFlip],
  );

  return (
    <DragContext.Provider value={bridge}>
      <div
        ref={gridRef}
        className={"tile-grid" + (DRAG_ENABLED ? "" : " drag-disabled")}
        style={{ ["--tile-w" as string]: `${Math.max(120, Math.min(360, tileMinWidth))}px` }}
        onContextMenu={(e) => {
          const el = e.target as HTMLElement;
          if (el.closest(".tile") || el.closest(".spread-head") || el.closest(".spread-tile")) return;
          e.preventDefault();
          if (el.closest(".spread-group")) return;
          ui.openCtx(e.clientX, e.clientY, "面板", [
            { label: "＋ 新增一个方块", fn: () => ui.openSlotEditor(null) },
            { label: "📥 导入今日任务（表格 / CSV / MD）", fn: () => ui.openImport() },
          ]);
        }}
      >
        {slots.map((s) =>
          s.spread === "h" || s.spread === "v" ? (
            <SpreadGroup key={s.id} slot={s} dir={s.spread} />
          ) : (
            <Tile key={s.id} slotId={s.id} tileSwipe={tileSwipe} legacyMajor={legacyMajor} />
          ),
        )}
      </div>
    </DragContext.Provider>
  );
}

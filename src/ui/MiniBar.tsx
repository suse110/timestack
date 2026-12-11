import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { ActiveTask, Slot } from "../core/types";
import { DAY, fmtClock, fmtDurShort, startOfDay, startOfWeek } from "../core/format";
import { useNow } from "./hooks";
import type { ThemeName } from "./App";

/** 挂起栈条目（广播/快照里带 sessionId，恢复时按 id 精确定位） */
export interface MiniStackEntry {
  slotId: string;
  slotName: string;
  itemName: string;
  sessionId: string;
  accumulatedMs: number;
  suspendedAt?: number | null;
}

/** 二级菜单里的一个子项 */
export interface MiniMenuItem {
  itemName: string;
  state: "active" | "suspended" | "normal";
  /** 挂起项已累计的时长，用于菜单里的 ⏸ 文案 */
  suspendedMs?: number;
}

/** 右键菜单的一级项：一个方块 + 它的全部可见子项 */
export interface MiniSlotMenu {
  slotId: string;
  slotName: string;
  accent: string;
  items: MiniMenuItem[];
}

/** 底部今日时间轴的一段（不在窗口里画业务数据，只画主窗下发的区间） */
export interface MiniTimelineSegment {
  startMs: number;
  endMs: number;
  slotId: string;
}

/** 主窗广播过来的状态（ts-state 事件），迷你条只显示不持有状态 */
export interface MiniState {
  theme?: ThemeName;
  active:
    | (Pick<ActiveTask, "slotId" | "slotName" | "itemName" | "startMs" | "accumulatedMs" | "note">)
    | null;
  stack: MiniStackEntry[];
  /** 方块 → 子项两级菜单的完整数据 */
  slotMenu?: MiniSlotMenu[];
  /** 今天 0 点 / 本周一 0 点的本地时间戳（画时间轴、算实时累计） */
  dayStartMs?: number;
  weekStartMs?: number;
  /** 今天已落盘的片段（正在计时的当前段由迷你条自己补上） */
  todaySegments?: MiniTimelineSegment[];
  /** 当前方块今日/本周已落盘的累计（同样不含当前段） */
  activeSlotTodayMs?: number;
  activeSlotWeekMs?: number;
  activeSlotGoalMin?: number | null;
  /** 最后一段的结束时刻，用于空闲计时；没有记录时为 null */
  lastEndMs?: number | null;
}

interface MiniSnapshot {
  active: MiniState["active"];
  stack: MiniStackEntry[];
  slots?: Slot[];
  segments?: MiniTimelineSegment[];
}

/** 从快照拼出与主窗广播同构的「方块 → 子项」菜单数据 */
function slotMenuOf(slots: Slot[], active: MiniState["active"], stack: MiniStackEntry[]): MiniSlotMenu[] {
  return slots.map((sl) => {
    const suspended = stack.filter((e) => e.slotId === sl.id);
    return {
      slotId: sl.id,
      slotName: sl.name,
      accent: sl.accent,
      items: sl.items
        .filter((it) => !it.done)
        .map((it) => {
          const live = active?.slotId === sl.id && active.itemName === it.text;
          const susp = suspended.find((e) => e.itemName === it.text);
          return {
            itemName: it.text,
            state: live ? ("active" as const) : susp ? ("suspended" as const) : ("normal" as const),
            suspendedMs: susp?.accumulatedMs ?? 0,
          };
        }),
    };
  });
}

/** 某方块在 [fromMs, nowMs] 内已落盘的累计，用于初始快照（之后靠广播） */
function committedMsOf(segments: MiniTimelineSegment[], slotId: string, fromMs: number, nowMs: number): number {
  return segments.reduce((sum, seg) => {
    if (seg.slotId !== slotId) return sum;
    return sum + Math.max(0, Math.min(nowMs, seg.endMs) - Math.max(fromMs, seg.startMs));
  }, 0);
}

/** 今天已落盘、且与今天有交集的片段，裁剪到当天 */
function todaySegmentsOf(segments: MiniTimelineSegment[], dayStartMs: number, nowMs: number): MiniTimelineSegment[] {
  return segments
    .filter((seg) => seg.endMs > dayStartMs && seg.startMs < nowMs)
    .map((seg) => ({
      startMs: Math.max(seg.startMs, dayStartMs),
      endMs: Math.min(seg.endMs, nowMs),
      slotId: seg.slotId,
    }))
    .filter((seg) => seg.endMs > seg.startMs);
}

/**
 * 置顶迷你条：纯粹的「显示器 + 遥控器」。
 * 不持有数据、不落盘——状态来自主窗广播（ts-state），动作也转发回主窗执行，
 * 避免两个窗口各持一份内存状态互相覆盖。
 */
export function MiniBar() {
  const [st, setSt] = useState<MiniState | null>(null);
  const now = useNow();
  const menuRef = useRef<{ close: () => Promise<void> } | null>(null);

  // 初始状态：直接从数据库取一次；之后靠主窗的 ts-state 广播保持同步
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const { snapshot: snap } = await invoke<{ rev: number; snapshot: MiniSnapshot | null }>(
          "db_load",
          { accountId: "owner" },
        );
        if (snap) {
          const active = snap.active;
          const activeSlot = active ? snap.slots?.find((s) => s.id === active.slotId) : undefined;
          const nowMs = Date.now();
          const dayStartMs = startOfDay(nowMs);
          const weekStartMs = startOfWeek(nowMs);
          const segments = snap.segments ?? [];
          setSt({
            active,
            stack: snap.stack ?? [],
            slotMenu: slotMenuOf(snap.slots ?? [], active, snap.stack ?? []),
            dayStartMs,
            weekStartMs,
            todaySegments: todaySegmentsOf(segments, dayStartMs, nowMs),
            activeSlotTodayMs: active ? committedMsOf(segments, active.slotId, dayStartMs, nowMs) : 0,
            activeSlotWeekMs: active ? committedMsOf(segments, active.slotId, weekStartMs, nowMs) : 0,
            activeSlotGoalMin: activeSlot?.weeklyGoalMin ?? null,
            lastEndMs:
              segments.reduce((max, seg) => (seg.endMs <= nowMs ? Math.max(max, seg.endMs) : max), 0) || null,
          });
        }
      } catch {
        /* 非 Tauri 环境或读取失败，等广播 */
      }
      unlisten = await listen<MiniState>("ts-state", (e) => {
        setSt(e.payload);
        // 跟随主窗主题（小窗自己没有设置入口）
        if (e.payload.theme) {
          document.documentElement.dataset.theme = e.payload.theme;
          void import("@tauri-apps/api/webviewWindow")
            .then(({ getCurrentWebviewWindow }) =>
              getCurrentWebviewWindow().setTheme(
                e.payload.theme === "paper" || e.payload.theme === "mist" ? "light" : "dark",
              ),
            )
            .catch(() => {});
        }
      });
    })();
    return () => unlisten?.();
  }, []);

  const openMain = async () => {
    try {
      await invoke("show_main");
    } catch {
      /* 非 Tauri 环境忽略 */
    }
  };

  /**
   * 手动拖动窗口：data-tauri-drag-region 只认属性所在的元素本身，
   * 子元素（文字/时间轴）盖住后就拖不动，所以统一在根节点 mousedown 里调系统拖动。
   * 优先走原生命令（不受前端权限影响），失败再退回 JS API。
   * 双击（detail 2）留给「打开主窗口」，按钮不触发拖动。
   */
  const dragStart = (e: ReactMouseEvent) => {
    if (e.button !== 0 || e.detail > 1) return;
    if ((e.target as HTMLElement).closest("button, input, select, a")) return;
    if (!("__TAURI_INTERNALS__" in window)) return;
    e.preventDefault();
    void invoke("start_window_drag").catch(() => {
      void getCurrentWebviewWindow().startDragging().catch(() => {});
    });
  };

  const stop = async () => {
    try {
      await emit("quick-stop"); // 主窗收到后走同一条停止流程（含挂起栈自动恢复）
    } catch {
      /* 非 Tauri 环境忽略 */
    }
  };

  /**
   * 右键菜单：每个方块一个子菜单，里面列出它的全部子项。
   * 必须用原生菜单——窗口只有 280×48，HTML 菜单会被窗口边界裁掉。
   * 所有动作都转发回主窗执行（mini-start / mini-done），迷你条自己不碰状态。
   */
  const openMenu = async (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!("__TAURI_INTERNALS__" in window)) return;
    try {
      const [{ Menu, MenuItem, PredefinedMenuItem, Submenu }, { LogicalPosition }] = await Promise.all([
        import("@tauri-apps/api/menu"),
        import("@tauri-apps/api/dpi"),
      ]);
      type Entry =
        | Awaited<ReturnType<typeof MenuItem.new>>
        | Awaited<ReturnType<typeof PredefinedMenuItem.new>>
        | Awaited<ReturnType<typeof Submenu.new>>;
      const items: Entry[] = [];
      const active = st?.active ?? null;

      if (active) {
        items.push(
          await MenuItem.new({
            text: `● ${active.itemName} · ${fmtDurShort(active.accumulatedMs + Math.max(0, now - active.startMs))}`,
            enabled: false,
          }),
        );
      }

      // 一级 = 方块，二级 = 该方块的全部可见子项
      const slotMenu = st?.slotMenu ?? [];
      if (slotMenu.length) {
        items.push(await PredefinedMenuItem.new({ item: "Separator" }));
        items.push(
          await PredefinedMenuItem.new({ item: "SectionHeader", text: active ? "切换子项" : "开始计时" }),
        );
      }
      for (const slot of slotMenu) {
        const live = slot.items.some((it) => it.state === "active");
        const held = !live && slot.items.some((it) => it.state === "suspended");
        const children: Entry[] = [];
        for (const it of slot.items) {
          if (it.state === "active") {
            children.push(await MenuItem.new({ text: `● ${it.itemName} · 进行中`, enabled: false }));
          } else if (it.state === "suspended") {
            children.push(
              await MenuItem.new({
                text: `⏸ ${it.itemName} · ${fmtDurShort(it.suspendedMs ?? 0)}`,
                action: () => {
                  void emit("mini-start", { slotId: slot.slotId, itemName: it.itemName });
                },
              }),
            );
          } else {
            children.push(
              await MenuItem.new({
                text: it.itemName,
                action: () => {
                  void emit("mini-start", { slotId: slot.slotId, itemName: it.itemName });
                },
              }),
            );
          }
        }
        if (!children.length) {
          children.push(await MenuItem.new({ text: "（没有可计时的子项）", enabled: false }));
        }
        items.push(
          await Submenu.new({
            text: `${live ? "●" : held ? "⏸" : "　"} ${slot.slotName}`,
            items: children,
          }),
        );
      }

      items.push(await PredefinedMenuItem.new({ item: "Separator" }));
      items.push(
        await MenuItem.new({
          text: "打开主窗口",
          action: () => {
            void openMain();
          },
        }),
      );
      items.push(
        await MenuItem.new({
          text: "隐藏迷你条",
          action: () => {
            void invoke("toggle_mini");
          },
        }),
      );

      // 上一次的菜单可能还挂在 Rust 侧，先释放；当前菜单在关闭后由 GC 回收
      void menuRef.current?.close().catch(() => {});
      const menu = await Menu.new({ items });
      menuRef.current = menu;
      await menu.popup(new LogicalPosition(e.clientX, e.clientY));
    } catch {
      /* 非 Tauri 环境 / 菜单创建失败：静默，右键不弹 WebView 默认菜单 */
    }
  };

  const active = st?.active ?? null;
  const stack = st?.stack ?? [];
  const stackTop = stack.length ? stack[stack.length - 1] : null;
  const dayStartMs = st?.dayStartMs ?? startOfDay(now);
  const dayEndMs = dayStartMs + DAY;
  const weekStartMs = st?.weekStartMs ?? startOfWeek(now);
  const elapsed = active ? active.accumulatedMs + Math.max(0, now - active.startMs) : 0;
  // 今日/本周累计：主窗发已落盘部分，迷你条补正在计时的当前段
  const liveMsFrom = (fromMs: number) => (active ? Math.max(0, now - Math.max(active.startMs, fromMs)) : 0);
  const todayLive = active ? (st?.activeSlotTodayMs ?? 0) + liveMsFrom(dayStartMs) : 0;
  const weekLive = active ? (st?.activeSlotWeekMs ?? 0) + liveMsFrom(weekStartMs) : 0;
  const goalMs = active && st?.activeSlotGoalMin ? st.activeSlotGoalMin * 60000 : null;
  const goalPct = goalMs ? Math.min(999, Math.round((weekLive / goalMs) * 100)) : null;
  const idleMs = !active && st?.lastEndMs ? Math.max(0, now - st.lastEndMs) : null;
  const idleLabel = idleMs === null ? "" : idleMs < 60000 ? "<1m" : fmtDurShort(idleMs);
  const accent = active ? st?.slotMenu?.find((s) => s.slotId === active.slotId)?.accent : undefined;
  const longSession = !!active && now - active.startMs >= 90 * 60000;
  const activeNote = active?.note?.trim() ?? "";

  const details = (() => {
    const lines: string[] = [];
    if (active) {
      lines.push(`● ${active.itemName}`);
      lines.push(`${active.slotName} · 开始 ${fmtClock(active.startMs)} · 已计时 ${fmtDurShort(elapsed)}`);
      lines.push(`今日 ${active.slotName} ${fmtDurShort(todayLive)}`);
      lines.push(
        goalMs
          ? `本周 ${fmtDurShort(weekLive)} / ${fmtDurShort(goalMs)} · ${goalPct}%`
          : `本周 ${fmtDurShort(weekLive)}`,
      );
      if (activeNote) lines.push(`备注：${activeNote}`);
    } else {
      lines.push("空闲");
      if (idleMs !== null) lines.push(`已空闲 ${idleLabel}`);
    }
    if (stack.length) {
      lines.push("", `挂起 ${stack.length} 项：`);
      for (const e of [...stack].reverse()) lines.push(`⏸ ${e.itemName} · ${fmtDurShort(e.accumulatedMs)}`);
    }
    lines.push("", "双击打开主窗口 · 右键选择子项");
    return lines.join("\n");
  })();

  // 底部时间轴：今天已落盘的段 + 正在计时的当前段
  const timelineSegments: MiniTimelineSegment[] = [...(st?.todaySegments ?? [])];
  if (active && active.startMs < dayEndMs) {
    const startMs = Math.max(active.startMs, dayStartMs);
    const endMs = Math.min(now, dayEndMs);
    if (endMs > startMs) timelineSegments.push({ startMs, endMs, slotId: active.slotId });
  }

  return (
    <div
      className="minibar"
      title={details}
      onMouseDown={dragStart}
      onDoubleClick={openMain}
      onContextMenu={openMenu}
    >
      <span className="mb-accent" style={{ background: accent ?? "var(--line-strong)" }} />
      <div className="mb-body">
        {active ? (
          <>
            <div className="mb-row">
              <span className="mb-dot" />
              <span className="mb-name" title={details}>
                {active.itemName}
              </span>
              <span className={`mb-time${longSession ? " long" : ""}`} title={details}>
                {fmtDurShort(elapsed)}
              </span>
              <button className="mb-stop" onClick={stop} title="停止（有挂起则自动恢复上一项）">
                ■
              </button>
            </div>
            <div className="mb-sub" title={details}>
              <span className="mb-sub-slot">{active.slotName}</span>
              <span className="mb-sub-dot">·</span>
              <span>今日 {fmtDurShort(todayLive)}</span>
              {activeNote && (
                <>
                  <span className="mb-sub-dot">·</span>
                  <span className="mb-note">✎</span>
                </>
              )}
              {stackTop && (
                <>
                  <span className="mb-sub-dot">·</span>
                  <span className="mb-hold">
                    ⏸ {stackTop.itemName}
                    {stack.length > 1 ? ` +${stack.length - 1}` : ""}
                  </span>
                </>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="mb-row">
              <span className="mb-dot idle" />
              <span className="mb-name muted" title={details}>
                空闲
              </span>
              {idleLabel && (
                <span className="mb-time mb-idle-time" title={details}>
                  {idleLabel}
                </span>
              )}
              <button className="mb-stop open" onClick={openMain} title="打开主窗口">
                ▣
              </button>
            </div>
            {stackTop && (
              <div className="mb-sub" title={details}>
                <span className="mb-hold">⏸ {stackTop.itemName}</span>
                <span className="mb-sub-dot">·</span>
                <span>共 {stack.length} 项挂起</span>
              </div>
            )}
          </>
        )}
      </div>
      <span className="mb-timeline" aria-hidden>
        {timelineSegments.map((seg, i) => {
          const left = Math.max(0, Math.min(1, (seg.startMs - dayStartMs) / DAY));
          const right = Math.max(0, Math.min(1, (seg.endMs - dayStartMs) / DAY));
          const slotAccent = st?.slotMenu?.find((s) => s.slotId === seg.slotId)?.accent ?? "var(--line-strong)";
          return (
            <span
              key={`${seg.slotId}-${seg.startMs}-${i}`}
              className="mb-timeline-seg"
              style={{ left: `${left * 100}%`, width: `${Math.max(0.35, (right - left) * 100)}%`, background: slotAccent }}
            />
          );
        })}
        <span className="mb-timeline-now" style={{ left: `${Math.max(0, Math.min(1, (now - dayStartMs) / DAY)) * 100}%` }} />
      </span>
    </div>
  );
}

import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import type { ActiveTask, Slot } from "../core/types";
import { fmtDurShort } from "../core/format";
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

/** 右键菜单里可一键切换的方块当前项 */
export interface MiniSwitchItem {
  slotId: string;
  slotName: string;
  itemName: string;
}

/** 主窗广播过来的状态（ts-state 事件），迷你条只显示不持有状态 */
export interface MiniState {
  theme?: ThemeName;
  active: Pick<ActiveTask, "slotId" | "slotName" | "itemName" | "startMs" | "accumulatedMs"> | null;
  stack: MiniStackEntry[];
  /** 每个方块当前滚轮停的子项（不含正在计时的方块） */
  switchTo?: MiniSwitchItem[];
  /** 当前方块的子项数 > 1，才允许「完成并归档」 */
  canDone?: boolean;
}

interface MiniSnapshot {
  active: MiniState["active"];
  stack: MiniStackEntry[];
  slots?: Slot[];
}

/** 与 core.currentItem 同一口径：跳过已完成项，夹住滚动下标 */
function currentItemOf(slot: Pick<Slot, "items" | "index">): string {
  const list = slot.items.filter((it) => !it.done);
  const idx = Math.max(0, Math.min(slot.index, list.length - 1));
  return list[idx]?.text ?? "";
}

function switchItemsOf(slots: Slot[], activeSlotId?: string): MiniSwitchItem[] {
  return slots
    .filter((sl) => sl.id !== activeSlotId)
    .map((sl) => ({ slotId: sl.id, slotName: sl.name, itemName: currentItemOf(sl) }))
    .filter((x) => x.itemName);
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
        const snap = await invoke<MiniSnapshot | null>("db_load");
        if (snap) {
          const active = snap.active;
          const activeSlot = active ? snap.slots?.find((s) => s.id === active.slotId) : undefined;
          setSt({
            active,
            stack: snap.stack ?? [],
            // 与主窗广播同一口径：有挂起项的方块从「恢复挂起」进入，不在「切换到」里重复列
            switchTo: switchItemsOf(snap.slots ?? [], active?.slotId).filter(
              (x) => !(snap.stack ?? []).some((e) => e.slotId === x.slotId),
            ),
            canDone: !!activeSlot && activeSlot.items.filter((it) => !it.done).length > 1,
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

  const stop = async () => {
    try {
      await emit("quick-stop"); // 主窗收到后走同一条停止流程（含挂起栈自动恢复）
    } catch {
      /* 非 Tauri 环境忽略 */
    }
  };

  /**
   * 右键菜单：只用「不打开主窗就做不了、或明显更慢」的动作。
   * 必须用原生菜单——窗口只有 280×48，HTML 菜单会被窗口边界裁掉。
   */
  const openMenu = async (e: ReactMouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!("__TAURI_INTERNALS__" in window)) return;
    try {
      const [{ Menu, MenuItem, PredefinedMenuItem }, { LogicalPosition }] = await Promise.all([
        import("@tauri-apps/api/menu"),
        import("@tauri-apps/api/dpi"),
      ]);
      type Entry =
        | Awaited<ReturnType<typeof MenuItem.new>>
        | Awaited<ReturnType<typeof PredefinedMenuItem.new>>;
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

      const switchTo = (st?.switchTo ?? []).filter((x) => x.slotId !== active?.slotId);
      if (switchTo.length) {
        items.push(await PredefinedMenuItem.new({ item: "Separator" }));
        items.push(
          await PredefinedMenuItem.new({ item: "SectionHeader", text: active ? "切换到" : "开始计时" }),
        );
        for (const s of switchTo.slice(0, 8)) {
          items.push(
            await MenuItem.new({
              text: `${s.slotName} · ${s.itemName}`,
              action: () => {
                void emit("mini-switch", s.slotId);
              },
            }),
          );
        }
      }

      const stack = st?.stack ?? [];
      if (stack.length) {
        items.push(await PredefinedMenuItem.new({ item: "Separator" }));
        items.push(
          await PredefinedMenuItem.new({ item: "SectionHeader", text: `恢复挂起（${stack.length}）` }),
        );
        // 最近挂起的排前面（栈顶优先）
        for (const s of [...stack].reverse().slice(0, 6)) {
          items.push(
            await MenuItem.new({
              text: `⏸ ${s.itemName} · ${fmtDurShort(s.accumulatedMs)}`,
              action: () => {
                void emit("mini-resume", s.sessionId);
              },
            }),
          );
        }
      }

      if (active && st?.canDone) {
        items.push(await PredefinedMenuItem.new({ item: "Separator" }));
        items.push(
          await MenuItem.new({
            text: `完成并归档「${active.itemName}」`,
            action: () => {
              void emit("mini-done", { slotId: active.slotId, itemName: active.itemName });
            },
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

  return (
    <div
      className="minibar"
      data-tauri-drag-region
      title="双击打开主窗口 · 右键切换任务"
      onDoubleClick={openMain}
      onContextMenu={openMenu}
    >
      {active ? (
        <>
          <span className="mb-dot" />
          <span className="mb-name" data-tauri-drag-region title={active.itemName}>
            {active.itemName}
          </span>
          <span className="mb-time" data-tauri-drag-region>
            {fmtDurShort(active.accumulatedMs + Math.max(0, now - active.startMs))}
          </span>
          {stack.length > 0 && (
            <span className="mb-stack" title={stack.map((e) => e.itemName).join("、")}>
              ⏸{stack.length}
            </span>
          )}
          <button className="mb-stop" onClick={stop} title="停止（有挂起则自动恢复上一项）">
            ■
          </button>
        </>
      ) : (
        <>
          <span className="mb-dot idle" />
          <span className="mb-name muted" data-tauri-drag-region>
            空闲{stack.length > 0 ? ` · ${stack.length} 项挂起` : ""}
          </span>
          <button className="mb-stop open" onClick={openMain} title="打开主窗口">
            ▣
          </button>
        </>
      )}
    </div>
  );
}

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, emit } from "@tauri-apps/api/event";
import type { ActiveTask } from "../core/types";
import { fmtDurShort } from "../core/format";
import { useNow } from "./hooks";
import type { ThemeName } from "./App";

/** 主窗广播过来的状态（ts-state 事件），迷你条只显示不持有状态 */
export interface MiniState {
  theme?: ThemeName;
  active: Pick<ActiveTask, "slotId" | "slotName" | "itemName" | "startMs" | "accumulatedMs"> | null;
  stack: string[];
}

/**
 * 置顶迷你条：纯粹的「显示器 + 遥控器」。
 * 不持有数据、不落盘——状态来自主窗广播（ts-state），停止指令也转发回主窗执行，
 * 避免两个窗口各持一份内存状态互相覆盖。
 */
export function MiniBar() {
  const [st, setSt] = useState<MiniState | null>(null);
  const now = useNow();

  // 初始状态：直接从数据库取一次；之后靠主窗的 ts-state 广播保持同步
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void (async () => {
      try {
        const snap = await invoke<{ active: MiniState["active"]; stack: { itemName: string }[] } | null>("db_load");
        if (snap) {
          setSt({ active: snap.active, stack: snap.stack.map((e) => e.itemName) });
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

  const active = st?.active ?? null;
  const stackNames = st?.stack ?? [];

  return (
    <div className="minibar" data-tauri-drag-region onDoubleClick={openMain}>
      {active ? (
        <>
          <span className="mb-dot" />
          <span className="mb-name" data-tauri-drag-region title={active.itemName}>
            {active.itemName}
          </span>
          <span className="mb-time" data-tauri-drag-region>
            {fmtDurShort(active.accumulatedMs + Math.max(0, now - active.startMs))}
          </span>
          {stackNames.length > 0 && (
            <span className="mb-stack" title={stackNames.join("、")}>
              ⏸{stackNames.length}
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
            空闲{stackNames.length > 0 ? ` · ${stackNames.length} 项挂起` : ""}
          </span>
          <button className="mb-stop open" onClick={openMain} title="打开主窗口">
            ▣
          </button>
        </>
      )}
    </div>
  );
}

import { invoke } from "@tauri-apps/api/core";
import { fmtDurShort } from "../core/format";
import { useCore, useNow, type UiApi } from "./hooks";
import { tapSlot } from "../store/actions";

/** 迷你条专用的空 UiApi：tapSlot 需要它，但小窗里不打 toast、不弹浮条 */
const miniUi = new Proxy(
  { closeModal() {}, go() {} },
  { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : () => {}) },
) as unknown as UiApi;

/** 置顶迷你条：当前任务 + 时长 + 挂起数 + 停止键；空白处可拖动，双击开主窗 */
export function MiniBar() {
  const c = useCore();
  const now = useNow();
  const active = c.active;
  const stackCount = c.stack.length;

  const openMain = async () => {
    try {
      await invoke("show_main");
    } catch {
      /* 非 Tauri 环境忽略 */
    }
  };

  return (
    <div className="minibar" data-tauri-drag-region onDoubleClick={openMain}>
      {active ? (
        <>
          <span className="mb-dot" />
          <span className="mb-name" data-tauri-drag-region title={active.itemName}>
            {active.itemName}
          </span>
          <span className="mb-time" data-tauri-drag-region>
            {fmtDurShort(active.accumulatedMs + now - active.startMs)}
          </span>
          {stackCount > 0 && (
            <span className="mb-stack" title={c.stack.map((e) => e.itemName).join("、")}>
              ⏸{stackCount}
            </span>
          )}
          <button
            className="mb-stop"
            onClick={() => tapSlot(c, miniUi, active.slotId)}
            title="停止（有挂起则自动恢复上一项）"
          >
            ■
          </button>
        </>
      ) : (
        <>
          <span className="mb-dot idle" />
          <span className="mb-name muted" data-tauri-drag-region>
            空闲{stackCount > 0 ? ` · ${stackCount} 项挂起` : ""}
          </span>
          <button className="mb-stop open" onClick={openMain} title="打开主窗口">
            ▣
          </button>
        </>
      )}
    </div>
  );
}

import { sfx } from "../core/sound";
import { useCore, useNow, useUi } from "./hooks";

/** 撤销条：8 秒窗口只有这里每秒刷新，不影响主界面 */
export function UndoPill() {
  const c = useCore();
  const ui = useUi();
  const now = useNow(500);
  const info = c.peekUndo();
  if (!info) return null;
  const left = Math.max(0, Math.ceil((8000 - (now - info.at)) / 1000));
  if (left <= 0) return null;
  return (
    <button
      className="undo-pill"
      onClick={() => {
        const label = c.undo();
        if (label) {
          sfx.ui();
          ui.toast(`已撤销：${label}`);
        }
      }}
    >
      ⟲ 撤销「{info.label}」（{left}s）
    </button>
  );
}

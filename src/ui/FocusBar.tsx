import { useCore, useNow, useUi } from "./hooks";

/** 专注模式倒计时条：只在有专注段时出现，本地每秒刷新，不拖累整棵树 */
export function FocusBar() {
  const c = useCore();
  const ui = useUi();
  const now = useNow(1000);
  const f = c.focus;
  if (!f) return null;
  const remain = Math.max(0, f.endsAt - now);
  const total = Math.max(1, f.plannedMin * 60_000);
  const pct = Math.min(100, Math.max(0, ((total - remain) / total) * 100));
  const mm = Math.floor(remain / 60_000);
  const ss = Math.floor((remain % 60_000) / 1000);
  return (
    <div className="focus-bar" role="status" aria-label="专注模式">
      <span className="focus-bar-icon">🎯</span>
      <span className="focus-bar-label">
        专注中 · {f.label}
        {f.interruptCount > 0 && <em className="focus-bar-int">打断 {f.interruptCount}</em>}
      </span>
      <span className="focus-bar-track" aria-hidden="true">
        <i style={{ width: `${pct}%` }} />
      </span>
      <b className="focus-bar-time mono">
        {String(mm).padStart(2, "0")}:{String(ss).padStart(2, "0")}
      </b>
      <button
        className="mini"
        onClick={() => {
          const s = c.endFocus(false);
          ui.toast(s ? `已结束专注「${s.label}」` : "专注刚开始，已取消");
        }}
      >
        结束专注
      </button>
    </div>
  );
}

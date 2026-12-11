import { useEffect, useRef, useState } from "react";
import { core } from "../store";
import { fmtClock, fmtDur } from "../core/format";
import { sfx } from "../core/sound";
import { useUi } from "./hooks";

export type PillState =
  | { kind: "backfill"; gapMin?: number; prefillMin?: number; awayStartMs?: number; awayEndMs?: number }
  | { kind: "rollback"; segId: string }
  | null;

const AUTO_HIDE_MS = 9000;

/**
 * 时间校准浮条。
 *  - backfill：把正在计时任务开始时间往前补（忘按开始 / 上一条忘按停）
 *  - rollback：把刚结束那条记录的结束时间往早扣（忘按停）
 * 分钟数支持滚轮、+/-、直接输入。为 0 时按钮置灰，一到正数就点亮并写明动作。
 */
export function AdjustPill({ state, onClose }: { state: Exclude<PillState, null>; onClose: () => void }) {
  const ui = useUi();
  const [min, setMin] = useState(() =>
    state.kind === "backfill" ? Math.max(0, Math.min(240, state.prefillMin ?? 0)) : 0,
  );
  const [borrow, setBorrow] = useState(false);
  const [left, setLeft] = useState(AUTO_HIDE_MS);
  const deadline = useRef(0);
  const paused = useRef(false);

  const isBackfill = state.kind === "backfill";
  // 刚结束的那段无任务离座：可以改成「那段时间在做别的事」，单独记一条
  const away =
    isBackfill && state.awayStartMs != null && state.awayEndMs != null
      ? { from: state.awayStartMs, to: state.awayEndMs }
      : null;
  const seg = isBackfill ? null : core.segments.find((r) => r.id === state.segId) ?? null;
  const maxMin = isBackfill ? 240 : Math.max(0, Math.floor(((seg?.endMs ?? 0) - (seg?.startMs ?? 0)) / 60000) - 1);

  const arm = () => {
    deadline.current = Date.now() + AUTO_HIDE_MS;
  };
  useEffect(() => {
    arm();
    const t = window.setInterval(() => {
      if (paused.current) return; // 鼠标悬停时倒计时完全停住
      const l = deadline.current - Date.now();
      setLeft(Math.max(0, l));
      if (l <= 0) onCloseRef.current();
    }, 200);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // onClose 用 ref 保存，避免 interval 闭包到旧回调
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const enter = () => {
    paused.current = true;
    setLeft(AUTO_HIDE_MS); // 进度条回到满格并停住
  };
  const leave = () => {
    paused.current = false;
    arm(); // 离开后重新计满 9 秒
  };

  const set = (v: number) => {
    setMin(Math.max(0, Math.min(maxMin, v)));
    arm();
  };

  const plan = isBackfill && min > 0 ? core.analyzeBackfill(min, borrow) : null;
  let hint = "";
  let btn = "";
  let warn = false;
  if (isBackfill) {
    const p = min > 0 ? plan : core.analyzeBackfill(0, false);
    if (p) {
      hint = p.hint;
      warn = p.mode !== "free" && p.mode !== "fill_gap";
    }
    // 只要这次操作会改动上一条记录（borrowMin > 0），按钮就明说「划出」，让副作用可见
    btn = min > 0 && plan ? (plan.borrowMin > 0 ? `确认划出 ${plan.effectiveMin}m` : `确认往前补 ${plan.effectiveMin}m`) : "往前补 0m";
  } else if (seg) {
    if (min > 0) hint = `结束时间从 ${fmtClock(seg.endMs)} 扣到 ${fmtClock(Math.max(seg.startMs + 60000, seg.endMs - min * 60000))}`;
    else hint = maxMin > 0 ? `最多可扣回 ${maxMin}m` : "这段太短，无需调整";
    btn = min > 0 ? `确认扣回 ${min}m` : "扣回 0m";
  }
  const showBorrow = isBackfill && min > 0 && !!core.analyzeBackfill(min, false)?.canBorrowOverGap;

  const apply = () => {
    if (min <= 0) return;
    if (isBackfill) {
      const r = core.applyBackfill(min, borrow);
      if (r) {
        sfx.start();
        ui.toast(r.borrowMin > 0 ? `已从「${r.prev!.itemName}」划出 ${r.borrowMin}m` : `开始时间已往前补 ${r.effectiveMin}m`);
      }
    } else {
      const r = core.rollbackEnd(state.segId, min);
      if (r) {
        sfx.stop();
        ui.toast(`已扣回 ${min}m，实计 ${fmtDur(r.endMs - r.startMs)}`);
      }
    }
    onClose();
  };

  return (
    <div
      className="pill show"
      onMouseEnter={enter}
      onMouseLeave={leave}
    >
      <div className="pill-row">
        <span className="pill-text">
          {isBackfill
            ? `「${core.active?.itemName ?? ""}」开始于 ${fmtClock(core.active?.startMs ?? 0)}` +
              (state.kind === "backfill" && state.gapMin ? ` · 距上一段空白 ${state.gapMin} 分钟` : "") +
              (state.kind === "backfill" && state.prefillMin ? ` · 已按离座时长预填` : "")
            : `刚结束「${seg?.itemName ?? ""} ${seg ? fmtDur(seg.endMs - seg.startMs) : ""}」`}
        </span>
        <div className="pill-actions">
          <div className="spinner" title="在数字框上滚动，或直接输入分钟">
            <button onClick={() => { sfx.wheel(); set(min - 1); }}>−</button>
            <input
              type="number"
              min={0}
              max={maxMin}
              value={min}
              onChange={(e) => set(Number(e.target.value) || 0)}
              onKeyDown={(e) => {
                if (e.key === "Enter") apply();
                if (e.key === "ArrowUp") set(min + 1);
                if (e.key === "ArrowDown") set(min - 1);
              }}
              onWheel={(e) => {
                e.currentTarget.blur();
                set(min + (e.deltaY < 0 ? 1 : -1));
              }}
              autoFocus
            />
            <span className="unit">m</span>
            <button onClick={() => { sfx.wheel(); set(min + 1); }}>+</button>
          </div>
          <button className={`pill-btn primary ${min > 0 ? "" : "disabled"}`} disabled={min <= 0} onClick={apply} title={min > 0 ? "" : "先把分钟数调成大于 0"}>
            {btn}
          </button>
          {away && (
            <button
              className="pill-btn"
              onClick={() => { onClose(); ui.openAway(away.from, away.to); }}
              title="那段时间在做别的事：记成一条单独的记录，不动现在的计时"
            >
              做别的…
            </button>
          )}
          <button className="pill-btn" onClick={() => { onClose(); ui.openNote(isBackfill ? "ACTIVE" : state.segId); }}>
            补备注
          </button>
          <button className="pill-btn" onClick={onClose} title="不用调整">
            ×
          </button>
        </div>
      </div>
      <div className={`pill-hint ${warn ? "warn" : ""}`}>
        <span>{hint}</span>
        {showBorrow && (
          <label className="chk">
            <input type="checkbox" checked={borrow} onChange={(e) => { setBorrow(e.target.checked); arm(); }} />
            同时缩减上一条记录
          </label>
        )}
      </div>
      <i className="pill-timer" style={{ transform: `scaleX(${left / AUTO_HIDE_MS})` }} />
    </div>
  );
}

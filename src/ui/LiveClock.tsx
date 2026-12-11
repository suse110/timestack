import { fmtClock, fmtDurShort } from "../core/format";
import { useNow } from "./hooks";

/** 时钟：只让这个小部件每秒重渲染，避免整棵树跟着跳 */
export function LiveClock({ className = "" }: { className?: string }) {
  const now = useNow(1000);
  return <span className={className}>{fmtClock(now)}</span>;
}

/** 正在计时的时长：baseMs 是之前片段累计，startMs 是当前段开始 */
export function LiveDuration({
  startMs,
  baseMs = 0,
  className = "",
}: {
  startMs: number;
  baseMs?: number;
  className?: string;
}) {
  const now = useNow(1000);
  return <span className={className}>{fmtDurShort(baseMs + Math.max(0, now - startMs))}</span>;
}

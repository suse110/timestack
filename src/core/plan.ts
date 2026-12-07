/** 计划输入解析：支持末尾 "14:00" 或 "@14:00"，其余文本作为计划名。
 *  时间非法（小时 > 23 / 分钟 > 59）时按普通文本处理，不误吞内容。 */
export function parsePlanInput(raw: string): { text: string; min: number | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", min: null };

  const m = /^(.*?)\s*@?(\d{1,2}):(\d{2})\s*$/.exec(trimmed);
  if (!m) return { text: trimmed, min: null };

  const h = Number(m[2]);
  const mm = Number(m[3]);
  if (!Number.isFinite(h) || !Number.isFinite(mm) || h > 23 || mm > 59) {
    return { text: trimmed, min: null };
  }

  const text = m[1].trim();
  if (!text) return { text: trimmed, min: null };
  return { text, min: h * 60 + mm };
}

/** 分钟数 → "HH:MM"；null/非法返回空串 */
export function fmtPlanMin(min?: number | null): string {
  if (typeof min !== "number" || !Number.isFinite(min) || min < 0 || min > 1439) return "";
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** 估时分钟 → "30m" / "1h" / "1h30m"；非法返回空串 */
export function fmtEstimate(min?: number | null): string {
  if (typeof min !== "number" || !Number.isFinite(min) || min <= 0) return "";
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h && m) return `${h}h${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/** 毫秒 → 估时样式（向上取整到分钟） */
export function fmtActualMs(ms: number): string {
  return fmtEstimate(Math.round(ms / 60000));
}

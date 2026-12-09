export const MIN = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 本地时区的 YYYY-MM-DD */
export function dateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 备注等“写入时间”：同年显示 MM-DD HH:mm，跨年带年份 */
export function fmtDateTime(ms: number): string {
  const d = new Date(ms);
  const md = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  return d.getFullYear() === new Date().getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

export function fmtDur(ms: number): string {
  const totalMin = Math.floor(Math.max(0, ms) / MIN);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0) return `${h}h ${pad2(m)}m`;
  if (totalMin === 0 && ms >= 1000) return "<1m";
  return `${m}m`;
}

export function fmtDurShort(ms: number): string {
  const sec = Math.floor(Math.max(0, ms) / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${pad2(m % 60)}m`;
}

export function fmtRange(startMs: number, endMs: number): string {
  return `${fmtClock(startMs)}–${fmtClock(endMs)}`;
}

export function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function startOfWeek(ms: number): number {
  const d = new Date(startOfDay(ms));
  const dow = (d.getDay() + 6) % 7; // 周一为一周第一天
  return d.getTime() - dow * DAY;
}

export function addDays(ms: number, days: number): number {
  const d = new Date(ms);
  d.setDate(d.getDate() + days);
  return d.getTime();
}

export function eachDay(startMs: number, endMs: number): number[] {
  const out: number[] = [];
  for (let t = startMs; t < endMs; t = addDays(t, 1)) out.push(t);
  return out;
}

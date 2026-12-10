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

/** 估时输入解析：45 / 45m / 1h / 1h30 / 1h30m / 1.5h。
 *  空串或 0 返回 null（= 不估时）；看不懂的写法也返回 null，由界面提示。 */
export function parseEstimateInput(raw: string): number | null {
  const s = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!s) return null;
  let m = /^(\d{1,2}(?:\.\d+)?)h(?:(\d{1,2})m?)?$/.exec(s);
  if (m) {
    const total = Math.round(Number(m[1]) * 60 + (m[2] ? Number(m[2]) : 0));
    return total > 0 && total < 24 * 60 ? total : null;
  }
  m = /^(\d{1,4})m?$/.exec(s);
  if (m) {
    const total = Number(m[1]);
    return total > 0 && total < 24 * 60 ? total : null;
  }
  return null;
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

/** 清醒时段：08:00–23:00，用于今日容量预警 */
export const WAKING_START_MIN = 8 * 60;
export const WAKING_END_MIN = 23 * 60;

/** 今天还剩多少可支配分钟（本地时间）；已过 23:00 返回 0 */
export function remainingWakingMin(nowMs: number): number {
  const d = new Date(nowMs);
  const nowMin = d.getHours() * 60 + d.getMinutes();
  return Math.max(0, WAKING_END_MIN - Math.max(WAKING_START_MIN, nowMin));
}

/** 超时多久开始标「逾期」：给到点后一点缓冲，避免刚过一分钟就变红 */
export const OVERDUE_GRACE_MIN = 5;

export const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"];

function parseKey(key: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** 日期键加减天数，跨月/跨年由 Date 处理 */
export function addDaysToKey(key: string, days: number): string {
  const d = parseKey(key);
  if (!d) return key;
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 两个本地日期键之间相差的天数（to - from）；解析失败返回 null */
export function daysBetweenKeys(fromKey: string, toKey: string): number | null {
  const a = parseKey(fromKey);
  const b = parseKey(toKey);
  if (!a || !b) return null;
  return Math.round((b.getTime() - a.getTime()) / 86_400_000);
}

/** 毫秒 → 本地日期键（与 format.dateKey 同义，plan 内部用，避免循环依赖） */
function localDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** ISO 星期：1=周一 … 7=周日 */
export function isoWeekdayOfKey(key: string): number {
  const d = parseKey(key);
  if (!d) return 1;
  return ((d.getDay() + 6) % 7) + 1;
}

/** 本周一（本地日期键） */
export function startOfWeekKey(key: string): string {
  return addDaysToKey(key, -(isoWeekdayOfKey(key) - 1));
}

/** 解析「明天 / 周五 / 下周一 / 12-09 / 12月9日」这类日期词；今天 = 0 偏移 */
export function resolveNaturalDate(token: string, todayKey: string): string | null {
  const t = token.trim();
  if (!t) return null;
  if (t === "今天") return todayKey;
  if (t === "明天") return addDaysToKey(todayKey, 1);
  if (t === "后天") return addDaysToKey(todayKey, 2);
  if (t === "大后天") return addDaysToKey(todayKey, 3);

  const wm = /^(下|本)?(?:周|星期)([一二三四五六日天])$/.exec(t);
  if (wm) {
    const weekday = wm[2] === "日" || wm[2] === "天" ? 7 : "一二三四五六".indexOf(wm[2]) + 1;
    if (wm[1] === "下") {
      return addDaysToKey(startOfWeekKey(todayKey), 7 + weekday - 1);
    }
    if (wm[1] === "本") {
      return addDaysToKey(startOfWeekKey(todayKey), weekday - 1);
    }
    const delta = (weekday - isoWeekdayOfKey(todayKey) + 7) % 7;
    return addDaysToKey(todayKey, delta);
  }

  const dm = /^(\d{1,2})[-/.](\d{1,2})$/.exec(t) ?? /^(\d{1,2})月(\d{1,2})[日号]?$/.exec(t);
  if (dm) {
    const month = Number(dm[1]);
    const day = Number(dm[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const now = parseKey(todayKey);
    if (!now) return null;
    const make = (year: number) => {
      const d = new Date(year, month - 1, day);
      if (d.getMonth() !== month - 1 || d.getDate() !== day) return null;
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    };
    const thisYear = make(now.getFullYear());
    if (!thisYear) return null;
    if (thisYear >= todayKey) return thisYear;
    return make(now.getFullYear() + 1);
  }
  return null;
}

/** 从 fromKey 的「下一天」开始找第一个命中的星期；用于完成后生成下一条 */
export function nextOccurrenceKey(weekdays: number[], fromKey: string): string | null {
  const set = new Set(weekdays.filter((n) => Number.isInteger(n) && n >= 1 && n <= 7));
  if (!set.size) return null;
  for (let i = 1; i <= 7; i++) {
    const key = addDaysToKey(fromKey, i);
    if (set.has(isoWeekdayOfKey(key))) return key;
  }
  return null;
}

/** 设置每周重复但还没排日期时：从今天（含）开始找最近的一次 */
export function nextWeekdayOnOrAfter(weekdays: number[], fromKey: string): string | null {
  const set = new Set(weekdays.filter((n) => Number.isInteger(n) && n >= 1 && n <= 7));
  if (!set.size) return null;
  for (let i = 0; i <= 7; i++) {
    const key = addDaysToKey(fromKey, i);
    if (set.has(isoWeekdayOfKey(key))) return key;
  }
  return null;
}

/** 每周重复 → 「每周五」/「每周一、三」 */
export function fmtRecur(recur?: { weekdays: number[] } | null): string {
  if (!recur || !recur.weekdays.length) return "";
  const names = [...new Set(recur.weekdays)]
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 7)
    .sort((a, b) => a - b)
    .map((n) => WEEKDAY_LABELS[n - 1]);
  if (!names.length) return "";
  return `每周${names.join("、")}`;
}

/** 任务的计划开始时间（毫秒）；只排日期没排点返回 null */
export function taskPlanStartMs(task: { plannedDate?: string; plannedMin?: number | null }): number | null {
  if (!task.plannedDate || typeof task.plannedMin !== "number") return null;
  const d = parseKey(task.plannedDate);
  if (!d) return null;
  d.setHours(Math.floor(task.plannedMin / 60), task.plannedMin % 60, 0, 0);
  return d.getTime();
}

/** 逾期：有截止日期时只看截止日期；否则看计划日期 / 今天已过计划开始 + 缓冲。 */
export function isTaskOverdueAt(
  task: { plannedDate?: string; plannedMin?: number | null; dueDate?: string; done: boolean },
  nowMs: number,
): boolean {
  if (task.done) return false;
  const todayKey = localDateKey(nowMs);
  if (task.dueDate) return task.dueDate < todayKey;
  if (!task.plannedDate) return false;
  if (task.plannedDate < todayKey) return true;
  if (task.plannedDate > todayKey) return false;
  const start = taskPlanStartMs(task);
  if (start == null) return false;
  return nowMs >= start + OVERDUE_GRACE_MIN * 60_000;
}

/** 是否该发到点提醒（默认开；显式 false 才关） */
export function reminderEnabled(task: { plannedMin?: number | null; remind?: boolean }): boolean {
  return task.remind !== false && typeof task.plannedMin === "number";
}

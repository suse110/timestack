import type { Alarm, AlarmRepeat } from "./types";
import { pad2 } from "./format";
import { resolveNaturalDate } from "./plan";

const WEEKDAY_CHARS = "一二三四五六日";

function weekdayOfChar(ch: string): number {
  return ch === "日" || ch === "天" ? 7 : WEEKDAY_CHARS.indexOf(ch) + 1;
}

export function minutesToAlarmTime(total: number): string {
  const t = Math.max(0, Math.min(1439, Math.round(total)));
  return `${pad2(Math.floor(t / 60))}:${pad2(t % 60)}`;
}

/** 日期键转成 UTC 天序号，避免本地时区/夏令时影响「每 N 天」计算 */
function dayIndex(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

/** 只看重复规则：这条提醒在指定日期是否应该出现 */
export function alarmRepeatOccursOn(repeat: AlarmRepeat, key: string): boolean {
  if (repeat.kind === "once") return repeat.date === key;
  if (repeat.kind === "daily") return true;
  if (repeat.kind === "interval") {
    const diff = dayIndex(key) - dayIndex(repeat.anchor);
    return diff >= 0 && diff % Math.max(1, repeat.days) === 0;
  }
  const wd = (new Date(`${key}T00:00:00`).getDay() + 6) % 7 + 1;
  return repeat.weekdays.includes(wd);
}

/** 这条提醒在指定日期是否处于启用范围（不看今天有没有已经响过） */
export function alarmOccursOn(alarm: Alarm, key: string): boolean {
  if (!alarm.enabled) return false;
  return alarmRepeatOccursOn(alarm.repeat, key);
}

/** 周期提醒今天该不该响（只看重复规则与去重键；具体到点判断由 checkAlarms 做） */
export function alarmActiveOn(alarm: Alarm, key: string): boolean {
  if (!alarm.enabled || alarm.lastFiredDate === key) return false;
  return alarmOccursOn(alarm, key);
}

export function describeAlarmRepeat(r: AlarmRepeat): string {
  if (r.kind === "once") return "仅一次";
  if (r.kind === "daily") return "每天";
  if (r.kind === "interval") return r.days === 1 ? "每天" : `每 ${r.days} 天`;
  if (r.weekdays.length === 5 && [1, 2, 3, 4, 5].every((d) => r.weekdays.includes(d))) return "工作日";
  return `每周${r.weekdays.slice().sort().map((d) => WEEKDAY_CHARS[d - 1]).join("")}`;
}

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export function alarmRepeatEqual(a: AlarmRepeat, b: AlarmRepeat): boolean {
  if (a.kind === "once") return b.kind === "once" && a.date === b.date;
  if (a.kind === "daily") return b.kind === "daily";
  if (a.kind === "interval") return b.kind === "interval" && a.days === b.days && a.anchor === b.anchor;
  return b.kind === "weekdays" && a.weekdays.length === b.weekdays.length && a.weekdays.every((d) => b.weekdays.includes(d));
}

export function isValidAlarmRepeat(r: AlarmRepeat): boolean {
  if (!r) return false;
  if (r.kind === "once") return DATE_KEY.test(r.date);
  if (r.kind === "daily") return true;
  if (r.kind === "weekdays") {
    return Array.isArray(r.weekdays) && r.weekdays.length > 0 && r.weekdays.every((d) => Number.isInteger(d) && d >= 1 && d <= 7);
  }
  if (r.kind === "interval") {
    return Number.isInteger(r.days) && r.days >= 1 && r.days <= 365 && DATE_KEY.test(r.anchor);
  }
  return false;
}

/**
 * 加任务输入框的提醒语法：`*` 前缀整条作为提醒（不建任务，也不能点击计时）。
 *   *14:30 起来走走          → 今天 14:30，仅一次
 *   *明天 21:00 倒垃圾       → 指定日期，仅一次
 *   *每天 09:00 喝水         → 每天
 *   *每3天 09:00 浇花        → 每 3 天（从今天起算）
 *   *工作日 18:30 下班打卡   → 周一至五
 *   *每周一三五 10:00 站会   → 自选周几
 * 解析失败返回 null（调用方提示用法，不静默吞掉）。
 */
export function parseAlarmInput(raw: string, todayKey: string): Omit<Alarm, "id" | "createdAt"> | null {
  let rest = raw.trim();
  if (!rest.startsWith("*")) return null;
  rest = rest.slice(1).trim();
  if (!rest) return null;

  let repeat: AlarmRepeat = { kind: "once", date: todayKey };

  // 每 N 天：每3天 / 每隔3天
  const intervalMatch = /^每(?:隔)?\s*(\d{1,3})\s*天\s*/.exec(rest);
  if (intervalMatch) {
    const days = Number(intervalMatch[1]);
    if (days < 1 || days > 365) return null;
    repeat = { kind: "interval", days, anchor: todayKey };
    rest = rest.slice(intervalMatch[0].length);
  } else {
    // 重复前缀：每天 / 工作日 / 每周一三五（可多字连写）
    const repMatch = /^(每天|每日|工作日|每周|每星期)([一二三四五六日天]*)\s*/.exec(rest);
    if (repMatch) {
      const word = repMatch[1];
      const chars = repMatch[2];
      if (word === "每天" || word === "每日") {
        repeat = { kind: "daily" };
      } else if (word === "工作日") {
        repeat = { kind: "weekdays", weekdays: [1, 2, 3, 4, 5] };
      } else {
        if (!chars) return null; // 「每周」后面必须跟周几
        const days = [...new Set([...chars].map(weekdayOfChar))].sort();
        if (days.some((d) => d < 1 || d > 7) || !days.length) return null;
        repeat = { kind: "weekdays", weekdays: days };
      }
      rest = rest.slice(repMatch[0].length);
    } else {
      // 一次性日期前缀：今天 / 明天 / 周五 / 下周一 / 12-15 / 12月15日
      const dateMatch = /^(今天|明天|后天|大后天|(?:下|本)?(?:周|星期)[一二三四五六日天]|\d{1,2}(?:[-/月]\d{1,2}[日号]?))\s*/.exec(rest);
      if (dateMatch) {
        const date = resolveNaturalDate(dateMatch[1], todayKey);
        if (!date) return null;
        repeat = { kind: "once", date };
        rest = rest.slice(dateMatch[0].length);
      }
    }
  }

  // 时间：14:30 / 9:00 / 14点30 / 14点半
  const tmMatch = /^(\d{1,2})(?::(\d{2})|点半|点(\d{1,2})?分?|时(?::?(\d{2}))?)\s*/.exec(rest);
  if (!tmMatch) return null;
  const h = Number(tmMatch[1]);
  const m = tmMatch[0].includes("点半")
    ? 30
    : tmMatch[2] != null
      ? Number(tmMatch[2])
      : tmMatch[3] != null && tmMatch[3] !== ""
        ? Number(tmMatch[3])
        : tmMatch[4] != null
          ? Number(tmMatch[4])
          : 0;
  if (h > 23 || m > 59 || (tmMatch[3] === "" && tmMatch[4] == null)) return null;
  rest = rest.slice(tmMatch[0].length);

  const title = rest.trim() || "提醒";
  return { title, minute: h * 60 + m, repeat, enabled: true };
}

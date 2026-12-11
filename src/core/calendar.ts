import type { Task } from "./types";

/** iCalendar 文本里的特殊字符转义 */
function esc(v: string): string {
  return v
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

const WEEK_DAY_CODE = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** 本地墙上时间 → iCalendar 的 floating time（不带 Z，按打开日历的本机时区显示） */
function localStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`;
}

function dateStamp(key: string): string {
  return key.replace(/-/g, "");
}

function utcStamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(
    d.getUTCMinutes(),
  )}${pad(d.getUTCSeconds())}Z`;
}

function eventLines(task: Task, nowMs: number): string[] {
  const lines: string[] = [];
  const push = (t: Task, kind: "plan" | "due") => {
    const startKey = kind === "plan" ? t.plannedDate : t.dueDate;
    if (!startKey) return;
    const timed = kind === "plan" && typeof t.plannedMin === "number";
    const startMs = timed ? new Date(`${startKey}T00:00:00`).getTime() + (t.plannedMin as number) * 60_000 : NaN;
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:${kind}-${t.id}@timestack`);
    lines.push(`DTSTAMP:${utcStamp(nowMs)}`);
    if (timed) {
      const dur = t.estimateMin && t.estimateMin > 0 ? t.estimateMin : 30;
      lines.push(`DTSTART:${localStamp(startMs)}`);
      lines.push(`DTEND:${localStamp(startMs + dur * 60_000)}`);
    } else {
      lines.push(`DTSTART;VALUE=DATE:${dateStamp(startKey)}`);
    }
    lines.push(`SUMMARY:${esc(kind === "due" ? `截止：${t.text}` : t.text)}`);
    const desc = [t.note, t.tags?.length ? `标签：${t.tags.join("、")}` : ""].filter(Boolean).join("\n");
    if (desc) lines.push(`DESCRIPTION:${esc(desc)}`);
    if (t.recur?.weekdays.length) {
      const days = t.recur.weekdays
        .slice()
        .sort((a, b) => a - b)
        .map((d) => WEEK_DAY_CODE[d % 7])
        .join(",");
      lines.push(`RRULE:FREQ=WEEKLY;BYDAY=${days}`);
    }
    if (kind === "plan" && timed && t.remind !== false) {
      lines.push("BEGIN:VALARM");
      lines.push("ACTION:DISPLAY");
      lines.push("TRIGGER:-PT0M");
      lines.push(`DESCRIPTION:${esc(t.text)}`);
      lines.push("END:VALARM");
    }
    lines.push("END:VEVENT");
  };
  if (task.plannedDate) push(task, "plan");
  if (task.dueDate) push(task, "due");
  return lines;
}

/** 把任务导出成 iCalendar（.ics）；只导出有排期或截止日期的任务 */
export function tasksToIcs(tasks: Task[], nowMs = Date.now()): string {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//TimeStack//Tasks//CN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
  ];
  for (const t of tasks) {
    if (!t.plannedDate && !t.dueDate) continue;
    lines.push(...eventLines(t, nowMs));
  }
  lines.push("END:VCALENDAR");
  return `${lines.join("\r\n")}\r\n`;
}

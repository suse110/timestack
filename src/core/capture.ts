import type { Slot, TaskRecur } from "./types";
import { nextWeekdayOnOrAfter, parsePlanInput, resolveNaturalDate } from "./plan";

const CATEGORY_NUM = /^#?(\d{1,3})\s*(?:号\s*|[.、,，:：)）\-]\s*|\s+)(\S.*)$/;
const WEEKDAY_CHARS = "一二三四五六日";

export interface CaptureResult {
  ok: boolean;
  text: string;
  note: string;
  categoryId: string | null;
  plannedDate?: string;
  plannedMin?: number | null;
  /** 末尾 ~30m / ~1h / ~1h30 估出的分钟数 */
  estimateMin?: number;
  /** 末尾 !周五 / !12-12 / !明天 解析出的截止日期（只到天） */
  dueDate?: string;
  /** 末尾「每周五」这类重复规则 */
  recur?: TaskRecur;
  error?: "empty" | "no-slot";
}

function weekdayOfChar(ch: string): number {
  return ch === "日" || ch === "天" ? 7 : WEEKDAY_CHARS.indexOf(ch) + 1;
}

/** 唯一加任务框解析：分类前缀 + 任务名 + 日期/时间/估时/重复 + #备注。 */
export function parseCaptureInput(raw: string, slots: Slot[], todayKey: string): CaptureResult {
  let rest = raw.trim();
  if (!rest) return { ok: false, text: "", note: "", categoryId: null, error: "empty" };

  const notes: string[] = [];
  rest = rest
    .replace(/(?:^|\s)#([^\s#][\s\S]*?)(?=\s+#|$)/g, (_m, n: string) => {
      const clean = n.trim();
      if (clean) notes.push(clean);
      return "";
    })
    .trim();
  if (!rest || /^@?\d{1,2}:\d{2}$/.test(rest)) {
    return { ok: false, text: rest, note: notes.join("\n"), categoryId: null, error: "empty" };
  }

  let plannedDate: string | undefined;
  let plannedMin: number | null | undefined;
  let explicitDate = false;

  // 末尾估时：~30m / ~1h / ~1h30 / ~90m（~ 前缀避免误伤任务名里的数字）
  let estimateMin: number | undefined;
  const estMatch = /(?:^|\s)~(?:(\d{1,2})h(?:(\d{1,2})m?)?|(\d{1,4})m)\s*$/i.exec(rest);
  if (estMatch) {
    const h = estMatch[1] ? Number(estMatch[1]) : 0;
    const m = estMatch[2] ? Number(estMatch[2]) : estMatch[3] ? Number(estMatch[3]) : 0;
    const total = h * 60 + m;
    if (total > 0 && total < 24 * 60) {
      estimateMin = total;
      rest = rest.slice(0, estMatch.index).trim();
    }
  }

  // 末尾截止日期：!周五 / !明天 / !12-12；解析不到就当普通文本，不误吞
  let dueDate: string | undefined;
  const dueMatch = /(?:^|\s)!(\S+)\s*$/.exec(rest);
  if (dueMatch) {
    const date = resolveNaturalDate(dueMatch[1], todayKey);
    if (date) {
      dueDate = date;
      rest = rest.slice(0, dueMatch.index).trim();
    }
  }

  // 先摘末尾时间：`写报告 明天 14:00` 会留下「写报告 明天」，再摘日期
  const timeAtEnd = parsePlanInput(rest);
  if (timeAtEnd.min != null) {
    rest = timeAtEnd.text;
    plannedDate = todayKey;
    plannedMin = timeAtEnd.min;
  }

  // 每周重复：`健身 每周五`（`每周五 14:00` 也能被时间先摘掉）
  let recur: TaskRecur | undefined;
  const recurMatch = /(?:^|\s)每(?:周|星期)([一二三四五六日天])\s*$/.exec(rest);
  if (recurMatch) {
    const weekday = weekdayOfChar(recurMatch[1]);
    if (weekday >= 1 && weekday <= 7) {
      recur = { kind: "weekly", weekdays: [weekday] };
      rest = rest.slice(0, recurMatch.index).trim();
    }
  }

  // 日期词：今天 / 明天 / 后天 / 大后天 / 周五 / 下周一 / 12-09 / 12月9日
  const dateMatch = /(?:^|\s)(今天|明天|后天|大后天|(?:下|本)?(?:周|星期)[一二三四五六日天]|\d{1,2}(?:[-/]\d{1,2}|月\d{1,2}[日号]?))\s*$/.exec(
    rest,
  );
  if (dateMatch) {
    const date = resolveNaturalDate(dateMatch[1], todayKey);
    if (date) {
      rest = rest.slice(0, dateMatch.index).trim();
      plannedDate = date;
      explicitDate = true;
      if (plannedMin == null) plannedMin = null;
    }
  }

  // `写报告 14:00 明天`：日期摘掉后再找一次末尾时间
  if (plannedMin == null) {
    const retry = parsePlanInput(rest);
    if (retry.min != null) {
      rest = retry.text;
      plannedMin = retry.min;
      plannedDate = plannedDate ?? todayKey;
    }
  }

  // 只写了「每周五」没写具体日期：排到最近的一次（时间若已写则保留）
  if (recur && !explicitDate) {
    const next = nextWeekdayOnOrAfter(recur.weekdays, todayKey);
    if (next) {
      plannedDate = next;
      plannedMin = plannedMin ?? null;
    }
  }

  let categoryId: string | null = null;
  const num = CATEGORY_NUM.exec(rest);
  if (num) {
    const no = Number(num[1]);
    if (no < 1 || no > slots.length) {
      return { ok: false, text: rest, note: notes.join("\n"), categoryId: null, error: "no-slot" };
    }
    categoryId = slots[no - 1].id;
    rest = num[2].trim();
  } else {
    const byName = slots.find((s) => rest.startsWith(s.name));
    if (byName) {
      categoryId = byName.id;
      rest = rest.slice(byName.name.length).replace(/^[\s:：,，-]+/, "").trim();
    }
  }

  if (!rest) {
    return {
      ok: false,
      text: rest,
      note: notes.join("\n"),
      categoryId,
      plannedDate,
      plannedMin,
      estimateMin,
      dueDate,
      recur,
      error: "empty",
    };
  }

  return { ok: true, text: rest, note: notes.join("\n"), categoryId, plannedDate, plannedMin, estimateMin, dueDate, recur };
}

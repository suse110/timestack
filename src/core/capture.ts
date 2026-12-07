import type { Slot } from "./types";
import { parsePlanInput } from "./plan";

const CATEGORY_NUM = /^#?(\d{1,3})\s*(?:号\s*|[.、,，:：)）\-]\s*|\s+)(\S.*)$/;

export interface CaptureResult {
  ok: boolean;
  text: string;
  note: string;
  categoryId: string | null;
  plannedDate?: string;
  plannedMin?: number | null;
  /** 末尾 ~30m / ~1h / ~1h30 估出的分钟数 */
  estimateMin?: number;
  error?: "empty" | "no-slot";
}

/** 唯一加任务框解析：分类前缀 + 任务名 + 末尾时间/今天 + #备注。 */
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

  const todayMatch = /(?:^|\s)@?今天\s*$/.exec(rest);
  if (todayMatch) {
    rest = rest.slice(0, todayMatch.index).trim();
    plannedDate = todayKey;
    plannedMin = null;
  } else {
    const parsed = parsePlanInput(rest);
    if (parsed.min != null) {
      rest = parsed.text;
      plannedDate = todayKey;
      plannedMin = parsed.min;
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
    return { ok: false, text: rest, note: notes.join("\n"), categoryId, plannedDate, plannedMin, estimateMin, error: "empty" };
  }

  return { ok: true, text: rest, note: notes.join("\n"), categoryId, plannedDate, plannedMin, estimateMin };
}

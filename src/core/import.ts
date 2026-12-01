import { Slot } from "./types";

export interface ImportRow {
  category: string;
  task: string;
  /** 目标方块 id；`__NEW__:名称` 表示导入时新建 */
  targetSlotId: string;
}

function matchSlot(slots: Slot[], category: string): Slot | null {
  const c = category.trim().toLowerCase();
  if (!c) return null;
  return (
    slots.find((s) => s.name.toLowerCase() === c) ??
    slots.find((s) => s.name.toLowerCase().includes(c) || c.includes(s.name.toLowerCase())) ??
    null
  );
}

/**
 * 解析粘贴的文本：Excel / WPS / 飞书的 Tab 分隔、CSV、Markdown 清单、纯文本都支持。
 * 支持「分类 + 任务」两列，或 [分类] 任务 / 分类: 任务 的写法。
 */
export function parseTasks(raw: string, slots: Slot[]): ImportRow[] {
  const out: ImportRow[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/^[-*•]\s*(\[[ xX]\]\s*)?/, "").trim();
    if (!line) continue;
    let category = "";
    let task = line;

    if (line.includes("\t")) {
      const parts = line.split("\t").map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) [category, task] = [parts[0], parts.slice(1).join(" · ")];
    } else {
      const br = line.match(/^[[【]([^]】]+)[]】]\s*(.+)$/);
      if (br) [, category, task] = br;
      else {
        const sep = line.match(/^([^,，:：]{2,12})[,，:：]\s*(.+)$/);
        if (sep) [, category, task] = sep;
      }
    }
    if (/^(分类|类别|模块|事项)$/.test(category)) continue; // 表头
    const matched = matchSlot(slots, category);
    out.push({
      category,
      task,
      targetSlotId: matched ? matched.id : category ? `__NEW__:${category}` : slots[0]?.id ?? "",
    });
  }
  return out;
}

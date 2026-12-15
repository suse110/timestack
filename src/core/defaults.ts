import type { Snapshot } from "./types";
import { defaultSlots } from "./templates";

// 调色板与子项工厂在 palette.ts（不依赖模板）；这里保留原导出路径，旧导入方不用改
export { PALETTE, item } from "./palette";
// 默认方块定义已经并入 templates.ts 的 BUILTIN_TEMPLATES（工作日），
// defaultSlots 只是它的新鲜副本；保留导出给 emptySnapshot / demo 用
export { defaultSlots };

export function emptySnapshot(): Snapshot {
  return { slots: defaultSlots(), tasks: [], alarms: [], active: null, stack: [], segments: [], sessionSeq: 0 };
}

import type { SubItem } from "./types";

export const PALETTE = [
  { name: "钢青", accent: "#3e84ab", bg: "#1c3747" },
  { name: "冷杉绿", accent: "#4a9472", bg: "#1b382c" },
  { name: "琥珀黄", accent: "#cc9b34", bg: "#3e3014" },
  { name: "陶土红", accent: "#bd6161", bg: "#3d2022" },
  { name: "靛紫灰", accent: "#7e6db0", bg: "#2b243f" },
  { name: "铜橙", accent: "#cc7c3b", bg: "#3f2716" },
  { name: "暖石灰", accent: "#7d8896", bg: "#272c33" },
  { name: "海盐青", accent: "#4d828a", bg: "#1c3034" },
  { name: "苔藓绿", accent: "#6f8f59", bg: "#25311e" },
];

let seq = 0;
export const item = (text: string, source: SubItem["source"] = "manual"): SubItem => ({
  id: `I${++seq}_${Math.random().toString(36).slice(2, 7)}`,
  text,
  done: false,
  source,
  createdAt: Date.now(),
});

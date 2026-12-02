import { Slot, Snapshot, SubItem } from "./types";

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

function slot(id: string, name: string, p: number, items: string[], isMajor = false): Slot {
  return {
    id,
    name,
    accent: PALETTE[p].accent,
    accentBg: PALETTE[p].bg,
    isMajor,
    weeklyGoalMin: null,
    spread: "none",
    items: items.map((t) => item(t)),
    index: 0,
  };
}

export function defaultSlots(): Slot[] {
  return [
    slot("dev", "核心研发", 0, ["写代码", "调试排错", "Code Review", "编译验证"], true),
    slot("design", "方案文档", 1, ["技术方案", "看数据手册", "写文档"], true),
    slot("interrupt", "临时答疑", 2, ["同事答疑", "回急消息", "帮忙查 Bug", "接电话"]),
    slot("meeting", "会议同步", 3, ["周会站会", "需求评审", "对齐进度", "1对1沟通"]),
    slot("study", "学习充电", 4, ["看技术书", "源码精读", "记笔记", "英语阅读"]),
    slot("lab", "实验板测", 5, ["抓波形", "烧录验证", "焊板飞线", "跑压测"]),
    slot("chore", "杂务事务", 6, ["提单审批", "写周报", "整理环境", "收发邮件"]),
    slot("rest", "休息放空", 7, ["起身走动", "喝水咖啡", "午休吃饭"]),
  ];
}

export function emptySnapshot(): Snapshot {
  return { slots: defaultSlots(), active: null, stack: [], segments: [], sessionSeq: 0 };
}

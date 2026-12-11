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

/**
 * 默认方块的粒度原则（拆分方向交给用户自己选，这里只管「记什么」）：
 *  1. 方块 = 周报里想单独看到的一行（今天核心研发 3h、会议 1.5h…），只到「工作类别」这一层。
 *  2. 子项只放「一天内真的会主动切过去单独计时」的并发任务——日历上存在的会（周会/评审）、
 *     随时插进来的事（回消息/答疑）、有名字的活（写周报）。切换才有意义。
 *  3. 干活过程中的动作（编译、烧录、抓波形、飞线……）不记录：它们从属于所在方块的一段计时，
 *     没人会想看「本周编译验证 47 分钟」。这类方块只留 1~2 个子项甚至 0 个，点按开始/结束就够。
 */
export function defaultSlots(): Slot[] {
  return [
    // 主线工作：子项是「本周手头的具体任务名」，用户每周自己改（Quick 加任务也默认进这里）
    slot("dev", "核心研发", 0, ["主线开发", "修 Bug / 技术债"], true),
    slot("design", "方案文档", 1, ["写方案 / 文档", "调研读手册"]),
    // 插进来的事：这才是打断栈真正的用户
    slot("interrupt", "临时答疑", 2, ["同事答疑", "回消息", "临时电话"]),
    slot("meeting", "会议同步", 3, ["周会", "评审 / 对齐", "1对1"]),
    slot("lab", "实验板测", 5, ["上板调试"]),
    slot("study", "学习充电", 4, ["看技术书", "源码 / 课程", "英语阅读"]),
    slot("chore", "杂务事务", 6, ["写周报", "邮件 / 审批", "整理环境"]),
    slot("rest", "休息放空", 7, ["起身走动", "喝水咖啡", "午休"]),
  ];
}

export function emptySnapshot(): Snapshot {
  return { slots: defaultSlots(), tasks: [], alarms: [], active: null, stack: [], segments: [], sessionSeq: 0 };
}

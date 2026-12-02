import { defaultSlots, PALETTE } from "./defaults";
import type { Slot } from "./types";

export interface Template {
  name: string;
  /** 内置模板不可删除 */
  builtin: boolean;
  slots: Slot[];
}

function mk(name: string, colorIdx: number, items: string[], isMajor = false): Slot {
  const p = PALETTE[colorIdx % PALETTE.length];
  return {
    id: `t_${name}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    accent: p.accent,
    accentBg: p.bg,
    isMajor,
    weeklyGoalMin: null,
    spread: "none",
    items: items.map((text) => ({ id: `ti_${Math.random().toString(36).slice(2, 8)}`, text, done: false, source: "manual" as const, createdAt: Date.now() })),
    index: 0,
  };
}

export const BUILTIN_TEMPLATES: Template[] = [
  { name: "工作日", builtin: true, slots: defaultSlots() },
  {
    name: "休息日",
    builtin: true,
    slots: [
      mk("休息放空", 7, ["睡懒觉", "刷手机", "发呆放空", "午休"]),
      mk("家务生活", 6, ["打扫卫生", "买菜做饭", "洗衣收纳", "缴费办事"]),
      mk("学习充电", 4, ["看技术书", "记笔记", "刷课程", "英语阅读"]),
      mk("运动健康", 8, ["跑步", "力量训练", "散步", "拉伸"]),
      mk("娱乐放松", 5, ["游戏", "看剧", "听音乐", "和朋友玩"]),
      mk("个人项目", 0, ["TimeStack 开发", "开源贡献", "折腾硬件", "写博客"], true),
    ],
  },
  {
    name: "学习模式",
    builtin: true,
    slots: [
      mk("课程学习", 0, ["看视频课", "听直播课", "跟练代码"], true),
      mk("作业练习", 3, ["做题", "写作业", "实验报告"]),
      mk("复习巩固", 4, ["整理笔记", "背诵记忆", "错题复盘"]),
      mk("阅读输入", 1, ["教材", "论文", "技术文章"]),
      mk("答疑讨论", 2, ["问老师", "同学讨论", "群里提问"]),
      mk("休息放空", 7, ["起身走动", "喝水", "午休"]),
    ],
  },
];

export function isWeekend(now = Date.now()): boolean {
  const dow = new Date(now).getDay();
  return dow === 0 || dow === 6;
}

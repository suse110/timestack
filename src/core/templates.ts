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
      mk("休息放空", 7, ["睡懒觉", "午休"]),
      mk("家务生活", 6, ["买菜做饭", "打扫收纳", "缴费办事"]),
      mk("学习充电", 4, ["看技术书", "个人项目"]),
      mk("运动健康", 8, ["跑步", "力量训练", "散步"]),
      mk("娱乐放松", 5, ["游戏 / 看剧", "朋友聚会"]),
    ],
  },
  {
    name: "学习模式",
    builtin: true,
    slots: [
      mk("课程学习", 0, ["看课", "跟练"], true),
      mk("作业练习", 3, ["做题", "实验报告"]),
      mk("复习巩固", 4, ["整理笔记", "错题复盘"]),
      mk("阅读输入", 1, ["教材", "论文 / 文章"]),
      mk("答疑讨论", 2, ["问老师", "同学讨论"]),
      mk("休息放空", 7, ["起身走动", "午休"]),
    ],
  },
];

export function isWeekend(now = Date.now()): boolean {
  const dow = new Date(now).getDay();
  return dow === 0 || dow === 6;
}

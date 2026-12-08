import { defaultSlots } from "./defaults";
import { dateKey, startOfDay } from "./format";
import { nextWeekdayOnOrAfter } from "./plan";
import type { ActiveTask, Segment, Snapshot, Task } from "./types";

const MIN = 60000;
const HOUR = 60 * MIN;

/**
 * 演示模式数据：只放在内存里，用来展示任务、计划、计时和报表。
 * 时间都相对当前时刻生成，保证打开演示时「今天」就有内容。
 */
export function demoSnapshot(now = Date.now()): Snapshot {
  const slots = defaultSlots();
  const dayStart = startOfDay(now);
  const today = dateKey(now);
  const yesterday = startOfDay(now) - 24 * HOUR;
  const tomorrowKey = dateKey(now + 24 * HOUR);
  const friday = nextWeekdayOnOrAfter([5], today) ?? today;

  const task = (input: Partial<Task> & { id: string; text: string }): Task => ({
    categoryId: null,
    done: false,
    createdAt: now - 3 * HOUR,
    ...input,
  });

  const bugTask = task({
    id: "demo-task-bug",
    text: "修登录 Bug",
    categoryId: "dev",
    plannedDate: today,
    plannedMin: null,
    estimateMin: 90,
    done: true,
    doneAt: now - 2 * HOUR,
    actualMs: 80 * MIN,
  });

  const tasks: Task[] = [
    task({
      id: "demo-task-plan",
      text: "整理本周计划",
      categoryId: "dev",
      plannedDate: today,
      plannedMin: null,
      estimateMin: 30,
    }),
    task({
      id: "demo-task-review",
      text: "评审接口设计",
      categoryId: "design",
      plannedDate: today,
      plannedMin: 14 * HOUR / MIN,
      estimateMin: 60,
    }),
    bugTask,
    task({
      id: "demo-task-long",
      text: "把季度评审的所有接口文档和验收标准重新梳理一遍并给出结论",
      categoryId: "design",
      plannedDate: today,
      plannedMin: null,
      estimateMin: 120,
    }),
    task({
      id: "demo-task-tomorrow",
      text: "整理下周迭代范围",
      categoryId: "dev",
      plannedDate: tomorrowKey,
      plannedMin: null,
      estimateMin: 45,
    }),
    task({
      id: "demo-task-recur",
      text: "每周复盘",
      categoryId: "chore",
      plannedDate: friday,
      plannedMin: 16 * HOUR / MIN,
      estimateMin: 45,
      recur: { kind: "weekly", weekdays: [5] },
    }),
    task({
      id: "demo-task-inbox",
      text: "预约牙医",
      categoryId: null,
      estimateMin: 20,
    }),
  ];

  const segments: Segment[] = [];
  let seq = 1;
  const add = (startMs: number, endMs: number, slotId: string, itemName: string, note = "") => {
    if (endMs <= startMs) return;
    const slot = slots.find((s) => s.id === slotId);
    segments.push({
      id: `demo-seg-${seq++}`,
      startMs,
      endMs,
      slotId,
      slotName: slot?.name ?? slotId,
      itemName,
      sessionId: `demo-session-${seq}`,
      note,
    });
  };

  // 今天：从最近 6 小时里切出几段；早于今天 0 点的部分自动裁掉
  const spanStart = Math.max(dayStart, now - 6 * HOUR);
  if (now > spanStart + 30 * MIN) {
    const unit = (now - spanStart - 18 * MIN) / 5;
    add(spanStart, spanStart + unit * 1.2, "dev", "主线开发", "演示数据：先处理登录问题");
    add(spanStart + unit * 1.2, spanStart + unit * 1.45, "rest", "喝水咖啡");
    add(spanStart + unit * 1.45, spanStart + unit * 3.1, "design", "写方案 / 文档");
    add(spanStart + unit * 3.1, spanStart + unit * 3.9, "meeting", "评审 / 对齐");
    add(spanStart + unit * 3.9, now - 18 * MIN, "dev", "修 Bug / 技术债");
  }

  // 昨天和前天：完整工作日，方便切到「洞察」看周/月报表
  for (const [day, label] of [
    [yesterday, "昨天"],
    [yesterday - 24 * HOUR, "前天"],
  ] as [number, string][]) {
    add(day + 9 * HOUR, day + 11 * HOUR + 30 * MIN, "dev", "主线开发", `${label}的沉浸开发`);
    add(day + 11 * HOUR + 30 * MIN, day + 12 * HOUR, "rest", "喝水咖啡");
    add(day + 12 * HOUR, day + 13 * HOUR, "rest", "午休");
    add(day + 13 * HOUR, day + 16 * HOUR, "design", "写方案 / 文档", `${label}整理方案`);
    add(day + 16 * HOUR, day + 17 * HOUR + 30 * MIN, "study", "源码 / 课程");
    add(day + 18 * HOUR, day + 19 * HOUR, "rest", "下班散步");
  }

  segments.sort((a, b) => a.startMs - b.startMs);

  const active: ActiveTask = {
    slotId: "dev",
    slotName: "核心研发",
    itemName: "主线开发",
    sessionId: "demo-session-active",
    startMs: now - 18 * MIN,
    accumulatedMs: 0,
    note: "",
  };

  return {
    slots,
    tasks,
    active,
    stack: [],
    segments,
    sessionSeq: 30,
  };
}

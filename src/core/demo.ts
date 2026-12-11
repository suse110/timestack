import { defaultSlots } from "./defaults";
import { dateKey, startOfDay } from "./format";
import { nextWeekdayOnOrAfter } from "./plan";
import type { ActiveTask, Alarm, FocusSession, Segment, Snapshot, StackEntry, Task } from "./types";

const MIN = 60000;
const HOUR = 60 * MIN;

/**
 * 演示模式数据：只放在内存里，用来展示任务、标签、检查清单、依赖、专注、
 * 提醒、计划、计时、挂起栈和报表。时间都相对当前时刻生成，保证打开演示时「今天」就有内容。
 */
export function demoSnapshot(now = Date.now()): Snapshot {
  const slots = defaultSlots();
  const dayStart = startOfDay(now);
  const today = dateKey(now);
  const yesterday = startOfDay(now) - 24 * HOUR;
  const tomorrowKey = dateKey(now + 24 * HOUR);
  const friday = nextWeekdayOnOrAfter([5], today) ?? today;
  const nowMin = new Date(now).getHours() * 60 + new Date(now).getMinutes();

  const task = (input: Partial<Task> & { id: string; text: string }): Task => ({
    categoryId: null,
    done: false,
    createdAt: now - 3 * HOUR,
    ...input,
  });

  /** 检查清单小工具：done 的项带上完成时间 */
  const checks = (prefix: string, items: [string, boolean][]): NonNullable<Task["checklist"]> =>
    items.map(([text, done], i) => ({
      id: `${prefix}-ck-${i + 1}`,
      text,
      done,
      doneAt: done ? now - (items.length - i) * 12 * MIN : undefined,
    }));

  const focusTask = task({
    id: "demo-task-focus",
    text: "主线开发",
    categoryId: "dev",
    plannedDate: today,
    plannedMin: null,
    estimateMin: 120,
    tags: ["Q4", "项目 Apollo"],
    checklist: checks("demo-task-focus", [
      ["理清登录失败路径", true],
      ["补回归用例", false],
      ["写修复说明", false],
    ]),
    note: "演示数据：正在按日志排查登录失败。可以点任务名停止计时。",
    noteAt: now - 20 * MIN,
  });

  const reviewTask = task({
    id: "demo-task-review",
    text: "评审接口设计",
    categoryId: "design",
    plannedDate: today,
    plannedMin: 14 * HOUR / MIN,
    estimateMin: 60,
    tags: ["Q4", "评审"],
    checklist: checks("demo-task-review", [
      ["接口清单", true],
      ["错误码约定", false],
      ["幂等性说明", false],
      ["回滚方案", false],
    ]),
    note: "演示数据：等后端把错误码表补全。",
    noteAt: now - 90 * MIN,
  });

  const publishTask = task({
    id: "demo-task-publish",
    text: "发布方案",
    categoryId: "design",
    plannedDate: today,
    plannedMin: 15 * 60 + 30,
    estimateMin: 45,
    tags: ["发布", "项目 Apollo"],
    checklist: checks("demo-task-publish", [
      ["灰度比例", true],
      ["回滚步骤", false],
    ]),
  });

  const deployTask = task({
    id: "demo-task-deploy",
    text: "部署上线",
    categoryId: "dev",
    plannedDate: today,
    plannedMin: 17 * HOUR / MIN,
    estimateMin: 45,
    tags: ["发布", "Q4"],
    dependsOn: [reviewTask.id, publishTask.id],
    note: "演示数据：依赖「评审接口设计」和「发布方案」，完成前不能开始计时。",
    noteAt: now - 80 * MIN,
  });

  const longTask = task({
    id: "demo-task-long",
    text: "把季度评审的所有接口文档和验收标准重新梳理一遍并给出结论",
    categoryId: "design",
    plannedDate: today,
    plannedMin: null,
    estimateMin: 120,
    tags: ["Q4", "文档"],
    checklist: checks("demo-task-long", [
      ["收集旧文档", true],
      ["补验收标准", false],
      ["输出结论", false],
    ]),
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
    tags: ["修复", "项目 Apollo"],
    checklist: checks("demo-task-bug", [
      ["复现", true],
      ["修复", true],
      ["验证", true],
    ]),
  });

  const overdueTask = task({
    id: "demo-task-overdue",
    text: "补上周的测试报告",
    categoryId: "chore",
    plannedDate: dateKey(now - 24 * HOUR),
    plannedMin: null,
    estimateMin: 30,
    tags: ["清理"],
    createdAt: now - 30 * HOUR,
  });

  const dueOnlyTask = task({
    id: "demo-task-due",
    text: "交体检预约表",
    categoryId: null,
    dueDate: today,
    estimateMin: 15,
    tags: ["生活"],
    createdAt: now - 5 * HOUR,
  });

  const tasks: Task[] = [
    focusTask,
    task({
      id: "demo-task-plan",
      text: "整理本周计划",
      categoryId: "dev",
      plannedDate: today,
      plannedMin: null,
      estimateMin: 30,
      tags: ["计划"],
    }),
    reviewTask,
    publishTask,
    deployTask,
    longTask,
    bugTask,
    overdueTask,
    dueOnlyTask,
    task({
      id: "demo-task-tomorrow",
      text: "整理下周迭代范围",
      categoryId: "dev",
      plannedDate: tomorrowKey,
      plannedMin: null,
      estimateMin: 45,
      tags: ["计划", "Q4"],
    }),
    task({
      id: "demo-task-recur",
      text: "每周复盘",
      categoryId: "chore",
      plannedDate: friday,
      plannedMin: 16 * HOUR / MIN,
      estimateMin: 45,
      dueDate: friday,
      recur: { kind: "weekly", weekdays: [5] },
      tags: ["复盘"],
      checklist: checks("demo-task-recur", [
        ["本周完成", true],
        ["下周重点", false],
        ["风险项", false],
      ]),
    }),
    task({
      id: "demo-task-inbox",
      text: "预约牙医",
      categoryId: null,
      estimateMin: 20,
      tags: ["生活"],
    }),
    task({
      id: "demo-task-jira",
      text: "修复导出 CSV 乱码",
      categoryId: "dev",
      estimateMin: 60,
      jiraKey: "DEMO-42",
      tags: ["Jira", "修复"],
      note: "https://example.com/browse/DEMO-42",
      noteAt: now - 2 * HOUR,
      createdAt: now - 4 * HOUR,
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
    add(spanStart + unit * 3.9, now - 18 * MIN, "dev", "修 Bug / 技术债", "演示数据：登录问题定位");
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
    itemName: focusTask.text,
    taskId: focusTask.id,
    sessionId: "demo-session-active",
    startMs: now - 18 * MIN,
    accumulatedMs: 12 * MIN,
    note: "演示数据：正在修登录问题，随时可以点任务行停止。",
    noteAt: now - 10 * MIN,
    attachments: [],
  };

  // 挂起栈：两个不同方块的事项，用来演示「点挂起项恢复 / 关闭」
  const stack: StackEntry[] = [
    {
      slotId: "interrupt",
      slotName: "临时答疑",
      itemName: "同事答疑",
      sessionId: "demo-stack-1",
      accumulatedMs: 12 * MIN,
      suspendedAt: now - 22 * MIN,
      note: "演示数据：先挂着，等主线开发告一段落再回去。",
      noteAt: now - 22 * MIN,
    },
    {
      slotId: "design",
      slotName: "方案文档",
      itemName: "写方案 / 文档",
      sessionId: "demo-stack-2",
      accumulatedMs: 35 * MIN,
      suspendedAt: now - 40 * MIN,
      note: "演示数据：评审材料写了一半。",
      noteAt: now - 40 * MIN,
    },
  ];

  // 专注：进行中的一段 + 今天/昨天的历史，专注条和汇总都立刻有内容
  const focusStart = Math.max(dayStart, now - 10 * MIN);
  const focus = {
    startedAt: focusStart,
    endsAt: focusStart + 25 * MIN,
    plannedMin: 25,
    taskId: focusTask.id,
    label: focusTask.text,
    interruptCount: 1,
  };

  const focusSessions: FocusSession[] = [
    {
      id: "demo-focus-y1",
      label: "源码阅读",
      startedAt: yesterday + 10 * HOUR,
      endedAt: yesterday + 10 * HOUR + 45 * MIN,
      plannedMin: 45,
      interruptCount: 1,
      completed: true,
    },
    {
      id: "demo-focus-y2",
      label: "写方案",
      startedAt: yesterday + 15 * HOUR,
      endedAt: yesterday + 15 * HOUR + 25 * MIN,
      plannedMin: 25,
      interruptCount: 0,
      completed: true,
    },
  ];
  if (now - dayStart > 90 * MIN) {
    focusSessions.push({
      id: "demo-focus-t1",
      label: "处理登录问题",
      taskId: focusTask.id,
      startedAt: now - 90 * MIN,
      endedAt: now - 60 * MIN,
      plannedMin: 30,
      interruptCount: 2,
      completed: false,
    });
  }

  // 提醒：一条待会就响的一次性提醒 + 每天 / 工作日 / 指定日期
  const soonMinute = (nowMin + 1) % 1440;
  const alarms: Alarm[] = [
    {
      id: "demo-alarm-soon",
      title: "演示提醒：起来走走",
      minute: soonMinute,
      repeat: { kind: "once", date: soonMinute > nowMin ? today : tomorrowKey },
      enabled: true,
      createdAt: now - 6 * HOUR,
    },
    {
      id: "demo-alarm-water",
      title: "喝水",
      minute: 10 * HOUR / MIN,
      repeat: { kind: "daily" },
      enabled: true,
      createdAt: now - 36 * HOUR,
    },
    {
      id: "demo-alarm-report",
      title: "收尾写日报",
      minute: 18 * 60 + 30,
      repeat: { kind: "weekdays", weekdays: [1, 2, 3, 4, 5] },
      enabled: true,
      createdAt: now - 36 * HOUR,
    },
    {
      id: "demo-alarm-review",
      title: "带电脑去评审",
      minute: 9 * 60 + 30,
      repeat: { kind: "once", date: tomorrowKey },
      enabled: true,
      createdAt: now - 4 * HOUR,
    },
    {
      id: "demo-alarm-plant",
      title: "浇花",
      minute: 20 * 60,
      repeat: { kind: "interval", days: 3, anchor: today },
      enabled: true,
      createdAt: now - 20 * HOUR,
    },
  ];

  return {
    slots,
    tasks,
    alarms,
    active,
    stack,
    segments,
    sessionSeq: 30,
    focus,
    focusSessions,
  };
}

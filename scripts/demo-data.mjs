// 大批量演示数据生成器：默认 10 万条时间记录，用来压测界面、报表和存库。
//
// 数据以「自动备份」的形式落到本机备份目录，在 设置 → 数据 → 自动备份 里点「恢复」即可切过去。
// 恢复前程序会自动把当前数据备份一份（列表最上面），随时可以退回来；期间也可以从这份备份再恢复出来。
//
// 用法：
//   node scripts/demo-data.mjs --install            生成并装入本机备份目录（界面里直接能恢复）
//   node scripts/demo-data.mjs --out D:\demo.json   只生成文件，不碰程序数据
//   node scripts/demo-data.mjs --segments 20000 --days 400 --install
//
// 参数：--segments（默认 100000）--tasks（3000）--alarms（40）--days（1667）--seed（20261212）
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const raw = argv[i + 1];
  return raw === undefined || raw.startsWith("--") ? true : raw;
};
const num = (name, fallback) => {
  const v = Number(arg(name, fallback));
  return Number.isFinite(v) && v > 0 ? Math.round(v) : fallback;
};

const TOTAL = num("segments", 100_000);
const TASK_COUNT = num("tasks", 3_000);
const ALARM_COUNT = num("alarms", 40);
const DAYS = num("days", 1_667);
const SEED = num("seed", 20_261_212);
const INSTALL = argv.includes("--install");
const OUT = arg("out", null);

// 固定种子的伪随机：同一个 seed 每次生成同样的数据，方便复现
let seed = SEED;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const chance = (p) => rnd() < p;

const dayStartOf = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const dateKey = (ms) => {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

/** 方块口径跟真实默认一致（报表、周目标、今日计划都按这些 id 走） */
const SLOT_DEFS = [
  {
    id: "dev",
    name: "核心研发",
    accent: "#3e84ab",
    accentBg: "#1c3747",
    isMajor: true,
    weight: 30,
    items: ["主线开发", "修 Bug / 技术债", "代码评审", "写单元测试", "联调接口"],
  },
  {
    id: "design",
    name: "方案文档",
    accent: "#4a9472",
    accentBg: "#1b382c",
    weight: 13,
    items: ["写方案 / 文档", "调研读手册", "画流程图", "整理评审材料"],
  },
  {
    id: "interrupt",
    name: "临时答疑",
    accent: "#cc9b34",
    accentBg: "#3e3014",
    weight: 14,
    items: ["同事答疑", "回消息", "临时电话", "处理线上告警"],
  },
  {
    id: "meeting",
    name: "会议同步",
    accent: "#bd6161",
    accentBg: "#3d2022",
    weight: 12,
    items: ["周会", "评审 / 对齐", "1对1", "客户沟通"],
  },
  {
    id: "lab",
    name: "实验板测",
    accent: "#cc7c3b",
    accentBg: "#3f2716",
    weight: 6,
    items: ["上板调试", "烧录验证", "抓波形"],
  },
  {
    id: "study",
    name: "学习充电",
    accent: "#7e6db0",
    accentBg: "#2b243f",
    weight: 8,
    items: ["看技术书", "源码 / 课程", "英语阅读"],
  },
  {
    id: "chore",
    name: "杂务事务",
    accent: "#7d8896",
    accentBg: "#272c33",
    weight: 9,
    items: ["写周报", "邮件 / 审批", "整理环境"],
  },
  {
    id: "rest",
    name: "休息放空",
    accent: "#4d828a",
    accentBg: "#1c3034",
    weight: 8,
    items: ["起身走动", "喝水咖啡", "午休", "下班散步"],
  },
];

const NOTES = [
  "先看日志再定位",
  "等后端补错误码表",
  "这段被打断两次",
  "把结论写进周报",
  "顺手清了一个告警",
  "中途接了个电话",
  "查文档花了更久",
  "把用例补完再收工",
  "先记一下，回头复盘",
];

const now = Date.now();
const slots = SLOT_DEFS.map((s, i) => ({
  id: s.id,
  name: s.name,
  accent: s.accent,
  accentBg: s.accentBg,
  isMajor: !!s.isMajor,
  size: s.isMajor ? "large" : "normal",
  weeklyGoalMin: i === 0 ? 1200 : null,
  spread: "none",
  items: s.items.map((text, j) => ({
    id: `demo-${s.id}-${j + 1}`,
    text,
    done: false,
    source: "manual",
    createdAt: now - (DAYS - 1) * DAY,
  })),
  index: i,
}));

const totalWeight = SLOT_DEFS.reduce((n, s) => n + s.weight, 0);
const pickSlot = () => {
  let r = rnd() * totalWeight;
  for (const s of SLOT_DEFS) {
    r -= s.weight;
    if (r <= 0) return s;
  }
  return SLOT_DEFS[0];
};

/** 时长分布：多数是十几分钟的切换，少数是长块 */
const durationMin = () => {
  const r = rnd();
  if (r < 0.7) return int(3, 12);
  if (r < 0.95) return int(12, 30);
  return int(30, 70);
};

const segments = [];
// 一天最多塞得下 48 段左右（7:00 到 23:00，含切换间隔）：按这个上限反推需要覆盖多少天
const perDay = Math.max(1, Math.min(48, Math.ceil(TOTAL / DAYS)));
const days = Math.max(1, Math.ceil(TOTAL / perDay));
const firstDay = dayStartOf(now) - (days - 1) * DAY;
let seq = 0;

for (let d = 0; d < days && segments.length < TOTAL; d++) {
  const base = firstDay + d * DAY;
  const isToday = d === days - 1;
  // 今天只补到「刚才」，避免出现未来时间；其余日子到 23:00
  const limit = isToday ? now - 2 * MIN : base + 23 * HOUR + 30 * MIN;
  // 今天从「10 小时前」开始，凌晨测试也能有几段，但不会早于今天 0 点
  let cursor = isToday ? Math.max(base, Math.min(base + 6 * HOUR, now - 10 * HOUR)) : base + 6 * HOUR + int(0, 50) * MIN;
  let made = 0;

  while (made < perDay && segments.length < TOTAL) {
    // 午休：12:00 之后到这里就跳过一小时
    const noon = base + 12 * HOUR;
    if (cursor >= noon && cursor < noon + HOUR && chance(0.8)) cursor = noon + HOUR + int(0, 20) * MIN;

    const slot = pickSlot();
    const itemName = pick(slot.items);
    const startMs = cursor;
    const endMs = startMs + durationMin() * MIN;
    if (endMs > limit) break;

    seq += 1;
    segments.push({
      id: `demo-seg-${seq}`,
      startMs,
      endMs,
      slotId: slot.id,
      slotName: slot.name,
      itemName,
      sessionId: `demo-session-${seq}`,
      note: chance(0.06) ? pick(NOTES) : "",
      noteAt: chance(0.06) ? endMs : undefined,
    });
    // 偶尔停得久一点（倒水、聊两句），其余时候几乎连续
    cursor = endMs + (chance(0.1) ? int(8, 25) : int(0, 4)) * MIN;
    made += 1;
  }
}

// 万一今天装不下预定条数（凌晨生成时常见），把差额均匀分到整段历史里：
// 挑距离相等的若干条长记录对半切开，条数补齐、跨度不变、也不会重叠
const deficit = TOTAL - segments.length;
if (deficit > 0) {
  const stride = Math.max(2, Math.floor(segments.length / (deficit + 1)));
  // 从后往前切，前面的下标不会被打乱
  for (let k = deficit; k >= 1; k--) {
    let i = Math.min(segments.length - 2, k * stride);
    while (i > 0 && segments[i].endMs - segments[i].startMs < 8 * MIN) i -= 1;
    const s = segments[i];
    if (!s || s.endMs - s.startMs < 8 * MIN) continue;
    const mid = s.startMs + Math.round((s.endMs - s.startMs) / 2 / MIN) * MIN;
    seq += 1;
    segments.splice(i + 1, 0, {
      ...s,
      id: `demo-seg-${seq}`,
      sessionId: `demo-session-${seq}`,
      startMs: mid,
      note: "",
      noteAt: undefined,
    });
    s.endMs = mid;
  }
}
segments.sort((a, b) => a.startMs - b.startMs);
segments.sort((a, b) => a.startMs - b.startMs);

// —— 任务：待办 / 计划 / 完成 / 逾期 / 重复，用来压任务面板与今日计划 ——
const TASK_TEXTS = [
  "整理接口文档", "修登录超时", "补回归用例", "写发布方案", "对齐验收标准",
  "看板卡住的问题", "优化列表渲染", "把报表导成 CSV", "清理历史告警", "复盘上周线上问题",
  "给新人讲架构", "预约体检", "交报销单", "整理会议纪要", "推进灰度发布",
  "补埋点", "压测下单链路", "确认库存同步", "改文案错字", "回客户邮件",
];
const TAGS = ["Q4", "项目 Apollo", "评审", "发布", "修复", "文档", "生活", "长期"];

const tasks = [];
for (let i = 0; i < TASK_COUNT; i++) {
  const id = `demo-task-${i + 1}`;
  const createdAt = now - int(1, 540) * DAY - int(0, 10) * HOUR;
  const slot = chance(0.2) ? null : pick(SLOT_DEFS);
  const done = chance(0.55);
  const task = {
    id,
    text: `${pick(TASK_TEXTS)}${i % 7 === 0 ? ` #${i + 1}` : ""}`,
    categoryId: slot ? slot.id : null,
    createdAt,
    done,
  };
  // 排期：逾期、今天、明天、未来都有
  if (chance(0.55)) {
    const offset = done ? -int(1, 120) : pick([-int(1, 30), 0, 0, 0, 1, 2, int(3, 40)]);
    task.plannedDate = dateKey(dayStartOf(now) + offset * DAY);
    task.plannedMin = chance(0.6) ? int(8, 21) * 60 + int(0, 1) * 30 : null;
  }
  if (chance(0.12)) task.dueDate = dateKey(dayStartOf(now) + int(-10, 30) * DAY);
  if (chance(0.6)) task.estimateMin = pick([15, 20, 30, 45, 60, 90, 120, 180]);
  if (chance(0.35)) task.tags = [...new Set([pick(TAGS), pick(TAGS)])];
  if (chance(0.03)) task.recur = { kind: "weekly", weekdays: [1, 3, 5] };
  if (chance(0.15)) {
    const n = int(2, 5);
    task.checklist = Array.from({ length: n }, (_, k) => ({
      id: `${id}-ck-${k + 1}`,
      text: pick(["理清现状", "补用例", "写说明", "找人对齐", "验证结果"]),
      done: done ? true : k === 0,
      doneAt: done ? createdAt + int(1, 48) * HOUR : undefined,
    }));
  }
  if (chance(0.1)) {
    task.note = "演示数据：这条备注用来检查长文本排版与换行。";
    task.noteAt = createdAt + int(1, 30) * HOUR;
  }
  if (done) {
    task.doneAt = createdAt + int(1, 30) * DAY;
    task.actualMs = int(10, 300) * MIN;
  }
  tasks.push(task);
}

// —— 提醒：少量即可，太多会到点一起响 ——
const alarms = Array.from({ length: ALARM_COUNT }, (_, i) => {
  const kind = i % 4;
  return {
    id: `demo-alarm-${i + 1}`,
    title: pick(["起来走走", "喝水", "收尾写日报", "带电脑去评审", "浇花", "接孩子", "提交周报"]),
    minute: int(0, 23) * 60 + int(0, 59),
    repeat:
      kind === 0
        ? { kind: "daily" }
        : kind === 1
          ? { kind: "weekdays", weekdays: [1, 2, 3, 4, 5] }
          : kind === 2
            ? { kind: "interval", days: int(2, 7), anchor: dateKey(now) }
            : { kind: "once", date: dateKey(dayStartOf(now) + int(1, 20) * DAY) },
    enabled: chance(0.7),
    createdAt: now - int(1, 300) * DAY,
  };
});

// —— 专注记录：让「洞察」里的专注统计也有数据 ——
const focusSessions = Array.from({ length: 1_200 }, (_, i) => {
  const startedAt = now - int(1, DAYS) * DAY + int(9, 20) * HOUR;
  const plannedMin = pick([25, 30, 45, 60, 90]);
  const ran = chance(0.75) ? plannedMin : int(5, plannedMin - 1);
  return {
    id: `demo-focus-${i + 1}`,
    label: pick(["主线开发", "写方案", "读源码", "补用例", "整理文档"]),
    startedAt,
    endedAt: startedAt + ran * MIN,
    plannedMin,
    interruptCount: int(0, 3),
    completed: ran >= plannedMin,
  };
});

const snapshot = {
  slots,
  tasks,
  alarms,
  active: null,
  stack: [],
  segments,
  sessionSeq: seq + 100,
  focus: null,
  focusSessions,
};

const json = JSON.stringify(snapshot);
const summary = `方块 ${slots.length} · 任务 ${tasks.length} · 记录 ${segments.length} 段 · 提醒 ${alarms.length} · 专注 ${focusSessions.length}`;
const span = `${dateKey(segments[0].startMs)} → ${dateKey(segments[segments.length - 1].startMs)}`;

let target = OUT ? String(OUT) : null;
if (INSTALL) {
  const appData = process.env.APPDATA;
  if (!appData) {
    console.error("找不到 %APPDATA%，请用 --out 指定输出文件");
    process.exit(1);
  }
  const dir = join(appData, "dev.zem.timestack", "backups", "owner");
  mkdirSync(dir, { recursive: true });
  // 文件名必须是 b-<时间戳>-<方块>-<任务>-<记录>-<提醒>.json，程序才认
  target = join(dir, `b-${Date.now()}-${slots.length}-${tasks.length}-${segments.length}-${alarms.length}.json`);
}
if (!target) {
  console.log(summary);
  console.log(`时间跨度：${span}`);
  console.log(`未写入：加 --install 装进本机备份目录，或用 --out <文件> 指定输出位置`);
  process.exit(0);
}

mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, json);
console.log(summary);
console.log(`时间跨度：${span}`);
console.log(`文件大小：${(Buffer.byteLength(json) / 1024 / 1024).toFixed(1)} MB`);
console.log(`已写入：${target}`);
if (INSTALL) {
  console.log("");
  console.log("下一步：打开程序 → 设置 → 数据 → 自动备份，点最上面那份（记录数最多）→ 恢复。");
  console.log("恢复前程序会自动把当前数据备份一份，想退回来再恢复那一份即可。");
}

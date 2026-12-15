import { PALETTE, item } from "./palette";
import type { Slot } from "./types";

export interface Template {
  name: string;
  /** 代码里的内置兜底模板（非桌面 / 模板目录读不到时使用）；桌面版默认模板已放进模板目录里的文件，可删可恢复 */
  builtin: boolean;
  /** 来自模板目录（当前数据目录下的 templates，默认 %APPDATA%\timestack\templates）的文件名，例如 `工作日.json`；应用内保存的模板没有这个字段 */
  file?: string;
  slots: Slot[];
}

/** 模板目录里的一个模板文件（后端 templates_list 返回） */
export interface TemplateFile {
  file: string;
  content: string;
}

/**
 * 外部模板格式（放当前数据目录下的 `templates\*.json`，默认 `%APPDATA%\timestack\templates\*.json`，或点「导入模板文件…」）：
 *
 * ```json
 * {
 *   "name": "备考周",
 *   "slots": [
 *     { "name": "课程学习", "items": ["看课", "跟练"], "color": "钢青", "major": true },
 *     { "name": "作业练习", "items": "做题\n实验报告" },
 *     "运动健康"
 *   ]
 * }
 * ```
 *
 * - name：模板名（必填，不能省略）
 * - slots 每项可以是字符串（方块名，子项默认同名）或对象：
 *   - name：方块名（必填）
 *   - items：子项，字符串数组或按换行分隔的字符串；省略 = 用方块名当唯一子项
 *   - color：调色板名字（钢青/冷杉绿/琥珀黄/陶土红/靛紫灰/铜橙/暖石灰/海盐青/苔藓绿）或 #rrggbb；省略按顺序取色
 *   - major：true = 大格方块（等同 size: "large"）
 *   - size：normal / wide（2×1）/ tall（1×2）/ large（2×2），可选
 *   - spread：none / h / v（子项拆成横排 / 竖排小方块），可选
 * 其余未知字段忽略，方便手写时加注释性字段。单个文件只放一个模板。
 */
export function parseTemplateFile(fileName: string, text: string): { template?: Template; error?: string } {
  const cleanText = text.replace(/^\uFEFF/, "");
  let raw: unknown;
  try {
    raw = JSON.parse(cleanText);
  } catch (e) {
    return { error: `不是合法的 JSON：${e instanceof Error ? e.message : String(e)}` };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "顶层必须是 { \"name\": ..., \"slots\": [...] } 对象" };
  }
  const obj = raw as Record<string, unknown>;
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!name) return { error: "缺少模板名称：顶层必须有非空的 name 字段（不能省略，也不会用文件名代替）" };
  const rawSlots = obj.slots;
  if (!Array.isArray(rawSlots) || rawSlots.length === 0) {
    return { error: "slots 必须是非空数组" };
  }
  if (rawSlots.length > 60) return { error: "方块太多了（最多 60 个）" };
  const slots: Slot[] = [];
  for (let i = 0; i < rawSlots.length; i++) {
    const entry = rawSlots[i];
    let slotName = "";
    let rawItems: unknown = undefined;
    let rawColor: unknown = undefined;
    let rawSize: unknown = undefined;
    let rawSpread: unknown = undefined;
    let major = false;
    if (typeof entry === "string") {
      slotName = entry.trim();
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      const s = entry as Record<string, unknown>;
      slotName = typeof s.name === "string" ? s.name.trim() : "";
      rawItems = s.items;
      rawColor = s.color;
      rawSize = s.size;
      rawSpread = s.spread;
      major = s.major === true || s.isMajor === true;
    } else {
      return { error: `第 ${i + 1} 个方块格式不对：应为名称字符串或 { name, items } 对象` };
    }
    if (!slotName) return { error: `第 ${i + 1} 个方块缺少名称` };

    let itemTexts: string[] = [];
    if (Array.isArray(rawItems)) {
      itemTexts = rawItems.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
    } else if (typeof rawItems === "string") {
      itemTexts = rawItems.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    } else if (rawItems !== undefined && rawItems !== null) {
      return { error: `方块「${slotName}」的 items 必须是字符串数组或换行分隔的字符串` };
    }
    if (!itemTexts.length) itemTexts = [slotName];
    if (itemTexts.length > 100) return { error: `方块「${slotName}」的子项太多了（最多 100 条）` };

    let palette = PALETTE[i % PALETTE.length];
    if (typeof rawColor === "string" && rawColor.trim()) {
      const c = rawColor.trim();
      const named = PALETTE.find((p) => p.name === c);
      if (named) palette = named;
      else if (/^#[0-9a-fA-F]{6}$/.test(c)) palette = { name: c, accent: c, bg: `${c}22` };
      else if (/^#[0-9a-fA-F]{3}$/.test(c)) {
        const full = `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}`;
        palette = { name: full, accent: full, bg: `${full}22` };
      } else {
        return { error: `方块「${slotName}」的 color 无法识别：${c}（可用调色板名或 #rrggbb）` };
      }
    }

    let size: NonNullable<Slot["size"]>;
    if (rawSize === "normal" || rawSize === "wide" || rawSize === "tall" || rawSize === "large") {
      size = rawSize;
    } else if (rawSize !== undefined && rawSize !== null) {
      return { error: `方块「${slotName}」的 size 只能是 normal / wide / tall / large` };
    } else {
      size = major ? "large" : "normal";
    }
    let spread: Slot["spread"];
    if (rawSpread === "none" || rawSpread === "h" || rawSpread === "v") {
      spread = rawSpread;
    } else if (rawSpread !== undefined && rawSpread !== null) {
      return { error: `方块「${slotName}」的 spread 只能是 none / h / v` };
    } else {
      spread = "none";
    }

    slots.push({
      id: `tpl_${i}_${Math.random().toString(36).slice(2, 7)}`,
      name: slotName,
      accent: palette.accent,
      accentBg: palette.bg,
      isMajor: major || size === "large",
      size,
      weeklyGoalMin: null,
      spread,
      items: itemTexts.map((t) => item(t)),
      index: 0,
    });
  }
  return { template: { name, builtin: false, file: fileName, slots } };
}

/** 内置模板的方块蓝图：用调色板序号描述，每次构建都生成新的 id */
interface SlotDef {
  /** 固定 id 只给默认工作台（工作日）用：emptySnapshot 和旧数据靠这些 id 认出「核心研发」等方块 */
  id?: string;
  name: string;
  colorIdx: number;
  items: string[];
  major?: boolean;
  size?: Slot["size"];
  spread?: Slot["spread"];
}

function buildSlot(def: SlotDef): Slot {
  const p = PALETTE[def.colorIdx % PALETTE.length];
  return {
    id: def.id ?? `t_${def.name}_${Math.random().toString(36).slice(2, 6)}`,
    name: def.name,
    accent: p.accent,
    accentBg: p.bg,
    isMajor: def.major ?? false,
    ...(def.size ? { size: def.size } : {}),
    weeklyGoalMin: null,
    spread: def.spread ?? "none",
    items: def.items.map((t) => item(t)),
    index: 0,
  };
}

function buildSlots(defs: SlotDef[]): Slot[] {
  return defs.map(buildSlot);
}

/**
 * 默认工作台的方块（工作日模板）：
 * 粒度原则（拆分方向交给用户自己选，这里只管「记什么」）：
 *  1. 方块 = 周报里想单独看到的一行（今天核心研发 3h、会议 1.5h…），只到「工作类别」这一层。
 *  2. 子项只放「一天内真的会主动切过去单独计时」的并发任务——日历上存在的会（周会/评审）、
 *     随时插进来的事（回消息/答疑）、有名字的活（写周报）。切换才有意义。
 *  3. 干活过程中的动作（编译、烧录、抓波形、飞线……）不记录：它们从属于所在方块的一段计时，
 *     没人会想看「本周编译验证 47 分钟」。这类方块只留 1~2 个子项甚至 0 个，点按开始/结束就够。
 */
const WORKDAY_SLOTS: SlotDef[] = [
  // 主线工作：子项是「本周手头的具体任务名」，用户每周自己改（Quick 加任务也默认进这里）
  { id: "dev", name: "核心研发", colorIdx: 0, items: ["主线开发", "修 Bug / 技术债"], major: true },
  { id: "design", name: "方案文档", colorIdx: 1, items: ["写方案 / 文档", "调研读手册"] },
  // 插进来的事：这才是打断栈真正的用户
  { id: "interrupt", name: "临时答疑", colorIdx: 2, items: ["同事答疑", "回消息", "临时电话"] },
  { id: "meeting", name: "会议同步", colorIdx: 3, items: ["周会", "评审 / 对齐", "1对1"] },
  { id: "lab", name: "实验板测", colorIdx: 5, items: ["上板调试"] },
  { id: "study", name: "学习充电", colorIdx: 4, items: ["看技术书", "源码 / 课程", "英语阅读"] },
  { id: "chore", name: "杂务事务", colorIdx: 6, items: ["写周报", "邮件 / 审批", "整理环境"] },
  { id: "rest", name: "休息放空", colorIdx: 7, items: ["起身走动", "喝水咖啡", "午休"] },
];

const RESTDAY_SLOTS: SlotDef[] = [
  { name: "休息放空", colorIdx: 7, items: ["睡懒觉", "午休"] },
  { name: "家务生活", colorIdx: 6, items: ["买菜做饭", "打扫收纳", "缴费办事"] },
  { name: "学习充电", colorIdx: 4, items: ["看技术书", "个人项目"] },
  { name: "运动健康", colorIdx: 8, items: ["跑步", "力量训练", "散步"] },
  { name: "娱乐放松", colorIdx: 5, items: ["游戏 / 看剧", "朋友聚会"] },
];

const STUDY_SLOTS: SlotDef[] = [
  { name: "课程学习", colorIdx: 0, items: ["看课", "跟练"], major: true },
  { name: "作业练习", colorIdx: 3, items: ["做题", "实验报告"] },
  { name: "复习巩固", colorIdx: 4, items: ["整理笔记", "错题复盘"] },
  { name: "阅读输入", colorIdx: 1, items: ["教材", "论文 / 文章"] },
  { name: "答疑讨论", colorIdx: 2, items: ["问老师", "同学讨论"] },
  { name: "休息放空", colorIdx: 7, items: ["起身走动", "午休"] },
];

/** 默认工作台方块（工作日模板的新鲜副本） */
export function defaultSlots(): Slot[] {
  return buildSlots(WORKDAY_SLOTS);
}

/**
 * 真实生效的内置模板定义。桌面上会被写成模板目录里的 .json 文件（首次启动生成），
 * 用户可以随便改、删；删掉后可在设置里点「恢复默认模板」重新生成。
 * 这里的代码定义只在模板目录不可用时兜底（浏览器预览 / 冒烟测试）。
 */
export const BUILTIN_TEMPLATES: Template[] = [
  { name: "工作日", builtin: true, slots: buildSlots(WORKDAY_SLOTS) },
  { name: "休息日", builtin: true, slots: buildSlots(RESTDAY_SLOTS) },
  { name: "学习模式", builtin: true, slots: buildSlots(STUDY_SLOTS) },
];

function paletteNameOf(slot: Slot): string {
  const named = PALETTE.find((p) => p.accent.toLowerCase() === slot.accent.toLowerCase());
  return named ? named.name : slot.accent;
}

/** 把内置模板序列化成外部模板文件内容（name 必填；方块只留可读的必要字段） */
export function templateToFileContent(t: Template): string {
  const slots = t.slots.map((s) => {
    const out: Record<string, unknown> = {
      name: s.name,
      items: s.items.filter((it) => !it.done).map((it) => it.text),
      color: paletteNameOf(s),
    };
    if (s.size && s.size !== "normal") out.size = s.size;
    else if (s.isMajor) out.major = true;
    if (s.spread && s.spread !== "none") out.spread = s.spread;
    return out;
  });
  return `${JSON.stringify({ name: t.name, slots }, null, 2)}\n`;
}

/** 首次启动要写进模板目录的默认模板文件（工作日.json / 休息日.json / 学习模式.json） */
export function builtinTemplateFiles(): TemplateFile[] {
  return BUILTIN_TEMPLATES.map((t) => ({ file: `${t.name}.json`, content: templateToFileContent(t) }));
}

/** 这个文件名是不是默认模板文件（用于在设置页标「默认」） */
export function isBuiltinTemplateFile(fileName: string | undefined): boolean {
  if (!fileName) return false;
  const lower = fileName.toLowerCase();
  return BUILTIN_TEMPLATES.some((t) => `${t.name}.json`.toLowerCase() === lower);
}

export function isWeekend(now = Date.now()): boolean {
  const dow = new Date(now).getDay();
  return dow === 0 || dow === 6;
}

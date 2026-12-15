import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { core, getStorageError, initStore, isStale, onStorageError, persistNow } from "../store";
import { demoSnapshot } from "../core/demo";
import { DEFAULT_AI_CONFIG } from "../core/ai/config";
import { DAY, dateKey, fmtDur, fmtDurShort, startOfDay, startOfWeek } from "../core/format";
import { fmtPlanMin, fmtRecur, taskPlanStartMs } from "../core/plan";
import { parseCaptureInput } from "../core/capture";
import { describeAlarmRepeat, minutesToAlarmTime, parseAlarmInput } from "../core/alarms";
import { APP_CATEGORIES, type AppRule } from "../core/appUsage";
import { isSoundEnabled, setSoundEnabled, sfx, unlockSound } from "../core/sound";
import { UiContext, useCore, useNow, useUi, type CtxItem, type UiApi } from "./hooks";
import { TileGrid } from "./Tile";
import { TodayView } from "./TodayView";
import { TaskPanel } from "./TaskPanel";
import { Reports } from "./Reports";
import { AdjustPill, type PillState } from "./AdjustPill";
import { readSettingsRaw, writeSettingsRaw, flushSettings } from "./settingsStore";
import { getAuthToken, isTauri, OWNER_ID } from "../account";
import { presence } from "./presence";
import { Modals, type IdleBucket, type IdleChoice, type ModalState } from "./Modals";
import { saveText } from "./save";
import { DayRibbon } from "./DayRibbon";
import { HelpPanel } from "./HelpPanel";
import { FamilyAccounts } from "./FamilyAccounts";
import { ReminderCard } from "./ReminderCard";
import { AlarmCard, AlarmEditor } from "./AlarmCard";
import { FocusBar } from "./FocusBar";
import { LiveClock, LiveDuration } from "./LiveClock";
import { UndoPill } from "./UndoPill";
import { TimeField, timeToMinutes } from "./DateTimeFields";
import type { AlarmRepeat, Task, Snapshot } from "../core/types";
import {
  longPressSlot,
  markTaskDoneAction,
  suspendActiveAction,
  tapItemSlot,
  tapSlot,
  tapTaskAction,
} from "../store/actions";
import { buildRangeReport, resolveRange } from "../core/report";
import {
  BUILTIN_TEMPLATES,
  builtinTemplateFiles,
  isBuiltinTemplateFile,
  isWeekend,
  parseTemplateFile,
  type Template,
  type TemplateFile,
} from "../core/templates";
import { DEFAULT_TILE_SWIPE, TILE_SWIPE_LABELS, type TileSwipeAction, type TileSwipeMap } from "./tileConfig";
import { PALETTE, item } from "../core/defaults";

/** 调 Tauri 命令（只在 isTauri() 为真后调用） */
async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/** 把默认模板写进模板目录（overwrite=false 只在首次运行时播种；true = 恢复默认模板） */
async function seedDefaultTemplates(overwrite: boolean): Promise<string[]> {
  if (!isTauri()) return [];
  return invokeTauri<string[]>("templates_seed_defaults", { files: builtinTemplateFiles(), overwrite });
}

type View = "grid" | "today" | "reports";
type Layout = "normal" | "asym";
/** 可选主题：石墨（默认）/ 午夜蓝 / 暖纸（浅）/ 晨雾（浅） */
export type ThemeName = "graphite" | "midnight" | "paper" | "mist";
/** 手机外屏手势可绑定的动作 */
export type GestureAction = "tap" | "next" | "prev" | "note" | "menu" | "none";
/** 点按 / 双击 / 三击 / 左右滑的行为分配 */
export interface GestureMap {
  single: GestureAction;
  double: GestureAction;
  triple: GestureAction;
  left: GestureAction;
  right: GestureAction;
}
export const GESTURE_ACTION_LABELS: Record<GestureAction, string> = {
  tap: "开始/停止",
  next: "下一项",
  prev: "上一项",
  note: "备注",
  menu: "菜单",
  none: "无",
};
const DEFAULT_GESTURES: GestureMap = { single: "tap", double: "none", triple: "none", left: "none", right: "note" };

/** 手机外屏保存模板时传来的纯数据 → 完整模板方块（配色/ID 由桌面补全） */
function buildTemplateSlots(raw: unknown): Template["slots"] {
  if (!Array.isArray(raw)) return [];
  const out: Template["slots"] = [];
  for (const [i, value] of raw.slice(0, 60).entries()) {
    const o = (value ?? {}) as Record<string, unknown>;
    const name = String(o.name ?? "").trim().slice(0, 40);
    if (!name) continue;
    const p = PALETTE[i % PALETTE.length];
    const lines = Array.isArray(o.items)
      ? o.items.map((x) => String(x).trim()).filter(Boolean).slice(0, 200)
      : [];
    const goal = Number(o.weeklyGoalMin);
    out.push({
      id: `tpl_${Date.now().toString(36)}_${i}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      accent: typeof o.accent === "string" ? o.accent : p.accent,
      accentBg: typeof o.accentBg === "string" ? o.accentBg : p.bg,
      isMajor: !!o.isMajor,
      wide: !o.isMajor && !!o.wide,
      size: o.size === "wide" || o.size === "tall" || o.size === "large" || o.size === "normal" ? o.size : o.isMajor ? "large" : o.wide ? "wide" : "normal",
      weeklyGoalMin: Number.isFinite(goal) && goal > 0 ? Math.round(goal) : null,
      spread: o.spread === "h" || o.spread === "v" ? o.spread : "none",
      items: (lines.length ? lines : [name]).map((text) => item(text)),
      index: 0,
    });
  }
  return out;
}

interface Settings {
  sound: boolean;
  layout: Layout;
  /** 方块最小宽度（px）：网格按窗口宽度自动决定列数 */
  tileMinWidth: number;
  /** 方块左右滑动作（桌面端） */
  tileSwipe: TileSwipeMap;
  /** 每日计划容量（分钟），默认 480 = 8 小时 */
  dailyCapacityMin: number;
  /** 桌面版开机自启动，默认开启 */
  autoStart: boolean;
  /** 主题 */
  theme: ThemeName;
  ai: typeof DEFAULT_AI_CONFIG;
  /** 用户保存的自定义模板（内置模板不在这里） */
  userTemplates: Template[];
  /** 勾选启用的模板：出现在顶栏快速切换和自动切换的可选项里 */
  enabledTemplates: string[];
  /** 模板目录里已经见过（自动启用过）的文件名：新放进目录的模板自动启用一次，用户取消勾选后不再反复启用 */
  seenTemplateFiles: string[];
  /** 按星期自动切换：工作日与周末分别用哪个模板名 */
  autoTemplate: { enabled: boolean; weekday: string; weekend: string };
  /** 上次自动应用模板的日期，避免一天内反复重置 */
  lastAutoDate: string;
  /** 离座检测：键鼠无输入超过阈值，归来后弹「这段时间怎么算」（仅桌面版生效） */
  idle: { enabled: boolean; thresholdMin: number; lastChoice?: { choice: IdleChoice; bucket: IdleBucket } };
  /** 长时提醒：当前任务连续运行超过阈值后发系统通知 + 界面横幅，之后每过一个周期再提醒一次 */
  longRun: { enabled: boolean; thresholdMin: number };
  /** 免打扰：这个时段内提醒只弹卡不响铃 */
  quietHours: { enabled: boolean; start: number; end: number };
  /** 手机外屏：局域网 HTTP+WS 服务（桌面为唯一数据源，手机只显示和发轻量指令） */
  companion: {
    enabled: boolean;
    port: number;
    columns: number;
    stopHoldMs: number;
    startHoldMs: number;
    gestures: GestureMap;
  };
  /** 补时浮条：距上一段空白超过阈值才自动弹（分钟，0 = 从不自动弹） */
  backfill: { thresholdMin: number };
  /** 程序使用记录：轮询前台程序与窗口标题，用于报表统计（仅桌面版） */
  appUsage: { enabled: boolean; recordTitles: boolean };
  /** 程序分类覆盖表：exe 文件名 → 分类 id；优先于内置规则 */
  appRules: AppRule[];
  /** Jira Cloud 只读导入：分配给我的工单同步为任务；token 只存本地，不进任何广播 */
  jira: { baseUrl: string; email: string; token: string };
  /** 全局快捷键（可在设置里改；本机生效，改完立即重新注册） */
  hotkeys: { toggleMain: string; toggleMini: string; stop: string; quickSwitch: string };
  /** 快速切换面板：默认执行后保持打开，方便连着切好几项 */
  switchPanel: { autoClose: boolean };
}

/** 离座归来后至少离开这么久才弹窗询问（比检测阈值更长，避免几分钟的小停顿也弹） */
const IDLE_ASK_MIN = 5;

const DEFAULT_SETTINGS: Settings = {
  sound: true,
  layout: "normal",
  tileMinWidth: 200,
  tileSwipe: { ...DEFAULT_TILE_SWIPE },
  dailyCapacityMin: 480,
  autoStart: true,
  theme: "graphite",
  ai: DEFAULT_AI_CONFIG,
  userTemplates: [],
  enabledTemplates: ["工作日"],
  seenTemplateFiles: [],
  autoTemplate: { enabled: false, weekday: "工作日", weekend: "休息日" },
  lastAutoDate: "",
  idle: { enabled: true, thresholdMin: 3 },
  longRun: { enabled: true, thresholdMin: 90 },
  quietHours: { enabled: false, start: 22 * 60, end: 8 * 60 },
  companion: { enabled: false, port: 8789, columns: 0, stopHoldMs: 500, startHoldMs: 0, gestures: { ...DEFAULT_GESTURES } },
  backfill: { thresholdMin: 5 },
  appUsage: { enabled: true, recordTitles: true },
  appRules: [],
  jira: { baseUrl: "", email: "", token: "" },
  hotkeys: { toggleMain: "Ctrl+Alt+T", toggleMini: "Ctrl+Alt+M", stop: "Ctrl+Alt+S", quickSwitch: "Ctrl+Alt+K" },
  switchPanel: { autoClose: false },
};

/** 快捷键默认值：和 Rust setup 里的 default_hotkeys 保持一致 */
export const DEFAULT_HOTKEYS: Settings["hotkeys"] = {
  toggleMain: "Ctrl+Alt+T",
  toggleMini: "Ctrl+Alt+M",
  stop: "Ctrl+Alt+S",
  quickSwitch: "Ctrl+Alt+K",
};

interface HotkeyResult {
  action: string;
  accelerator: string;
  ok: boolean;
  error: string | null;
}

/** 设置里的四项 → 后端认识的动作名 */
function hotkeyBindings(h: Settings["hotkeys"]): { action: string; accelerator: string }[] {
  return [
    { action: "toggle-main", accelerator: h.toggleMain },
    { action: "toggle-mini", accelerator: h.toggleMini },
    { action: "stop", accelerator: h.stop },
    { action: "switch", accelerator: h.quickSwitch },
  ];
}
const loadSettings = (accountId: string): Settings => {
  try {
    // 深合并：旧存档里嵌套对象可能缺新字段，浅合并会让 settings.xxx.yyy 变 undefined 直接崩渲染
    const saved = JSON.parse(readSettingsRaw(accountId) ?? "{}") as Record<string, unknown>;
    const merged = (base: unknown, patch: unknown): unknown => {
      if (base && typeof base === "object" && !Array.isArray(base) && patch && typeof patch === "object" && !Array.isArray(patch)) {
        const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
        for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
          out[k] = k in (base as Record<string, unknown>) ? merged((base as Record<string, unknown>)[k], v) : v;
        }
        return out;
      }
      return patch === undefined ? base : patch;
    };
    const out = merged(DEFAULT_SETTINGS, saved) as Settings;
    const gestures = out.companion.gestures as unknown as Record<string, string>;
    for (const k of Object.keys(gestures)) if (gestures[k] === "done") gestures[k] = "none";
    // 快捷键：旧存档没有 / 被改坏时逐项补默认，避免渲染期读到 undefined
    const rawHotkeys = (out.hotkeys ?? {}) as Record<string, unknown>;
    out.hotkeys = {
      toggleMain: typeof rawHotkeys.toggleMain === "string" ? rawHotkeys.toggleMain : DEFAULT_HOTKEYS.toggleMain,
      toggleMini: typeof rawHotkeys.toggleMini === "string" ? rawHotkeys.toggleMini : DEFAULT_HOTKEYS.toggleMini,
      stop: typeof rawHotkeys.stop === "string" ? rawHotkeys.stop : DEFAULT_HOTKEYS.stop,
      quickSwitch:
        typeof rawHotkeys.quickSwitch === "string" ? rawHotkeys.quickSwitch : DEFAULT_HOTKEYS.quickSwitch,
    };
    const rawSwitch = (out.switchPanel ?? {}) as Record<string, unknown>;
    out.switchPanel = { autoClose: rawSwitch.autoClose === true };
    out.seenTemplateFiles = Array.isArray(out.seenTemplateFiles)
      ? out.seenTemplateFiles.filter((x): x is string => typeof x === "string")
      : [];
    return out;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
};

/** 加任务框的轮播用法：覆盖分类、日期、时间、估时、重复、备注和组合写法 */
const QUICK_HINTS = [
  "写周报 → 收件箱",
  "核心研发 写周报 → 按名称归到方块",
  "1 写周报 → 按编号归到方块",
  "写周报 今天 → 今日计划",
  "写周报 14:00（或 @14:00）→ 今天 14:00",
  "*14:30 起来走走 → 提醒（只响不记时；也支持 *每天 / *工作日 / *每周一三五 / *明天）",
  "写周报 明天 14:00 → 指定日期时间",
  "写周报 后天 → 也支持大后天 / 下周一",
  "写周报 周五 → 最近的周五",
  "写周报 12-09 → 也支持 12月9日 / 12/09",
  "写周报 ~1h30 → 估时也支持 ~45m / ~90m",
  "健身 每周五 19:00 → 每周重复",
  "写周报 #等评审 #带电脑 → 多条备注",
  "写周报 明天 ~45m #等评审 → 组合",
  "核心研发 写周报 明天 14:00 ~1h30 #带电脑 → 全部组合",
];

/** 免打扰：跨午夜时段也正确判断（22:00–08:00） */
function inQuietHours(q: Settings["quietHours"], nowMs: number): boolean {
  if (!q.enabled) return false;
  const d = new Date(nowMs);
  const cur = d.getHours() * 60 + d.getMinutes();
  const lo = Math.max(0, Math.min(1439, q.start));
  const hi = Math.max(0, Math.min(1439, q.end));
  if (lo === hi) return false;
  return lo < hi ? cur >= lo && cur < hi : cur >= lo || cur < hi;
}

/** 提醒铃声：WebAudio + Windows 系统提示音双保险（后台/无手势时 WebAudio 可能被静音）。 */
function ringAlarmSound() {
  if (!isSoundEnabled()) return;
  sfx.alarm();
  if ("__TAURI_INTERNALS__" in window) {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("alarm_sound"))
      .catch(() => {});
  }
}

export function App({
  accountId = OWNER_ID,
  host = false,
  demo = false,
  onExitDemo,
  onStartDemo,
}: {
  accountId?: string;
  host?: boolean;
  demo?: boolean;
  onExitDemo?: () => void;
  onStartDemo?: () => void;
}) {
  useCore();
  // 主界面只需要 30 秒粒度（日期、汇总、长时提醒）；秒级时钟/计时交给局部组件，
  // 避免每秒整棵树重渲染。
  const now = useNow(30_000);
  const [ready, setReady] = useState(false);
  /** 读库失败：界面明确报错并暂停保存，绝不当成「空库」继续用 */
  const [bootError, setBootError] = useState<string | null>(null);
  const [bootTry, setBootTry] = useState(0);
  const [storageError, setStorageError] = useState<string | null>(null);
  /** 库被别处改过：已停止保存，要用户点「重新载入」才能继续 */
  const [stale, setStale] = useState(false);
  const [view, setView] = useState<View>("grid");
  const [dayStart, setDayStart] = useState(() => startOfDay(Date.now()));
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  /** 到点提醒卡里的任务 id（常驻，直到用户处理或手动关掉） */
  const [reminderIds, setReminderIds] = useState<string[]>([]);


  const [pill, setPill] = useState<PillState>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [settings, setSettings] = useState<Settings>(() => loadSettings(accountId));
  /** 模板目录（当前数据目录下的 templates，默认 %APPDATA%\timestack\templates，随数据目录迁移）里的外部模板文件（解析失败的单列出来给设置页提示） */
  const [dirTemplates, setDirTemplates] = useState<Template[]>([]);
  const [dirTemplateErrors, setDirTemplateErrors] = useState<{ file: string; error: string }[]>([]);
  const dirTemplatesRef = useRef<Template[]>([]);
  dirTemplatesRef.current = dirTemplates;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [companionUrl, setCompanionUrl] = useState<string | null>(null);
  /** 家人隐藏窗口的外屏端口（由 Rust 按账号分配） */
  const [hostPort, setHostPort] = useState(0);
  // 订阅回调里要读最新设置（否则闭包里的 theme/enabled 是挂载时的旧值）
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const pushRef = useRef<() => void>(() => {});
  const companionEnabled = host || settings.companion.enabled;

  // 主题应用：换 CSS 变量层（data-theme）+ 同步原生窗口主题（标题栏跟随暗/亮）
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
    if (!("__TAURI_INTERNALS__" in window)) return;
    void import("@tauri-apps/api/webviewWindow")
      .then(({ getCurrentWebviewWindow }) =>
        getCurrentWebviewWindow().setTheme(settings.theme === "paper" || settings.theme === "mist" ? "light" : "dark"),
      )
      .catch(() => {});
  }, [settings.theme]);
  // 全局快捷键：设置里改过（或换了账号）就按新组合重新注册；
  // Rust setup 已经用默认值注册过一次，这里是以库里的设置为准覆盖它。
  const hotkeysSig = JSON.stringify(settings.hotkeys);
  useEffect(() => {
    if (host || accountId !== OWNER_ID || !("__TAURI_INTERNALS__" in window)) return;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<HotkeyResult[]>("hotkeys_apply", { bindings: hotkeyBindings(settings.hotkeys) }))
      .catch(() => {
        /* 注册失败会在设置页显示，这里不打扰 */
      });
    // hotkeysSig 已经代表 combo 内容，避免 settings 其它字段变化时反复注册
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, accountId, hotkeysSig]);

  // 预热快速切换面板：主窗读完库后再建它的 webview，
  // 第一次按热键就是「显示一个已经存在的窗口」，不用现等 WebView2 初始化
  useEffect(() => {
    if (!ready || host || accountId !== OWNER_ID || !("__TAURI_INTERNALS__" in window)) return;
    const t = window.setTimeout(() => {
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("warm_switch"))
        .catch(() => {});
    }, 1200);
    return () => window.clearTimeout(t);
  }, [ready, host, accountId]);

  const [ctx, setCtx] = useState<{ x: number; y: number; header: string; items: (CtxItem | "sep")[] } | null>(null);
  const [quickAdd, setQuickAdd] = useState("");
  const [quickFocused, setQuickFocused] = useState(false);
  const [quickHint, setQuickHint] = useState(0);
  const toastTimer = useRef(0);
  const bannerTimer = useRef(0);
  /** 未处理提醒的重复响铃节流 */
  const lastAlarmChime = useRef(0);
  const quickRef = useRef<HTMLInputElement>(null);
  /** 手机外屏加任务回调：函数定义在后面，用 ref 让只注册一次的 listener 拿到最新闭包 */
  const addTaskRef = useRef<(text: string) => boolean>(() => false);

  useEffect(() => {
    let alive = true;
    setBootError(null);
    void initStore(accountId, demo)
      .then((r) => {
        if (!alive) return;
        setReady(true);
        setStale(false);
        // 启动自愈修复了数据时提示一句，避免「我的记录怎么变了」的困惑
        if (r.sanitizeNotes.length) window.setTimeout(() => toast(`数据自愈：${r.sanitizeNotes.join("；")}`), 400);
        // 库坏了被自动重建：必须让用户知道用的是哪份备份、坏文件挪到了哪
        const rec = r.recovered;
        if (rec) {
          window.setTimeout(
            () =>
              showResumeBanner(
                `数据库损坏，已自动从 ${new Date(rec.createdMs).toLocaleString()} 的备份恢复；损坏的文件保留在 ${rec.corruptFile}`,
              ),
            400,
          );
        }
      })
      .catch((e) => {
        if (!alive) return;
        // 读库失败绝不能当「空库」继续用：此时内存是空的，任何保存都会把真实数据覆盖掉
        setBootError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [accountId, demo, bootTry]);
  // 保存失败要主动通知界面（失败时不一定有别的重渲染）
  useEffect(
    () =>
      onStorageError((msg) => {
        setStorageError(msg);
        setStale(isStale());
      }),
    [],
  );
  // 托盘「退出」：先把改动写完再回执，后端最多等 1.5 秒才真正退出
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/webviewWindow")
      .then(({ getCurrentWebviewWindow }) => {
        const current = getCurrentWebviewWindow();
        const listen = current.listen.bind(current) as typeof import("@tauri-apps/api/event").listen;
        return listen("ts-quit-requested", async () => {
          try {
            // 数据落盘 + 设置里还没写完的防抖一起刷掉，别丢「刚改的快捷键」这种小改动
            await Promise.all([persistNow(), flushSettings(accountId)]);
          } finally {
            const { invoke } = await import("@tauri-apps/api/core");
            await invoke("quit_ack").catch(() => {});
          }
        });
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {});
    return () => unlisten?.();
  }, []);
  useEffect(() => setSoundEnabled(!host && settings.sound), [host, settings.sound]);
  // 首次交互解锁浏览器音频，否则后台到点的提醒可能没有声音
  useEffect(() => {
    const unlock = () => {
      unlockSound();
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);
  useEffect(() => writeSettingsRaw(accountId, JSON.stringify(settings)), [accountId, settings]);
  // 桌面版开机自启动；开发预览和演示模式不碰系统启动项
  useEffect(() => {
    const devPreview = location.port === "5179" || location.hostname === "127.0.0.1";
    if (host || demo || accountId !== OWNER_ID || !isTauri() || devPreview) return;
    void import("@tauri-apps/plugin-autostart")
      .then(({ enable, disable }) => (settings.autoStart ? enable() : disable()))
      .catch(() => {});
  }, [accountId, host, demo, settings.autoStart]);
  // 加任务占位提示轮播：聚焦或正在输入时暂停，避免打断
  useEffect(() => {
    if (quickFocused || quickAdd.trim()) return;
    const t = window.setInterval(() => setQuickHint((i) => (i + 1) % QUICK_HINTS.length), 7000);
    return () => window.clearInterval(t);
  }, [quickFocused, quickAdd]);

  // 家人隐藏窗口：从 Rust 拿分配到的外屏端口
  useEffect(() => {
    if (!host || !isTauri()) return;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<{ accountId: string; port: number }>("window_account"))
      .then((r) => setHostPort(r.port || 0))
      .catch(() => {});
  }, [host]);

  // 主人登录后：打开所有家人账号的隐藏宿主窗口（每个窗口跑自己的状态机与手机服务）
  useEffect(() => {
    if (!ready || host || !isTauri()) return;
    void (async () => {
      try {
        const token = await getAuthToken();
        if (!token) return;
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("accounts_bootstrap", { token });
      } catch {
        /* 登录失效或后端暂不可用：不影响主界面 */
      }
    })();
  }, [ready, host]);

  /** 读取模板目录（当前数据目录下的 templates\*.json，默认 %APPDATA%\timestack\templates）：新放进来的模板自动启用一次，之后以用户勾选为准 */
  const loadDirTemplates = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const files = await invokeTauri<TemplateFile[]>("templates_list");
      const list: Template[] = [];
      const errors: { file: string; error: string }[] = [];
      for (const f of Array.isArray(files) ? files : []) {
        const r = parseTemplateFile(f.file, f.content);
        if (r.template) list.push(r.template);
        else errors.push({ file: f.file, error: r.error ?? "格式不对" });
      }
      setDirTemplates(list);
      setDirTemplateErrors(errors);
      const fileNames = list.map((t) => t.file).filter((x): x is string => !!x);
      setSettings((prev) => {
        const known = new Set(prev.seenTemplateFiles ?? []);
        const fresh = list.filter((t) => t.file && !known.has(t.file));
        const sameFiles =
          fileNames.length === (prev.seenTemplateFiles?.length ?? 0) &&
          fileNames.every((f) => (prev.seenTemplateFiles ?? []).includes(f));
        if (!fresh.length && sameFiles) return prev;
        let enabled = prev.enabledTemplates;
        for (const t of fresh) if (!enabled.includes(t.name)) enabled = [...enabled, t.name];
        return { ...prev, enabledTemplates: enabled, seenTemplateFiles: fileNames };
      });
    } catch {
      /* 非 Tauri 或读取失败：保留现有列表 */
    }
  }, []);
  // 启动读完库时：首次运行先把默认模板写进模板目录（只播一次种，用户删掉的不会被补回），再读目录；
  // 打开设置时也刷一次：复制文件进去不用重启也能看到
  useEffect(() => {
    if (!ready) return;
    void (async () => {
      try {
        await seedDefaultTemplates(false);
      } catch {
        /* 首次写入失败不阻塞启动，打开设置时会再读目录 */
      }
      await loadDirTemplates();
    })();
  }, [ready, loadDirTemplates]);
  useEffect(() => {
    if (settingsOpen) void loadDirTemplates();
  }, [settingsOpen, loadDirTemplates]);

  const allTemplates = useMemo(() => {
    const seen = new Set<string>();
    const out: Template[] = [];
    // 桌面版：应用内保存的（我的）> 模板目录里的文件（默认模板也是文件，删掉就不显示）；
    // 浏览器预览 / 冒烟测试没有后端模板目录，才用代码里的内置模板兜底
    const fallback = isTauri() ? [] : BUILTIN_TEMPLATES;
    for (const t of [...settings.userTemplates, ...dirTemplates, ...fallback]) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t);
    }
    return out;
  }, [settings.userTemplates, dirTemplates]);
  const enabledTemplates = useMemo(
    () => allTemplates.filter((t) => settings.enabledTemplates.includes(t.name)).map((t) => t.name),
    [allTemplates, settings.enabledTemplates],
  );

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 2500);
  }, []);

  /** 恢复横幅：比 toast 醒目（带图标、6 秒、可点击关掉），专用于「app 替你恢复了计时」的时刻 */
  const showResumeBanner = useCallback((msg: string) => {
    setBanner(msg);
    clearTimeout(bannerTimer.current);
    bannerTimer.current = window.setTimeout(() => setBanner(null), 6000);
  }, []);

  const applyTemplate = useCallback(
    (name: string, silent = false) => {
      const t = allTemplates.find((x) => x.name === name);
      if (!t) {
        toast(`找不到模板「${name}」`);
        return;
      }
      // 应用模板会整体替换当前所有方块（含拖拽排序、拆分方向等自定义），手动应用时二次确认
      if (!silent && !window.confirm(`应用「${name}」会替换当前全部 ${core.slots.length} 个方块（排序、拆分等自定义会丢失，历史记录保留）。继续？`)) return;
      core.replaceSlots(structuredClone(t.slots).map((s) => ({ ...s, id: `${t.name}_${s.id}` })));
      sfx.done();
      toast(`已应用模板「${name}」（${t.slots.length} 个方块）`);
    },
    [allTemplates, toast],
  );

  // 按星期自动切换模板：每天首次打开时应用对应模板
  useEffect(() => {
    if (host || !ready || !settings.autoTemplate.enabled) return;
    const today = dateKey(Date.now());
    if (settings.lastAutoDate === today) return;
    const target = isWeekend() ? settings.autoTemplate.weekend : settings.autoTemplate.weekday;
    setSettings((s) => ({ ...s, lastAutoDate: today }));
    if (target) applyTemplate(target, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, settings.autoTemplate.enabled, settings.lastAutoDate]);

  // 离座检测：桌面版每 10 秒问一次系统键鼠空闲时长和锁屏状态；离开（空闲超阈值或锁屏）后开始盯，
  // 归来（空闲回落且已解锁）且离开时长达到询问门槛时弹「这段时间怎么算」。提示而非猜测。
  // 不足 5 分钟的离开不弹（时间留在原任务里），免得频繁打断。
  useEffect(() => {
    if (host || !ready || !settings.idle.enabled) return;
    if (!("__TAURI_INTERNALS__" in window)) return;
    let stop = false;
    let awayBeganAt: number | null = null;
    let awayAnyBeganAt: number | null = null;
    const poll = async () => {
      if (stop) return;
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const [idle, locked] = await Promise.all([
          invoke<number | null>("idle_ms"),
          invoke<boolean>("session_locked").catch(() => false),
        ]);
        if (stop || idle == null) return;
        const nowMs = Date.now();
        const thresholdMs = settings.idle.thresholdMin * 60000;
        // 锁屏也算离座：锁屏界面上的鼠标移动会把空闲清零，只看空闲会漏掉整段
        if (locked || idle >= thresholdMs) {
          // 离座中：记下离座时刻（now - idle 就是最后一次键鼠输入的精确时刻）
          if (core.active && awayBeganAt === null) awayBeganAt = Math.max(nowMs - idle, core.active.startMs);
          if (awayAnyBeganAt === null) awayAnyBeganAt = nowMs - idle;
          if (awayBeganAt === null) presence.lastAway = null; // 新离座开始，旧的信号作废
        } else if (awayBeganAt !== null) {
          // 归来：idle 很小，returnAt 反推回来的精确时刻
          const began = awayBeganAt;
          const returnAt = nowMs - idle;
          awayBeganAt = null;
          awayAnyBeganAt = null;
          const awayMs = returnAt - began;
          if (core.active && awayMs >= Math.max(thresholdMs, IDLE_ASK_MIN * 60000)) {
            // 已有弹窗打开时不抢，下次轮询再说
            setModal((m) => m ?? { kind: "idle", awayBeganAt: began, returnAt, minutes: Math.round(awayMs / 60000) });
          }
        } else if (awayAnyBeganAt !== null) {
          // 无任务的离座归来：不弹窗（没打扰的理由），只把信号留给下一次点方块时预填
          const returnAt = nowMs - idle;
          const awayMs = returnAt - awayAnyBeganAt;
          awayAnyBeganAt = null;
          if (awayMs >= thresholdMs) presence.lastAway = { endedAt: returnAt, awayMs };
        }
      } catch {
        /* 后端没有 idle_ms（旧构建）→ 静默禁用 */
      }
    };
    const timer = window.setInterval(() => void poll(), 10_000);
    void poll();
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [ready, settings.idle.enabled, settings.idle.thresholdMin]);

  const ui = useMemo<UiApi>(
    () => ({
      toast,
      resumeBanner: showResumeBanner,
      openBackfill: (opts?: { gapMin?: number; prefillMin?: number; awayStartMs?: number; awayEndMs?: number }) =>
        core.active &&
        setPill({
          kind: "backfill",
          gapMin: opts?.gapMin,
          prefillMin: opts?.prefillMin,
          awayStartMs: opts?.awayStartMs,
          awayEndMs: opts?.awayEndMs,
        }),
      openRollback: (segId) => {
        const s = core.segments.find((r) => r.id === segId);
        if (s && s.endMs - s.startMs >= 60000) setPill({ kind: "rollback", segId });
      },
      openNote: (segId) => setModal({ kind: "note", segId }),
      openSegEdit: (segId) => setModal({ kind: "editseg", segId }),
      openPlanTask: (taskId) => setModal({ kind: "plan", taskId }),
      openTaskNote: (taskId) => setModal({ kind: "tasknote", taskId }),
      openTaskDetail: (taskId) => setModal({ kind: "taskdetail", taskId }),
      openFocus: () => setModal({ kind: "focus" }),
      openSlotEditor: (slotId) => setModal({ kind: "slot", slotId }),
      openItemAdd: (slotId) => setModal({ kind: "item", slotId }),
      startWithBackfill: (slotId) => {
        if (core.active?.slotId === slotId) {
          setPill({ kind: "backfill" });
          return;
        }
        tapSlot(core, ui, slotId);
      },
      openImport: (prefill) => setModal({ kind: "import", prefill }),
      openTemplateEdit: (name, fromCurrent) => {
        const t = name ? allTemplates.find((x) => x.name === name) : undefined;
        setModal({ kind: "template", name, fromCurrent, slots: t?.slots, existingNames: allTemplates.map((x) => x.name) });
      },
      saveUserTemplate: (tpl) => {
        setSettings((s) => {
          const rest = s.userTemplates.filter((x) => x.name !== tpl.name);
          return { ...s, userTemplates: [...rest, { name: tpl.name, builtin: false, slots: tpl.slots }] };
        });
      },
      openGap: (startMs, endMs) => setModal({ kind: "gap", startMs, endMs }),
      openAway: (startMs, endMs) => setModal({ kind: "away", startMs, endMs }),
      openCtx: (x, y, header, items) => setCtx({ x, y, header, items }),
      go: (v, day) => {
        if (day !== undefined) setDayStart(day);
        setView(v);
      },
      closeModal: () => setModal(null),
      openSettings: () => setSettingsOpen(true),
      focusQuickAdd: () => {
        quickRef.current?.focus();
        quickRef.current?.select();
      },
    }),
    [toast, showResumeBanner],
  );

  // 全局快捷键 Ctrl+Alt+S：后端转发 quick-stop 事件，主窗隐藏时也能停止当前计时
  useEffect(() => {
    if (host || !ready || !("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/webviewWindow")
      .then(({ getCurrentWebviewWindow }) => {
        const current = getCurrentWebviewWindow();
        const listen = current.listen.bind(current) as typeof import("@tauri-apps/api/event").listen;
        return listen("quick-stop", () => {
          if (core.active) tapSlot(core, ui, core.active.slotId);
        });
      })
      .then((fn) => {
        unlisten = fn;
      });
    return () => unlisten?.();
  }, [ready, ui]);

  // 迷你条右键遥控：按方块选择子项 / 完成当前事项。
  // 迷你条本身不持数据，只把意图发回来，由主窗走同一套状态机与音效。
  useEffect(() => {
    if (host || !ready || !("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void)[] = [];
    void import("@tauri-apps/api/webviewWindow")
      .then(({ getCurrentWebviewWindow }) => {
        const current = getCurrentWebviewWindow();
        const listen = current.listen.bind(current) as typeof import("@tauri-apps/api/event").listen;
        return Promise.all([
          listen<{ slotId?: string; itemName?: string }>("mini-start", (e) => {
            const { slotId, itemName } = e.payload ?? {};
            if (slotId && itemName) tapItemSlot(core, ui, slotId, itemName);
          }),
          // 快速切换面板里选「正在执行」的那一项：挂起它，并接着做最近挂起的另一项。
          // 带上身份核对：面板显示的行可能比主窗状态慢半拍，不是当前项就按「开始这一项」处理，
          // 避免误挂起别的任务。
          listen<{ slotId?: string; itemName?: string }>("switch-suspend", (e) => {
            const { slotId, itemName } = e.payload ?? {};
            if (core.active && core.active.slotId === slotId && core.active.itemName === itemName) {
              suspendActiveAction(core, ui);
            } else if (slotId && itemName) {
              tapItemSlot(core, ui, slotId, itemName);
            }
          }),
          // 快速切换面板里选「今日计划」的任务：走和任务行点击完全相同的路径
          listen<string>("switch-start-task", (e) => {
            if (typeof e.payload === "string" && e.payload) tapTaskAction(core, ui, e.payload);
          }),
        ]);
      })
      .then((fns) => {
        unlisten = fns;
      });
    return () => unlisten.forEach((fn) => fn());
  }, [ready, ui]);

  // 手机外屏：点挂起项 = 桌面上点那块（栈顶项恢复，其余项切回）；
  // 顺带监听连接数/IP（Rust 在手机 WS 建立断开时广播 companion-clients）
  const [companionClients, setCompanionClients] = useState<{ count: number; peers: string[] }>({ count: 0, peers: [] });
  // 设置页打开时拉一次当前账号的连接快照（手机先连上、设置后打开也能看到 IP）
  useEffect(() => {
    if (!settingsOpen || !("__TAURI_INTERNALS__" in window)) return;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke<{ count: number; peers: string[] }>("companion_peers").then((p) =>
          setCompanionClients({ count: Number(p?.count) || 0, peers: Array.isArray(p?.peers) ? p.peers : [] }),
        ),
      )
      .catch(() => {});
  }, [settingsOpen]);
  // applyTemplate 随设置变化重建，listener 只注册一次 → 用 ref 避免旧闭包
  const applyTemplateRef = useRef(applyTemplate);
  applyTemplateRef.current = applyTemplate;
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
    let unlisteners: (() => void)[] = [];
    void import("@tauri-apps/api/webviewWindow")
      .then(({ getCurrentWebviewWindow }) => {
        const current = getCurrentWebviewWindow();
        const listen = current.listen.bind(current) as typeof import("@tauri-apps/api/event").listen;
        return Promise.all([
          // 手机上的停止按钮：Rust 只发给该账号自己的窗口，所以家人窗口也要处理
          listen("companion-stop", () => {
            if (core.active) tapSlot(core, ui, core.active.slotId);
          }),
          listen<string>("companion-resume", (e) => {
            if (typeof e.payload === "string" && e.payload) tapSlot(core, ui, e.payload);
          }),
          listen<number | { count: number; peers: string[] }>("companion-clients", (e) => {
            const p = e.payload;
            if (typeof p === "number") setCompanionClients({ count: p, peers: [] });
            else setCompanionClients({ count: Number(p?.count) || 0, peers: Array.isArray(p?.peers) ? p.peers : [] });
          }),
          // 手机点方块 = 与桌面点按完全同一条 tapSlot 路径（含补时闸门、音效、toast）
          listen<string>("companion-tap", (e) => {
            if (typeof e.payload === "string" && e.payload) tapSlot(core, ui, e.payload);
          }),
          // 手机点拆分小方块：先把滚轮定位到那个子项，再走同一条 tapSlot
          listen<{ slotId: string; itemId: string }>("companion-tap-item", (e) => {
            const { slotId, itemId } = e.payload ?? {};
            if (!slotId || !itemId) return;
            if (!core.setCurrentItemIndex(slotId, itemId)) return;
            tapSlot(core, ui, slotId);
          }),
          // 手机任务列表：开始/停止任务、完成任务
          listen<{ taskId: string }>("companion-tap-task", (e) => {
            if (e.payload?.taskId) tapTaskAction(core, ui, e.payload.taskId);
          }),
          listen<{ taskId: string }>("companion-done-task", (e) => {
            if (e.payload?.taskId) markTaskDoneAction(core, ui, e.payload.taskId);
          }),
          // 手机上下滑 = 桌面滚轮切子项
          listen<{ slotId: string; delta: number }>("companion-browse", (e) => {
            const { slotId, delta } = e.payload ?? {};
            if (slotId && (delta === 1 || delta === -1)) core.scroll(slotId, delta);
          }),
          // 手机长按菜单：方块排序 / 删除 / 编辑 / 加子项
          listen<{ slotId: string; delta: number }>("companion-move-slot", (e) => {
            const { slotId, delta } = e.payload ?? {};
            if (slotId && (delta === 1 || delta === -1)) core.moveSlot(slotId, delta);
          }),
          listen<{ slotId: string }>("companion-delete-slot", (e) => {
            const slotId = e.payload?.slotId;
            if (!slotId) return;
            const r = core.deleteSlot(slotId);
            toast(r.ok ? `已删除「${r.name}」` : r.err);
          }),
          listen<Record<string, unknown>>("companion-update-slot", (e) => {
            const p = e.payload ?? {};
            const slotId = String(p.slotId ?? "");
            const slot = core.getSlot(slotId);
            if (!slot) return;
            const name = String(p.name ?? "").trim().slice(0, 40);
            const lines = Array.isArray(p.items)
              ? p.items.map((x) => String(x).trim()).filter(Boolean).slice(0, 200)
              : [];
            if (!name || !lines.length) {
              toast("手机编辑方块失败：名称或子项为空");
              return;
            }
            const dup = lines.find((t, i) => lines.indexOf(t) !== i);
            if (dup) {
              toast(`子项「${dup}」重复了，方块未更新`);
              return;
            }
            // 与桌面方块编辑器一致：正在计时/挂起的子项不能被删掉
            const old = new Map(slot.items.filter((it) => !it.done).map((it) => [it.text, it]));
            const removed = slot.items.filter((it) => !it.done && !lines.includes(it.text));
            const busy = removed.find(
              (it) =>
                (core.active?.slotId === slotId && core.active.itemName === it.text) ||
                core.stack.some((x) => x.slotId === slotId && x.itemName === it.text),
            );
            if (busy) {
              toast(`「${busy.text}」正在计时或挂起中，先停止再删除`);
              return;
            }
            const next = lines.map((t) => old.get(t) ?? item(t));
            slot.items = [...next, ...slot.items.filter((it) => it.done)];
            const goal = Number(p.weeklyGoalMin);
            core.updateSlot(slotId, {
              name,
              accent: typeof p.accent === "string" ? p.accent : slot.accent,
              accentBg: typeof p.accentBg === "string" ? p.accentBg : slot.accentBg,
              isMajor: !!p.isMajor,
              wide: !p.isMajor && !!p.wide,
              spread: p.spread === "h" || p.spread === "v" ? p.spread : "none",
              weeklyGoalMin: Number.isFinite(goal) && goal > 0 ? Math.round(goal) : null,
            });
            core.syncSlotToItem(
              slotId,
              core.active?.slotId === slotId
                ? core.active.itemName
                : next[Math.min(slot.index, next.length - 1)].text,
            );
            toast(`手机已更新方块「${name}」`);
          }),
          listen<{ slotId: string; text: string }>("companion-add-item-to-slot", (e) => {
            const { slotId, text } = e.payload ?? {};
            if (!slotId || !text) return;
            const slot = core.getSlot(slotId);
            const added = core.addItem(slotId, text, { source: "manual", toFront: true });
            if (added) toast(`已给「${slot?.name ?? "方块"}」新增子项「${added.text}」`);
            else toast("子项已存在或为空");
          }),
          // 手机长按菜单：收工清栈 / 移出挂起 / 开始前补记 / 调整开始时间 / 丢弃误触
          listen<{ slotId: string }>("companion-clear-stack", (e) => {
            if (e.payload?.slotId) longPressSlot(core, ui, e.payload.slotId);
          }),
          listen<{ slotId: string; sessionId?: string }>("companion-remove-stack", (e) => {
            const { slotId, sessionId } = e.payload ?? {};
            if (!slotId) return;
            if (sessionId) {
              const idx = core.stack.findIndex((x) => x.sessionId === sessionId);
              if (idx >= 0) {
                const name = core.stack[idx].itemName;
                core.removeStackAt(idx);
                toast(`已结束挂起任务「${name}」，已记录时长保留`);
                return;
              }
            }
            void core.longPress(slotId);
          }),
          listen<{ slotId: string; minutes?: number }>("companion-start-backfill", (e) => {
            const { slotId, minutes } = e.payload ?? {};
            if (!slotId) return;
            const min = Math.round(Number(minutes) || 0);
            if (min > 0) {
              // 家人账号没有可见桌面窗口：手机直接给分钟数，桌面前端状态机就地补时
              if (core.active?.slotId !== slotId) tapSlot(core, ui, slotId);
              // tapSlot 的自动补时闸门可能顺手弹了浮条；分钟数已由手机给定，关掉它
              setPill(null);
              const plan = core.applyBackfill(min);
              toast(plan ? `已开始并补记 ${plan.effectiveMin} 分钟` : "补记失败：没有正在计时的任务");
            } else {
              ui.startWithBackfill(slotId);
            }
          }),
          listen<{ minutes?: number }>("companion-backfill-active", (e) => {
            const min = Math.round(Number(e.payload?.minutes) || 0);
            if (min > 0) {
              const plan = core.applyBackfill(min);
              toast(plan ? `已把开始时间往前补 ${plan.effectiveMin} 分钟` : "没有正在计时的任务");
            } else {
              ui.openBackfill();
            }
          }),
          listen("companion-discard-active", () => {
            const n = core.discardActive();
            if (n) {
              sfx.stop();
              toast(`已丢弃「${n}」`);
            }
          }),
          // 手机端右滑备注：追加到当前段或最近一段，多条备注不覆盖
          listen<{ slotId: string; text: string; segId?: string }>("companion-note", (e) => {
            const { slotId, text, segId: wanted } = e.payload ?? {};
            if (!slotId || !text) return;
            const slot = core.getSlot(slotId);
            if (!slot) return;
            let segId: string | null = null;
            if (core.active?.slotId === slotId) segId = "ACTIVE";
            else if (wanted && core.segments.some((s) => s.id === wanted && s.slotId === slotId)) segId = wanted;
            else {
              const segs = core.segments.filter((s) => s.slotId === slotId);
              segId = segs.length ? segs[segs.length - 1].id : null;
            }
            if (!segId) {
              // 还没计过时：追加到当前子项，下次开始计时会带进片段
              const items = core.visibleItems(slot);
              const cur = items[Math.max(0, Math.min(slot.index, items.length - 1))];
              if (cur && core.appendItemNote(slotId, cur.id, text)) {
                ui.toast(`已给「${slot.name}」的「${cur.text}」追加备注`);
                return;
              }
              ui.toast("这个方块还没有任何记录，先计时一段");
              return;
            }
            core.appendNote(segId, text);
            ui.toast(`备注已追加到「${slot.name}」最近一段`);
          }),
          // 手机外屏加任务：桌面按当前方块顺序解析「1 写作」，编号以桌面为准不会过期
          listen<{ text: string }>("companion-add-item", (e) => {
            const text = e.payload?.text;
            if (typeof text === "string" && text.trim()) addTaskRef.current(text);
          }),
          // 手机模板编辑 / 保存当前面板为模板（桌面统一落盘并启用）
          listen<{ name: string; slots: unknown }>("companion-save-template", (e) => {
            const name = String(e.payload?.name ?? "").trim().slice(0, 60);
            const slots = buildTemplateSlots(e.payload?.slots);
            if (!name || !slots.length) {
              toast("手机保存模板失败：名称或方块为空");
              return;
            }
            setSettings((prev) => ({
              ...prev,
              userTemplates: [...prev.userTemplates.filter((x) => x.name !== name), { name, builtin: false, slots }],
              enabledTemplates: prev.enabledTemplates.includes(name) ? prev.enabledTemplates : [...prev.enabledTemplates, name],
            }));
            toast(`手机已保存模板「${name}」（${slots.length} 个方块）`);
          }),
          listen<{ name: string }>("companion-save-current-template", (e) => {
            const name = String(e.payload?.name ?? "").trim().slice(0, 60);
            if (!name) return;
            const raw = core.slots.map((s) => ({
              name: s.name,
              accent: s.accent,
              accentBg: s.accentBg,
              isMajor: s.isMajor,
              wide: s.wide,
              size: s.size,
              spread: s.spread,
              weeklyGoalMin: s.weeklyGoalMin,
              items: core.visibleItems(s).map((it) => it.text),
            }));
            const slots = buildTemplateSlots(raw);
            if (!slots.length) {
              toast("当前面板没有方块，无法保存模板");
              return;
            }
            setSettings((prev) => ({
              ...prev,
              userTemplates: [...prev.userTemplates.filter((x) => x.name !== name), { name, builtin: false, slots }],
              enabledTemplates: prev.enabledTemplates.includes(name) ? prev.enabledTemplates : [...prev.enabledTemplates, name],
            }));
            toast(`已把当前面板保存为模板「${name}」（${slots.length} 个方块）`);
          }),
          listen<{ name: string }>("companion-delete-template", (e) => {
            const name = String(e.payload?.name ?? "").trim();
            if (!name) return;
            setSettings((prev) => ({
              ...prev,
              userTemplates: prev.userTemplates.filter((x) => x.name !== name),
              enabledTemplates: prev.enabledTemplates.filter((n) => n !== name),
            }));
            toast(`手机已删除模板「${name}」`);
          }),
          // 手机长按空白处新增方块
          listen<Record<string, unknown>>("companion-add-slot", (e) => {
            const p = e.payload ?? {};
            const name = String(p.name ?? "").trim().slice(0, 40);
            const lines = Array.isArray(p.items)
              ? p.items.map((x) => String(x).trim()).filter(Boolean).slice(0, 200)
              : [];
            if (!name) {
              toast("手机新增方块失败：名称不能为空");
              return;
            }
            if (!lines.length) {
              toast("手机新增方块失败：至少保留一条子项");
              return;
            }
            const dup = lines.find((t, i) => lines.indexOf(t) !== i);
            if (dup) {
              toast(`子项「${dup}」重复了，方块未创建`);
              return;
            }
            const p2 = PALETTE[core.slots.length % PALETTE.length];
            const goal = Number(p.weeklyGoalMin);
            core.addSlot({
              name,
              accent: typeof p.accent === "string" ? p.accent : p2.accent,
              accentBg: typeof p.accentBg === "string" ? p.accentBg : p2.bg,
              items: lines,
              isMajor: !!p.isMajor,
              wide: !p.isMajor && !!p.wide,
              spread: p.spread === "h" || p.spread === "v" ? p.spread : "none",
              weeklyGoalMin: Number.isFinite(goal) && goal > 0 ? Math.round(goal) : null,
            });
            toast(`手机已新增方块「${name}」`);
          }),
          // 手机设置页：模板远程应用（手机侧有二次确认，桌面静默应用；applyTemplate 内部校验模板是否存在）
          listen<string>("companion-template", (e) => {
            const name = e.payload;
            if (typeof name === "string" && name) applyTemplateRef.current(name, true);
          }),
          // 手机设置页：只接受手机专属设置；主题只存手机本机，不回写桌面
          listen<{ key: string; value: unknown }>("companion-setting", (e) => {
            const { key, value } = e.payload ?? {};
            if (!key) return;
            if (key.startsWith("companion.")) {
              const sub = key.slice("companion.".length);
              if (!["columns", "stopHoldMs", "startHoldMs", "gestures"].includes(sub)) return;
              setSettings((prev) => ({ ...prev, companion: { ...prev.companion, [sub]: value } }));
              return;
            }
            if (key === "enabledTemplates" && Array.isArray(value)) {
              setSettings((prev) => ({ ...prev, enabledTemplates: value.map(String) }));
              return;
            }
            if (!host && key === "sound") {
              setSettings((prev) => ({ ...prev, sound: !!value }));
            }
          }),
        ]);
      })
      .then((fns) => {
        unlisteners = fns;
      });
    return () => {
      for (const fn of unlisteners) fn();
    };
  }, [ready, ui]);

  // 长时提醒：当前任务连续运行超过阈值 → 界面提示 + 系统通知；之后每过一个周期再提醒一次。
  // 计数只针对当前这段运行（换任务/停止即从零开始）；休息方块不提醒（见下）
  const lastLongRun = useRef(0);
  const activeItem = core.active;
  const isRestSlot = activeItem ? /休息|rest/i.test(activeItem.slotId + activeItem.itemName) : false;
  const runMs = activeItem && now >= activeItem.startMs ? now - activeItem.startMs + activeItem.accumulatedMs : 0;
  const periodMs = settings.longRun.thresholdMin * 60_000;
  useEffect(() => {
    if (host || !settings.longRun.enabled || !activeItem || isRestSlot || runMs === 0) return;
    const hits = Math.floor(runMs / periodMs);
    if (hits >= 1 && hits > lastLongRun.current) {
      lastLongRun.current = hits;
      const rest = core.stack.length;
      const msg =
        `「${activeItem.itemName}」已连续 ${Math.floor(runMs / 60_000)} 分钟` +
        (rest > 0 ? `，还有 ${rest} 件事挂着` : "，要不要休息一下或换个活儿？");
      ui.toast(msg);
      if ("__TAURI_INTERNALS__" in window) {
        void import("@tauri-apps/plugin-notification")
          .then(({ sendNotification }) => sendNotification({ title: "TimeStack · 该歇口气了", body: msg }))
          .catch(() => {});
      }
    }
  });
  // 切到新任务（或停止后重新开始）时重置提醒计数
  useEffect(() => {
    lastLongRun.current = 0;
  }, [activeItem?.itemName, activeItem?.slotId, activeItem?.startMs]);

  // 任务到点提醒：排了时间、没完成、没手动关掉，到点后 1 小时内提醒一次。
  // 桌面走系统通知 + 界面提示；手机走 companion 辅助通道的横幅，不占主状态槽。
  useEffect(() => {
    if (!ready) return;
    const nowMs = now;
    const today = dateKey(nowMs);
    const REMIND_WINDOW_MS = 60 * 60_000;
    const due = core.openTasks().filter((t) => {
      if (t.id === core.active?.taskId) return false;
      if (t.plannedDate !== today || !core.taskReminderOn(t)) return false;
      const start = taskPlanStartMs(t);
      if (start == null || nowMs < start || nowMs - start > REMIND_WINDOW_MS) return false;
      return !(typeof t.remindedAt === "number" && t.remindedAt >= start);
    });
    if (!due.length) return;
    for (const t of due) core.markTaskReminded(t.id, nowMs);
    // 常驻提醒卡：不自动消失，给延后 / 明天 / 完成留操作时间
    setReminderIds((prev) => {
      const add = due.map((t) => t.id).filter((id) => !prev.includes(id));
      return add.length ? [...prev, ...add] : prev;
    });
    const label = (t: (typeof due)[number]) => `${fmtPlanMin(t.plannedMin)} ${t.text}`.trim();
    const body =
      due.length === 1
        ? `到点了：${label(due[0])}`
        : `${due.length} 个任务到点：${due.slice(0, 3).map(label).join(" · ")}${due.length > 3 ? " …" : ""}`;
    if (!host && "__TAURI_INTERNALS__" in window) {
      void import("@tauri-apps/plugin-notification")
        .then(({ sendNotification }) => sendNotification({ title: "TimeStack · 到点了", body }))
        .catch(() => {});
    }
    if (isTauri()) {
      void import("@tauri-apps/api/core")
        .then(({ invoke }) =>
          invoke("companion_remind", {
            accountId,
            payload: JSON.stringify({ type: "remind", title: "TimeStack 提醒", body }),
          }),
        )
        .catch(() => {});
    }
  }, [now, ready, host, accountId]);

  // 专注到点：每秒检查一次，不依赖界面重渲染；到点响铃并归档
  useEffect(() => {
    if (!ready) return;
    const t = window.setInterval(() => {
      if (core.tickFocus(Date.now())) {
        ringAlarmSound();
        toast("专注时间到，已归档这一段专注");
      }
    }, 1000);
    return () => window.clearInterval(t);
  }, [ready, toast]);

  // 提醒到点：响铃 + 系统通知 + 任务栏闪动（requestUserAttention）；
  // core.checkAlarms 会把 pendingAt 落库，界面卡常驻直到用户点「知道了」或延后，重启也不丢。
  useEffect(() => {
    if (!ready) return;
    const check = () => {
      const nowMs = Date.now();
      const fired = core.checkAlarms(nowMs);
      if (!fired.length) return;
      lastAlarmChime.current = nowMs;
      if (!inQuietHours(settings.quietHours, nowMs)) ringAlarmSound();
      const body = fired.map((a) => `${minutesToAlarmTime(a.minute)} ${a.title}`).join(" · ");
      if ("__TAURI_INTERNALS__" in window) {
        void import("@tauri-apps/plugin-notification")
          .then(({ sendNotification }) => sendNotification({ title: "TimeStack · 提醒", body }))
          .catch(() => {});
        void import("@tauri-apps/api/window")
          .then(({ getCurrentWindow }) => getCurrentWindow().requestUserAttention(1))
          .catch(() => {});
      }
      if (isTauri()) {
        void import("@tauri-apps/api/core")
          .then(({ invoke }) =>
            invoke("companion_remind", {
              accountId,
              payload: JSON.stringify({ type: "remind", title: "TimeStack 提醒", body }),
            }),
          )
          .catch(() => {});
      }
    };
    check();
    const t = window.setInterval(check, 1000);
    return () => window.clearInterval(t);
  }, [ready, host, accountId, settings.quietHours]);

  // 未处理提醒每 15 秒再响一次，并让任务栏再次闪烁；处理完立即停。
  useEffect(() => {
    if (!ready) return;
    const tick = () => {
      const nowMs = Date.now();
      const pending = core.alarms.some((a) => a.pendingAt != null);
      if (!pending) {
        lastAlarmChime.current = 0;
        return;
      }
      if (nowMs - lastAlarmChime.current < 15_000) return;
      lastAlarmChime.current = nowMs;
      if (!inQuietHours(settings.quietHours, nowMs)) ringAlarmSound();
      if ("__TAURI_INTERNALS__" in window) {
        void import("@tauri-apps/api/window")
          .then(({ getCurrentWindow }) => getCurrentWindow().requestUserAttention(1))
          .catch(() => {});
      }
    };
    const t = window.setInterval(tick, 5000);
    return () => window.clearInterval(t);
  }, [ready, settings.quietHours]);

  // 提醒没处理完就把主窗拉到最前并临时置顶；全部处理后取消置顶。
  // 只对主人桌面窗口生效，家人账号的隐藏宿主窗口不能跳出来。
  const pendingReminderCount =
    core.alarms.filter((a) => a.pendingAt != null).length +
    reminderIds.filter((id) => {
      const t = core.getTask(id);
      return !!t && !t.done;
    }).length;
  useEffect(() => {
    if (!ready || host || !("__TAURI_INTERNALS__" in window)) return;
    const top = pendingReminderCount > 0;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const w = getCurrentWindow();
        if (!top) {
          await w.setAlwaysOnTop(false).catch(() => {});
          return;
        }
        await w.show().catch(() => {});
        await w.unminimize().catch(() => {});
        await w.setAlwaysOnTop(true).catch(() => {});
        await w.setFocus().catch(() => {});
        await w.requestUserAttention(1).catch(() => {});
      })
      .catch(() => {});
  }, [pendingReminderCount, ready, host]);

  // 状态广播：每次变化把「运行中任务 + 挂起栈」推给迷你条窗口与手机外屏；
  // 迷你条/手机都只是显示器，不持状态不落盘，避免互相覆盖
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
    const push = () => {
      const s = settingsRef.current;
      const activeSlot = core.active ? core.getSlot(core.active.slotId) : null;
      const nowMs = Date.now();
      const dayStartMs = startOfDay(nowMs);
      const weekStartMs = startOfWeek(nowMs);
      // 只算已落盘片段：statsInRange 会把正在计时的那段也算进去，
      // 迷你条会用 startMs 自己补当前段，两边都算会重复。
      // 用 overlap 缓存预过滤，避免扫全表 10w 条。
      const committedMs = (slotId: string, fromMs: number) => {
        let sum = 0;
        for (const seg of core.committedSegmentsInRange(fromMs, nowMs + 1)) {
          if (seg.slotId !== slotId) continue;
          sum += Math.max(0, Math.min(nowMs, seg.endMs) - Math.max(fromMs, seg.startMs));
        }
        return sum;
      };
      if (!host) {
        void import("@tauri-apps/api/event")
          .then(({ emit }) =>
            emit("ts-state", {
            theme: s.theme,
            active: core.active
              ? {
                  slotId: core.active.slotId,
                  slotName: core.active.slotName,
                  itemName: core.active.itemName,
                  startMs: core.active.startMs,
                  accumulatedMs: core.active.accumulatedMs,
                  note: core.active.note,
                }
              : null,
            // 迷你条右键菜单：方块 → 子项两级菜单的完整数据。
            // 每个子项标注状态（正在计时 / 挂起 / 普通），菜单据此禁用当前项、标记挂起项。
            slotMenu: core.slots.map((sl) => {
              const suspended = core.stack.filter((e) => e.slotId === sl.id);
              return {
                slotId: sl.id,
                slotName: sl.name,
                accent: sl.accent,
                items: core.visibleItems(sl).map((it) => {
                  const live = core.active?.slotId === sl.id && core.active.itemName === it.text;
                  const susp = suspended.find((e) => e.itemName === it.text);
                  return {
                    itemName: it.text,
                    state: live ? "active" : susp ? "suspended" : "normal",
                    suspendedMs: susp?.accumulatedMs ?? 0,
                  };
                }),
              };
            }),
            // 迷你条第二行/底部时间轴：只发聚合数据，迷你条不碰业务状态
            dayStartMs,
            weekStartMs,
            todaySegments: core.committedSegmentsInRange(dayStartMs, nowMs)
              .map((seg) => ({
                startMs: Math.max(seg.startMs, dayStartMs),
                endMs: Math.min(seg.endMs, nowMs),
                slotId: seg.slotId,
              }))
              .filter((seg) => seg.endMs > seg.startMs),
            activeSlotTodayMs: activeSlot ? committedMs(activeSlot.id, dayStartMs) : 0,
            activeSlotWeekMs: activeSlot ? committedMs(activeSlot.id, weekStartMs) : 0,
            activeSlotGoalMin: activeSlot?.weeklyGoalMin ?? null,            // 空闲时长从最后一段结束算起；未来时间的补录不参与
            lastEndMs:
              (() => { let m = 0; for (const seg of core.segments) { if (seg.endMs <= nowMs && seg.endMs > m) m = seg.endMs; } return m; })() || null,
            // 挂起栈带 sessionId，迷你条按 id 精确恢复，避免下标错位
            stack: core.stack.map((e) => ({
              slotId: e.slotId,
              slotName: e.slotName,
              itemName: e.itemName,
              sessionId: e.sessionId,
              accumulatedMs: e.accumulatedMs,
              suspendedAt: e.suspendedAt ?? null,
            })),
          }),
        )
        .catch(() => {});
      }
      if (host || s.companion.enabled) {
        // 方块板快照：手机外屏镜像桌面主界面（桌面是唯一数据源，手机点方块 = 发指令回桌面执行）
        const board = core.slots.map((slot, i) => {
          const items = core.visibleItems(slot);
          return {
            id: slot.id,
            no: i + 1,
            name: slot.name,
            accent: slot.accent,
            accentBg: slot.accentBg,
            isMajor: slot.isMajor,
            spread: slot.spread,
            weeklyGoalMin: slot.weeklyGoalMin,
            idx: Math.max(0, Math.min(slot.index, items.length - 1)),
            items: items.map((it) => ({ id: it.id, text: it.text })),
          };
        });
        // 今日时间线 + 每方块统计（手机「今日」「统计」页签数据源）
        const dayStart = startOfDay(Date.now());
        const today = core.committedSegmentsInRange(dayStart, dayStart + DAY)
          .map((seg) => ({
            id: seg.id,
            slotId: seg.slotId,
            slotName: seg.slotName,
            itemName: seg.itemName,
            startMs: seg.startMs,
            endMs: seg.endMs,
            note: seg.note,
            attachments: seg.attachments ?? [],
          }));
        // 报表 KPI + 打断复盘 + 本周目标（桌面 buildRangeReport 算好下发，手机不重复实现）
        const dayRep = buildRangeReport(core.committedSegmentsInRange(dayStart, Date.now() + 1), core.slots, dayStart, Date.now() + 1, core.stack.length);
        const weekRange = resolveRange("week", Date.now());
        const weekRep = buildRangeReport(core.committedSegmentsInRange(weekRange.startMs, weekRange.endMs), core.slots, weekRange.startMs, weekRange.endMs);
        const statsMap = new Map<string, { name: string; ms: number; count: number }>();
        for (const seg of today) {
          const e = statsMap.get(seg.slotId) ?? { name: seg.slotName, ms: 0, count: 0 };
          e.ms += seg.endMs - seg.startMs;
          e.count += 1;
          statsMap.set(seg.slotId, e);
        }
        const payload = JSON.stringify({
          theme: s.theme,
          sound: s.sound,
          active: core.active
            ? {
                slotId: core.active.slotId,
                slotName: core.active.slotName,
                itemName: core.active.itemName,
                taskId: core.active.taskId,
                startMs: core.active.startMs,
                accumulatedMs: core.active.accumulatedMs,
                note: core.active.note,
                attachments: core.active.attachments ?? [],
              }
            : null,
          tasks: core.openTasks()
            // 手机只显示「今天 + 逾期 + 收件箱」，未来排期留给桌面周视图，避免列表越滚越长
            .filter((t) => !t.plannedDate || t.plannedDate <= dateKey(Date.now()))
            .slice()
            .sort((a, b) => {
              const am = a.plannedMin;
              const bm = b.plannedMin;
              const aHas = typeof am === "number";
              const bHas = typeof bm === "number";
              if (aHas !== bHas) return aHas ? -1 : 1;
              if (aHas && bHas && am !== bm) return am - bm;
              return a.createdAt - b.createdAt;
            })
            .map((t) => ({
              id: t.id,
              text: t.text,
              categoryId: t.categoryId,
              categoryName: t.categoryId ? core.getSlot(t.categoryId)?.name ?? "未分类" : "收件箱",
              plannedDate: t.plannedDate,
              plannedMin: t.plannedMin,
              estimateMin: t.estimateMin ?? null,
              remind: core.taskReminderOn(t),
              overdue: core.isTaskOverdue(t),
              recurText: fmtRecur(t.recur),
              note: t.note ?? "",
              attachments: t.attachments ?? [],
            })),
          stack: core.stack.map((e) => ({
            slotId: e.slotId,
            itemName: e.itemName,
            accumulatedMs: e.accumulatedMs,
            suspendedAt: e.suspendedAt ?? null,
          })),
          board,
          columns: s.companion.columns ?? 0,
          stopHold: s.companion.stopHoldMs ?? 500,
          startHold: s.companion.startHoldMs ?? 0,
          gestures: s.companion.gestures ?? DEFAULT_GESTURES,
          today,
          stats: [...statsMap.values()],
          report: {
            totalMs: dayRep.totalMs,
            maxFocusMs: dayRep.maxFocusMs,
            interruptCount: dayRep.interruptCount,
            interrupts: dayRep.items
              .filter((it) => it.interrupts > 0)
              .sort((a, b) => b.interrupts - a.interrupts)
              .slice(0, 6)
              .map((it) => ({ itemName: it.itemName, slotName: it.slotName, interrupts: it.interrupts, totalMs: it.totalMs })),
          },
          week: {
            totals: weekRep.slotTotals.map((t) => ({ slotId: t.slotId, ms: t.ms })),
            goals: core.slots
              .filter((sl) => sl.weeklyGoalMin)
              .map((sl) => ({ id: sl.id, name: sl.name, goal: sl.weeklyGoalMin })),
          },
          templates: s.enabledTemplates,
          // 手机模板管理：完整模板定义（含内置与模板目录），手机可编辑/另存/启用/应用
          templateDefs: [...s.userTemplates, ...dirTemplatesRef.current, ...BUILTIN_TEMPLATES]
            .filter((t, i, arr) => arr.findIndex((x) => x.name === t.name) === i)
            .map((t) => ({
              name: t.name,
              builtin: !!t.builtin,
              enabled: s.enabledTemplates.includes(t.name),
              slots: t.slots.map((sl) => ({
                name: sl.name,
                accent: sl.accent,
                accentBg: sl.accentBg,
                isMajor: sl.isMajor,
                wide: sl.wide,
                size: sl.size,
                spread: sl.spread,
                weeklyGoalMin: sl.weeklyGoalMin,
                items: sl.items.filter((it) => !it.done).map((it) => it.text),
              })),
            })),
          todayMs: core.statsInRange(startOfDay(Date.now()), Date.now() + 1).totalMs,
          now: Date.now(),
        });
        void import("@tauri-apps/api/core")
          .then(({ invoke }) => invoke("companion_state", { accountId, payload }))
          .catch(() => {});
      }
    };
    // 节流：滚动/切子项会高频 emit，但迷你条/手机不需要逐帧刷新。
    // 否则每次 emit 都要扫 10w 条 segments 算报表，主线程直接卡死。
    const PUSH_THROTTLE_MS = 250;
    let lastPush = 0;
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    const throttledPush = () => {
      const now = Date.now();
      const elapsed = now - lastPush;
      if (elapsed >= PUSH_THROTTLE_MS) {
        if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
        lastPush = now;
        push();
      } else if (!pendingTimer) {
        pendingTimer = setTimeout(() => {
          lastPush = Date.now();
          pendingTimer = null;
          push();
        }, PUSH_THROTTLE_MS - elapsed);
      }
    };
    pushRef.current = push;
    push();
    const unsub = core.subscribe(throttledPush);
    return () => { unsub(); if (pendingTimer) clearTimeout(pendingTimer); };
  }, [ready]);

  // 设置变化后立即重推状态（手机改主题/列数等要立刻反映；push 不改设置，无回环）
  useEffect(() => {
    if (!ready) return;
    pushRef.current?.();
  }, [ready, settings]);

  // 手机端「统计」页签的程序使用数据：30s 推一次（独立于状态广播）
  useEffect(() => {
    if (host || !ready || !settings.companion.enabled || !isTauri()) return;
    let dead = false;
    const tick = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const r = await invoke<{ apps: { app: string; ms: number }[]; afkMs: number }>("app_usage", {
          accountId,
          startMs: startOfDay(Date.now()),
          endMs: Date.now(),
        });
        if (dead) return;
        const payload = JSON.stringify({
          type: "appusage",
          apps: r.apps.slice(0, 6).map((a) => ({ app: a.app, ms: a.ms })),
          afkMs: r.afkMs,
          now: Date.now(),
        });
        await invoke("companion_appusage", { accountId, payload });
      } catch {}
    };
    void tick();
    const id = setInterval(tick, 30000);
    return () => {
      dead = true;
      clearInterval(id);
    };
  }, [accountId, host, ready, settings.companion.enabled]);

  // 手机外屏服务开关：开启时启动 Rust 侧 HTTP+WS 服务并立即推一次状态
  useEffect(() => {
    if (!ready || !isTauri()) return;
    if (!companionEnabled) {
      setCompanionUrl(null);
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("companion_stop", { accountId }))
        .catch(() => {});
      return;
    }
    if (host && !hostPort) return;
    const port = host ? hostPort : settings.companion.port;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string>("companion_start", { accountId, port }))
      .then((url) => {
        setCompanionUrl(url);
        pushRef.current();
      })
      .catch(() => setCompanionUrl(null));
  }, [accountId, companionEnabled, host, hostPort, ready, settings.companion.port]);

  // 程序使用记录：开关/参数变化时同步给 Rust 采集线程（离座阈值复用空闲检测的设置）
  useEffect(() => {
    if (host || !ready || !isTauri()) return;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke("appfocus_set", {
          enabled: settings.appUsage.enabled,
          pollMs: 2000,
          idleMs: settings.idle.thresholdMin * 60_000,
          recordTitles: settings.appUsage.recordTitles,
        }),
      )
      .catch(() => {});
  }, [host, ready, settings.appUsage.enabled, settings.appUsage.recordTitles, settings.idle.thresholdMin]);

  // 页面任意位置 Ctrl+V → 导入任务
  useEffect(() => {
    if (host) return;
    const onPaste = (e: ClipboardEvent) => {
      const tag = (document.activeElement as HTMLElement)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || modal || pill) return;
      const text = e.clipboardData?.getData("text");
      if (text?.trim()) {
        e.preventDefault();
        setModal({ kind: "import", prefill: text });
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setCtx(null);
        // 「离开了一会儿？」必须显式选一项：Esc 也不关（这段时间算给谁不能靠猜）
        if (!(modal && modal.kind === "idle")) setModal(null);
        setSettingsOpen(false);
        setHelpOpen(false);
      }
      if (e.key === "F2" && !modal && !settingsOpen && !helpOpen && !ctx) {
        // 弹窗/菜单打开时不抢焦点，避免打断正在输入的内容
        e.preventDefault();
        quickRef.current?.focus();
        quickRef.current?.select();
      }
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKey);
    };
  }, [modal, pill, settingsOpen, helpOpen, ctx]);

  /** 唯一加任务入口（桌面输入框 / 手机外屏共用）：
   *  分类前缀 + 任务名 + 末尾时间/今天 + #备注。
   *  写时间/今天 → 今日计划；写分类 → 分类待办；都不写 → 收件箱。 */
  const addTaskFromText = useCallback(
    (raw: string): boolean => {
      // * 前缀 = 提醒，整条不建任务（@ 已被计划时间占用）
      if (raw.trim().startsWith("*")) {
        const parsedAlarm = parseAlarmInput(raw, dateKey(Date.now()));
        if (!parsedAlarm) {
          toast("提醒语法：*14:30 标题 · *每天 09:00 标题 · *工作日 18:30 标题 · *每周一三五 10:00 标题 · *明天 21:00 标题");
          return false;
        }
        const alarm = core.addAlarm(parsedAlarm);
        if (!alarm) {
          toast("提醒设置失败");
          return false;
        }
        sfx.done();
        toast(`已设提醒（${describeAlarmRepeat(alarm.repeat)} ${minutesToAlarmTime(alarm.minute)}）：${alarm.title}`);
        return true;
      }
      const parsed = parseCaptureInput(raw, core.slots, dateKey(Date.now()));
      if (!parsed.ok) {
        if (parsed.error === "no-slot") toast(`没有这个编号的方块，当前编号 1–${core.slots.length}`);
        else toast("任务名不能为空");
        return false;
      }
      const task = core.addTask({
        text: parsed.text,
        note: parsed.note || undefined,
        categoryId: parsed.categoryId,
        plannedDate: parsed.plannedDate,
        plannedMin: parsed.plannedMin,
        dueDate: parsed.dueDate,
        estimateMin: parsed.estimateMin,
        recur: parsed.recur,
      });
      if (!task) {
        toast("添加失败，请重试");
        return false;
      }
      sfx.done();
      const slot = task.categoryId ? core.getSlot(task.categoryId) : undefined;
      const todayKey = dateKey(Date.now());
      const dueText = task.dueDate
        ? ` · 截止 ${task.dueDate === todayKey ? "今天" : task.dueDate.slice(5)}`
        : "";
      if (task.plannedDate === todayKey) {
        toast(
          `${task.plannedMin != null ? `已排进今日 ${fmtPlanMin(task.plannedMin)}` : "已排进今日"}${dueText}：${task.text}`,
        );
      } else if (task.plannedDate) {
        toast(
          `已排到 ${task.plannedDate}${task.plannedMin != null ? ` ${fmtPlanMin(task.plannedMin)}` : ""}${dueText}${task.recur ? `（${fmtRecur(task.recur)}）` : ""}：${task.text}`,
        );
      } else if (task.dueDate === todayKey) {
        toast(`已加入今日计划（截止今天）：${task.text}`);
      } else if (slot) {
        toast(`已归类到「${slot.name}」${dueText}：${task.text}`);
      } else {
        toast(`已加入收件箱${dueText}：${task.text}`);
      }
      return true;
    },
    [toast],
  );
  addTaskRef.current = addTaskFromText;

  const submitQuickAdd = () => {
    if (addTaskFromText(quickAdd)) setQuickAdd("");
  };

  const active = core.active;
  const todayMs = core.statsInRange(startOfDay(now), now + 1).totalMs;
  const dayStartNow = startOfDay(now);
  const todaySegments = core.committedSegmentsInRange(dayStartNow, dayStartNow + DAY);
  const reminderTasks = reminderIds
    .map((id) => core.getTask(id))
    .filter((t): t is Task => !!t && !t.done);
  const alarmItems = core.alarms.filter((a) => a.pendingAt != null);
  const resetDemo = () => {
    core.load(demoSnapshot());
    setModal(null);
    setCtx(null);
    setView("grid");
    setDayStart(startOfDay(Date.now()));
    toast("演示数据已重置");
  };
  const runLabel = active ? (core.stack.length ? `打断 · ${core.stack.length} 项挂起` : `专注中 · ${active.itemName}`) : "空闲";

  return (
    <UiContext.Provider value={ui}>
      <div
        className="app-shell"
        onPointerDown={() => setCtx(null)}
        onContextMenu={(e) => {
          // 输入框和弹窗保留原生菜单（粘贴/复制）；页面和方块自己的右键菜单已处理，
          // 其余界面（顶栏、导航、状态条等）兜底屏蔽 WebView2 默认菜单。
          const el = e.target as HTMLElement;
          if (el.closest("input, textarea, select, [contenteditable='true']")) return;
          if (!el.closest(".tile, .spread-group, .tile-grid, .today, .reports")) e.preventDefault();
        }}
      >
        {demo && (
          <div className="demo-bar">
            <b>演示模式</b>
            <span>这些任务和记录只在内存里，不会写进你的真实数据。</span>
            <span className="spacer" />
            <button className="mini" onClick={resetDemo}>重置演示数据</button>
            {onExitDemo && <button className="mini accent" onClick={onExitDemo}>退出演示</button>}
          </div>
        )}
        <header className="app-bar">
          <div className="app-bar-inner">
            <div className="brand">
              <span className="brand-mark" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <span className="brand-name">TimeStack</span>
              <span className={"run-state" + (active ? (core.stack.length ? " suspend" : " run") : "")}>
                <i className="state-dot" />
                {runLabel}
              </span>
              {active && (
                <LiveDuration
                  className="run-clock mono"
                  startMs={active.startMs}
                  baseMs={active.accumulatedMs}
                />
              )}
            </div>
            <div className="app-bar-actions">
              <span className="today-total" title="今天累计">
                <span className="today-label">今日</span>
                <b className="mono">{fmtDur(todayMs)}</b>
              </span>
              <LiveClock className="clock mono" />
              <button className="ghost-btn" onClick={() => setModal({ kind: "import" })} title="粘贴表格批量导入（Ctrl+V）">
                <span className="btn-icon">📥</span>
                <span className="btn-label">导入任务</span>
              </button>
              <button className="ghost-btn" onClick={() => setModal({ kind: "focus" })} title="专注模式：选一个时长开始倒计时">
                <span className="btn-icon">🎯</span>
                <span className="btn-label">专注</span>
              </button>
              {enabledTemplates.length > 0 && (
                <select
                  className="tpl-select"
                  value=""
                  title="快速切换到已启用的模板"
                  onChange={(e) => {
                    if (e.target.value) applyTemplate(e.target.value);
                    e.currentTarget.value = "";
                  }}
                >
                  <option value="">模板…</option>
                  {enabledTemplates.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                </select>
              )}
              {"__TAURI_INTERNALS__" in window && (
                <button
                  className="ghost-btn"
                  onClick={() => {
                    void import("@tauri-apps/api/core")
                      .then(({ invoke }) => invoke("toggle_mini"))
                      .catch(() => {});
                  }}
                  title="置顶迷你条（托盘里也能开关）"
                >
                  <span className="btn-icon">▤</span>
                  <span className="btn-label">迷你条</span>
                </button>
              )}
              <button className="icon-btn" onClick={() => setHelpOpen(true)} aria-label="快捷键帮助" title="快捷键帮助">
                ?
              </button>
              <button className="icon-btn" onClick={() => setSettingsOpen(true)} aria-label="设置" title="设置">
                ⚙
              </button>
            </div>
          </div>
        </header>

        <div className="command-bar">
          <div className="command-bar-inner">
            <div className="quick-wrap">
              <input
                ref={quickRef}
                className="quick"
                value={quickAdd}
                onChange={(e) => setQuickAdd(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitQuickAdd()}
                onFocus={() => setQuickFocused(true)}
                onBlur={() => setQuickFocused(false)}
                placeholder={`加任务：${QUICK_HINTS[quickHint]}`}
                title={`用法（${quickHint + 1}/${QUICK_HINTS.length}）：${QUICK_HINTS[quickHint]}\n\n${QUICK_HINTS.map((h) => `· ${h}`).join("\n")}\n\nF2 聚焦；日期、时间、~估时、#备注、每周重复可以组合使用。`}
              />
              <span className="kbd quick-kbd">F2</span>
            </div>
            <FocusBar />
          </div>
          <div className="day-ribbon-wrap">
            <DayRibbon
              segments={todaySegments}
              now={now}
              dayStart={dayStartNow}
              dayMs={DAY}
              accentOf={(seg) => core.getSlot(seg.slotId)?.accent ?? "var(--line-strong)"}
            />
          </div>
        </div>

        {/* 状态条：挂起栈与正在计时。只在有内容时出现，不挤占顶栏操作区 */}
        {(active || core.stack.length > 0) && (
          <div className="statusbar">
            <div className="trail">
              {!active && core.stack.length > 0 && <span className="idle-hint">挂起中，点按恢复：</span>}
              {core.stack.map((e, i) => (
                <span key={e.sessionId} className="chip susp">
                  <button onClick={() => core.resumeStackAt(i)} title="点击恢复">
                    ⏸ {e.itemName} {fmtDurShort(e.accumulatedMs)}
                  </button>
                  <button
                    className="x"
                    onClick={() => {
                      const name = e.itemName;
                      core.removeStackAt(i);
                      toast(`已结束挂起任务「${name}」，已记录时长保留`);
                    }}
                    title="结束这个挂起任务（已记录时长会保留）"
                  >
                    ×
                  </button>
                </span>
              ))}
              {active && (
                <span className="chip live" style={{ borderColor: core.getSlot(active.slotId)?.accent }}>
                  <button onClick={() => setPill({ kind: "backfill" })} title="点击调整开始时间或补备注">
                    ● {active.itemName}{" "}
                    <LiveDuration startMs={active.startMs} baseMs={active.accumulatedMs} />
                  </button>
                  <button
                    className="x"
                    onClick={() => tapSlot(core, ui, active.slotId)}
                    title={
                      core.stack.length
                        ? "结束当前工作（已记录时长保留；挂起的上一项会自动恢复）"
                        : "结束当前工作（已记录时长保留）"
                    }
                  >
                    ×
                  </button>
                </span>
              )}
            </div>
          </div>
        )}

        {!ready && !bootError && <div className="loading">正在读取数据库…</div>}
        {bootError && (
          <div className="storage-error">
            读取数据失败：{bootError}（为避免覆盖真实数据，已暂停保存）
            <button className="mini" onClick={() => setBootTry((n) => n + 1)}>
              重试
            </button>
          </div>
        )}
        {ready && stale && (
          <div className="storage-error">
            保存已暂停：{storageError || getStorageError()}。重新载入最新数据后才能继续保存（本窗口还没保存的改动会丢失）
            <button className="mini" onClick={() => setBootTry((n) => n + 1)}>
              重新载入
            </button>
          </div>
        )}
        {ready && !stale && (storageError || getStorageError()) && (
          <div className="storage-error">保存失败：{storageError || getStorageError()}</div>
        )}

        {banner && (
          <button className="resume-banner" onClick={() => setBanner(null)} title="点击关闭">
            ⏵ {banner}
          </button>
        )}
        <ReminderCard
          items={reminderTasks}
          now={now}
          onDismiss={(taskId) =>
            setReminderIds((prev) => (taskId ? prev.filter((id) => id !== taskId) : []))
          }
        />
        <AlarmCard
          items={alarmItems}
          now={now}
          onDismiss={(id) => core.acknowledgeAlarm(id)}
          onSnooze={(id, min) => { core.snoozeAlarm(id, min, now); toast(`已延后 ${min} 分钟`); }}
          onEdit={(id, title, minute, repeat) => {
            const a = core.updateAlarm(id, { title, minute, repeat });
            if (a) toast(`已更新提醒：${minutesToAlarmTime(a.minute)}（${describeAlarmRepeat(a.repeat)}）${a.title}`);
          }}
        />
        <UndoPill />

        <main className="body">
          {view === "grid" && (
            <div className="grid-view">
              <TaskPanel date={dateKey(now)} variant="grid" capacityMin={settings.dailyCapacityMin} />
              <TileGrid tileMinWidth={settings.tileMinWidth} tileSwipe={settings.tileSwipe} legacyMajor={settings.layout === "asym"} />
            </div>
          )}
          {view === "today" && (
            <TodayView
              dayStart={dayStart}
              onPrevDay={() => setDayStart((d) => d - DAY)}
              onNextDay={() => setDayStart((d) => Math.min(startOfDay(Date.now()), d + DAY))}
              onToday={() => setDayStart(startOfDay(Date.now()))}
            />
          )}
          {view === "reports" && <Reports accountId={accountId} appRules={settings.appRules} />}
        </main>

        <nav className="tabs" aria-label="主导航">
          {([
            ["grid", "工作台"],
            ["today", view === "today" && dayStart !== startOfDay(now) ? dateKey(dayStart) : "今天"],
            ["reports", "洞察"],
          ] as [View, string][]).map(([id, label]) => (
            <button key={id} className={view === id ? "on" : ""} onClick={() => setView(id)} aria-label={label}>
              {label}
            </button>
          ))}
        </nav>

        {pill && <AdjustPill key={pill.kind + (pill.kind === "rollback" ? pill.segId : active?.sessionId ?? "")} state={pill} onClose={() => setPill(null)} />}
        {toastMsg && <div className="toast">{toastMsg}</div>}

        {settingsOpen && <SettingsDialog accountId={accountId} host={host} settings={settings} onChange={setSettings} onClose={() => setSettingsOpen(false)} allTemplates={allTemplates} dirTemplates={dirTemplates} dirTemplateErrors={dirTemplateErrors} reloadTemplates={() => void loadDirTemplates()} enabledTemplates={enabledTemplates} applyTemplate={applyTemplate} toast={toast} companionUrl={companionUrl} companionClients={companionClients} onStartDemo={demo ? undefined : onStartDemo} />}
        {helpOpen && <HelpPanel onClose={() => setHelpOpen(false)} onStartDemo={demo ? undefined : onStartDemo} />}
        {modal && (
          <Modals
            state={modal}
            legacyMajor={settings.layout === "asym"}
            accountId={accountId}
            idleChoice={settings.idle.lastChoice}
            onIdleChoice={(choice, bucket) =>
              setSettings((s) => ({ ...s, idle: { ...s.idle, lastChoice: { choice, bucket } } }))
            }
          />
        )}

        {ctx && (
          <div
            className="ctx"
            style={{ left: Math.min(ctx.x, window.innerWidth - 220), top: Math.min(ctx.y, window.innerHeight - ctx.items.length * 34 - 50) }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <div className="ctx-head">{ctx.header}</div>
            {ctx.items.map((it, i) =>
              it === "sep" ? (
                <div key={i} className="ctx-sep" />
              ) : (
                <button
                  key={i}
                  className={`ctx-item ${it.danger ? "danger" : ""}`}
                  onClick={() => {
                    setCtx(null);
                    it.fn();
                  }}
                >
                  {it.label}
                </button>
              ),
            )}
          </div>
        )}
      </div>
    </UiContext.Provider>
  );
}

/** 设置页「数据」里的自动备份条目（由后端 backup_list 返回） */
interface BackupInfo {
  file: string;
  createdMs: number;
  slots: number;
  tasks: number;
  segments: number;
  alarms: number;
  hasAttachments: boolean;
}

/** 备份现状（由后端 backup_status 返回） */
interface BackupStatus {
  dir: string;
  count: number;
  bytes: number;
  oldestMs: number | null;
  newestMs: number | null;
  lastError: string | null;
  intervalMs: number;
  keepHours: number;
  keepDays: number;
  maxBytes: number;
  prunableFiles: number;
  prunableBytes: number;
}

/** 数据目录信息（由后端 data_dir_info 返回） */
interface DataDirInfo {
  dir: string;
  isDefault: boolean;
  defaultDir: string;
  locationFile: string;
  usedBytes: number;
  freeBytes: number | null;
}

/** 一块磁盘的推荐信息（由后端 disk_recommendations 返回） */
interface DiskRecommendation {
  root: string;
  freeBytes: number;
  totalBytes: number;
  suggestedDir: string;
  current: boolean;
}

/** 字节数 → 人看的大小 */
function fmtBytes(n: number): string {
  if (!(n > 0)) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** 设置里可改的四项全局快捷键（key 是设置字段，action 是后端动作名） */
const HOTKEY_FIELDS: { key: keyof Settings["hotkeys"]; action: string; label: string }[] = [
  { key: "toggleMain", action: "toggle-main", label: "显隐主窗口" },
  { key: "toggleMini", action: "toggle-mini", label: "迷你条" },
  { key: "stop", action: "stop", label: "停止计时" },
  { key: "quickSwitch", action: "switch", label: "快速切换面板" },
];

/** 快捷键录制框：点一下，按下组合键就生效（必须带一个修饰键，避免抢普通打字） */
function HotkeyField({
  value,
  error,
  disabled,
  onCommit,
}: {
  value: string;
  error?: string | null;
  disabled?: boolean;
  onCommit: (combo: string) => void;
}) {
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const capture = (e: React.KeyboardEvent<HTMLButtonElement>) => {
    // Esc 不能冒泡出去：外层用 Esc 关整个设置
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      setRecording(false);
      setHint(null);
      return;
    }
    // Tab 留给切换焦点，不然没法离开这个控件
    if (e.key === "Tab") {
      setRecording(false);
      return;
    }
    // Backspace / Delete = 清空这一项（不用这个快捷键）
    if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      setRecording(false);
      setHint(null);
      e.currentTarget.blur();
      onCommit("");
      return;
    }
    if (["Control", "Alt", "Shift", "Meta"].includes(e.key)) {
      e.preventDefault();
      return;
    }
    e.preventDefault();
    const mods: string[] = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Super");
    if (!mods.length) {
      setHint("至少带一个 Ctrl / Alt / Shift");
      return;
    }
    let key = e.key;
    if (key === " ") key = "Space";
    else if (key.length === 1) key = key.toUpperCase();
    setRecording(false);
    setHint(null);
    // 录完就放开焦点，避免之后误按又把快捷键改了
    e.currentTarget.blur();
    onCommit([...mods, key].join("+"));
  };
  return (
    <span className="hotkey-field">
      <button
        type="button"
        className={`input hotkey-input${recording ? " recording" : ""}${!value && !recording ? " empty" : ""}`}
        disabled={disabled}
        title="点一下，然后按下新的组合键；Backspace 清除"
        onFocus={() => setRecording(true)}
        onBlur={() => {
          setRecording(false);
          setHint(null);
        }}
        onKeyDown={capture}
      >
        {recording ? "按下组合键…" : value || "未设置"}
      </button>
      {(hint || error) && <span className="hotkey-error">{hint ?? error}</span>}
    </span>
  );
}

function SettingsDialog({ accountId, host, settings, onChange, onClose, allTemplates, dirTemplates, dirTemplateErrors, reloadTemplates, enabledTemplates, applyTemplate, toast, companionUrl, companionClients, onStartDemo }: { accountId: string; host: boolean; settings: Settings; onChange: (s: Settings) => void; onClose: () => void; allTemplates: Template[]; dirTemplates: Template[]; dirTemplateErrors: { file: string; error: string }[]; reloadTemplates: () => void; enabledTemplates: string[]; applyTemplate: (name: string) => void; toast: (m: string) => void; companionUrl: string | null; companionClients: { count: number; peers: string[] }; onStartDemo?: () => void }) {
  const set = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });
  const [settingsTab, setSettingsTab] = useState<"general" | "appearance" | "devices" | "data" | "advanced">("general");
  const setAi = (patch: Partial<Settings["ai"]>) => onChange({ ...settings, ai: { ...settings.ai, ...patch } });
  const setAuto = (patch: Partial<Settings["autoTemplate"]>) => onChange({ ...settings, autoTemplate: { ...settings.autoTemplate, ...patch } });
  const setIdle = (patch: Partial<Settings["idle"]>) => onChange({ ...settings, idle: { ...settings.idle, ...patch } });
  const setLongRun = (patch: Partial<Settings["longRun"]>) => onChange({ ...settings, longRun: { ...settings.longRun, ...patch } });
  const setQuiet = (patch: Partial<Settings["quietHours"]>) =>
    onChange({ ...settings, quietHours: { ...settings.quietHours, ...patch } });
  const setCompanion = (patch: Partial<Settings["companion"]>) => onChange({ ...settings, companion: { ...settings.companion, ...patch } });
  const setGesture = (key: keyof GestureMap, value: GestureAction) =>
    setCompanion({ gestures: { ...settings.companion.gestures, [key]: value } });
  const fmtHold = (ms: number) => {
    if (!(ms > 0)) return "关闭";
    return `${(ms / 1000).toFixed(2).replace(/0+$/, "").replace(/\.$/, "")} 秒`;
  };
  const setAppUsage = (patch: Partial<Settings["appUsage"]>) => onChange({ ...settings, appUsage: { ...settings.appUsage, ...patch } });
  const setAppRules = (appRules: AppRule[]) => onChange({ ...settings, appRules });
  const setBackfill = (patch: Partial<Settings["backfill"]>) => onChange({ ...settings, backfill: { ...settings.backfill, ...patch } });
  const setJira = (patch: Partial<Settings["jira"]>) => onChange({ ...settings, jira: { ...settings.jira, ...patch } });
  const restoreInput = useRef<HTMLInputElement>(null);
  // 自动备份只存在于桌面版真实账号的 SQLite 库里
  const canAutoBackup = isTauri() && accountId !== "demo";
  const [backups, setBackups] = useState<BackupInfo[] | null>(null);
  const [backupStatus, setBackupStatus] = useState<BackupStatus | null>(null);
  const [pruneBusy, setPruneBusy] = useState(false);
  const loadBackups = useCallback(() => {
    if (!canAutoBackup) return;
    const tzOffsetMin = new Date().getTimezoneOffset();
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        Promise.all([
          invoke<BackupInfo[]>("backup_list", { accountId }),
          invoke<BackupStatus>("backup_status", { accountId, tzOffsetMin }),
        ]),
      )
      .then(([list, status]) => {
        setBackups(Array.isArray(list) ? list : []);
        setBackupStatus(status ?? null);
      })
      .catch(() => {
        setBackups([]);
        setBackupStatus(null);
      });
  }, [accountId, canAutoBackup]);
  // 数据目录只有主人窗口能改
  const canMoveData = isTauri() && accountId === OWNER_ID && !host;
  // 全局快捷键也只用主人窗口管（本机一份，跟账号数据无关）
  const canEditHotkeys = canMoveData;
  // 模板目录（当前数据目录下的 templates，随数据目录迁移）：只有主人窗口能往里导入/删除文件，其它窗口只读
  const canManageTemplates = canMoveData;
  const importTemplateRef = useRef<HTMLInputElement>(null);
  const openTemplatesDir = () => {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("open_data_dir", { which: "templates" }))
      .catch((err) => toast(`打开模板目录失败：${err instanceof Error ? err.message : String(err)}`));
  };
  const importTemplateFromFile = async (file: File) => {
    try {
      const text = await file.text();
      const r = parseTemplateFile(file.name, text);
      const tpl = r.template;
      if (!tpl) {
        toast(`导入失败：${r.error ?? "模板格式不对"}`);
        return;
      }
      const existingDir = dirTemplates.find((t) => t.name === tpl.name);
      const exists = existingDir || settings.userTemplates.some((t) => t.name === tpl.name) || BUILTIN_TEMPLATES.some((t) => t.name === tpl.name);
      if (exists && !window.confirm(`已有同名模板「${tpl.name}」，导入后会以导入文件为准，继续？`)) return;
      const { invoke } = await import("@tauri-apps/api/core");
      const savedName = await invoke<string>("template_save_file", {
        fileName: existingDir?.file ?? `${tpl.name}.json`,
        content: text.replace(/^\uFEFF/, ""),
      });
      // 清掉应用内同名模板（否则它会盖住刚导入的目录版本），并默认启用
      onChange({
        ...settings,
        userTemplates: settings.userTemplates.filter((t) => t.name !== tpl.name),
        enabledTemplates: settings.enabledTemplates.includes(tpl.name)
          ? settings.enabledTemplates
          : [...settings.enabledTemplates, tpl.name],
      });
      reloadTemplates();
      toast(`已导入模板「${tpl.name}」→ 模板目录/${savedName}`);
    } catch (err) {
      toast(`导入失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const [hotkeyErrors, setHotkeyErrors] = useState<Record<string, string | null>>({});
  const [hotkeyBusy, setHotkeyBusy] = useState(false);
  const applyHotkeys = useCallback(
    (next: Settings["hotkeys"]) => {
      if (!canEditHotkeys) return;
      setHotkeyBusy(true);
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke<HotkeyResult[]>("hotkeys_apply", { bindings: hotkeyBindings(next) }))
        .then((list) => {
          const map: Record<string, string | null> = {};
          for (const r of list ?? []) map[r.action] = r.ok ? null : r.error || "注册失败";
          setHotkeyErrors(map);
        })
        .catch((err) => toast(`快捷键注册失败：${err instanceof Error ? err.message : String(err)}`))
        .finally(() => setHotkeyBusy(false));
    },
    [canEditHotkeys, toast],
  );
  // 打开设置就同步一次：注册当前配置，顺便当场显示哪一组被其他软件占了
  useEffect(() => {
    applyHotkeys(settings.hotkeys);
    // 只在打开时检测一次；改键时会单独 apply
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [dirInfo, setDirInfo] = useState<DataDirInfo | null>(null);
  const [disks, setDisks] = useState<DiskRecommendation[] | null>(null);
  const [dirDraft, setDirDraft] = useState("");
  const [dirBusy, setDirBusy] = useState(false);
  const loadDirInfo = useCallback(() => {
    if (!canMoveData) return;
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        Promise.all([
          invoke<DataDirInfo>("data_dir_info"),
          invoke<DiskRecommendation[]>("disk_recommendations").catch(() => [] as DiskRecommendation[]),
        ]),
      )
      .then(([info, list]) => {
        setDirInfo(info);
        setDirDraft(info.dir);
        setDisks(Array.isArray(list) ? list : []);
      })
      .catch(() => setDirInfo(null));
  }, [canMoveData]);
  useEffect(() => {
    if (settingsTab === "data") {
      loadBackups();
      loadDirInfo();
    }
  }, [settingsTab, loadBackups, loadDirInfo]);
  const pickDataDir = async () => {
    setDirBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const picked = await invoke<string | null>("pick_data_dir");
      if (picked) setDirDraft(picked);
    } catch (err) {
      toast(`打开目录选择器失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDirBusy(false);
    }
  };
  const moveDataDir = async (target: string) => {
    const oldDir = dirInfo?.dir ?? "";
    if (!window.confirm(`把数据库、账号、附件、备份和模板整体复制到：\n${target}\n\nWebView2 缓存会在新位置重建（不复制），旧目录的数据会保留，不会自动删除。复制完成后应用会自动重启。继续？`)) return;
    setDirBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const info = await invoke<DataDirInfo>("data_dir_move", { target });
      setDirInfo(info);
      window.alert(`已复制到：\n${info.dir}\n\n应用将重启并从新位置读取数据。旧目录保留在：\n${oldDir}`);
      await invoke("restart_app");
    } catch (err) {
      toast(`切换失败：${err instanceof Error ? err.message : String(err)}`);
      setDirBusy(false);
    }
  };
  const resetDataDir = async () => {
    if (!dirInfo) return;
    if (!window.confirm(`把当前数据（数据库、账号、附件、备份和模板）复制回默认目录：\n${dirInfo.defaultDir}\n\nWebView2 缓存不复制，重启后会在新位置重建；默认目录里若有旧库会先改名保留，不会覆盖。复制完成后应用会自动重启。继续？`)) return;
    setDirBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const info = await invoke<DataDirInfo>("data_dir_reset");
      setDirInfo(info);
      window.alert(`已复制回：\n${info.dir}\n\n应用将重启并从默认位置读取数据。`);
      await invoke("restart_app");
    } catch (err) {
      toast(`恢复默认目录失败：${err instanceof Error ? err.message : String(err)}`);
      setDirBusy(false);
    }
  };
  const openDataDir = (which?: "backups") => {
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("open_data_dir", { which }))
      .catch((err) => toast(`打开失败：${err instanceof Error ? err.message : String(err)}`));
  };
  const pruneBackups = async () => {
    if (!backupStatus) return;
    const tip = backupStatus.prunableFiles
      ? `将按新策略删掉 ${backupStatus.prunableFiles} 份旧备份，并把老的明文备份压缩，预计腾出 ${fmtBytes(backupStatus.prunableBytes)}+。\n\n只动备份，不动数据库。继续？`
      : "将把老的明文备份压缩成 .json.gz，不删任何数据。继续？";
    if (!window.confirm(tip)) return;
    setPruneBusy(true);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const status = await invoke<BackupStatus>("backup_prune_now", {
        accountId,
        tzOffsetMin: new Date().getTimezoneOffset(),
      });
      setBackupStatus(status);
      loadBackups();
      toast(`已清理：剩 ${status.count} 份，占用 ${fmtBytes(status.bytes)}`);
    } catch (err) {
      toast(`清理失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPruneBusy(false);
    }
  };
  const addAlarmFromDraft = () => {
    const hm = /^(\d{1,2}):(\d{2})$/.exec(alarmDraft.time.trim());
    if (!hm || Number(hm[1]) > 23 || Number(hm[2]) > 59) {
      toast("提醒时间格式不对，用 HH:mm");
      return;
    }
    const minute = Number(hm[1]) * 60 + Number(hm[2]);
    const repeat: AlarmRepeat | null =
      alarmDraft.repeat === "daily"
        ? { kind: "daily" }
        : alarmDraft.repeat === "workday"
          ? { kind: "weekdays", weekdays: [1, 2, 3, 4, 5] }
          : alarmDraft.repeat === "weekly"
            ? alarmDraft.days.length
              ? { kind: "weekdays", weekdays: [...alarmDraft.days].sort() }
              : null
            : alarmDraft.repeat === "interval"
              ? { kind: "interval", days: Math.max(1, Math.min(365, Math.round(alarmDraft.everyDays) || 1)), anchor: dateKey(Date.now()) }
              : { kind: "once", date: dateKey(Date.now()) };
    if (!repeat) {
      toast("每周至少选一天");
      return;
    }
    const title = alarmDraft.title.trim() || "提醒";
    const alarm = core.addAlarm({ title, minute, repeat });
    if (!alarm) {
      toast("提醒设置失败");
      return;
    }
    sfx.done();
    toast(`已设提醒（${describeAlarmRepeat(repeat)} ${minutesToAlarmTime(minute)}）：${title}`);
    setAlarmDraft((d) => ({ ...d, title: "" }));
  };

  const [alarmDraft, setAlarmDraft] = useState<{
    title: string;
    time: string;
    repeat: "once" | "daily" | "workday" | "weekly" | "interval";
    days: number[];
    everyDays: number;
  }>({ title: "", time: "09:00", repeat: "daily", days: [1], everyDays: 2 });
  const [editingAlarmId, setEditingAlarmId] = useState<string | null>(null);
  const exportBackup = async (): Promise<string | null> => {
    const snap = core.toSnapshot();
    const stem = `timestack-backup-${dateKey(Date.now())}`;
    if (isTauri() && accountId !== "demo") {
      const { invoke } = await import("@tauri-apps/api/core");
      return await invoke<string>("export_backup_zip", {
        accountId,
        snapshot: snap,
        name: `${stem}.zip`,
      });
    }
    return await saveText(`${stem}.json`, JSON.stringify(snap, null, 2), "application/json");
  };
  const restoreFromFile = async (file: File) => {
    const zip = /\.zip$/i.test(file.name) || file.type.includes("zip");
    let candidate: Partial<Snapshot> | null = null;
    if (zip) {
      if (!isTauri() || accountId === "demo") {
        toast("ZIP 恢复需要桌面版真实账号");
        return;
      }
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const bytes = Array.from(new Uint8Array(await file.arrayBuffer()));
        candidate = await invoke<Snapshot>("restore_backup_zip", { accountId, bytes });
      } catch (err) {
        toast(`ZIP 恢复失败：${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await file.text());
      } catch {
        toast("备份文件不是有效的 JSON");
        return;
      }
      const raw = parsed as Record<string, unknown>;
      candidate = (raw && typeof raw.snapshot === "object" && raw.snapshot ? raw.snapshot : raw) as Partial<Snapshot>;
    }
    if (!candidate || !Array.isArray(candidate.slots) || !Array.isArray(candidate.tasks) || !Array.isArray(candidate.segments)) {
      toast("这不是 TimeStack 的完整备份文件");
      return;
    }
    const counts = `方块 ${candidate.slots.length} · 任务 ${candidate.tasks.length} · 记录 ${candidate.segments.length} 段`;
    if (!window.confirm(`将用备份覆盖当前账号的数据。\n\n文件：${file.name}\n内容：${counts}\n\n恢复前会先把当前数据备份一份。继续？`)) return;
    if (!(await backupBeforeRestore())) return;
    let backupPath: string | null = null;
    try {
      backupPath = await exportBackup();
    } catch {
      /* 自动备份失败也允许继续，但下面会在提示里说明 */
    }
    await applyRestore(
      candidate as Snapshot,
      `已恢复：${counts}${backupPath ? `；恢复前数据已备份到 ${backupPath}` : "；恢复前自动备份失败，请手动备份当前数据"}`,
    );
  };
  /** 恢复前强制留一份当前数据（含附件）；失败就中止，内存和库都不动 */
  const backupBeforeRestore = async (): Promise<boolean> => {
    if (!canAutoBackup) return true;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("backup_now", { accountId, tzOffsetMin: new Date().getTimezoneOffset() });
      return true;
    } catch (err) {
      toast(`恢复已取消：备份当前数据失败（${err instanceof Error ? err.message : String(err)}），没有覆盖任何数据`);
      return false;
    }
  };
  /** 载入备份并写库（调用前必须已经留好当前数据的备份） */
  const applyRestore = async (candidate: Snapshot, doneMsg: string) => {
    try {
      core.load(candidate);
      // 恢复是「故意覆盖」，必须显式 force，否则后端会拦下「把非空变空」的写入
      const saveErr = await persistNow(true);
      if (isTauri() && accountId !== "demo") {
        void import("@tauri-apps/api/core")
          .then(({ invoke }) =>
            invoke("attachment_cleanup", { accountId }),
          )
          .catch(() => {});
      }
      toast(saveErr ? `恢复已载入，但保存失败：${saveErr}（数据仍在内存里，请重试或手动备份）` : doneMsg);
    } catch (err) {
      toast(`恢复失败：${err instanceof Error ? err.message : String(err)}`);
    }
    loadBackups();
  };
  /** 用设置页里列出的一份自动备份覆盖当前账号 */
  const restoreFromBackup = async (info: BackupInfo) => {
    const when = new Date(info.createdMs).toLocaleString("zh-CN", { hour12: false });
    const counts = `方块 ${info.slots} · 任务 ${info.tasks} · 记录 ${info.segments} 段`;
    if (!window.confirm(`将用这份自动备份覆盖当前账号的数据。\n\n时间：${when}\n内容：${counts}\n\n恢复前会先把当前数据自动备份一份，可以再退回去。继续？`)) return;
    if (!(await backupBeforeRestore())) return;
    let candidate: Snapshot;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      candidate = await invoke<Snapshot>("backup_restore", { accountId, file: info.file });
    } catch (err) {
      toast(`读取备份失败：${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    await applyRestore(candidate, `已恢复到 ${when} 的备份：${counts}；恢复前的数据已自动备份，在列表最上面可以退回去`);
  };
  // Jira 只读同步：调 Rust 拉工单 → 按 jiraKey 去重导入为收件箱任务
  const [jiraBusy, setJiraBusy] = useState(false);
  const [jiraMsg, setJiraMsg] = useState("");
  const syncJira = async () => {
    setJiraBusy(true);
    setJiraMsg("");
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const issues = await invoke<{ key: string; summary: string; estimate_min: number | null; url: string }[]>("jira_sync", {
        accountId,
        cfg: settings.jira,
      });
      let created = 0;
      for (const it of issues) {
        if (core.upsertJiraTask({ key: it.key, text: it.summary, estimateMin: it.estimate_min, url: it.url }).created) created++;
      }
      setJiraMsg(`同步完成：${issues.length} 个工单，新增 ${created} 个任务，其余已更新`);
      toast(`Jira 同步完成：新增 ${created} 个任务`);
    } catch (e) {
      setJiraMsg(`同步失败：${String(e)}`);
    } finally {
      setJiraBusy(false);
    }
  };
  const ui = useUi();
  const canDesktopSettings = !host && accountId === OWNER_ID;

  return (
    <div className="backdrop backdrop-top" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <span>设置</span>
          <button className="mini" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="seg settings-tabs">
          {([
            ["general", "常规"],
            ["appearance", "外观与布局"],
            ["devices", "设备与同步"],
            ["data", "数据与账号"],
            ["advanced", "高级"],
          ] as ["general" | "appearance" | "devices" | "data" | "advanced", string][]).map(([id, label]) => (
            <button key={id} className={settingsTab === id ? "on" : ""} onClick={() => setSettingsTab(id)}>
              {label}
            </button>
          ))}
        </div>
        <div className="modal-body settings-body" data-tab={settingsTab}>
          <div className="field" data-tab="general">
            模板（勾选 = 启用，启用的模板出现在顶栏「模板…」快速切换里；应用会整体替换方块，历史记录保留）
            <div className="tpl-list">
              {allTemplates.map((t) => {
                const enabled = settings.enabledTemplates.includes(t.name);
                const source = t.file
                  ? isBuiltinTemplateFile(t.file)
                    ? " · 默认模板"
                    : " · 模板目录"
                  : t.builtin
                    ? " · 内置"
                    : " · 我的";
                return (
                  <div key={t.name} className="tpl-row">
                    <label className="chk">
                      <input
                        type="checkbox"
                        checked={enabled}
                        onChange={(e) =>
                          set({
                            enabledTemplates: e.target.checked
                              ? [...settings.enabledTemplates, t.name]
                              : settings.enabledTemplates.filter((n) => n !== t.name),
                          })
                        }
                      />
                      <span className="tpl-name">
                        {t.name}
                        <span className="muted"> {t.slots.length} 方块{source}</span>
                      </span>
                    </label>
                    <button className="mini" onClick={() => ui.openTemplateEdit(t.name)} title="编辑这个模板（内置/模板目录的模板编辑后会存为你的同名版本并优先使用）">
                      编辑
                    </button>
                    <button className="mini" onClick={() => applyTemplate(t.name)} title="立即应用">
                      应用
                    </button>
                    {!t.builtin && (!t.file || canManageTemplates) && (
                      <button
                        className="mini danger"
                        onClick={() => {
                          if (t.file) {
                            if (!window.confirm(`删除模板目录里的文件「${t.file}」？（只删这个模板文件，不动数据）`)) return;
                            void import("@tauri-apps/api/core")
                              .then(({ invoke }) => invoke("template_delete_file", { fileName: t.file }))
                              .then(() => {
                                set({
                                  enabledTemplates: settings.enabledTemplates.filter((n) => n !== t.name),
                                  seenTemplateFiles: (settings.seenTemplateFiles ?? []).filter((f) => f !== t.file),
                                });
                                reloadTemplates();
                                toast(`已删除模板「${t.name}」`);
                              })
                              .catch((err) => toast(`删除失败：${err instanceof Error ? err.message : String(err)}`));
                            return;
                          }
                          set({
                            userTemplates: settings.userTemplates.filter((x) => x.name !== t.name),
                            enabledTemplates: settings.enabledTemplates.filter((n) => n !== t.name),
                          });
                          toast(`已删除模板「${t.name}」`);
                        }}
                      >
                        删
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
            <div className="row" style={{ flexWrap: "wrap" }}>
              <button className="mini" onClick={() => ui.openTemplateEdit(null)} title="从空白新建一个模板">
                ＋ 新建模板
              </button>
              <button className="mini" onClick={() => ui.openTemplateEdit(null, true)} title="以当前方块为底稿新建模板">
                从当前方块新建
              </button>
              {canManageTemplates && (
                <>
                  <button className="mini" onClick={() => importTemplateRef.current?.click()} title="从电脑里选一个 .json 模板文件导入（复制到模板目录）">
                    导入模板文件…
                  </button>
                  <button className="mini" onClick={openTemplatesDir} title="打开模板目录（当前数据目录下的 templates，默认 %APPDATA%\timestack\templates，随数据目录迁移；把 .json 复制进去即可）">
                    打开模板目录
                  </button>
                  <button
                    className="mini"
                    title="重新生成被删掉的默认模板文件（工作日 / 休息日 / 学习模式；同名的会覆盖，其它自建模板不动）"
                    onClick={() => {
                      if (!window.confirm("重新生成并覆盖默认模板文件（工作日 / 休息日 / 学习模式）？\n你自己加的其它模板文件不受影响。")) return;
                      void seedDefaultTemplates(true)
                        .then((written) => {
                          reloadTemplates();
                          toast(written.length ? `已恢复 ${written.length} 个默认模板文件` : "默认模板文件都在，没有变化");
                        })
                        .catch((err) => toast(`恢复默认模板失败：${err instanceof Error ? err.message : String(err)}`));
                    }}
                  >
                    恢复默认模板
                  </button>
                  <input
                    ref={importTemplateRef}
                    type="file"
                    accept=".json,application/json"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f) void importTemplateFromFile(f);
                    }}
                  />
                </>
              )}
              <button className="mini" onClick={reloadTemplates} title="重新扫描模板目录">
                刷新
              </button>
            </div>
            <span className="muted" style={{ fontSize: 11, lineHeight: 1.6 }}>
              {'模板目录：当前数据目录下的 templates（默认 %APPDATA%\\timestack\\templates，随数据目录迁移；默认模板 工作日 / 休息日 / 学习模式 就在里面，可以改也可以删；删掉后点「恢复默认模板」重新生成）。把 .json 复制进去，回这里点「刷新」或重启就会出现在列表并自动启用。格式见目录里的 README.md，name 必填；例如 {"name":"备考周","slots":[{"name":"课程学习","items":["看课","跟练"],"color":"钢青","major":true}]}'}
            </span>
            {dirTemplateErrors.length > 0 && (
              <span style={{ fontSize: 11, color: "var(--danger, #c33)" }}>
                模板目录里有 {dirTemplateErrors.length} 个文件读不出来：{dirTemplateErrors.map((e) => `${e.file}（${e.error}）`).join("；")}
              </span>
            )}
          </div>
          <label className="chk" data-tab="general">
            <input
              type="checkbox"
              checked={settings.autoTemplate.enabled}
              onChange={(e) => setAuto({ enabled: e.target.checked })}
            />
            按星期自动切换（周一至周五用工作日模板，周六日用休息日模板；当天首次打开时应用）
          </label>
          {settings.autoTemplate.enabled && (
            <div className="row" data-tab="general">
              <label className="field">
                工作日模板
                <select className="input" value={settings.autoTemplate.weekday} onChange={(e) => setAuto({ weekday: e.target.value })}>
                  {enabledTemplates.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                  {!enabledTemplates.length && <option value={settings.autoTemplate.weekday}>{settings.autoTemplate.weekday}（未启用）</option>}
                </select>
              </label>
              <label className="field">
                休息日模板
                <select className="input" value={settings.autoTemplate.weekend} onChange={(e) => setAuto({ weekend: e.target.value })}>
                  {enabledTemplates.map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                  {!enabledTemplates.length && <option value={settings.autoTemplate.weekend}>{settings.autoTemplate.weekend}（未启用）</option>}
                </select>
              </label>
            </div>
          )}
          {canDesktopSettings && (
            <div className="field" data-tab="appearance">
              主题
              <div className="theme-row">
              {(
                [
                  { id: "graphite", label: "石墨", dots: ["#17191c", "#23272f", "#3fb97c"] },
                  { id: "midnight", label: "午夜蓝", dots: ["#101726", "#1a2538", "#5c84b4"] },
                  { id: "paper", label: "暖纸", dots: ["#eae3d2", "#faf7f0", "#d9a53c"] },
                  { id: "mist", label: "晨雾", dots: ["#e4e9ee", "#f7f9fb", "#3b719c"] },
                ] as { id: ThemeName; label: string; dots: string[] }[]
              ).map((t) => (
                <button
                  key={t.id}
                  className={"theme-card" + (settings.theme === t.id ? " on" : "")}
                  onClick={() => set({ theme: t.id })}
                >
                  <span className="theme-dots">
                    {t.dots.map((c, i) => (
                      <i key={i} style={{ background: c }} />
                    ))}
                  </span>
                  <span>{t.label}</span>
                </button>
              ))}
            </div>
            </div>
          )}
          {canDesktopSettings && (
            <label className="chk" data-tab="appearance">
              <input type="checkbox" checked={settings.sound} onChange={(e) => set({ sound: e.target.checked })} />
              操作音效
            </label>
          )}
          <label className="chk" data-tab="general">
            <input
              type="checkbox"
              checked={settings.autoStart}
              onChange={(e) => set({ autoStart: e.target.checked })}
            />
            开机自启动（桌面版，默认开启）
          </label>
          <label className="chk" data-tab="general">
            <input
              type="checkbox"
              checked={settings.idle.enabled}
              onChange={(e) => setIdle({ enabled: e.target.checked })}
            />
            离座检测（键鼠无输入超过阈值或锁屏，归来后询问这段时间怎么算；不足 5 分钟不打扰，时间留在原任务；仅桌面版可用）
          </label>
          {settings.idle.enabled && (
            <label className="field" data-tab="general">
              离开多久后询问
              <select
                className="input"
                value={settings.idle.thresholdMin}
                onChange={(e) => setIdle({ thresholdMin: Number(e.target.value) })}
              >
                {[1, 2, 3, 5, 10, 15].map((m) => (
                  <option key={m} value={m}>
                    {m} 分钟
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="field" data-tab="general">
            全局快捷键（本机生效，改完立即重新注册）
            {canEditHotkeys ? (
              <>
                {HOTKEY_FIELDS.map((f) => (
                  <div key={f.key} className="row" style={{ alignItems: "center", gap: 8 }}>
                    <span style={{ width: 96, fontSize: 12 }}>{f.label}</span>
                    <HotkeyField
                      value={settings.hotkeys[f.key]}
                      disabled={hotkeyBusy}
                      error={hotkeyErrors[f.action]}
                      onCommit={(combo) => {
                        const next = { ...settings.hotkeys, [f.key]: combo };
                        set({ hotkeys: next });
                        applyHotkeys(next);
                      }}
                    />
                  </div>
                ))}
                <div className="row" style={{ alignItems: "center", gap: 8 }}>
                  <button
                    className="mini"
                    disabled={hotkeyBusy}
                    onClick={() => {
                      const next = { ...DEFAULT_HOTKEYS };
                      set({ hotkeys: next });
                      applyHotkeys(next);
                    }}
                  >
                    恢复默认
                  </button>
                  <span className="muted" style={{ fontSize: 11 }}>
                    点一下输入框，再按下新组合键；Backspace 清除（不用这一项）。冲突时这里会提示。
                  </span>
                </div>
                <label className="chk" style={{ marginTop: 4 }}>
                  <input
                    type="checkbox"
                    checked={settings.switchPanel.autoClose}
                    onChange={(e) => set({ switchPanel: { autoClose: e.target.checked } })}
                  />
                  快速切换面板：执行后自动关闭（默认不关，方便连着切几项；不关时 Ctrl+Enter 执行并关闭）
                </label>
              </>
            ) : (
              <span className="muted" style={{ fontSize: 11 }}>
                由主人窗口设置
              </span>
            )}
          </div>
          <div className="field" data-tab="devices">
            Jira 只读同步（分配给我的未完成工单 → 收件箱任务；token 只存本机）
            <div className="row" style={{ gap: 6 }}>
              <input className="input" style={{ flex: 2 }} placeholder="https://your.atlassian.net" value={settings.jira.baseUrl} onChange={(e) => setJira({ baseUrl: e.target.value })} />
              <input className="input" style={{ flex: 1 }} placeholder="邮箱" value={settings.jira.email} onChange={(e) => setJira({ email: e.target.value })} />
              <input className="input" style={{ flex: 1 }} type="password" placeholder="API token" value={settings.jira.token} onChange={(e) => setJira({ token: e.target.value })} />
            </div>
            <div className="row" style={{ alignItems: "center", gap: 8, marginTop: 6 }}>
              <button
                className="mini accent"
                disabled={jiraBusy || !settings.jira.baseUrl || !settings.jira.email || !settings.jira.token}
                onClick={() => void syncJira()}
              >
                {jiraBusy ? "同步中…" : "立即同步"}
              </button>
              {jiraMsg && <span className="muted" style={{ fontSize: 11 }}>{jiraMsg}</span>}
            </div>
          </div>
          <label className="field check" data-tab="general">
            <input
              type="checkbox"
              checked={settings.longRun.enabled}
              onChange={(e) => setLongRun({ enabled: e.target.checked })}
            />
            长时提醒（同一个任务连续跑太久时发系统通知提醒休息或切换；休息方块不提醒）
          </label>
          {settings.longRun.enabled && (
            <label className="field" data-tab="general">
              连续运行多久提醒
              <select
                className="input"
                value={settings.longRun.thresholdMin}
                onChange={(e) => setLongRun({ thresholdMin: Number(e.target.value) })}
              >
                {[45, 60, 90, 120, 180].map((m) => (
                  <option key={m} value={m}>
                    {m} 分钟
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="chk" data-tab="general">
            <input
              type="checkbox"
              checked={settings.quietHours.enabled}
              onChange={(e) => setQuiet({ enabled: e.target.checked })}
            />
            免打扰时段（提醒仍会弹卡和发系统通知，但不响铃；跨午夜也支持）
          </label>
          {settings.quietHours.enabled && (
            <div className="row" data-tab="general">
              <label className="field">
                开始
                <TimeField
                  value={minutesToAlarmTime(settings.quietHours.start)}
                  onChange={(v) => {
                    const m = timeToMinutes(v);
                    if (m != null) setQuiet({ start: m });
                  }}
                  hint={false}
                  ariaLabel="免打扰开始时间"
                />
              </label>
              <label className="field">
                结束
                <TimeField
                  value={minutesToAlarmTime(settings.quietHours.end)}
                  onChange={(v) => {
                    const m = timeToMinutes(v);
                    if (m != null) setQuiet({ end: m });
                  }}
                  hint={false}
                  ariaLabel="免打扰结束时间"
                />
              </label>
            </div>
          )}
          <div className="field" data-tab="general">
            提醒（到点弹常驻醒目卡 + 系统通知 + 窗口置顶；只响不记时，点提醒不会开始计时；加任务框输入 *14:30 标题 也能建，*每3天 08:00 标题 可按间隔重复）
            {core.alarms.length === 0 && (
              <span className="muted" style={{ fontSize: 11 }}>
                还没有提醒。下面可添加，或在加任务框输入 *每天 09:00 喝水。
              </span>
            )}
            {core.alarms.map((a) =>
              editingAlarmId === a.id ? (
                <AlarmEditor
                  key={a.id}
                  alarm={a}
                  onSave={(title, minute, repeat) => {
                    const updated = core.updateAlarm(a.id, { title, minute, repeat });
                    if (updated) toast(`已更新提醒：${updated.title} ${minutesToAlarmTime(updated.minute)}（${describeAlarmRepeat(updated.repeat)}）`);
                    setEditingAlarmId(null);
                  }}
                  onCancel={() => setEditingAlarmId(null)}
                />
              ) : (
                <div key={a.id} className="row" style={{ gap: 8, alignItems: "center" }}>
                  <input type="checkbox" checked={a.enabled} onChange={(e) => core.updateAlarm(a.id, { enabled: e.target.checked })} aria-label="启用" />
                  <b style={{ minWidth: 44 }}>{minutesToAlarmTime(a.minute)}</b>
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.title}</span>
                  <span className="muted" style={{ fontSize: 11 }}>
                    {describeAlarmRepeat(a.repeat)}
                    {a.repeat.kind === "once" && a.lastFiredDate ? " · 已响" : ""}
                  </span>
                  <button className="mini" onClick={() => setEditingAlarmId(a.id)}>
                    改
                  </button>
                  <button className="mini" onClick={() => { core.removeAlarm(a.id); toast(`已删除提醒：${a.title}`); }}>
                    删
                  </button>
                </div>
              ),
            )}
            <div className="row" style={{ gap: 8, marginTop: 6, alignItems: "center" }}>
              <input className="input" style={{ flex: 2 }} placeholder="标题，如 起来走走" value={alarmDraft.title} onChange={(e) => setAlarmDraft((d) => ({ ...d, title: e.target.value }))} />
              <TimeField value={alarmDraft.time} onChange={(v) => setAlarmDraft((d) => ({ ...d, time: v }))} hint={false} ariaLabel="提醒时间" />
              <select className="input" value={alarmDraft.repeat} onChange={(e) => setAlarmDraft((d) => ({ ...d, repeat: e.target.value as typeof d.repeat }))}>
                <option value="once">一次（今天）</option>
                <option value="daily">每天</option>
                <option value="workday">工作日</option>
                <option value="weekly">每周…</option>
                <option value="interval">每 N 天</option>
              </select>
              {alarmDraft.repeat === "interval" && (
                <label className="row" style={{ gap: 4, fontSize: 12 }}>
                  每
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={365}
                    style={{ width: 64 }}
                    value={alarmDraft.everyDays}
                    onChange={(e) => setAlarmDraft((d) => ({ ...d, everyDays: Number(e.target.value) }))}
                    aria-label="每隔几天"
                  />
                  天
                </label>
              )}
              <button className="mini" onClick={addAlarmFromDraft}>添加</button>
            </div>
            {alarmDraft.repeat === "weekly" && (
              <div className="row" style={{ gap: 6, marginTop: 6 }}>
                {[1, 2, 3, 4, 5, 6, 7].map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`mini${alarmDraft.days.includes(d) ? " on" : ""}`}
                    onClick={() => setAlarmDraft((prev) => ({ ...prev, days: prev.days.includes(d) ? prev.days.filter((x) => x !== d) : [...prev.days, d] }))}
                  >
                  {"一二三四五六日"[d - 1]}
                  </button>
                ))}
              </div>
            )}
          </div>
          <label className="field check" data-tab="devices">
            <input
              type="checkbox"
              checked={settings.companion.enabled}
              onChange={(e) => setCompanion({ enabled: e.target.checked })}
            />
            手机外屏（同一 Wi-Fi 下用手机浏览器打开下方地址；桌面是唯一数据源，手机只显示和发指令）
          </label>
          {settings.companion.enabled && (
            <div className="field" data-tab="devices">
              外屏地址
              <span className="muted" style={{ lineHeight: 1.7 }}>
                {companionUrl ?? "启动中…（端口被占用会自动顺延）"}
                <br />
                显示当前任务、大计时器、挂起栈与今日累计；可远程停止，点挂起项可切回那件事
              </span>
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 6,
                  marginTop: 4,
                  color: companionClients.count > 0 ? "var(--accent-green-text)" : "var(--muted)",
                }}
              >
                <i
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    display: "inline-block",
                    background: companionClients.count > 0 ? "var(--led-run)" : "var(--led-idle)",
                  }}
                />
                {companionClients.count > 0
                  ? `已连接 ${companionClients.count} 台手机${companionClients.peers.length ? ` · ${companionClients.peers.join("、")}` : ""}`
                  : "暂无手机连接"}
              </span>
            </div>
          )}
          {settings.companion.enabled && (
            <>
              <div className="field" data-tab="devices">
                外屏防误触（按住时长，0 = 点按即生效）
                <div style={{ display: "flex", gap: 12, marginTop: 6 }}>
                  <label style={{ flex: 1, minWidth: 0 }}>
                    <span className="muted" style={{ fontSize: 11, display: "flex", justifyContent: "space-between" }}>
                      <span>开始</span>
                      <span>{fmtHold(settings.companion.startHoldMs)}</span>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={2000}
                      step={50}
                      value={settings.companion.startHoldMs}
                      onChange={(e) => setCompanion({ startHoldMs: Number(e.target.value) })}
                      style={{ width: "100%", accentColor: "var(--led-run)" }}
                    />
                  </label>
                  <label style={{ flex: 1, minWidth: 0 }}>
                    <span className="muted" style={{ fontSize: 11, display: "flex", justifyContent: "space-between" }}>
                      <span>停止</span>
                      <span>{fmtHold(settings.companion.stopHoldMs)}</span>
                    </span>
                    <input
                      type="range"
                      min={0}
                      max={2000}
                      step={50}
                      value={settings.companion.stopHoldMs}
                      onChange={(e) => setCompanion({ stopHoldMs: Number(e.target.value) })}
                      style={{ width: "100%", accentColor: "var(--led-run)" }}
                    />
                  </label>
                </div>
              </div>
              <div className="field" data-tab="devices">
                外屏手势（双击/三击启用后，单击会等 0.28 秒再执行）
                {([
                  ["single", "点按"],
                  ["double", "双击"],
                  ["triple", "三击"],
                  ["left", "左滑"],
                  ["right", "右滑"],
                ] as [keyof GestureMap, string][]).map(([key, label]) => (
                  <label key={key} style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6 }}>
                    <span className="muted" style={{ width: 40, flexShrink: 0 }}>{label}</span>
                    <select
                      className="input"
                      style={{ flex: 1 }}
                      value={settings.companion.gestures[key]}
                      onChange={(e) => setGesture(key, e.target.value as GestureAction)}
                    >
                      {(Object.keys(GESTURE_ACTION_LABELS) as GestureAction[]).map((a) => (
                        <option key={a} value={a}>
                          {GESTURE_ACTION_LABELS[a]}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
            </>
          )}
          {!host && accountId === OWNER_ID && isTauri() && (
            <div data-tab="data">
              <FamilyAccounts toast={toast} ownerCompanionUrl={companionUrl} />
            </div>
          )}
          <label className="field check" data-tab="data">
            <input
              type="checkbox"
              checked={settings.appUsage.enabled}
              onChange={(e) => setAppUsage({ enabled: e.target.checked })}
            />
            程序使用记录（每 2 秒记录前台程序，报表里出「程序使用」统计；离座时段自动排除）
          </label>
          <label className="field" data-tab="data">
            补时浮条弹出时机
            <select
              className="input"
              value={settings.backfill.thresholdMin}
              onChange={(e) => setBackfill({ thresholdMin: Number(e.target.value) })}
            >
              {[0, 1, 3, 5, 10, 15].map((m) => (
                <option key={m} value={m}>
                  {m === 0 ? "从不自动弹（今天第一段除外）" : `距上一段空白 ≥ ${m} 分钟才弹`}
                </option>
              ))}
            </select>
          </label>
          {settings.appUsage.enabled && (
            <label className="field check" data-tab="data">
              <input
                type="checkbox"
                checked={settings.appUsage.recordTitles}
                onChange={(e) => setAppUsage({ recordTitles: e.target.checked })}
              />
              同时记录窗口标题（仅存本地；关闭则只记录程序名，更省隐私）
            </label>
          )}
          <div className="field" data-tab="data">
            程序分类规则
            <span className="muted" style={{ fontSize: 11 }}>
              内置规则覆盖常见程序；这里添加的规则优先。exe 不写 .exe 会自动补全，完整路径只取文件名。
            </span>
            <div className="app-rules">
              {settings.appRules.map((rule, i) => (
                <div className="row" key={i}>
                  <input
                    className="input"
                    value={rule.app}
                    placeholder="例如 AutoClaw2.exe"
                    onChange={(e) =>
                      setAppRules(settings.appRules.map((x, j) => (j === i ? { ...x, app: e.target.value } : x)))
                    }
                  />
                  <select
                    className="input"
                    value={rule.cat}
                    onChange={(e) =>
                      setAppRules(settings.appRules.map((x, j) => (j === i ? { ...x, cat: e.target.value } : x)))
                    }
                    style={{ maxWidth: 140 }}
                  >
                    {APP_CATEGORIES.map((cat) => (
                      <option key={cat.id} value={cat.id}>
                        {cat.name}
                      </option>
                    ))}
                  </select>
                  <button
                    className="mini danger"
                    title="删除这条规则"
                    onClick={() => setAppRules(settings.appRules.filter((_, j) => j !== i))}
                  >
                    ×
                  </button>
                </div>
              ))}
              <div className="row">
                <button
                  className="mini"
                  onClick={() => setAppRules([...settings.appRules, { app: "", cat: "dev" }])}
                >
                  ＋ 添加规则
                </button>
                {settings.appRules.length > 0 && (
                  <button
                    className="mini"
                    onClick={() => {
                      if (window.confirm("恢复内置默认？这会清空所有自定义程序分类规则。")) setAppRules([]);
                    }}
                  >
                    恢复内置默认
                  </button>
                )}
              </div>
            </div>
          </div>
          <div className="field" data-tab="appearance">
            方块与布局
            <div className="seg" style={{ marginBottom: 8 }}>
              {([[150, "紧凑"], [200, "标准"], [260, "宽松"]] as [number, string][]).map(([w, label]) => (
                <button key={w} className={settings.tileMinWidth === w ? "on" : ""} onClick={() => set({ tileMinWidth: w })}>
                  {label}
                </button>
              ))}
            </div>
            <div className="row" style={{ alignItems: "center", gap: 10 }}>
              <input
                type="range"
                min={140}
                max={320}
                step={10}
                value={settings.tileMinWidth}
                onChange={(e) => set({ tileMinWidth: Number(e.target.value) })}
                style={{ flex: 1, accentColor: "var(--accent)" }}
              />
              <span className="mono" style={{ width: 52, textAlign: "right" }}>{settings.tileMinWidth}px</span>
            </div>
            <span className="muted" style={{ fontSize: 11 }}>
              当前窗口约 {Math.max(1, Math.floor((window.innerWidth - 48 + 10) / (settings.tileMinWidth + 10)))} 列。
              方块尺寸（标准 / 宽版 2×1 / 大格 2×2）在「编辑方块」里选。
            </span>
            <div className="size-preview" aria-hidden>
              <i style={{ width: `${Math.round(settings.tileMinWidth / 4)}px` }} />
              <i style={{ width: `${Math.round(settings.tileMinWidth / 4)}px` }} />
              <i className="wide" style={{ width: `${Math.round(settings.tileMinWidth / 2)}px` }} />
              <i style={{ width: `${Math.round(settings.tileMinWidth / 4)}px` }} />
            </div>
          </div>
          <div className="field" data-tab="appearance">
            每日计划容量
            <div className="row">
              <input
                className="input"
                type="number"
                min={60}
                max={1440}
                step={30}
                value={settings.dailyCapacityMin}
                onChange={(e) =>
                  set({ dailyCapacityMin: Math.max(60, Math.min(1440, Math.round(Number(e.target.value) || 480))) })
                }
                style={{ maxWidth: 100 }}
              />
              <span className="muted" style={{ alignSelf: "center" }}>
                分钟（{(settings.dailyCapacityMin / 60).toFixed(settings.dailyCapacityMin % 60 ? 1 : 0)} 小时）；超过会标黄
              </span>
            </div>
          </div>
          <div className="field" data-tab="appearance">
            方块左右滑
            {([
              ["left", "左滑"],
              ["right", "右滑"],
            ] as [keyof TileSwipeMap, string][]).map(([side, label]) => (
              <label key={side} style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4 }}>
                <span className="muted" style={{ width: 40, flexShrink: 0 }}>{label}</span>
                <select
                  className="input"
                  style={{ flex: 1 }}
                  value={settings.tileSwipe[side]}
                  onChange={(e) =>
                    set({ tileSwipe: { ...settings.tileSwipe, [side]: e.target.value as TileSwipeAction } })
                  }
                >
                  {(Object.keys(TILE_SWIPE_LABELS) as TileSwipeAction[]).map((a) => (
                    <option key={a} value={a}>
                      {TILE_SWIPE_LABELS[a]}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <span className="muted" style={{ fontSize: 11 }}>
              只在方块主体上生效；任务行和按钮上的滑动不会触发。
            </span>
          </div>
          <div className="field" data-tab="advanced">
            AI 接口（OpenAI 兼容，第二期功能会用到）
            <input className="input" value={settings.ai.baseUrl} onChange={(e) => setAi({ baseUrl: e.target.value })} placeholder="http://公司模型地址:8000/v1" />
            <input className="input" value={settings.ai.model} onChange={(e) => setAi({ model: e.target.value })} placeholder="模型名，如 deepseek-v3 / qwen2.5-72b-instruct / glm-4" />
            <input className="input" type="password" value={settings.ai.apiKey ?? ""} onChange={(e) => setAi({ apiKey: e.target.value })} placeholder="密钥（可留空）" />
            <label className="chk">
              <input type="checkbox" checked={settings.ai.allowNotes} onChange={(e) => setAi({ allowNotes: e.target.checked })} />
              允许把备注原文发给模型
            </label>
          </div>
          {canMoveData && (
            <div className="field" data-tab="data">
              数据存储位置
              {dirInfo === null ? (
                <span className="muted">正在读取…</span>
              ) : (
                <>
                  <div className="row" style={{ alignItems: "center", gap: 8 }}>
                    <span className="mono" style={{ wordBreak: "break-all", flex: 1 }}>
                      {dirInfo.dir}
                      {dirInfo.isDefault && <span className="muted">（默认）</span>}
                    </span>
                    <button className="mini" onClick={() => openDataDir()}>
                      打开文件夹
                    </button>
                  </div>
                  <span className="muted" style={{ fontSize: 11 }}>
                    数据库、账号、附件、自动备份、模板和 WebView2 用户数据都在这个目录下；应用数据当前占用 {fmtBytes(dirInfo.usedBytes)}
                    （不含 WebView2 缓存）{dirInfo.freeBytes !== null ? `，磁盘剩余 ${fmtBytes(dirInfo.freeBytes)}` : ""}。
                  </span>
                  <div className="row" style={{ alignItems: "center", gap: 8 }}>
                    <input
                      className="input"
                      style={{ flex: 1, minWidth: 220 }}
                      value={dirDraft}
                      spellCheck={false}
                      placeholder="例如 D:\TimeStackData"
                      onChange={(e) => setDirDraft(e.target.value)}
                    />
                    <button className="mini" disabled={dirBusy} onClick={() => void pickDataDir()}>
                      选择目录…
                    </button>
                    <button
                      className="mini"
                      disabled={dirBusy || !dirDraft.trim() || dirDraft.trim() === dirInfo.dir}
                      onClick={() => void moveDataDir(dirDraft.trim())}
                    >
                      {dirBusy ? "处理中…" : "更改到该目录…"}
                    </button>
                  </div>
                  {disks && disks.filter((d) => !d.current).length > 0 && (
                    <div className="row" style={{ alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span className="muted" style={{ fontSize: 11 }}>
                        空间大的磁盘：
                      </span>
                      {disks
                        .filter((d) => !d.current)
                        .map((d) => (
                          <button
                            key={d.root}
                            className="mini"
                            disabled={dirBusy}
                            title={`${d.root} 剩余 ${fmtBytes(d.freeBytes)} / 共 ${fmtBytes(d.totalBytes)}`}
                            onClick={() => setDirDraft(d.suggestedDir)}
                          >
                            {d.root} 剩 {fmtBytes(d.freeBytes)} · {d.suggestedDir}
                          </button>
                        ))}
                    </div>
                  )}
                  <div className="row" style={{ alignItems: "center", gap: 8 }}>
                    {!dirInfo.isDefault && (
                      <button className="mini" disabled={dirBusy} onClick={() => void resetDataDir()}>
                        改回默认位置…
                      </button>
                    )}
                    <span className="muted" style={{ fontSize: 11 }}>
                      更改目录会把数据整体复制过去（WebView2 缓存不复制，重启后在新位置重建），旧目录保留不删；复制完成后应用自动重启。
                      建议选择本地固定磁盘，不要放到移动盘、网络盘或 OneDrive 等同步目录。可以点「选择目录…」直接挑，也可以手填完整绝对路径。
                    </span>
                  </div>
                </>
              )}
            </div>
          )}
          <div className="field" data-tab="data">
            数据
            <button
              className="mini"
              onClick={() => {
                void exportBackup()
                  .then((path) => toast(path ? `已备份到 ${path}` : "已开始下载"))
                  .catch((err) => toast(`备份失败：${err}`));
              }}
            >
              立即备份全部数据（ZIP）
            </button>
            <button className="mini" onClick={() => restoreInput.current?.click()}>
              从备份恢复…
            </button>
            <input
              ref={restoreInput}
              type="file"
              accept=".json,.zip,application/json,application/zip"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.currentTarget.files?.[0];
                e.currentTarget.value = "";
                if (f) void restoreFromFile(f);
              }}
            />
            <span className="muted" style={{ fontSize: 11 }}>
              恢复会覆盖当前账号；恢复前会自动备份现有数据。支持本应用导出的 ZIP、旧版 JSON，以及带 snapshot 字段的备份。
            </span>
          </div>
          {canAutoBackup && (
            <div className="field" data-tab="data">
              自动备份（有变化时每小时最多一份）
              {backupStatus && (
                <span className="muted" style={{ fontSize: 11 }}>
                  共 {backupStatus.count} 份 · 占用 {fmtBytes(backupStatus.bytes)}
                  {backupStatus.newestMs
                    ? ` · 最新 ${new Date(backupStatus.newestMs).toLocaleString("zh-CN", { hour12: false })}`
                    : ""}
                </span>
              )}
              {backupStatus?.lastError && (
                <span style={{ fontSize: 11, color: "var(--danger, #c33)" }}>
                  上次自动备份失败：{backupStatus.lastError}
                </span>
              )}
              {backups === null && <span className="muted">正在读取…</span>}
              {backups?.length === 0 && <span className="muted">还没有自动备份</span>}
              {backups?.map((b) => (
                <div key={b.file} className="row" style={{ alignItems: "center", justifyContent: "space-between" }}>
                  <span>
                    {new Date(b.createdMs).toLocaleString("zh-CN", { hour12: false })}
                    <span className="muted">
                      {"　"}方块 {b.slots} · 任务 {b.tasks} · 记录 {b.segments} 段{b.hasAttachments ? " · 含附件" : ""}
                    </span>
                  </span>
                  <button className="mini" onClick={() => void restoreFromBackup(b)}>
                    恢复
                  </button>
                </div>
              ))}
              <div className="row" style={{ alignItems: "center", gap: 8 }}>
                <button className="mini" disabled={pruneBusy} onClick={() => void pruneBackups()}>
                  {pruneBusy ? "清理中…" : "清理并压缩旧备份"}
                </button>
                {backupStatus && backupStatus.prunableFiles > 0 && (
                  <span className="muted" style={{ fontSize: 11 }}>
                    可删 {backupStatus.prunableFiles} 份，腾出约 {fmtBytes(backupStatus.prunableBytes)}
                  </span>
                )}
                {accountId === OWNER_ID && !host && (
                  <button className="mini" onClick={() => openDataDir("backups")}>
                    打开备份文件夹
                  </button>
                )}
              </div>
              <span className="muted" style={{ fontSize: 11 }}>
                每份都是压缩的完整快照，任何一份都能单独恢复。保留最近 24 小时每小时最新的一份和最近 30 天里每天最新的一份；
                总占用超过 {backupStatus ? fmtBytes(backupStatus.maxBytes) : "300 MB"} 时自动删最老的。
                恢复前会先留一份当前数据，错了可以在列表最上面退回去。
              </span>
            </div>
          )}
          {onStartDemo && (
            <div className="field" data-tab="data">
              演示
              <button className="mini" onClick={onStartDemo}>
                打开演示模式
              </button>
              <span className="muted" style={{ fontSize: 11 }}>
                用内存里的示例数据随便点；不会读写你的真实账号，退出或重置都安全。
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

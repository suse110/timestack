import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { core, getStorageError, initStore } from "../store";
import { DEFAULT_AI_CONFIG } from "../core/ai/config";
import { DAY, dateKey, fmtClock, fmtDur, fmtDurShort, startOfDay } from "../core/format";
import { setSoundEnabled, sfx } from "../core/sound";
import { UiContext, useCore, useNow, useUi, type CtxItem, type UiApi } from "./hooks";
import { TileGrid } from "./Tile";
import { TodayView } from "./TodayView";
import { Reports } from "./Reports";
import { AdjustPill, type PillState } from "./AdjustPill";
import { SETTINGS_KEY } from "./settingsStore";
import { presence } from "./presence";
import { Modals, type ModalState } from "./Modals";
import { markDone, tapSlot } from "../store/actions";
import { buildRangeReport, resolveRange } from "../core/report";
import { BUILTIN_TEMPLATES, isWeekend, type Template } from "../core/templates";

type View = "grid" | "today" | "reports";
type Layout = "normal" | "asym";
/** 可选主题：石墨（默认）/ 午夜蓝 / 暖纸（浅）/ 晨雾（浅） */
export type ThemeName = "graphite" | "midnight" | "paper" | "mist";

interface Settings {
  sound: boolean;
  layout: Layout;
  /** 主题 */
  theme: ThemeName;
  ai: typeof DEFAULT_AI_CONFIG;
  /** 用户保存的自定义模板（内置模板不在这里） */
  userTemplates: Template[];
  /** 勾选启用的模板：出现在顶栏快速切换和自动切换的可选项里 */
  enabledTemplates: string[];
  /** 按星期自动切换：工作日与周末分别用哪个模板名 */
  autoTemplate: { enabled: boolean; weekday: string; weekend: string };
  /** 上次自动应用模板的日期，避免一天内反复重置 */
  lastAutoDate: string;
  /** 离座检测：键鼠无输入超过阈值，归来后弹「这段时间怎么算」（仅桌面版生效） */
  idle: { enabled: boolean; thresholdMin: number };
  /** 长时提醒：当前任务连续运行超过阈值后发系统通知 + 界面横幅，之后每过一个周期再提醒一次 */
  longRun: { enabled: boolean; thresholdMin: number };
  /** 手机外屏：局域网 HTTP+WS 服务（桌面为唯一数据源，手机只显示和发轻量指令） */
  companion: { enabled: boolean; port: number; columns: number; stopHoldMs: number };
  /** 补时浮条：距上一段空白超过阈值才自动弹（分钟，0 = 从不自动弹） */
  backfill: { thresholdMin: number };
  /** 程序使用记录：轮询前台程序与窗口标题，用于报表统计（仅桌面版） */
  appUsage: { enabled: boolean; recordTitles: boolean };
}

const DEFAULT_SETTINGS: Settings = {
  sound: true,
  layout: "normal",
  theme: "graphite",
  ai: DEFAULT_AI_CONFIG,
  userTemplates: [],
  enabledTemplates: ["工作日"],
  autoTemplate: { enabled: false, weekday: "工作日", weekend: "休息日" },
  lastAutoDate: "",
  idle: { enabled: true, thresholdMin: 3 },
  longRun: { enabled: true, thresholdMin: 90 },
  companion: { enabled: false, port: 8789, columns: 0, stopHoldMs: 500 },
  backfill: { thresholdMin: 5 },
  appUsage: { enabled: true, recordTitles: true },
};
const loadSettings = (): Settings => {
  try {
    // 深合并：旧存档里嵌套对象可能缺新字段，浅合并会让 settings.xxx.yyy 变 undefined 直接崩渲染
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Record<string, unknown>;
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
    return merged(DEFAULT_SETTINGS, saved) as Settings;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
};

export function App() {
  useCore();
  const now = useNow();
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<View>("grid");
  const [dayStart, setDayStart] = useState(() => startOfDay(Date.now()));
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [pill, setPill] = useState<PillState>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [companionUrl, setCompanionUrl] = useState<string | null>(null);
  // 订阅回调里要读最新设置（否则闭包里的 theme/enabled 是挂载时的旧值）
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const pushRef = useRef<() => void>(() => {});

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
  const [ctx, setCtx] = useState<{ x: number; y: number; header: string; items: (CtxItem | "sep")[] } | null>(null);
  const [quickAdd, setQuickAdd] = useState("");
  const toastTimer = useRef(0);
  const bannerTimer = useRef(0);
  const quickRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void initStore().then((r) => {
      setReady(true);
      // 启动自愈修复了数据时提示一句，避免「我的记录怎么变了」的困惑
      if (r.sanitizeNotes.length) window.setTimeout(() => toast(`数据自愈：${r.sanitizeNotes.join("；")}`), 400);
    });
  }, []);
  useEffect(() => setSoundEnabled(settings.sound), [settings.sound]);
  useEffect(() => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)), [settings]);

  const allTemplates = useMemo(() => [...settings.userTemplates, ...BUILTIN_TEMPLATES], [settings.userTemplates]);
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
    if (!ready || !settings.autoTemplate.enabled) return;
    const today = dateKey(Date.now());
    if (settings.lastAutoDate === today) return;
    const target = isWeekend() ? settings.autoTemplate.weekend : settings.autoTemplate.weekday;
    setSettings((s) => ({ ...s, lastAutoDate: today }));
    if (target) applyTemplate(target, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, settings.autoTemplate.enabled, settings.lastAutoDate]);

  // 离座检测：桌面版每 10 秒问一次系统键鼠空闲时长；离开超阈值后开始盯，
  // 归来（空闲回落）且离开时长达到阈值时弹「这段时间怎么算」。提示而非猜测。
  useEffect(() => {
    if (!ready || !settings.idle.enabled) return;
    if (!("__TAURI_INTERNALS__" in window)) return;
    let stop = false;
    let awayBeganAt: number | null = null;
    let awayAnyBeganAt: number | null = null;
    const poll = async () => {
      if (stop) return;
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const idle = await invoke<number | null>("idle_ms");
        if (stop || idle == null) return;
        const nowMs = Date.now();
        const thresholdMs = settings.idle.thresholdMin * 60000;
        if (idle >= thresholdMs) {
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
          if (core.active && awayMs >= thresholdMs) {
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
      openBackfill: (opts?: { gapMin?: number; prefillMin?: number }) =>
        core.active && setPill({ kind: "backfill", gapMin: opts?.gapMin, prefillMin: opts?.prefillMin }),
      openRollback: (segId) => {
        const s = core.segments.find((r) => r.id === segId);
        if (s && s.endMs - s.startMs >= 60000) setPill({ kind: "rollback", segId });
      },
      openNote: (segId) => setModal({ kind: "note", segId }),
      openSegEdit: (segId) => setModal({ kind: "editseg", segId }),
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
        setModal({ kind: "template", name, fromCurrent, slots: t?.slots });
      },
      saveUserTemplate: (tpl) => {
        setSettings((s) => {
          const rest = s.userTemplates.filter((x) => x.name !== tpl.name);
          return { ...s, userTemplates: [...rest, { name: tpl.name, builtin: false, slots: tpl.slots }] };
        });
      },
      openGap: (startMs, endMs) => setModal({ kind: "gap", startMs, endMs }),
      openCtx: (x, y, header, items) => setCtx({ x, y, header, items }),
      go: (v, day) => {
        if (day !== undefined) setDayStart(day);
        setView(v);
      },
      closeModal: () => setModal(null),
      openSettings: () => setSettingsOpen(true),
    }),
    [toast, showResumeBanner],
  );

  // 全局快捷键 Ctrl+Alt+S：后端转发 quick-stop 事件，主窗隐藏时也能停止当前计时
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("quick-stop", () => {
          if (core.active) tapSlot(core, ui, core.active.slotId);
        }),
      )
      .then((fn) => {
        unlisten = fn;
      });
    return () => unlisten?.();
  }, [ready, ui]);

  // 手机外屏：点挂起项 = 桌面上点那块（栈顶项恢复，其余项切回）；
  // 顺带监听连接数（Rust 在手机 WS 建立断开时广播 companion-clients）
  const [companionClients, setCompanionClients] = useState(0);
  // applyTemplate 随设置变化重建，listener 只注册一次 → 用 ref 避免旧闭包
  const applyTemplateRef = useRef(applyTemplate);
  applyTemplateRef.current = applyTemplate;
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
    let unlisten: (() => void) | undefined;
    let unlisten2: (() => void) | undefined;
    let unlisten3: (() => void) | undefined;
    let unlisten4: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        Promise.all([
          listen<string>("companion-resume", (e) => {
            if (typeof e.payload === "string" && e.payload) tapSlot(core, ui, e.payload);
          }),
          listen<number>("companion-clients", (e) => setCompanionClients(Number(e.payload) || 0)),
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
          // 手机上下滑 = 桌面滚轮切子项
          listen<{ slotId: string; delta: number }>("companion-browse", (e) => {
            const { slotId, delta } = e.payload ?? {};
            if (slotId && (delta === 1 || delta === -1)) core.scroll(slotId, delta);
          }),
          // 手机长按菜单里的「标记完成」= 桌面同一条 markDone
          listen<{ slotId: string }>("companion-done", (e) => {
            if (e.payload?.slotId) markDone(core, ui, e.payload.slotId);
          }),
          // 手机端右滑备注：运行中写入当前段，否则写最近一段
          listen<{ slotId: string; text: string }>("companion-note", (e) => {
            const { slotId, text } = e.payload ?? {};
            if (!slotId || !text) return;
            let segId: string | null = null;
            if (core.active?.slotId === slotId) segId = "ACTIVE";
            else {
              const segs = core.segments.filter((s) => s.slotId === slotId);
              segId = segs.length ? segs[segs.length - 1].id : null;
            }
            if (!segId) {
              ui.toast("这个方块还没有任何记录，先计时一段");
              return;
            }
            core.setNote(segId, text);
            ui.toast(`备注已写入「${core.getSlot(slotId)?.name ?? slotId}」最近一段`);
          }),
          // 手机设置页：模板远程切换（手机侧有二次确认，桌面静默应用；只认启用列表内的模板）
          listen<string>("companion-template", (e) => {
            const name = e.payload;
            if (typeof name === "string" && settingsRef.current.enabledTemplates.includes(name)) {
              applyTemplateRef.current(name, true);
            }
          }),
          // 手机设置页：主题/音效等改动写回桌面（持久化走 settings effect）
          listen<{ key: string; value: unknown }>("companion-setting", (e) => {
            const { key, value } = e.payload ?? {};
            if (!key) return;
            if (key.startsWith("companion.")) {
              // 手机端的外屏专属设置（列数/按住停止时长等）合入嵌套字段
              const sub = key.slice("companion.".length);
              setSettings((prev) => ({ ...prev, companion: { ...prev.companion, [sub]: value } }));
            } else {
              setSettings((prev) => ({ ...prev, [key]: value } as Settings));
            }
          }),
        ]),
      )
      .then(([f1, f2, f3, f4]) => {
        unlisten = f1;
        unlisten2 = f2;
        unlisten3 = f3;
        unlisten4 = f4;
      });
    return () => {
      unlisten?.();
      unlisten2?.();
      unlisten3?.();
      unlisten4?.();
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
    if (!settings.longRun.enabled || !activeItem || isRestSlot || runMs === 0) return;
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

  // 状态广播：每次变化把「运行中任务 + 挂起栈」推给迷你条窗口与手机外屏；
  // 迷你条/手机都只是显示器，不持状态不落盘，避免互相覆盖
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
    const push = () => {
      const s = settingsRef.current;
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
                }
              : null,
            stack: core.stack.map((e) => e.itemName),
          }),
        )
        .catch(() => {});
      if (s.companion.enabled) {
        // 方块板快照：手机外屏镜像桌面主界面（桌面是唯一数据源，手机点方块 = 发指令回桌面执行）
        const board = core.slots.map((slot) => {
          const items = core.visibleItems(slot);
          return {
            id: slot.id,
            name: slot.name,
            accent: slot.accent,
            accentBg: slot.accentBg,
            isMajor: slot.isMajor,
            spread: slot.spread,
            idx: Math.max(0, Math.min(slot.index, items.length - 1)),
            items: items.map((it) => ({ id: it.id, text: it.text })),
          };
        });
        // 今日时间线 + 每方块统计（手机「今日」「统计」页签数据源）
        const dayStart = startOfDay(Date.now());
        const today = core.segments
          .filter((seg) => seg.endMs > dayStart)
          .map((seg) => ({
            slotId: seg.slotId,
            slotName: seg.slotName,
            itemName: seg.itemName,
            startMs: seg.startMs,
            endMs: seg.endMs,
            note: seg.note,
          }));
        // 报表 KPI + 打断复盘 + 本周目标（桌面 buildRangeReport 算好下发，手机不重复实现）
        const dayRep = buildRangeReport(core.segments, core.slots, dayStart, Date.now() + 1, core.stack.length);
        const weekRange = resolveRange("week", Date.now());
        const weekRep = buildRangeReport(core.segments, core.slots, weekRange.startMs, weekRange.endMs);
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
                startMs: core.active.startMs,
                accumulatedMs: core.active.accumulatedMs,
              }
            : null,
          stack: core.stack.map((e) => ({
            slotId: e.slotId,
            itemName: e.itemName,
            accumulatedMs: e.accumulatedMs,
            suspendedAt: e.suspendedAt ?? null,
          })),
          board,
          columns: s.companion.columns ?? 0,
          stopHold: s.companion.stopHoldMs ?? 500,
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
          todayMs: core.statsInRange(startOfDay(Date.now()), Date.now() + 1).totalMs,
          now: Date.now(),
        });
        void import("@tauri-apps/api/core")
          .then(({ invoke }) => invoke("companion_state", { payload }))
          .catch(() => {});
      }
    };
    pushRef.current = push;
    push();
    return core.subscribe(push);
  }, [ready]);

  // 设置变化后立即重推状态（手机改主题/列数等要立刻反映；push 不改设置，无回环）
  useEffect(() => {
    if (!ready) return;
    pushRef.current?.();
  }, [ready, settings]);

  // 手机端「统计」页签的程序使用数据：30s 推一次（独立于状态广播）
  useEffect(() => {
    if (!ready || !settings.companion.enabled || !("__TAURI_INTERNALS__" in window)) return;
    let dead = false;
    const tick = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const r = await invoke<{ apps: { app: string; ms: number }[]; afkMs: number }>("app_usage", {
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
        await invoke("companion_appusage", { payload });
      } catch {}
    };
    void tick();
    const id = setInterval(tick, 30000);
    return () => {
      dead = true;
      clearInterval(id);
    };
  }, [ready, settings.companion.enabled]);

  // 手机外屏服务开关：开启时启动 Rust 侧 HTTP+WS 服务并立即推一次状态
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
    if (!settings.companion.enabled) {
      setCompanionUrl(null);
      void import("@tauri-apps/api/core")
        .then(({ invoke }) => invoke("companion_stop"))
        .catch(() => {});
      return;
    }
    void import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string>("companion_start", { port: settings.companion.port }))
      .then((url) => {
        setCompanionUrl(url);
        pushRef.current();
      })
      .catch(() => setCompanionUrl(null));
  }, [ready, settings.companion.enabled]);

  // 程序使用记录：开关/参数变化时同步给 Rust 采集线程（离座阈值复用空闲检测的设置）
  useEffect(() => {
    if (!ready || !("__TAURI_INTERNALS__" in window)) return;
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
  }, [ready, settings.appUsage.enabled, settings.appUsage.recordTitles, settings.idle.thresholdMin]);

  // 页面任意位置 Ctrl+V → 导入任务
  useEffect(() => {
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
        setModal(null);
        setSettingsOpen(false);
      }
      if (e.key === "F2" && !modal && !settingsOpen && !ctx) {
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
  }, [modal, pill, settingsOpen, ctx]);

  /** 顶栏快速加任务：「核心研发 补单测」归到该方块，否则进正在计时的方块；
   *  「任务 #备注」会把 #号后面的部分存为子项备注，开始计时后随片段落盘 */
  const submitQuickAdd = () => {
    const text = quickAdd.trim();
    if (!text) return;
    let slot = core.slots.find((s) => text.startsWith(s.name));
    let task = text;
    if (slot) task = text.slice(slot.name.length).replace(/^[\s:：,，-]+/, "").trim();
    slot ??= core.active ? core.getSlot(core.active.slotId) : undefined;
    slot ??= core.slots[0];
    if (!slot) return;
    let note = "";
    const hash = task.match(/\s#([^\s#].*)$/);
    if (hash) {
      note = hash[1].trim();
      task = task.slice(0, hash.index).trim();
    }
    const name = task || text;
    if (!name) {
      toast("任务名不能为空");
      return;
    }
    const added = core.addItem(slot.id, name, { toFront: true, note: note || undefined });
    if (added) {
      sfx.done();
      toast(note ? `已加到「${slot.name}」：${added.text}（备注：${note}）` : `已加到「${slot.name}」：${added.text}`);
      setQuickAdd("");
    } else {
      // 重名被拒：保留输入并提示，别让用户以为加了
      toast(`「${slot.name}」里已经有「${name}」了，换个名字或先指定别的方块`);
    }
  };

  const active = core.active;
  const todayMs = core.statsInRange(startOfDay(now), now + 1).totalMs;
  const undoInfo = core.peekUndo();
  const undoLeftSec = undoInfo ? Math.max(0, Math.ceil((8000 - (now - undoInfo.at)) / 1000)) : 0;
  const ledClass = active ? (core.stack.length ? "led int" : "led run") : "led";
  const ledLabel = active ? (core.stack.length ? `INT STACK ×${core.stack.length}` : "FOCUS") : "IDLE";

  return (
    <UiContext.Provider value={ui}>
      <div className="app" onPointerDown={() => setCtx(null)}>
        <div className="device full">
          <div className="screen">
            <header className="topbar">
              <input
                ref={quickRef}
                className="quick"
                value={quickAdd}
                onChange={(e) => setQuickAdd(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && submitQuickAdd()}
                placeholder="＋ 加任务，可写「核心研发 补单测 #备注」指定方块和备注"
                title="回车加入方块（快捷键 F2）"
              />
              <div className="topright">
                <span className="today-total" title="今天累计">
                  今日 {fmtDur(todayMs)}
                </span>
                <span className="clock mono">{fmtClock(now)}</span>
                <button className="mini" onClick={() => setModal({ kind: "import" })} title="粘贴表格批量导入（Ctrl+V）">
                  📥 导入任务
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
                <button className="mini" onClick={() => setModal({ kind: "slot", slotId: null })}>
                  ＋ 方块
                </button>
                {"__TAURI_INTERNALS__" in window && (
                  <button
                    className="mini"
                    onClick={() => {
                      void import("@tauri-apps/api/core")
                        .then(({ invoke }) => invoke("toggle_mini"))
                        .catch(() => {});
                    }}
                    title="置顶迷你条（托盘里也能开关）"
                  >
                    ▤ 迷你条
                  </button>
                )}
                <button className="mini" onClick={() => setSettingsOpen(true)} title="设置">
                  ⚙
                </button>
              </div>
            </header>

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
                      <button className="x" onClick={() => core.removeStackAt(i)} title="移出挂起栈">
                        ×
                      </button>
                    </span>
                  ))}
                  {active && (
                    <button
                      className="chip live"
                      style={{ background: core.getSlot(active.slotId)?.accentBg, borderColor: core.getSlot(active.slotId)?.accent }}
                      onClick={() => setPill({ kind: "backfill" })}
                      title="点击调整开始时间或补备注"
                    >
                      ● {active.itemName} {fmtDurShort(active.accumulatedMs + now - active.startMs)}
                    </button>
                  )}
                </div>
              </div>
            )}

            {!ready && <div className="loading">正在读取数据库…</div>}
            {ready && getStorageError() && <div className="storage-error">保存失败：{getStorageError()}</div>}

            {banner && (
              <button className="resume-banner" onClick={() => setBanner(null)} title="点击关闭">
                ⏵ {banner}
              </button>
            )}
            {undoLeftSec > 0 && undoInfo && (
              <button
                className="undo-pill"
                onClick={() => {
                  const label = core.undo();
                  if (label) {
                    sfx.ui();
                    toast(`已撤销：${label}`);
                  }
                }}
              >
                ⟲ 撤销「{undoInfo.label}」（{undoLeftSec}s）
              </button>
            )}

            <main className="body">
              {view === "grid" && <TileGrid asym={settings.layout === "asym"} />}
              {view === "today" && (
                <TodayView
                  dayStart={dayStart}
                  onPrevDay={() => setDayStart((d) => d - DAY)}
                  onNextDay={() => setDayStart((d) => Math.min(startOfDay(Date.now()), d + DAY))}
                  onToday={() => setDayStart(startOfDay(Date.now()))}
                />
              )}
              {view === "reports" && <Reports />}
            </main>

            <nav className="tabs">
              {([
                ["grid", "⊞ 方块面板"],
                ["today", view === "today" && dayStart !== startOfDay(now) ? `☰ ${dateKey(dayStart)}` : "☰ 今天做了什么"],
                ["reports", "◈ 打断洞察"],
              ] as [View, string][]).map(([id, label]) => (
                <button key={id} className={view === id ? "on" : ""} onClick={() => setView(id)}>
                  {label}
                </button>
              ))}
            </nav>

            {pill && <AdjustPill key={pill.kind + (pill.kind === "rollback" ? pill.segId : active?.sessionId ?? "")} state={pill} onClose={() => setPill(null)} />}
            {toastMsg && <div className="toast">{toastMsg}</div>}
          </div>
        </div>

        <div className="chassis">
          <span>ESP32-S3 · CAPACITIVE DESK UNIT</span>
          <span className="led-wrap">
            <span style={{ letterSpacing: "0.04em" }}>{ledLabel}</span>
            <i className={ledClass} />
          </span>
        </div>

        <div className="cheatsheet">
          <span className="cheat">
            <span className="kbd">上下滑 / 滚轮</span> 浏览子项（运行中只预览不误切，点一下才确认）
          </span>
          <span className="cheat">
            <span className="kbd">右滑</span> 备注 / 调时间
          </span>
          <span className="cheat">
            <span className="kbd">左滑</span> 标记完成
          </span>
          <span className="cheat">
            <span className="kbd">长按</span> 运行格收工清栈 · 空闲格编辑
          </span>
          <span className="cheat">
            <span className="kbd">拖动方块 / 组头</span> 随意排位（拖头部立刻起，主体长按微浮或拖出边界也可拖，Esc 取消）
          </span>
          <span className="cheat">
            <span className="kbd">拖小方块</span> 组内重排 · 拖进别组精准插位 · 拖进折叠方块吸入
          </span>
          <span className="cheat">
            <span className="kbd">双击方块 / 组头</span> 编辑（含子项拆分方向）
          </span>
          <span className="cheat">
            <span className="kbd">右键</span> 完整快捷菜单
          </span>
          <span className="cheat">
            <span className="kbd">Ctrl+V</span> 直接粘贴表格导入任务
          </span>
        </div>

        {modal && <Modals state={modal} />}
        {settingsOpen && <SettingsDialog settings={settings} onChange={setSettings} onClose={() => setSettingsOpen(false)} allTemplates={allTemplates} enabledTemplates={enabledTemplates} applyTemplate={applyTemplate} toast={toast} companionUrl={companionUrl} companionClients={companionClients} />}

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

function SettingsDialog({ settings, onChange, onClose, allTemplates, enabledTemplates, applyTemplate, toast, companionUrl, companionClients }: { settings: Settings; onChange: (s: Settings) => void; onClose: () => void; allTemplates: Template[]; enabledTemplates: string[]; applyTemplate: (name: string) => void; toast: (m: string) => void; companionUrl: string | null; companionClients: number }) {
  const set = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });
  const setAi = (patch: Partial<Settings["ai"]>) => onChange({ ...settings, ai: { ...settings.ai, ...patch } });
  const setAuto = (patch: Partial<Settings["autoTemplate"]>) => onChange({ ...settings, autoTemplate: { ...settings.autoTemplate, ...patch } });
  const setIdle = (patch: Partial<Settings["idle"]>) => onChange({ ...settings, idle: { ...settings.idle, ...patch } });
  const setLongRun = (patch: Partial<Settings["longRun"]>) => onChange({ ...settings, longRun: { ...settings.longRun, ...patch } });
  const setCompanion = (patch: Partial<Settings["companion"]>) => onChange({ ...settings, companion: { ...settings.companion, ...patch } });
  const setAppUsage = (patch: Partial<Settings["appUsage"]>) => onChange({ ...settings, appUsage: { ...settings.appUsage, ...patch } });
  const setBackfill = (patch: Partial<Settings["backfill"]>) => onChange({ ...settings, backfill: { ...settings.backfill, ...patch } });
  const ui = useUi();

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <div className="modal-head">
          <span>设置</span>
          <button className="mini" onClick={onClose}>
            ×
          </button>
        </div>
        <div className="modal-body">
          <div className="field">
            模板（勾选 = 启用，启用的模板出现在顶栏「模板…」快速切换里；应用会整体替换方块，历史记录保留）
            <div className="tpl-list">
              {allTemplates.map((t) => {
                const enabled = settings.enabledTemplates.includes(t.name);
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
                        <span className="muted"> {t.slots.length} 方块{t.builtin ? " · 内置" : ""}</span>
                      </span>
                    </label>
                    <button className="mini" onClick={() => ui.openTemplateEdit(t.name)} title="编辑这个模板（内置模板编辑后会存为你的同名版本并优先使用）">
                      编辑
                    </button>
                    <button className="mini" onClick={() => applyTemplate(t.name)} title="立即应用">
                      应用
                    </button>
                    {!t.builtin && (
                      <button
                        className="mini danger"
                        onClick={() => {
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
            <div className="row">
              <button className="mini" onClick={() => ui.openTemplateEdit(null)} title="从空白新建一个模板">
                ＋ 新建模板
              </button>
              <button className="mini" onClick={() => ui.openTemplateEdit(null, true)} title="以当前方块为底稿新建模板">
                从当前方块新建
              </button>
            </div>
          </div>
          <label className="chk">
            <input
              type="checkbox"
              checked={settings.autoTemplate.enabled}
              onChange={(e) => setAuto({ enabled: e.target.checked })}
            />
            按星期自动切换（周一至周五用工作日模板，周六日用休息日模板；当天首次打开时应用）
          </label>
          {settings.autoTemplate.enabled && (
            <div className="row">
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
          <div className="field">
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
          <label className="chk">
            <input type="checkbox" checked={settings.sound} onChange={(e) => set({ sound: e.target.checked })} />
            操作音效
          </label>
          <label className="chk">
            <input
              type="checkbox"
              checked={settings.idle.enabled}
              onChange={(e) => setIdle({ enabled: e.target.checked })}
            />
            离座检测（键鼠无输入超过阈值，归来后询问这段时间怎么算；仅桌面版可用）
          </label>
          {settings.idle.enabled && (
            <label className="field">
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
          <div className="field">
            全局快捷键（固定）
            <span className="muted" style={{ lineHeight: 1.7 }}>
              Ctrl+Alt+T 显隐主窗 · Ctrl+Alt+M 迷你条 · Ctrl+Alt+S 停止当前计时（有挂起则自动恢复上一项）
            </span>
          </div>
          <label className="field check">
            <input
              type="checkbox"
              checked={settings.longRun.enabled}
              onChange={(e) => setLongRun({ enabled: e.target.checked })}
            />
            长时提醒（同一个任务连续跑太久时发系统通知提醒休息或切换；休息方块不提醒）
          </label>
          {settings.longRun.enabled && (
            <label className="field">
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
          <label className="field check">
            <input
              type="checkbox"
              checked={settings.companion.enabled}
              onChange={(e) => setCompanion({ enabled: e.target.checked })}
            />
            手机外屏（同一 Wi-Fi 下用手机浏览器打开下方地址；桌面是唯一数据源，手机只显示和发指令）
          </label>
          {settings.companion.enabled && (
            <div className="field">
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
                  color: companionClients > 0 ? "var(--accent-green-text)" : "var(--muted)",
                }}
              >
                <i
                  style={{
                    width: 8,
                    height: 8,
                    borderRadius: "50%",
                    display: "inline-block",
                    background: companionClients > 0 ? "var(--led-run)" : "var(--led-idle)",
                  }}
                />
                {companionClients > 0 ? `已连接 ${companionClients} 台手机` : "暂无手机连接"}
              </span>
            </div>
          )}
          <label className="field check">
            <input
              type="checkbox"
              checked={settings.appUsage.enabled}
              onChange={(e) => setAppUsage({ enabled: e.target.checked })}
            />
            程序使用记录（每 2 秒记录前台程序，报表里出「程序使用」统计；离座时段自动排除）
          </label>
          <label className="field">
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
            <label className="field check">
              <input
                type="checkbox"
                checked={settings.appUsage.recordTitles}
                onChange={(e) => setAppUsage({ recordTitles: e.target.checked })}
              />
              同时记录窗口标题（仅存本地；关闭则只记录程序名，更省隐私）
            </label>
          )}
          <div className="field">
            布局
            <div className="seg">
              {(["normal", "asym"] as Layout[]).map((l) => (
                <button key={l} className={settings.layout === l ? "on" : ""} onClick={() => set({ layout: l })}>
                  {l === "normal" ? "等大方块" : "大格混排"}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            AI 接口（OpenAI 兼容，第二期功能会用到）
            <input className="input" value={settings.ai.baseUrl} onChange={(e) => setAi({ baseUrl: e.target.value })} placeholder="http://公司模型地址:8000/v1" />
            <input className="input" value={settings.ai.model} onChange={(e) => setAi({ model: e.target.value })} placeholder="模型名，如 deepseek-v3 / qwen2.5-72b-instruct / glm-4" />
            <input className="input" type="password" value={settings.ai.apiKey ?? ""} onChange={(e) => setAi({ apiKey: e.target.value })} placeholder="密钥（可留空）" />
            <label className="chk">
              <input type="checkbox" checked={settings.ai.allowNotes} onChange={(e) => setAi({ allowNotes: e.target.checked })} />
              允许把备注原文发给模型
            </label>
          </div>
          <div className="field">
            数据
            <button
              className="mini"
              onClick={() => {
                const snap = core.toSnapshot();
                const a = document.createElement("a");
                a.href = URL.createObjectURL(new Blob([JSON.stringify(snap, null, 2)], { type: "application/json" }));
                a.download = `timestack-backup-${dateKey(Date.now())}.json`;
                a.click();
              }}
            >
              立即备份全部数据（JSON）
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import { buildRangeReport, toCsv, toMarkdown, type RangeMode } from "../core/report";
import { buildInterruptInsight } from "../core/insight";
import { clipRestToWorkWindows } from "../core/workTime";
import { DAY, dateKey, eachDay, fmtClock, fmtDateTime, fmtDur, pad2, startOfDay } from "../core/format";
import { fmtActualMs, fmtEstimate } from "../core/plan";
import { buildAppClassifier, categoryTotals, type AppClassifier, type AppMs, type AppRule, type AppTimelineSegment, type AppTitle } from "../core/appUsage";
import { copyText } from "./copy";
import { useCore, useNow, useUi } from "./hooks";
import { saveText } from "./save";
import { AttachmentGallery } from "./attachments";
import { OWNER_ID, isTauri } from "../account";
import { UNCATEGORIZED_ID, type Segment } from "../core/types";

type InsightTab = "overview" | "items" | "notes" | "program";

const MODES: { id: RangeMode; label: string }[] = [
  { id: "day", label: "日" },
  { id: "week", label: "周" },
  { id: "month", label: "月" },
  { id: "year", label: "年" },
  { id: "custom", label: "自定义" },
];

const MODE_LABEL: Record<RangeMode, string> = { day: "今日", week: "本周", month: "本月", year: "今年", custom: "所选区间" };

/** 超过两个月默认用热力图看节奏，否则用每日堆叠柱状图看构成；月/年/长区间仍可手动切换 */
const HEAT_DEFAULT_DAYS = 62;
const HEAT_TOGGLE_MIN_DAYS = 14;
const HOUR_MS = 60 * 60 * 1000;

interface DayLike {
  dayStart: number;
  key: string;
  totalMs: number;
  bySlot: Map<string, number>;
  interruptCount: number;
}

interface ChartDay extends DayLike {
  future: boolean;
}

/** 热力图分档：0 无记录，1 <1h，2 1–3h，3 3–6h，4 6h+；固定档位避免一个峰值日把其它天压成浅色 */
function heatLevel(totalMs: number): 0 | 1 | 2 | 3 | 4 {
  if (totalMs <= 0) return 0;
  if (totalMs < HOUR_MS) return 1;
  if (totalMs < 3 * HOUR_MS) return 2;
  if (totalMs < 6 * HOUR_MS) return 3;
  return 4;
}

export function Reports({ accountId, appRules = [], initialMode = "day" }: { accountId: string; appRules?: AppRule[]; initialMode?: RangeMode }) {
  const ui = useUi();
  const core = useCore();
  const now = useNow(5000);
  const classify = useMemo(() => buildAppClassifier(appRules), [appRules]);
  const [mode, setMode] = useState<RangeMode>(initialMode);
  const [tab, setTab] = useState<InsightTab>("overview");
  const [noteGroup, setNoteGroup] = useState<"date" | "item">("date");
  const [noteFocus, setNoteFocus] = useState<{ slotId: string; itemName: string } | null>(null);
  const [catView, setCatView] = useState<"bars" | "donut">("bars");
  const [noteLimit, setNoteLimit] = useState(80);
  const [dbSegments, setDbSegments] = useState<Segment[] | null>(null);
  const [anchor, setAnchor] = useState(() => startOfDay(Date.now()));
  const [chartView, setChartView] = useState<"heat" | "bars" | null>(null);
  const [customStart, setCustomStart] = useState(() => dateKey(Date.now() - 6 * DAY));
  const [customEnd, setCustomEnd] = useState(() => dateKey(Date.now()));
  const [search, setSearch] = useState("");
  const [apps, setApps] = useState<AppMs[]>([]);
  const [afkMs, setAfkMs] = useState(0);
  const [titles, setTitles] = useState<AppTitle[]>([]);
  const [timeline, setTimeline] = useState<AppTimelineSegment[]>([]);
  const [taskApps, setTaskApps] = useState<AppMs[]>([]);

  const range = (() => {
    const d = new Date(anchor);
    switch (mode) {
      case "day":
        return { startMs: anchor, endMs: anchor + DAY };
      case "week": {
        const dow = (d.getDay() + 6) % 7;
        const s = anchor - dow * DAY;
        return { startMs: s, endMs: s + 7 * DAY };
      }
      case "month":
        return { startMs: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), endMs: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() };
      case "year":
        return { startMs: new Date(d.getFullYear(), 0, 1).getTime(), endMs: new Date(d.getFullYear() + 1, 0, 1).getTime() };
      case "custom": {
        const s = new Date(customStart + "T00:00:00").getTime();
        const e0 = new Date(customEnd + "T00:00:00").getTime() + DAY;
        const e = e0 > s ? e0 : s + DAY;
        return { startMs: s, endMs: e };
      }
    }
  })();

  const sliceEnd = Math.min(range.endMs, now + 1);
  const isLiveRange = range.startMs <= now && now < range.endMs;
  const version = core.getVersion();
  const coreSegments = useMemo(
    () => core.allSegmentsInRange(range.startMs, sliceEnd),
    [core, range.startMs, sliceEnd, version],
  );
  useEffect(() => {
    if (!isTauri() || accountId === "demo" || isLiveRange) {
      setDbSegments(null);
      return;
    }
    let dead = false;
    setDbSegments(null);
    void import("@tauri-apps/api/core")
      .then(({ invoke }) =>
        invoke<Segment[]>("db_segments_range", {
          accountId,
          startMs: range.startMs,
          endMs: sliceEnd,
        }),
      )
      .then((rows) => {
        if (!dead) setDbSegments(rows);
      })
      .catch(() => {});
    return () => {
      dead = true;
    };
  }, [accountId, range.startMs, sliceEnd, isLiveRange]);
  const segments = dbSegments ?? coreSegments;
  const statSegments = useMemo(
    () => clipRestToWorkWindows(segments, range.startMs, sliceEnd),
    [segments, range.startMs, sliceEnd],
  );
  const report = useMemo(
    () => buildRangeReport(segments, core.slots, range.startMs, sliceEnd, core.stack.length),
    [segments, core, range.startMs, sliceEnd, version],
  );
  const insight = useMemo(
    () => buildInterruptInsight(statSegments, core.slots, range.startMs, sliceEnd, core.stack.length),
    [statSegments, core, range.startMs, sliceEnd, version],
  );
  const maxDay = Math.max(1, ...report.days.map((d) => d.totalMs));
  const isYear = mode === "year";
  // 切换范围时回到该范围的默认图形；手动切换（柱状 / 热力图）只影响当前范围模式
  useEffect(() => {
    setChartView(null);
  }, [mode]);
  const rangeDays = useMemo(() => eachDay(range.startMs, range.endMs), [range.startMs, range.endMs]);
  const dayByKey = new Map(report.days.map((d) => [d.key, d]));
  const chartDays: ChartDay[] = rangeDays.map((dayStart) => {
    const key = dateKey(dayStart);
    const stat = dayByKey.get(key);
    return {
      dayStart,
      key,
      totalMs: stat?.totalMs ?? 0,
      bySlot: stat?.bySlot ?? new Map<string, number>(),
      interruptCount: stat?.interruptCount ?? 0,
      future: dayStart > now,
    };
  });
  const dayCount = rangeDays.length;
  const canToggleChart = dayCount >= HEAT_TOGGLE_MIN_DAYS;
  const isHeat = canToggleChart && (chartView ? chartView === "heat" : dayCount > HEAT_DEFAULT_DAYS);
  const overviewWide = isYear || isHeat;
  const chartTitle = isHeat
    ? mode === "year"
      ? "年度热力图"
      : mode === "month"
        ? "月历热力图"
        : "每日热力图"
    : "每日投入";
  const chartHint = isHeat ? "点击格子跳到当天 · 颜色越深投入越多" : "点击某天跳到当天记录";
  const dayTooltip = (d: DayLike) => `${d.key} ${fmtDur(d.totalMs)} · 被打断 ${d.interruptCount} 次`;
  const jumpToDay = (d: DayLike) => ui.go("today", startOfDay(d.dayStart));
  const openDayMenu = (e: MouseEvent<HTMLButtonElement>, d: DayLike) => {
    e.preventDefault();
    e.stopPropagation();
    const lines = [
      `${d.key}\t${fmtDur(d.totalMs)}\t被打断 ${d.interruptCount} 次`,
      ...[...d.bySlot.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([id, ms]) => `${core.getSlot(id)?.name ?? id}\t${fmtDur(ms)}`),
    ];
    ui.openCtx(e.clientX, e.clientY, d.key, [
      { label: "↗ 跳到这一天", fn: () => ui.go("today", startOfDay(d.dayStart)) },
      { label: "📋 复制当天汇总", fn: () => copy(lines.join("\n")) },
    ]);
  };
  const kw = search.trim();
  const noun = MODE_LABEL[mode];
  const planStart = dateKey(range.startMs);
  const planEnd = dateKey(Math.max(range.startMs, range.endMs - 1));
  const plan = useMemo(
    () => core.planSummary(planStart, planEnd),
    [core, planStart, planEnd, version],
  );
  const planDeviation =
    plan.deviation == null ? "" : `${plan.deviation >= 0 ? "+" : ""}${Math.round(plan.deviation * 100)}%`;
  /** 日报三行以内：完成数 / 预计与实际 / 超时与偏差 */
  const planLine = plan.planned
    ? `计划 vs 实际：完成 ${plan.done}/${plan.planned} · 预计 ${fmtEstimate(plan.estimateMin) || "未估"} · 实际 ${fmtActualMs(plan.actualMs)}${plan.overtime ? ` · 超时 ${plan.overtime} 项` : ""}${planDeviation ? ` · 估时偏差 ${planDeviation}` : ""}`
    : "";
  const taskIdsInRange = new Set(
    segments.map((s) => s.taskId).filter((id): id is string => !!id),
  );
  if (core.active?.taskId) taskIdsInRange.add(core.active.taskId);
  const taskNotes = core.tasks.filter(
    (t) =>
      (!!t.note?.trim() || !!t.attachments?.length) &&
      (taskIdsInRange.has(t.id) ||
        (!!t.plannedDate && t.plannedDate >= planStart && t.plannedDate <= planEnd)),
  );
  const taskNoteMd = taskNotes.length
    ? [
        "## 任务备注",
        ...taskNotes.map((t) => {
          const att = t.attachments?.length ? `（附件 ${t.attachments.length} 张）` : "";
          const at = t.noteAt ? `（备注 ${fmtDateTime(t.noteAt)}）` : "";
          return `- **${t.text}**${at}${att}${t.note?.trim() ? `：${t.note.trim().replace(/\n/g, "\n  ")}` : ""}`;
        }),
      ].join("\n")
    : "";
  const md = [toMarkdown(report, false), planLine, taskNoteMd].filter(Boolean).join("\n\n");
  const fullMd = [toMarkdown(report, true), planLine, taskNoteMd].filter(Boolean).join("\n\n");
  const step = mode === "day" ? DAY : mode === "week" ? 7 * DAY : mode === "month" ? 30 * DAY : 365 * DAY;

  const copy = (text: string) => {
    void copyText(text).then((ok) => ui.toast(ok ? "已复制到剪贴板" : "复制失败，请手动选择文本"));
  };

  /** 导出：桌面端写进下载目录并提示完整路径（WebView2 不认 a[download]），浏览器里退回下载 */
  const exportFile = (name: string, content: string, mime: string) => {
    void saveText(name, content, mime)
      .then((path) => ui.toast(path ? `已导出到 ${path}` : "已开始下载"))
      .catch((err) => ui.toast(`导出失败：${err}`));
  };

  const backupAll = async () => {
    const snap = core.toSnapshot();
    const stem = `timestack-backup-${dateKey(Date.now())}`;
    if (isTauri() && accountId !== "demo") {
      const { invoke } = await import("@tauri-apps/api/core");
      const path = await invoke<string>("export_backup_zip", {
        accountId,
        snapshot: snap,
        name: `${stem}.zip`,
      });
      ui.toast(`已备份到 ${path}`);
      return;
    }
    const path = await saveText(`${stem}.json`, JSON.stringify(snap, null, 2), "application/json");
    ui.toast(path ? `已备份到 ${path}` : "已开始下载");
  };

  const clearAll = () => {
    if (!window.confirm(`将清空全部记录（共 ${core.segments.length} 段），当前计时与挂起栈也会停止。\n建议先备份。\n8 秒内可撤销，确认继续？`)) return;
    if (!window.confirm("再确认一次：真的清空全部记录？")) return;
    core.clearAll();
    ui.toast("已清空全部记录，8 秒内可撤销");
  };

  const openExportMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    ui.openCtx(Math.max(8, r.right - 220), r.bottom + 4, "导出", [
      { label: "📋 复制 Markdown", fn: () => copy(md) },
      { label: "↧ 导出 Markdown（含备注）", fn: () => exportFile(`timestack-${dateKey(range.startMs)}.md`, fullMd, "text/markdown") },
      { label: "↧ 导出 CSV（Excel）", fn: () => exportFile(`timestack-${dateKey(range.startMs)}.csv`, toCsv(segments), "text/csv") },
    ]);
  };

  const openMoreMenu = (e: MouseEvent<HTMLButtonElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    ui.openCtx(Math.max(8, r.right - 220), r.bottom + 4, "更多", [
      { label: "⟳ 备份全部数据", fn: () => void backupAll().catch((err) => ui.toast(`备份失败：${err}`)) },
      "sep" as const,
      { label: "🗑 清空全部记录", danger: true, fn: clearAll },
    ]);
  };

  /** 当前区间的纯文本汇总，适合直接贴到日报 / 站会记录 */
  const intervalSummary = () => {
    const endKey = dateKey(Math.max(range.startMs, sliceEnd - 1));
    return [
      `${dateKey(range.startMs)} ~ ${endKey}`,
      `总投入 ${fmtDur(report.totalMs)} · 被打断 ${report.interruptCount} 次`,
      ...report.slotTotals.map((s) => `${s.slotName} ${fmtDur(s.ms)}（${Math.round(s.pct * 100)}%）`),
      planLine,
    ].filter(Boolean).join("\n");
  };

  /** 洞察页空白处右键：复制区间汇总 / 导出；日柱和备注行有各自的菜单 */
  const reportsCtx = (e: MouseEvent) => {
    e.preventDefault();
    const el = e.target as HTMLElement;
    if (el.closest(".bar-col, .note-row, .reports-bar, .box-title, button, input, select, textarea, a")) return;
    ui.openCtx(e.clientX, e.clientY, "洞察", [
      { label: "📋 复制区间汇总", fn: () => copy(intervalSummary()) },
      {
        label: "↧ 导出 Markdown",
        fn: () => exportFile(`timestack-${dateKey(range.startMs)}.md`, fullMd, "text/markdown"),
      },
      {
        label: "↧ 导出 CSV",
        fn: () => exportFile(`timestack-${dateKey(range.startMs)}.csv`, toCsv(segments), "text/csv"),
      },
    ]);
  };


  // 程序使用：跟随报表区间（排行 / 窗口标题 / 分类 / 时间线）；每 30 秒刷新一次
  const rangeStart = range.startMs;
  const rangeEnd = range.endMs;
  const showTimeline = Math.round((rangeEnd - rangeStart) / DAY) <= 31;
  const activeSession = core.active?.sessionId ?? null;
  // 程序使用记录只属于主人账号；家人账号连请求都不发。演示模式也展示程序页签。
  const realOwner = accountId === OWNER_ID;
  const isOwner = realOwner || accountId === "demo";
  const effectiveTab: InsightTab = tab === "program" && !isOwner ? "overview" : tab;
  const keyOf = (slotId: string, itemName: string) => `${slotId}\u0000${itemName}`;
  const noteSegments = segments
    .filter((s) => !!s.note?.trim())
    .sort((a, b) => b.startMs - a.startMs);
  const notesByItem = new Map<string, Segment[]>();
  for (const s of noteSegments) {
    const k = keyOf(s.slotId, s.itemName);
    const arr = notesByItem.get(k) ?? [];
    arr.push(s);
    notesByItem.set(k, arr);
  }
  const taskNoteOf = (slotId: string, itemName: string) => {
    const cat = slotId === UNCATEGORIZED_ID ? null : slotId;
    return core.tasks.find(
      (t) => t.text === itemName && (t.categoryId ?? null) === cat && (!!t.note?.trim() || !!t.attachments?.length),
    );
  };
  const matchKw = (text: string) => !kw || text.includes(kw);
  const filteredNotes = noteSegments.filter(
    (s) =>
      (!noteFocus || (s.slotId === noteFocus.slotId && s.itemName === noteFocus.itemName)) &&
      (matchKw(s.note) || matchKw(s.itemName) || matchKw(s.slotName)),
  );
  const filteredItems = report.items.filter(
    (it) => matchKw(it.itemName) || matchKw(it.slotName),
  );
  const noteGroupMap = new Map<
    string,
    { slotId: string; itemName: string; slotName: string; totalMs: number; notes: Segment[] }
  >();
  for (const s of segments) {
    const k = keyOf(s.slotId, s.itemName);
    const g = noteGroupMap.get(k) ?? {
      slotId: s.slotId,
      itemName: s.itemName,
      slotName: s.slotName,
      totalMs: 0,
      notes: [],
    };
    g.totalMs += Math.max(0, s.endMs - s.startMs);
    if (!g.slotName) g.slotName = s.slotName;
    noteGroupMap.set(k, g);
  }
  for (const s of noteSegments) {
    const k = keyOf(s.slotId, s.itemName);
    const g = noteGroupMap.get(k);
    if (g) g.notes.push(s);
  }
  const noteItemGroups = [...noteGroupMap.values()]
    .map((g) => ({
      it: { slotId: g.slotId, itemName: g.itemName, slotName: g.slotName, totalMs: g.totalMs },
      notes: g.notes.filter((s) => matchKw(s.note) || matchKw(s.itemName) || matchKw(s.slotName)),
      task: taskNoteOf(g.slotId, g.itemName),
    }))
    .filter((g) => g.notes.length > 0 || !!g.task)
    .filter((g) => !noteFocus || (g.it.slotId === noteFocus.slotId && g.it.itemName === noteFocus.itemName))
    .filter((g) => !kw || g.notes.length > 0 || matchKw(g.it.itemName) || matchKw(g.it.slotName) || matchKw(g.task?.note ?? ""));
  const noteEntryCount = noteSegments.length + noteItemGroups.filter((g) => !!g.task).length;
  const filteredNoteTotal = noteItemGroups.reduce((n, g) => n + g.notes.length, 0);
  const pagedNotes = filteredNotes.slice(0, noteLimit);
  let itemBudget = noteLimit;
  const pagedItemGroups = noteItemGroups.flatMap((g) => {
    if (itemBudget <= 0) return [];
    const notes = g.notes.slice(0, itemBudget);
    itemBudget -= notes.length;
    return [{ ...g, notes }];
  });
  const hasMoreNotes = noteGroup === "date" ? filteredNotes.length > noteLimit : noteEntryCount > noteLimit;
  useEffect(() => {
    setNoteLimit(80);
  }, [kw, noteFocus, noteGroup, mode, anchor]);
  useEffect(() => {
    if (!realOwner || !("__TAURI_INTERNALS__" in window)) return;
    let dead = false;
    const load = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const end = Math.min(rangeEnd, Date.now());
        if (end <= rangeStart) {
          if (!dead) {
            setApps([]);
            setTitles([]);
            setAfkMs(0);
            setTimeline([]);
            setTaskApps([]);
          }
          return;
        }
        const r = await invoke<{ apps: AppMs[]; afkMs: number; titles?: AppTitle[] }>("app_usage", {
          accountId,
          startMs: rangeStart,
          endMs: end,
        });
        if (dead) return;
        setApps(r.apps);
        setAfkMs(r.afkMs);
        setTitles(r.titles ?? []);
        if (showTimeline) {
          const tl = await invoke<{ segments: AppTimelineSegment[] }>("app_timeline", {
            accountId,
            startMs: rangeStart,
            endMs: end,
          });
          if (!dead) setTimeline(tl.segments);
        } else if (!dead) {
          setTimeline([]);
        }
        if (activeSession) {
          const nowMs = Date.now();
          const inRange = rangeStart <= nowMs && rangeEnd > nowMs;
          const acc = new Map<string, number>();
          if (inRange) {
            const segs = core.segments.filter((s) => s.sessionId === activeSession);
            for (const sg of segs) {
              const r2 = await invoke<{ apps: AppMs[] }>("app_usage", {
                accountId,
                startMs: sg.startMs,
                endMs: Math.min(sg.endMs, nowMs),
              });
              for (const a of r2.apps) acc.set(a.app, (acc.get(a.app) ?? 0) + a.ms);
            }
          }
          if (!dead) {
            setTaskApps([...acc.entries()].map(([app, ms]) => ({ app, ms })).sort((a, b) => b.ms - a.ms).slice(0, 8));
          }
        } else if (!dead) {
          setTaskApps([]);
        }
      } catch {
        /* 非 Tauri 环境 */
      }
    };
    void load();
    const t = window.setInterval(load, 30_000);
    return () => {
      dead = true;
      clearInterval(t);
    };
  }, [accountId, realOwner, rangeStart, rangeEnd, showTimeline, activeSession, core]);

  return (
    <div className="reports" onContextMenu={reportsCtx}>
      <div className="reports-bar">
        <div className="seg">
          {MODES.map((m) => (
            <button key={m.id} className={mode === m.id ? "on" : ""} onClick={() => setMode(m.id)} title={m.id === "custom" ? "自由选择起止日期" : undefined}>
              {m.label}
            </button>
          ))}
        </div>
        {mode === "custom" ? (
          <label className="range-pick">
            <input type="date" value={customStart} onChange={(e) => setCustomStart(e.target.value)} />
            <span className="muted">至</span>
            <input type="date" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} />
          </label>
        ) : (
          <label className="range-pick">
            <button className="mini" onClick={() => setAnchor((a) => a - step)} title="上一段">
              ‹
            </button>
            <input type="date" value={dateKey(anchor)} onChange={(e) => setAnchor(startOfDay(new Date(e.target.value + "T00:00:00").getTime()))} />
            <button className="mini" onClick={() => setAnchor((a) => a + step)} title="下一段">
              ›
            </button>
            <button className="mini" onClick={() => setAnchor(startOfDay(Date.now()))}>
              回到今天
            </button>
          </label>
        )}
        <span className="range-label">
          {dateKey(range.startMs)} ~ {dateKey(range.endMs - 1)}
        </span>
        <span className="spacer" />
        <button className="mini" onClick={openExportMenu} title="复制或导出当前范围">
          导出 ▾
        </button>
        <button className="mini" onClick={openMoreMenu} title="备份或清空数据">
          更多 ▾
        </button>
      </div>

      <div className="insight-tabs">
        <button className={effectiveTab === "overview" ? "on" : ""} onClick={() => setTab("overview")}>
          <b>▦</b> 总览
        </button>
        <button className={effectiveTab === "items" ? "on" : ""} onClick={() => setTab("items")}>
          <b>☰</b> 事项 <span>{report.items.length}</span>
        </button>
        <button
          className={effectiveTab === "notes" ? "on" : ""}
          onClick={() => {
            setTab("notes");
            setNoteFocus(null);
          }}
        >
          <b>✎</b> 备注 <span>{noteEntryCount}</span>
        </button>
        {isOwner && (
          <button className={effectiveTab === "program" ? "on" : ""} onClick={() => setTab("program")}>
            <b>▤</b> 程序
          </button>
        )}
      </div>

      {effectiveTab === "overview" && (
      <div className="kpi-row">
        <div className="kpi">
          <div className="kpi-label">◷ {noun}总记录</div>
          <div className="kpi-val">{fmtDur(report.totalMs)}</div>
          <div className="kpi-sub">共 {segments.length} 段</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">◎ 最长连续专注</div>
          <div className="kpi-val">{fmtDur(report.maxFocusMs)}</div>
          <div className="kpi-sub">不含休息类方块</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">⏸ 被打断次数</div>
          <div className={`kpi-val ${report.interruptCount >= 5 ? "warn" : ""}`}>{report.interruptCount} 次</div>
          <div className="kpi-sub">{core.stack.length ? `当前挂起 ${core.stack.length} 项` : "当前无挂起"}</div>
        </div>
      </div>
      )}

      <div className="reports-body">
        {effectiveTab === "overview" && plan.planned > 0 && (
          <div className="box wide plan-audit">
            <div className="box-title">
              <span>📋 计划 vs 实际</span>
              <span className="muted">按计划日期统计 · {planStart}{planStart !== planEnd ? ` ~ ${planEnd}` : ""}</span>
            </div>
            <div className="kpi-row four">
              <div className="kpi">
                <div className="kpi-label">计划完成</div>
                <div className="kpi-val">
                  {plan.done}
                  <span className="muted">/{plan.planned}</span>
                </div>
                <div className="kpi-sub">全部计划 {fmtActualMs(plan.actualMs)} 已记录</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">预计 / 实际</div>
                <div className="kpi-val">
                  {fmtEstimate(plan.estimateMin) || "—"}
                  <span className="muted"> / </span>
                  {plan.estimatedActualMs >= 60000 ? fmtActualMs(plan.estimatedActualMs) : "—"}
                </div>
                <div className="kpi-sub">只算有估时的任务</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">超时任务</div>
                <div className={`kpi-val ${plan.overtime ? "warn" : ""}`}>{plan.overtime} 项</div>
                <div className="kpi-sub">实际耗时超过预估</div>
              </div>
              <div className="kpi">
                <div className="kpi-label">估时偏差</div>
                <div className={`kpi-val ${plan.deviation != null && plan.deviation > 0.2 ? "warn" : ""}`}>
                  {planDeviation || "—"}
                </div>
                <div className="kpi-sub">实际 ÷ 预估 − 1</div>
              </div>
            </div>
          </div>
        )}
        {effectiveTab === "overview" && (
        <details className="box wide overview-fold">
          <summary className="box-title">
            <span>⏸ 打断复盘</span>
            <span className="muted">展开查看 · 完整打断 = 被打断后区间内还回去过</span>
          </summary>
          <div className="overview-fold-body">
          {!insight.events.length ? (
            <div className="muted pad">这段时间没有完整的打断记录——专注时段没被切碎，好事</div>
          ) : (
            <>
              <div className="kpi-row insight-kpis">
                <div className="kpi">
                  <div className="kpi-label">完整打断</div>
                  <div className="kpi-val">{insight.events.length} 次</div>
                  <div className="kpi-sub">{insight.returnedCount} 次在区间内回归</div>
                </div>
                <div className="kpi">
                  <div className="kpi-label">打断占用</div>
                  <div className="kpi-val">{fmtDur(insight.interruptedMs)}</div>
                  <div className="kpi-sub">全部打断段的时长合计</div>
                </div>
                <div className="kpi">
                  <div className="kpi-label">平均回归耗时</div>
                  <div className="kpi-val">{insight.avgReturnMs != null ? fmtDur(insight.avgReturnMs) : "—"}</div>
                  <div className="kpi-sub">打断结束 → 回到原任务</div>
                </div>
              </div>
              <div className="insight-cols">
                <div>
                  <div className="box-sub">谁被打断最多</div>
                  {insight.victims.slice(0, 4).map((v) => (
                    <div key={v.slotId} className="bar-row">
                      <div className="bar-meta">
                        <span>{v.slotName}</span>
                        <span className="mono muted">
                          {v.count} 次 · {fmtDur(v.ms)}
                        </span>
                      </div>
                      <div className="bar-track">
                        <i style={{ width: `${(v.count / insight.events.length) * 100}%`, background: core.getSlot(v.slotId)?.accent ?? "#7a8494" }} />
                      </div>
                    </div>
                  ))}
                </div>
                <div>
                  <div className="box-sub">打断来自哪里</div>
                  {insight.interruptors.slice(0, 4).map((v) => (
                    <div key={v.slotId} className="bar-row">
                      <div className="bar-meta">
                        <span>{v.slotName}</span>
                        <span className="mono muted">
                          {v.count} 次 · {fmtDur(v.ms)}
                        </span>
                      </div>
                      <div className="bar-track">
                        <i style={{ width: `${(v.ms / Math.max(1, insight.interruptedMs)) * 100}%`, background: core.getSlot(v.slotId)?.accent ?? "#7a8494" }} />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
          </div>
        </details>
        )}

        {effectiveTab === "program" && isOwner && showTimeline && (
          <div className="box wide">
            <div className="box-title">
              <span>程序时间线 · {noun}</span>
              <span className="muted">斜纹 = 离座；颜色 = 程序分类</span>
            </div>
            <AppTimeline segments={timeline} startMs={rangeStart} endMs={rangeEnd} classify={classify} />
          </div>
        )}

        {effectiveTab === "program" && isOwner && (
          <div className="box">
            <div className="box-title">
              <span>程序使用 · {noun}</span>
              <span className="muted">{afkMs > 0 ? `离座 ${fmtDur(afkMs)} 已排除` : "离座时段已排除"}</span>
            </div>
            <AppBars apps={apps} />
            {taskApps.length > 0 && (
              <>
                <div className="box-sub" style={{ marginTop: 10 }}>
                  当前任务 · 程序使用（该任务所有时段合计）
                </div>
                <AppBars apps={taskApps} />
              </>
            )}
            {!apps.length && <div className="muted pad">暂无数据（需在设置里开启「程序使用记录」，跑几分钟后出现）</div>}
          </div>
        )}

        {effectiveTab === "program" && isOwner && (
          <div className="box">
            <div className="box-title">
              <span>常用窗口标题 · {noun}</span>
              <span className="muted">仅存本地</span>
            </div>
            <TitleBars titles={titles} />
            {!titles.length && (
              <div className="muted pad">
                {apps.length ? "没有窗口标题数据（设置里可开启「记录窗口标题」）" : "暂无数据"}
              </div>
            )}
          </div>
        )}

        {effectiveTab === "program" && isOwner && (
          <div className="box">
            <div className="box-title">
              <span>程序分类 · {noun}</span>
              <span className="muted">自定义规则优先，其余按内置规则归并</span>
            </div>
            <CategoryBars apps={apps} classify={classify} />
            {!apps.length && <div className="muted pad">暂无数据</div>}
          </div>
        )}

        {effectiveTab === "overview" && (
        <div className={`box${overviewWide ? " wide" : ""}`}>
          <div className="box-title">
            <span>▤ {chartTitle}</span>
            <span className="box-title-tools">
              <span className="muted">{chartHint}</span>
              {canToggleChart && (
                <div className="seg chart-view" role="group" aria-label="每日投入视图">
                  <button className={!isHeat ? "on" : ""} onClick={() => setChartView("bars")}>
                    柱状
                  </button>
                  <button className={isHeat ? "on" : ""} onClick={() => setChartView("heat")}>
                    热力图
                  </button>
                </div>
              )}
            </span>
          </div>
          {isHeat ? (
            <Heatmap days={chartDays} onJump={jumpToDay} onMenu={openDayMenu} />
          ) : (
            <div className="bars">
              {report.days.map((d) => (
                <button
                  key={d.key}
                  className="bar-col"
                  title={dayTooltip(d)}
                  onClick={() => jumpToDay(d)}
                  onContextMenu={(e) => openDayMenu(e, d)}
                >
                  <div className="bar-stack" style={{ height: `${Math.max(3, (d.totalMs / maxDay) * 100)}%` }}>
                    {[...d.bySlot.entries()]
                      .sort((a, b) => b[1] - a[1])
                      .map(([id, ms]) => (
                        <i key={id} style={{ flexGrow: ms, background: core.getSlot(id)?.accent ?? "#666" }} />
                      ))}
                  </div>
                  <span>{d.key.slice(5)}</span>
                </button>
              ))}
            </div>
          )}
          <div className="overview-chart-legend">{isHeat ? <HeatLegend /> : <Legend />}</div>
          {isYear && (
            <>
              <MonthTrend
                days={chartDays}
                now={now}
                slotColor={(id) => core.getSlot(id)?.accent ?? "#666"}
                onOpenMonth={(monthStart) => {
                  setMode("month");
                  setAnchor(startOfDay(monthStart));
                }}
              />
              {isHeat && <Legend />}
            </>
          )}
        </div>
        )}

        {effectiveTab === "overview" && (
        <div className={`box${overviewWide ? " wide" : ""}`}>
          <div className="box-title">
            <span>▥ 分类投入分布</span>
            <span className="muted">{report.slotTotals.length ? `按${noun}累计 · 休息只算上班到下班之间` : ""}</span>
          </div>
          <div className="seg cat-view">
            <button className={catView === "bars" ? "on" : ""} onClick={() => setCatView("bars")}>条形</button>
            <button className={catView === "donut" ? "on" : ""} onClick={() => setCatView("donut")}>环形</button>
          </div>
          {catView === "donut" && report.slotTotals.length > 0 ? (
            <CategoryDonut totals={report.slotTotals} totalMs={report.totalMs} />
          ) : (
            <>
              {report.slotTotals.map((s) => (
                <div key={s.slotId} className="bar-row">
                  <div className="bar-meta">
                    <span>{s.slotName}</span>
                    <span className="mono muted">
                      {fmtDur(s.ms)} · {Math.round(s.pct * 100)}%
                    </span>
                  </div>
                  <div className="bar-track">
                    <i style={{ width: `${s.pct * 100}%`, background: core.getSlot(s.slotId)?.accent ?? "#666" }} />
                  </div>
                </div>
              ))}
            </>
          )}
          {!report.slotTotals.length && <div className="muted pad">这段时间还没有记录</div>}
        </div>
        )}

        {effectiveTab === "items" && (
          <div className="box wide">
            <div className="box-title">
              <span>☰ 事项</span>
              <span className="muted">按耗时排序 · 点击「备注 N」跳到备注页</span>
            </div>
            <div className="report-search-row">
              <input
                className="search"
                placeholder="搜索事项或分类，例如 DMA"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <div className="item-table">
              {filteredItems.map((it) => {
                const count = notesByItem.get(keyOf(it.slotId, it.itemName))?.length ?? 0;
                const task = taskNoteOf(it.slotId, it.itemName);
                return (
                  <div className="item-row" key={it.slotId + "|" + it.itemName}>
                    <i style={{ background: core.getSlot(it.slotId)?.accent ?? "var(--text-dim)" }} />
                    <div className="item-main">
                      <div className="item-name">
                        <span title={it.itemName}>{it.itemName}</span>
                        {task?.note && (
                          <button
                            className="task-note-badge"
                            title={`任务备注：${task.note}`}
                            onClick={() => ui.openTaskNote(task.id)}
                          >
                            📝
                          </button>
                        )}
                      </div>
                      <div className="item-meta">
                        {it.slotName} · {fmtClock(it.firstStart)}–{fmtClock(it.lastEnd)} · {it.segments} 段
                        {it.interrupts > 0 ? ` · 被打断 ${it.interrupts} 次` : ""}
                      </div>
                    </div>
                    <span className="item-dur">{fmtDur(it.totalMs)}</span>
                    <button
                      className="mini item-notes"
                      disabled={!count}
                      title={count ? "查看这件事的备注" : "这件事还没有备注"}
                      onClick={() => {
                        setNoteFocus({ slotId: it.slotId, itemName: it.itemName });
                        setTab("notes");
                      }}
                    >
                      备注 {count}
                    </button>
                  </div>
                );
              })}
              {!filteredItems.length && <div className="muted pad">这段时间还没有记录</div>}
            </div>
          </div>
        )}

        {effectiveTab === "notes" && (
          <div className="box wide">
            <div className="box-title">
              <span>✎ 备注</span>
              <span className="muted">跟随当前时间范围 · 全文显示 · 搜索覆盖备注和事项</span>
            </div>
            <div className="notes-toolbar">
              <input
                className="search"
                placeholder="搜索备注或事项，例如 DMA"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="seg">
                <button className={noteGroup === "date" ? "on" : ""} onClick={() => setNoteGroup("date")}>
                  按日期
                </button>
                <button className={noteGroup === "item" ? "on" : ""} onClick={() => setNoteGroup("item")}>
                  按事项
                </button>
              </div>
              <button
                className="mini"
                onClick={() => {
                  const text =
                    noteGroup === "date"
                      ? filteredNotes
                          .map((s) => `${dateKey(s.startMs)} ${fmtClock(s.startMs)} ${s.slotName} / ${s.itemName}${s.noteAt ? `（备注 ${fmtDateTime(s.noteAt)}）` : ""}\n${s.note}`)
                          .join("\n\n")
                      : noteItemGroups
                          .map((g) => {
                            const lines = [`${g.it.slotName} / ${g.it.itemName}`];
                            if (g.task?.note) lines.push(`[任务备注${g.task.noteAt ? ` ${fmtDateTime(g.task.noteAt)}` : ""}] ${g.task.note}`);
                            for (const s of g.notes) lines.push(`${dateKey(s.startMs)} ${fmtClock(s.startMs)}${s.noteAt ? `（备注 ${fmtDateTime(s.noteAt)}）` : ""} ${s.note}`);
                            return lines.join("\n");
                          })
                          .join("\n\n");
                  copy(text || "当前筛选没有备注");
                }}
              >
                复制筛选结果
              </button>
            </div>
            {noteFocus && (
              <div className="note-focus">
                只看：{core.getSlot(noteFocus.slotId)?.name ?? noteFocus.slotId} / {noteFocus.itemName}
                <button className="mini" onClick={() => setNoteFocus(null)}>×</button>
              </div>
            )}
            {noteGroup === "date" ? (
              (() => {
                const days = new Map<string, Segment[]>();
                for (const s of pagedNotes) {
                  const k = dateKey(s.startMs);
                  const arr = days.get(k) ?? [];
                  arr.push(s);
                  days.set(k, arr);
                }
                return [...days.entries()].map(([day, rows]) => (
                  <section className="note-day" key={day}>
                    <div className="note-day-head">
                      <span>{day}</span>
                      <span className="muted">{rows.length} 条</span>
                    </div>
                    {rows.map((s) => <NoteRow key={s.id} seg={s} showDate={false} accountId={accountId} kw={kw} />)}
                  </section>
                ));
              })()
            ) : (
              pagedItemGroups.map((g) => (
                <section className="note-item-group" key={g.it.slotId + "|" + g.it.itemName}>
                  <div className="note-item-head">
                    <i style={{ background: core.getSlot(g.it.slotId)?.accent ?? "var(--text-dim)" }} />
                    <span>{g.it.slotName} / {g.it.itemName}</span>
                    <b>{fmtDur(g.it.totalMs)}</b>
                  </div>
                  {(g.task?.note || g.task?.attachments?.length) && (
                    <div className="task-note-block">
                      <span className="task-note-label">任务备注{g.task?.noteAt ? ` · ${fmtDateTime(g.task.noteAt)}` : ""}</span>
                      {g.task?.note && <p>{highlightText(g.task.note, kw)}</p>}
                      <AttachmentGallery attachments={g.task?.attachments} accountId={accountId} />
                      <button className="mini" onClick={() => ui.openTaskNote(g.task!.id)}>编辑</button>
                    </div>
                  )}
                  {g.notes.map((s) => <NoteRow key={s.id} seg={s} showDate accountId={accountId} kw={kw} />)}
                </section>
              ))
            )}
            {hasMoreNotes && (
              <button className="mini task-done-more" onClick={() => setNoteLimit((n) => n + 80)}>
                显示更多备注（还有 {Math.max(0, (noteGroup === "date" ? filteredNotes.length : filteredNoteTotal) - noteLimit)} 条）
              </button>
            )}
            {noteGroup === "date" && !filteredNotes.length && <div className="muted pad">这段时间还没有备注</div>}
            {noteGroup === "item" && !noteItemGroups.length && <div className="muted pad">这段时间还没有备注</div>}
          </div>
        )}
      </div>
    </div>
  );
}

function highlightText(text: string, kw: string): ReactNode {
  if (!kw) return text;
  const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return parts.map((part, i) =>
    part.toLowerCase() === kw.toLowerCase() ? <mark key={i}>{part}</mark> : part,
  );
}

function NoteRow({ seg, showDate, accountId, kw }: { seg: Segment; showDate: boolean; accountId: string; kw: string }) {
  const core = useCore();
  const ui = useUi();
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(seg.note);
  useEffect(() => setVal(seg.note), [seg.id, seg.note]);
  const save = () => {
    core.setNote(seg.id, val);
    setEditing(false);
    ui.toast("备注已保存");
  };
  return (
    <div className="note-row note-row-edit">
      {showDate && <span className="mono muted note-date">{dateKey(seg.startMs)}</span>}
      <span className="mono muted">{fmtClock(seg.startMs)}</span>
      <span className="note-cat">{seg.slotName} / {seg.itemName}</span>
      {seg.noteAt ? (
        <span className="mono muted note-at" title="备注最后写入 / 修改时间">
          记于 {fmtDateTime(seg.noteAt)}
        </span>
      ) : null}
      <span className="note-dur">{fmtDur(seg.endMs - seg.startMs)}</span>
      {editing ? (
        <div className="note-edit">
          <textarea
            className="textarea"
            autoFocus
            rows={3}
            value={val}
            onChange={(e) => setVal(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) save();
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <div className="note-edit-actions">
            <button className="mini" onClick={() => setEditing(false)}>取消</button>
            <button className="mini accent" onClick={save}>保存</button>
          </div>
        </div>
      ) : (
        <>
          <span className="note-text">{highlightText(seg.note, kw)}</span>
          <AttachmentGallery attachments={seg.attachments} accountId={accountId} />
          <button className="mini note-edit-btn" onClick={() => { setVal(seg.note); setEditing(true); }}>编辑</button>
          <button className="mini" onClick={() => ui.openNote(seg.id)}>图片</button>
          <button className="mini" onClick={() => ui.go("today", startOfDay(seg.startMs))}>当天</button>
        </>
      )}
    </div>
  );
}

function CategoryDonut({ totals, totalMs }: { totals: { slotId: string; slotName: string; ms: number; pct: number }[]; totalMs: number }) {
  const core = useCore();
  let offset = 0;
  return (
    <div className="donut-layout">
      <div className="donut-wrap">
        <svg viewBox="0 0 42 42" className="donut" role="img" aria-label="分类投入占比">
          <circle cx="21" cy="21" r="15.9155" fill="none" stroke="var(--line)" strokeWidth="5" />
          {totals.map((s) => {
            const dash = s.pct * 100;
            const el = (
              <circle
                key={s.slotId}
                cx="21"
                cy="21"
                r="15.9155"
                fill="none"
                stroke={core.getSlot(s.slotId)?.accent ?? "#666"}
                strokeWidth="5"
                pathLength={100}
                strokeDasharray={`${dash} ${100 - dash}`}
                strokeDashoffset={-offset}
                transform="rotate(-90 21 21)"
              >
                <title>{`${s.slotName}：${fmtDur(s.ms)}（${Math.round(s.pct * 100)}%）`}</title>
              </circle>
            );
            offset += dash;
            return el;
          })}
        </svg>
        <div className="donut-center">
          <b>{fmtDur(totalMs)}</b>
          <span>总计</span>
        </div>
      </div>
      <div className="donut-legend">
        {totals.map((s) => (
          <div key={s.slotId} title={`${s.slotName}：${fmtDur(s.ms)}（${Math.round(s.pct * 100)}%）`}>
            <i style={{ background: core.getSlot(s.slotId)?.accent ?? "#666" }} />
            <span>{s.slotName}</span>
            <b>{fmtDur(s.ms)}</b>
            <em className="donut-pct">{Math.round(s.pct * 100)}%</em>
          </div>
        ))}
      </div>
    </div>
  );
}

function Legend() {
  const slots = useCore().slots;
  return (
    <div className="legend">
      {slots.map((s) => (
        <span key={s.id}>
          <i style={{ background: s.accent }} />
          {s.name}
        </span>
      ))}
    </div>
  );
}

const WEEKDAY_HINTS = ["一", "", "三", "", "五", "", "日"];

/** 热力图：按周列排（周一起），带月份 / 星期标尺；过去有记录的点可点击跳转、右键复制汇总，未来日期不可点 */
function Heatmap({
  days,
  onJump,
  onMenu,
}: {
  days: ChartDay[];
  onJump: (d: DayLike) => void;
  onMenu: (e: MouseEvent<HTMLButtonElement>, d: DayLike) => void;
}) {
  const first = new Date(days[0]?.dayStart ?? Date.now());
  const lead = (first.getDay() + 6) % 7;
  const cells: (ChartDay | null)[] = [...Array(lead).fill(null), ...days];
  const weeks: (ChartDay | null)[][] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  const monthLabels = weeks.map((w, i) => {
    const firstOfMonth = w.find((d) => d && new Date(d.dayStart).getDate() === 1);
    if (firstOfMonth) return `${new Date(firstOfMonth.dayStart).getMonth() + 1}月`;
    if (i === 0) {
      const firstDay = w.find((d): d is ChartDay => !!d);
      if (firstDay) return `${new Date(firstDay.dayStart).getMonth() + 1}月`;
    }
    return "";
  });
  return (
    <div className="heat-wrap">
      <div className="heat-inner">
        <div className="heat-months" aria-hidden="true">
          <span className="heat-weekday-spacer" />
          {monthLabels.map((label, i) => (
            <span key={i} className="heat-month">
              {label}
            </span>
          ))}
        </div>
        <div className="heat">
          <div className="heat-weekdays" aria-hidden="true">
            {WEEKDAY_HINTS.map((label, i) => (
              <span key={i}>{label}</span>
            ))}
          </div>
          {weeks.map((w, i) => (
            <div key={i} className="heat-col">
              {w.map((d, j) => {
                if (!d) return <span key={j} className="heat-cell blank" aria-hidden="true" />;
                if (d.future) {
                  return (
                    <span
                      key={j}
                      className="heat-cell future"
                      title="尚未到来"
                      aria-label={`${d.key} 尚未到来`}
                    />
                  );
                }
                const level = heatLevel(d.totalMs);
                const tip = `${d.key} ${fmtDur(d.totalMs)} · 被打断 ${d.interruptCount} 次`;
                return (
                  <button
                    key={j}
                    type="button"
                    className={`heat-cell lv${level}`}
                    title={tip}
                    aria-label={tip}
                    onClick={() => onJump(d)}
                    onContextMenu={(e) => onMenu(e, d)}
                  />
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function HeatLegend() {
  return (
    <div className="heat-legend">
      <span className="heat-legend-item">
        <i className="heat-cell lv0" />
        无记录
      </span>
      <span className="heat-legend-item">
        少
        {[1, 2, 3, 4].map((lv) => (
          <i key={lv} className={`heat-cell lv${lv}`} />
        ))}
        多
      </span>
      <span className="muted">分档：&lt;1h / 1–3h / 3–6h / 6h+</span>
    </div>
  );
}

/** 年视图的 12 个月汇总：按分类堆叠，点击某个月切到月报表 */
function MonthTrend({
  days,
  now,
  slotColor,
  onOpenMonth,
}: {
  days: ChartDay[];
  now: number;
  slotColor: (slotId: string) => string;
  onOpenMonth: (monthStart: number) => void;
}) {
  const year = new Date(days[0]?.dayStart ?? now).getFullYear();
  const months = Array.from({ length: 12 }, (_, month) => {
    const start = new Date(year, month, 1).getTime();
    const end = new Date(year, month + 1, 1).getTime();
    let totalMs = 0;
    let interruptCount = 0;
    const bySlot = new Map<string, number>();
    for (const d of days) {
      if (d.dayStart < start || d.dayStart >= end) continue;
      totalMs += d.totalMs;
      interruptCount += d.interruptCount;
      for (const [id, ms] of d.bySlot) bySlot.set(id, (bySlot.get(id) ?? 0) + ms);
    }
    return { month, start, totalMs, bySlot, interruptCount, future: start > now };
  });
  const max = Math.max(1, ...months.map((m) => m.totalMs));
  return (
    <div className="month-trend">
      <div className="box-sub">月度汇总 · 点击月份查看当月</div>
      <div className="month-bars">
        {months.map((m) => (
          <button
            key={m.month}
            type="button"
            className={`month-col${m.future ? " future" : ""}`}
            disabled={m.future}
            title={
              m.future
                ? `${year}-${pad2(m.month + 1)} · 尚未到来`
                : `${year}-${pad2(m.month + 1)} · ${fmtDur(m.totalMs)} · 被打断 ${m.interruptCount} 次 · 点击查看本月`
            }
            onClick={() => onOpenMonth(m.start)}
          >
            <div
              className="bar-stack"
              style={{ height: `${m.totalMs > 0 ? Math.max(4, (m.totalMs / max) * 100) : 0}%` }}
            >
              {[...m.bySlot.entries()]
                .sort((a, b) => b[1] - a[1])
                .map(([id, ms]) => (
                  <i key={id} style={{ flexGrow: ms, background: slotColor(id) }} />
                ))}
            </div>
            <span>{m.month + 1}月</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** 程序使用排行条（与打断复盘的条形样式同款） */
function AppBars({ apps }: { apps: AppMs[] }) {
  const max = Math.max(1, ...apps.map((a) => a.ms));
  return (
    <div>
      {apps.slice(0, 8).map((a) => (
        <div key={a.app} className="bar-row">
          <div className="bar-meta">
            <span>{a.app}</span>
            <span className="mono muted">{fmtDur(a.ms)}</span>
          </div>
          <div className="bar-track">
            <i style={{ width: `${(a.ms / max) * 100}%`, background: "var(--accent-blue-mid)" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 常用窗口标题：同一程序 + 标题聚合，展示占用的时长 */
function TitleBars({ titles }: { titles: AppTitle[] }) {
  const max = Math.max(1, ...titles.map((t) => t.ms));
  return (
    <div>
      {titles.slice(0, 12).map((t, i) => (
        <div key={`${t.app}|${t.title}|${i}`} className="bar-row">
          <div className="bar-meta">
            <span className="title-name" title={`${t.app} · ${t.title}`}>
              {t.title}
              <span className="muted"> · {t.app}</span>
            </span>
            <span className="mono muted">{fmtDur(t.ms)}</span>
          </div>
          <div className="bar-track">
            <i style={{ width: `${(t.ms / max) * 100}%`, background: "var(--accent-blue-mid)" }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 程序分类：把前台程序按内置规则归并成开发 / 浏览 / 沟通等大类 */
function CategoryBars({ apps, classify }: { apps: AppMs[]; classify: AppClassifier }) {
  const totals = categoryTotals(apps, classify);
  return (
    <div>
      {totals.map(({ cat, ms, pct }) => (
        <div key={cat.id} className="bar-row">
          <div className="bar-meta">
            <span>
              <i className="cat-dot" style={{ background: cat.color }} />
              {cat.name}
            </span>
            <span className="mono muted">
              {fmtDur(ms)} · {Math.round(pct * 100)}%
            </span>
          </div>
          <div className="bar-track">
            <i style={{ width: `${pct * 100}%`, background: cat.color }} />
          </div>
        </div>
      ))}
    </div>
  );
}

/** 前台程序时间线：每天一条 24 小时轨道，按事件画色块（离座画斜纹） */
function AppTimeline({ segments, startMs, endMs, classify }: { segments: AppTimelineSegment[]; startMs: number; endMs: number; classify: AppClassifier }) {
  const days = eachDay(startMs, endMs).filter((day) => segments.some((s) => s.endMs > day && s.startMs < Math.min(day + DAY, endMs)));
  if (!days.length) return <div className="muted pad">暂无前台程序时间线（需开启「程序使用记录」并运行一段时间）</div>;
  return (
    <div className="app-timeline">
      {days.map((day) => {
        const dayEnd = Math.min(day + DAY, endMs);
        const span = Math.max(1, dayEnd - day);
        const rows = segments.filter((s) => s.endMs > day && s.startMs < dayEnd);
        return (
          <div className="app-tl-row" key={day}>
            <span className="app-tl-day">{dateKey(day).slice(5)}</span>
            <div className="app-tl-track">
              {rows.map((s, i) => {
                const a = Math.max(s.startMs, day);
                const b = Math.min(s.endMs, dayEnd);
                const cat = classify(s.app);
                return (
                  <i
                    key={i}
                    className={s.afk ? "afk" : ""}
                    style={{
                      left: `${((a - day) / span) * 100}%`,
                      width: `${Math.max(0.15, ((b - a) / span) * 100)}%`,
                      background: s.afk ? undefined : cat.color,
                    }}
                    title={`${fmtClock(a)}–${fmtClock(b)} ${s.afk ? "离座" : `${s.app}${s.title ? ` · ${s.title}` : ""}`}`}
                  />
                );
              })}
            </div>
          </div>
        );
      })}
      <div className="app-tl-axis">
        <span>00:00</span>
        <span>06:00</span>
        <span>12:00</span>
        <span>18:00</span>
        <span>24:00</span>
      </div>
    </div>
  );
}

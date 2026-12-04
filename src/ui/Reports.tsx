import { useEffect, useState, type MouseEvent } from "react";
import { buildRangeReport, toCsv, toMarkdown, type RangeMode } from "../core/report";
import { buildInterruptInsight } from "../core/insight";
import { DAY, dateKey, fmtClock, fmtDur, startOfDay } from "../core/format";
import { copyText } from "./copy";
import { useCore, useNow, useUi } from "./hooks";

const MODES: { id: RangeMode; label: string }[] = [
  { id: "day", label: "日" },
  { id: "week", label: "周" },
  { id: "month", label: "月" },
  { id: "year", label: "年" },
  { id: "custom", label: "自定义" },
];

const MODE_LABEL: Record<RangeMode, string> = { day: "今日", week: "本周", month: "本月", year: "今年", custom: "所选区间" };

function download(name: string, content: string, mime: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export function Reports() {
  const ui = useUi();
  const core = useCore();
  const now = useNow(5000);
  const [mode, setMode] = useState<RangeMode>("day");
  const [anchor, setAnchor] = useState(() => startOfDay(Date.now()));
  const [customStart, setCustomStart] = useState(() => dateKey(Date.now() - 6 * DAY));
  const [customEnd, setCustomEnd] = useState(() => dateKey(Date.now()));
  const [search, setSearch] = useState("");
  const [apps, setApps] = useState<{ app: string; ms: number }[]>([]);
  const [afkMs, setAfkMs] = useState(0);
  const [taskApps, setTaskApps] = useState<{ app: string; ms: number }[]>([]);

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
  const segments = core.allSegmentsInRange(range.startMs, sliceEnd);
  const report = buildRangeReport(segments, core.slots, range.startMs, sliceEnd, core.stack.length);
  const insight = buildInterruptInsight(segments, core.slots, range.startMs, sliceEnd, core.stack.length);
  const maxDay = Math.max(1, ...report.days.map((d) => d.totalMs));
  const isYear = mode === "year";
  const kw = search.trim();
  const noun = MODE_LABEL[mode];
  const md = toMarkdown(report, false);
  const step = mode === "day" ? DAY : mode === "week" ? 7 * DAY : mode === "month" ? 30 * DAY : 365 * DAY;

  const copy = (text: string) => {
    void copyText(text).then((ok) => ui.toast(ok ? "已复制到剪贴板" : "复制失败，请手动选择文本"));
  };

  /** 当前区间的纯文本汇总，适合直接贴到日报 / 站会记录 */
  const intervalSummary = () => {
    const endKey = dateKey(Math.max(range.startMs, sliceEnd - 1));
    return [
      `${dateKey(range.startMs)} ~ ${endKey}`,
      `总投入 ${fmtDur(report.totalMs)} · 被打断 ${report.interruptCount} 次`,
      ...report.slotTotals.map((s) => `${s.slotName} ${fmtDur(s.ms)}（${Math.round(s.pct * 100)}%）`),
    ].join("\n");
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
        fn: () => download(`timestack-${dateKey(range.startMs)}.md`, toMarkdown(report, true), "text/markdown"),
      },
      {
        label: "↧ 导出 CSV",
        fn: () => download(`timestack-${dateKey(range.startMs)}.csv`, toCsv(segments), "text/csv"),
      },
    ]);
  };


  // 程序使用：今日排行 + 当前任务（同一 sessionId 的所有段合并统计）；每 30 秒刷新一次
  const activeSession = core.active?.sessionId ?? null;
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let dead = false;
    const load = async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const r = await invoke<{ apps: { app: string; ms: number }[]; afkMs: number }>("app_usage", {
          startMs: startOfDay(Date.now()),
          endMs: Date.now(),
        });
        if (dead) return;
        setApps(r.apps);
        setAfkMs(r.afkMs);
        if (activeSession) {
          const segs = core.segments.filter((s) => s.sessionId === activeSession);
          const acc = new Map<string, number>();
          for (const sg of segs) {
            const r2 = await invoke<{ apps: { app: string; ms: number }[]; afkMs: number }>("app_usage", {
              startMs: sg.startMs,
              endMs: Math.min(sg.endMs, Date.now()),
            });
            for (const a of r2.apps) acc.set(a.app, (acc.get(a.app) ?? 0) + a.ms);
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
  }, [activeSession, core]);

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
        <button
          className="mini"
          onClick={() => {
            void navigator.clipboard.writeText(md);
            ui.toast("已复制 Markdown 日报草稿");
          }}
        >
          复制 Markdown
        </button>
        <button className="mini" onClick={() => download(`timestack-${dateKey(range.startMs)}.md`, toMarkdown(report, true), "text/markdown")} title="含备注流水的详细版">
          导出 MD
        </button>
        <button className="mini" onClick={() => download(`timestack-${dateKey(range.startMs)}.csv`, toCsv(segments), "text/csv")} title="Excel 可直接打开">
          导出 CSV
        </button>
        <button className="mini" onClick={() => download(`timestack-backup-${dateKey(Date.now())}.json`, JSON.stringify(core.toSnapshot(), null, 2), "application/json")} title="全部数据的备份">
          备份 JSON
        </button>
        <button
          className="mini danger"
          onClick={() => {
            // 清空全部 = 包括当前计时与挂起栈，重操作：两道确认 + 建议先备份
            if (!window.confirm(`将清空全部记录（共 ${core.segments.length} 段），当前计时与挂起栈也会停止。\n建议先点「备份 JSON」。\n8 秒内可撤销，确认继续？`)) return;
            if (!window.confirm("再确认一次：真的清空全部记录？")) return;
            core.clearAll();
            ui.toast("已清空全部记录，8 秒内可撤销");
          }}
          title="清空全部记录（含挂起栈）"
        >
          清空全部
        </button>
      </div>

      <div className="kpi-row">
        <div className="kpi">
          <div className="kpi-label">{noun}总记录</div>
          <div className="kpi-val">{fmtDur(report.totalMs)}</div>
          <div className="kpi-sub">共 {segments.length} 段</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">最长连续专注</div>
          <div className="kpi-val">{fmtDur(report.maxFocusMs)}</div>
          <div className="kpi-sub">不含休息类方块</div>
        </div>
        <div className="kpi">
          <div className="kpi-label">被打断次数</div>
          <div className={`kpi-val ${report.interruptCount >= 5 ? "warn" : ""}`}>{report.interruptCount} 次</div>
          <div className="kpi-sub">{core.stack.length ? `当前挂起 ${core.stack.length} 项` : "当前无挂起"}</div>
        </div>
      </div>

      <div className="reports-body">
        <div className="box wide">
          <div className="box-title">
            <span>打断复盘</span>
            <span className="muted">完整打断 = 被打断后区间内还回去过；占用 = 打断段时长合计</span>
          </div>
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

        <div className="box">
          <div className="box-title">
            <span>程序使用 · 今日</span>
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

        <div className="box">
          <div className="box-title">
            <span>分类投入分布</span>
            <span className="muted">{report.slotTotals.length ? `按${noun}累计` : ""}</span>
          </div>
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
          {!report.slotTotals.length && <div className="muted pad">这段时间还没有记录</div>}
        </div>

        <div className="box">
          <div className="box-title">
            <span>流水 / 日报草稿</span>
            <span className="muted">简洁版，详细版用「导出 MD」</span>
          </div>
          <pre className="report-pre">{md}</pre>
        </div>

        <div className="box wide">
          <div className="box-title">
            <span>{isYear ? "年度热力图" : "每日投入"}</span>
            <span className="muted">{isYear ? "颜色越深投入越多" : "点击某天可跳到那一天的「今天做了什么」"}</span>
          </div>
          {isYear ? (
            <YearHeatmap days={report.days} max={maxDay} />
          ) : (
            <div className="bars">
              {report.days.map((d) => (
                <button
                  key={d.key}
                  className="bar-col"
                  title={`${d.key} ${fmtDur(d.totalMs)} · 被打断 ${d.interruptCount} 次`}
                  onClick={() => ui.go("today", startOfDay(d.dayStart))}
                  onContextMenu={(e) => {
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
                  }}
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
          <Legend />
        </div>

        <div className="box wide">
          <div className="box-title">
            <span>做了什么（同一事项的多段已合并）</span>
          </div>
          {report.items.map((it, i) => (
            <div key={i} className="sum-row">
              <i className="sum-dot" style={{ background: core.getSlot(it.slotId)?.accent ?? "#7a8494" }} />
              <div className="sum-body">
                <div className="sum-name">
                  <span className="sum-cat">{it.slotName}</span>
                  {it.itemName}
                </div>
                <div className="sum-meta">
                  {fmtClock(it.firstStart)} ~ {fmtClock(it.lastEnd)} · {it.segments} 段
                  {it.interrupts > 0 && <b className="tag">被打断 {it.interrupts} 次</b>}
                </div>
              </div>
              <span className="sum-dur">{fmtDur(it.totalMs)}</span>
            </div>
          ))}
          {!report.items.length && <div className="muted pad">这段时间还没有记录</div>}
        </div>

        <div className="box wide">
          <div className="box-title">
            <span>备注{kw ? `（筛选「${kw}」）` : ""}</span>
            <input className="search" placeholder="搜索备注，例如 DMA" value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          {report.notes
            .filter((n) => !kw || n.note.includes(kw) || n.itemName.includes(kw))
            .map((n) => (
              <div
                key={n.segId}
                className="note-row"
                onClick={() => ui.openNote(n.segId)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  ui.openCtx(e.clientX, e.clientY, n.itemName, [
                    { label: "✎ 编辑备注…", fn: () => ui.openNote(n.segId) },
                    {
                      label: "📋 复制备注",
                      fn: () => copy(`${dateKey(n.time)} ${fmtClock(n.time)} ${n.slotName} / ${n.itemName}\n${n.note}`),
                    },
                    { label: "↗ 跳到当天", fn: () => ui.go("today", startOfDay(n.time)) },
                  ]);
                }}
              >
                <span className="mono muted">
                  {dateKey(n.time)} {fmtClock(n.time)}
                </span>
                <span className="note-cat">
                  {n.slotName} / {n.itemName}
                </span>
                <span>{n.note}</span>
              </div>
            ))}
          {!report.notes.length && <div className="muted pad">还没有备注</div>}
        </div>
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

function YearHeatmap({ days, max }: { days: { dayStart: number; key: string; totalMs: number }[]; max: number }) {
  // 按周列排：每周 7 格，周一起
  const first = new Date(days[0]?.dayStart ?? Date.now());
  const lead = (first.getDay() + 6) % 7;
  const cells: (typeof days[number] | null)[] = [...Array(lead).fill(null), ...days];
  const weeks: (typeof cells)[] = [];
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7));
  return (
    <div className="heat">
      {weeks.map((w, i) => (
        <div key={i} className="heat-col">
          {w.map((d, j) => (
            <i key={j} title={d ? `${d.key} ${fmtDur(d.totalMs)}` : ""} style={{ opacity: d && d.totalMs ? 0.25 + 0.75 * (d.totalMs / max) : 0.08 }} />
          ))}
        </div>
      ))}
    </div>
  );
}

/** 程序使用排行条（与打断复盘的条形样式同款） */
function AppBars({ apps }: { apps: { app: string; ms: number }[] }) {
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

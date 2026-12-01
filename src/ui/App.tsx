import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { core, getStorageError, initStore } from "../store";
import { DEFAULT_AI_CONFIG } from "../core/ai/config";
import { DAY, dateKey, fmtClock, fmtDur, fmtDurShort, startOfDay } from "../core/format";
import { setSoundEnabled, sfx } from "../core/sound";
import { UiContext, useCore, useNow, type CtxItem, type UiApi } from "./hooks";
import { TileGrid } from "./Tile";
import { TodayView } from "./TodayView";
import { Reports } from "./Reports";
import { AdjustPill, type PillState } from "./AdjustPill";
import { Modals, type ModalState } from "./Modals";
import { tapSlot } from "../store/actions";

type View = "grid" | "today" | "reports";
type Layout = "normal" | "asym";

interface Settings {
  sound: boolean;
  layout: Layout;
  ai: typeof DEFAULT_AI_CONFIG;
}

const SETTINGS_KEY = "timestack.settings.v1";
const loadSettings = (): Settings => {
  try {
    return { sound: true, layout: "normal", ai: DEFAULT_AI_CONFIG, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return { sound: true, layout: "normal", ai: DEFAULT_AI_CONFIG };
  }
};

export function App() {
  useCore();
  const now = useNow();
  const [ready, setReady] = useState(false);
  const [view, setView] = useState<View>("grid");
  const [dayStart, setDayStart] = useState(() => startOfDay(Date.now()));
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [pill, setPill] = useState<PillState>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [ctx, setCtx] = useState<{ x: number; y: number; header: string; items: (CtxItem | "sep")[] } | null>(null);
  const [quickAdd, setQuickAdd] = useState("");
  const toastTimer = useRef(0);
  const quickRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void initStore().then(() => setReady(true));
  }, []);
  useEffect(() => setSoundEnabled(settings.sound), [settings.sound]);
  useEffect(() => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)), [settings]);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToastMsg(null), 2500);
  }, []);

  const ui = useMemo<UiApi>(
    () => ({
      toast,
      openBackfill: () => core.active && setPill({ kind: "backfill" }),
      openRollback: (segId) => {
        const s = core.segments.find((r) => r.id === segId);
        if (s && s.endMs - s.startMs >= 60000) setPill({ kind: "rollback", segId });
      },
      openNote: (segId) => setModal({ kind: "note", segId }),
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
      openGap: (startMs, endMs) => setModal({ kind: "gap", startMs, endMs }),
      openCtx: (x, y, header, items) => setCtx({ x, y, header, items }),
      go: (v, day) => {
        if (day !== undefined) setDayStart(day);
        setView(v);
      },
      closeModal: () => setModal(null),
      openSettings: () => setSettingsOpen(true),
    }),
    [toast],
  );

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
      if (e.key === "F2") {
        e.preventDefault();
        quickRef.current?.focus();
      }
    };
    window.addEventListener("paste", onPaste);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("paste", onPaste);
      window.removeEventListener("keydown", onKey);
    };
  }, [modal, pill]);

  /** 顶栏快速加任务：「核心研发 补单测」归到该方块，否则进正在计时的方块 */
  const submitQuickAdd = () => {
    const text = quickAdd.trim();
    if (!text) return;
    let slot = core.slots.find((s) => text.startsWith(s.name));
    let task = text;
    if (slot) task = text.slice(slot.name.length).replace(/^[\s:：,，-]+/, "").trim();
    slot ??= core.active ? core.getSlot(core.active.slotId) : undefined;
    slot ??= core.slots[0];
    if (!slot) return;
    const added = core.addItem(slot.id, task || text, { toFront: true });
    if (added) {
      sfx.done();
      toast(`已加到「${slot.name}」：${added.text}`);
    }
    setQuickAdd("");
  };

  const active = core.active;
  const todayMs = core.statsInRange(startOfDay(now), now + 1).totalMs;
  const ledClass = active ? (core.stack.length ? "led int" : "led run") : "led";
  const ledLabel = active ? (core.stack.length ? `INT STACK ×${core.stack.length}` : "FOCUS") : "IDLE";

  return (
    <UiContext.Provider value={ui}>
      <div className="app" onPointerDown={() => setCtx(null)}>
        <div className="device full">
          <div className="screen">
            <header className="topbar">
              <div className="trail">
                {!active && !core.stack.length && <span className="idle-hint">点击方块开始 · 滚轮/上下滑浏览 · 右键编辑</span>}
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
              <div className="topright">
                <input
                  ref={quickRef}
                  className="quick"
                  value={quickAdd}
                  onChange={(e) => setQuickAdd(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && submitQuickAdd()}
                  placeholder="＋ 加任务，可写「核心研发 补单测」指定方块"
                  title="回车加入方块（快捷键 F2）"
                />
                <span className="today-total" title="今天累计">
                  今日 {fmtDur(todayMs)}
                </span>
                <span className="clock mono">{fmtClock(now)}</span>
                <button className="mini" onClick={() => setModal({ kind: "import" })} title="粘贴表格批量导入（Ctrl+V）">
                  📥 导入任务
                </button>
                <button className="mini" onClick={() => setModal({ kind: "slot", slotId: null })}>
                  ＋ 方块
                </button>
                <button className="mini" onClick={() => setSettingsOpen(true)} title="设置">
                  ⚙
                </button>
              </div>
            </header>

            {!ready && <div className="loading">正在读取数据库…</div>}
            {ready && getStorageError() && <div className="storage-error">保存失败：{getStorageError()}</div>}

            <main className="body">
              {view === "grid" && <TileGrid asym={settings.layout === "asym"} />}
              {view === "today" && (
                <TodayView
                  dayStart={dayStart}
                  onPrevDay={() => setDayStart((d) => d - DAY)}
                  onNextDay={() => setDayStart((d) => Math.min(startOfDay(Date.now()), d + DAY))}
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
            <span className="kbd">右键</span> 完整快捷菜单
          </span>
          <span className="cheat">
            <span className="kbd">Ctrl+V</span> 直接粘贴表格导入任务
          </span>
        </div>

        {modal && <Modals state={modal} />}
        {settingsOpen && <SettingsDialog settings={settings} onChange={setSettings} onClose={() => setSettingsOpen(false)} />}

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

function SettingsDialog({ settings, onChange, onClose }: { settings: Settings; onChange: (s: Settings) => void; onClose: () => void }) {
  const core2 = useCore();
  const set = (patch: Partial<Settings>) => onChange({ ...settings, ...patch });
  const setAi = (patch: Partial<Settings["ai"]>) => onChange({ ...settings, ai: { ...settings.ai, ...patch } });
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
          <label className="chk">
            <input type="checkbox" checked={settings.sound} onChange={(e) => set({ sound: e.target.checked })} />
            操作音效
          </label>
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
                const snap = core2.toSnapshot();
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

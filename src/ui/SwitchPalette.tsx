import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { Slot } from "../core/types";
import { dateKey, fmtDurShort } from "../core/format";
import { readSettingsRaw } from "./settingsStore";

/** 后端 switch_data 返回的数据（都只是切换要用的那一点，不含历史） */
interface SwitchRecent {
  slotId: string;
  slotName: string;
  itemName: string;
  lastEndMs: number;
}
interface SwitchTask {
  id: string;
  text: string;
  categoryId: string | null;
  slotName: string;
  plannedMin: number | null;
}
interface SwitchActive {
  slotId: string;
  slotName: string;
  itemName: string;
  startMs: number;
  accumulatedMs: number;
}
interface SwitchStack {
  slotId: string;
  slotName: string;
  itemName: string;
  accumulatedMs: number;
}
interface SwitchData {
  slots: Slot[];
  active: SwitchActive | null;
  stack: SwitchStack[];
  recent: SwitchRecent[];
  tasks: SwitchTask[];
}

/** 主窗 ts-state 广播里切换面板关心的部分 */
interface LiveState {
  active: SwitchActive | null;
  stack: SwitchStack[];
  theme?: string;
}

type RowKind = "active" | "stack" | "task" | "recent" | "item";

interface Row {
  key: string;
  kind: RowKind;
  slotId?: string;
  taskId?: string;
  slotName: string;
  itemName: string;
  hint: string;
  /** 方块颜色：扫一眼就知道是哪个方块 */
  accent?: string;
}

const KIND_LABEL: Record<RowKind, string> = {
  active: "运行中",
  stack: "挂起",
  task: "计划",
  recent: "最近",
  item: "子项",
};

function clockOf(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/**
 * 快速切换面板：全局热键唤起，输入过滤，回车执行。
 * 语义：选中「挂起 / 计划 / 最近 / 子项」= 开始做这一项；
 * 选中「运行中」= 挂起当前项，并自动把最近挂起的另一项捞出来继续。
 * 动作全部转发给主窗走同一条状态机（压栈、8 秒改名、恢复挂起、音效都一致）。
 */
export function SwitchPalette() {
  const [data, setData] = useState<SwitchData | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [query, setQuery] = useState("");
  const [sel, setSel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** 设置：执行后是否自动关闭（默认不关，方便连着切） */
  const [autoClose, setAutoClose] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  /** 防手滑：面板不关闭时，按住回车/连按两下会把刚开始的又停掉 */
  const lastRunAt = useRef(0);
  /** 最近一次收到主窗广播的时间：它比库里的状态新，别被读库结果盖掉 */
  const liveAt = useRef(0);

  // 跟随主窗主题 + 读「执行后是否关闭」：每次唤起都重新读一次，设置改完立刻生效
  const applyPrefs = useCallback(() => {
    try {
      const raw = readSettingsRaw("owner");
      const s = raw
        ? (JSON.parse(raw) as { theme?: string; switchPanel?: { autoClose?: boolean } })
        : null;
      setAutoClose(s?.switchPanel?.autoClose === true);
      const theme = s?.theme;
      if (!theme) return;
      document.documentElement.dataset.theme = theme;
      void import("@tauri-apps/api/webviewWindow")
        .then(({ getCurrentWebviewWindow }) =>
          getCurrentWebviewWindow().setTheme(theme === "paper" || theme === "mist" ? "light" : "dark"),
        )
        .catch(() => {});
    } catch {
      /* 设置读不出来就用默认值 */
    }
  }, []);

  const load = useCallback(async () => {
    const startedAt = Date.now();
    try {
      const at = Date.now();
      const next = await invoke<SwitchData>("switch_data", {
        accountId: "owner",
        todayKey: dateKey(at),
      });
      setData((prev) =>
        // 读库期间主窗广播过：active/stack 用广播的（库里的运行现场有保存防抖，会慢半拍）
        prev && liveAt.current > startedAt ? { ...next, active: prev.active, stack: prev.stack } : next,
      );
      setNow(at);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const hide = useCallback(async () => {
    try {
      await invoke("hide_switch");
    } catch {
      /* 浏览器预览里没有这个命令 */
    }
  }, []);

  // 初始载入 + 每次重新获得焦点都刷新（上次切换后状态变了）
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let hadFocus = false;
    void (async () => {
      try {
        const w = getCurrentWebviewWindow();
        unlisten = await w.onFocusChanged(({ payload: focused }) => {
          if (focused) {
            hadFocus = true;
            // 每次唤起都从干净状态开始：不留上一次的搜索词
            setQuery("");
            inputRef.current?.focus();
            inputRef.current?.select();
            applyPrefs();
            void load();
          } else if (hadFocus) {
            // 点到别处就收起，像 Spotlight；点自己的列表不触发（同一个窗口）
            void hide();
          }
        });
      } catch {
        /* 非 Tauri 环境 */
      }
    })();
    applyPrefs();
    void load();
    const t = window.setTimeout(() => inputRef.current?.focus(), 30);
    return () => {
      unlisten?.();
      window.clearTimeout(t);
    };
  }, [load, hide, applyPrefs]);

  // 主窗的状态广播：切换后立刻反映到面板（库里的运行现场有保存防抖，会慢半拍）
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    void listen<LiveState>("ts-state", (e) => {
      const p = e.payload;
      liveAt.current = Date.now();
      setNow(Date.now());
      setData((prev) =>
        prev ? { ...prev, active: p?.active ?? null, stack: Array.isArray(p?.stack) ? p.stack : [] } : prev,
      );
      if (p?.theme) document.documentElement.dataset.theme = p.theme;
    })
      .then((fn) => {
        unlisten = fn;
      })
      .catch(() => {
        /* 非 Tauri 环境 */
      });
    return () => unlisten?.();
  }, []);

  // 列：运行中 → 挂起栈 → 今日计划 → 最近用过 → 全部子项（同 key 只出现一次）
  const rows = useMemo<Row[]>(() => {
    if (!data) return [];
    const out: Row[] = [];
    const seen = new Set<string>();
    const seenSlots = new Set<string>();
    const accentOf = new Map<string, string>();
    for (const s of data.slots) accentOf.set(s.id, s.accent);
    const add = (row: Row) => {
      if (row.slotId) {
        // 同一个「方块 + 子项」只出现一次：运行中/挂起/最近/全部子项之间去重
        const k = `${row.slotId}\u0001${row.itemName}`;
        if (seenSlots.has(k)) return;
        seenSlots.add(k);
      } else {
        if (seen.has(row.key)) return;
        seen.add(row.key);
      }
      out.push(row);
    };
    if (data.active) {
      add({
        key: `a:${data.active.slotId}:${data.active.itemName}`,
        kind: "active",
        slotId: data.active.slotId,
        slotName: data.active.slotName,
        itemName: data.active.itemName,
        hint: `已计时 ${fmtDurShort(data.active.accumulatedMs + Math.max(0, now - data.active.startMs))} · 回车挂起`,
        accent: accentOf.get(data.active.slotId),
      });
    }
    for (const e of [...data.stack].reverse()) {
      add({
        key: `s:${e.slotId}:${e.itemName}`,
        kind: "stack",
        slotId: e.slotId,
        slotName: e.slotName,
        itemName: e.itemName,
        hint: `累计 ${fmtDurShort(e.accumulatedMs)} · 回车开始`,
        accent: accentOf.get(e.slotId),
      });
    }
    for (const t of data.tasks) {
      add({
        key: `t:${t.id}`,
        kind: "task",
        taskId: t.id,
        slotName: t.slotName,
        itemName: t.text,
        hint: t.plannedMin === null ? "今日" : clockOf(t.plannedMin),
        accent: t.categoryId ? accentOf.get(t.categoryId) : undefined,
      });
    }
    // 先算出「当前还能开始」的子项，最近列表里已经完成/删掉的就不再出现（否则回车间没反应）
    const live = new Set<string>();
    for (const s of data.slots) {
      for (const it of s.items) if (!it.done) live.add(`${s.id}\u0001${it.text}`);
    }
    for (const r of data.recent) {
      if (!live.has(`${r.slotId}\u0001${r.itemName}`)) continue;
      add({
        key: `r:${r.slotId}:${r.itemName}`,
        kind: "recent",
        slotId: r.slotId,
        slotName: r.slotName,
        itemName: r.itemName,
        hint: "",
        accent: accentOf.get(r.slotId),
      });
    }
    for (const s of data.slots) {
      for (const it of s.items) {
        if (it.done) continue;
        add({
          key: `i:${s.id}:${it.text}`,
          kind: "item",
          slotId: s.id,
          slotName: s.name,
          itemName: it.text,
          hint: "",
          accent: s.accent,
        });
      }
    }
    return out;
  }, [data, now]);

  const filtered = useMemo(() => {
    const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return rows;
    return rows.filter((r) => {
      const hay = `${r.itemName} ${r.slotName}`.toLowerCase();
      return tokens.every((t) => hay.includes(t));
    });
  }, [rows, query]);

  useEffect(() => setSel(0), [query]);
  useEffect(() => {
    setSel((s) => Math.min(s, Math.max(0, filtered.length - 1)));
  }, [filtered.length]);
  useEffect(() => {
    document.getElementById(`sw-row-${sel}`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  // 焦点不在输入框时（点过列表空白处）也能用 Esc 收起
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") void hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hide]);

  const run = useCallback(
    async (row: Row | undefined, closeAfter: boolean) => {
      if (!row || busyRef.current) return;
      const at = Date.now();
      if (at - lastRunAt.current < 350) return;
      lastRunAt.current = at;
      busyRef.current = true;
      try {
        if (row.kind === "active") {
          // 正在执行的这一项：挂起它（保留 session），并把最近挂起的另一项捞出来继续
          await emit("switch-suspend", { slotId: row.slotId, itemName: row.itemName });
        } else if (row.kind === "task" && row.taskId) {
          await emit("switch-start-task", row.taskId);
        } else if (row.slotId) {
          await emit("mini-start", { slotId: row.slotId, itemName: row.itemName });
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
        return;
      } finally {
        busyRef.current = false;
      }
      if (closeAfter) {
        await hide();
        return;
      }
      // 不关闭：清掉搜索词，接着切下一个；active/stack 由主窗广播实时刷新
      setQuery("");
      setSel(0);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    },
    [hide],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // 中文输入法选词时按回车/上下键不能当成操作
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSel((s) => Math.min(filtered.length - 1, s + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSel((s) => Math.max(0, s - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      // Enter 按设置来；Ctrl+Enter 永远做「相反的那一个」
      const closeAfter = e.ctrlKey || e.metaKey ? !autoClose : autoClose;
      void run(filtered[sel], closeAfter);
    } else if (e.key === "Escape") {
      e.preventDefault();
      void hide();
    }
  };

  return (
    <div className="palette">
      <input
        ref={inputRef}
        className="palette-input"
        placeholder="切换到哪里？输入名字过滤…"
        value={query}
        spellCheck={false}
        autoFocus
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="palette-list">
        {error ? (
          <div className="palette-empty">读取失败：{error}</div>
        ) : !data ? (
          <div className="palette-empty">正在读取…</div>
        ) : filtered.length === 0 ? (
          <div className="palette-empty">没有匹配的子项</div>
        ) : (
          filtered.map((row, i) => (
            <button
              key={row.key}
              id={`sw-row-${i}`}
              className={`palette-row${i === sel ? " sel" : ""}${row.kind === "active" ? " running" : ""}`}
              onMouseEnter={() => setSel(i)}
              onClick={() => void run(row, autoClose)}
            >
              <span className="palette-dot" style={{ background: row.accent ?? "var(--line-strong)" }} />
              <span className={`palette-tag ${row.kind}`}>{KIND_LABEL[row.kind]}</span>
              <span className="palette-name">{row.itemName}</span>
              <span className="palette-slot">{row.slotName}</span>
              <span className="palette-hint">{row.hint}</span>
            </button>
          ))
        )}
      </div>
      <div className="palette-foot">
        <span>
          {autoClose
            ? "Enter 执行并关闭 · Ctrl+Enter 继续切换 · Esc"
            : "Enter 执行（不关闭） · Ctrl+Enter 执行并关闭 · Esc"}
        </span>
        <span>{filtered.length} 项</span>
      </div>
    </div>
  );
}

import { useEffect, useRef, useState, type ReactNode } from "react";
import { dateKey, pad2 } from "../core/format";
import { addDaysToKey, isoWeekdayOfKey, startOfWeekKey, WEEKDAY_LABELS } from "../core/plan";

/* ------------------------------------------------------------------ */
/* 公共换算                                                             */
/* ------------------------------------------------------------------ */

/** 毫秒 → 本地日期键 + HH:mm */
export function splitDateTime(ms: number): { date: string; time: string } {
  const d = new Date(ms);
  return { date: dateKey(ms), time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}` };
}

/** 日期键 + HH:mm → 毫秒；解析失败返回 fallback */
export function combineDateTime(dateValue: string, timeValue: string, fallback: number): number {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue);
  const tm = /^(\d{1,2}):(\d{2})$/.exec(timeValue);
  if (!dm || !tm) return fallback;
  const d = new Date(Number(dm[1]), Number(dm[2]) - 1, Number(dm[3]), Number(tm[1]), Number(tm[2]), 0, 0);
  return Number.isNaN(d.getTime()) ? fallback : d.getTime();
}

/** "10:59" → 659；非法返回 null */
export function timeToMinutes(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

/** 659 → "10:59"；跨天由调用方处理 */
export function minutesToTime(total: number): string {
  const t = Math.max(0, Math.min(1439, Math.round(total)));
  return `${pad2(Math.floor(t / 60))}:${pad2(t % 60)}`;
}

/**
 * 解析时间输入：
 *  - "+5" / "-10" = 相对当前分钟数加减
 *  - "1059" / "10:59" = 绝对时间
 *  - "9" = 09:00
 * 返回当天的分钟数；看不懂返回 null。
 */
export function parseTimeText(text: string, currentMin: number): number | null {
  const s = text.trim().replace("：", ":");
  if (!s) return null;
  const rel = /^([+-])\s*(\d{1,3})$/.exec(s);
  if (rel) {
    const delta = Number(rel[2]) * (rel[1] === "-" ? -1 : 1);
    return Math.max(0, Math.min(1439, currentMin + delta));
  }
  if (/^\d{1,2}:\d{1,2}$/.test(s)) {
    const [h, m] = s.split(":").map(Number);
    if (h > 23 || m > 59) return null;
    return h * 60 + m;
  }
  if (/^\d{1,4}$/.test(s)) {
    const n = Number(s);
    if (s.length <= 2) return n > 23 ? null : n * 60;
    const h = Math.floor(n / 100);
    const m = n % 100;
    if (h > 23 || m > 59) return null;
    return h * 60 + m;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 滚轮：只作用于指针下的控件，且不让弹窗跟着滚                           */
/* ------------------------------------------------------------------ */

function useWheelAdjust(onAdjust: (dir: number, ev: WheelEvent) => boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const cb = useRef(onAdjust);
  cb.current = onAdjust;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let acc = 0;
    let mods = "";
    const onWheel = (ev: WheelEvent) => {
      // 触控板/鼠标的 delta 差异很大：先累积到阈值再走一步，避免一滚飞过头
      const raw = ev.deltaMode === 1 ? ev.deltaY * 33 : ev.deltaMode === 2 ? ev.deltaY * 400 : ev.deltaY;
      if (!raw) return;
      const nextMods = `${ev.shiftKey ? "s" : ""}${ev.ctrlKey || ev.metaKey ? "c" : ""}`;
      if (nextMods !== mods) {
        acc = 0;
        mods = nextMods;
      }
      acc += raw;
      if (Math.abs(acc) < 30) {
        // 还在累积：先吞掉，别让弹窗背景跟着滚
        ev.preventDefault();
        return;
      }
      const dir = acc < 0 ? 1 : -1;
      acc = 0;
      if (cb.current(dir, ev)) ev.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);
  return ref;
}

/* ------------------------------------------------------------------ */
/* DateField                                                           */
/* ------------------------------------------------------------------ */

export type DateQuick = "future" | "past" | "none";

interface DateFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** 快捷片：未来排期 / 过去补记 / 不显示 */
  quick?: DateQuick;
  /** 允许空值（不设截止 / 不排期） */
  allowEmpty?: boolean;
  /** 空值快捷片的文字，如「不设」「不排期」 */
  emptyLabel?: string;
  minKey?: string;
  maxKey?: string;
  disabled?: boolean;
  hint?: boolean;
  ariaLabel?: string;
}

const FUTURE_CHIPS: [string, number][] = [
  ["今天", 0],
  ["明天", 1],
];

function futureChips(today: string): [string, string][] {
  const wd = isoWeekdayOfKey(today);
  // 周五：今天就是周五时指向下一个周五（今天已有单独的「今天」）
  const friDelta = (5 - wd + 7) % 7 || 7;
  return [
    ...FUTURE_CHIPS.map(([label, delta]) => [label, addDaysToKey(today, delta)] as [string, string]),
    ["周五", addDaysToKey(today, friDelta)],
    ["下周一", addDaysToKey(startOfWeekKey(today), 7)],
  ];
}

function pastChips(today: string): [string, string][] {
  return [
    ["今天", today],
    ["昨天", addDaysToKey(today, -1)],
    ["前天", addDaysToKey(today, -2)],
  ];
}

/** 相对今天的说法；跨年或较远日期返回空 */
function relativeDayLabel(key: string, today: string): string {
  const a = new Date(`${today}T00:00:00`).getTime();
  const b = new Date(`${key}T00:00:00`).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return "";
  const diff = Math.round((b - a) / 86_400_000);
  if (diff === 0) return "今天";
  if (diff === 1) return "明天";
  if (diff === 2) return "后天";
  if (diff === -1) return "昨天";
  if (diff === -2) return "前天";
  if (diff > 2 && diff <= 7) return `${diff} 天后`;
  if (diff < -2 && diff >= -7) return `${-diff} 天前`;
  return "";
}

export function DateField({
  value,
  onChange,
  quick = "future",
  allowEmpty = false,
  emptyLabel = "清空",
  minKey,
  maxKey,
  disabled = false,
  hint = true,
  ariaLabel,
}: DateFieldProps) {
  const today = dateKey(Date.now());
  const clampKey = (key: string) => {
    if (minKey && key < minKey) return minKey;
    if (maxKey && key > maxKey) return maxKey;
    return key;
  };
  const setKey = (key: string) => {
    if (!key) {
      if (allowEmpty) onChange("");
      return;
    }
    onChange(clampKey(key));
  };
  const ref = useWheelAdjust((dir, ev) => {
    if (disabled) return false;
    const step = ev.shiftKey ? 7 : 1;
    setKey(addDaysToKey(value || today, dir * step));
    return true;
  });

  const chips: [string, string][] =
    quick === "none"
      ? []
      : quick === "past"
        ? pastChips(today)
        : futureChips(today);
  if (allowEmpty) chips.unshift([emptyLabel, ""]);

  const rel = value ? relativeDayLabel(value, today) : "";
  const weekday = value ? `周${WEEKDAY_LABELS[isoWeekdayOfKey(value) - 1]}` : "";

  return (
    <div className="dt-field dt-date">
      <div
        ref={ref}
        className={`dt-date-box${disabled ? " disabled" : ""}`}
        title="滚轮 ±1 天，Shift ±7 天；点日期可开日历"
      >
        {value ? (
          <>
            <span className="dt-date-label">
              <b>{rel || `${Number(value.slice(5, 7))}月${Number(value.slice(8, 10))}日`}</b>
              <span>
                {rel ? `${value.slice(5)} · ${weekday}` : `${weekday}${value.slice(0, 4) !== today.slice(0, 4) ? ` · ${value.slice(0, 4)} 年` : ""}`}
              </span>
            </span>
            <input
              type="date"
              className="dt-native"
              value={value}
              min={minKey}
              max={maxKey}
              disabled={disabled}
              aria-label={ariaLabel}
              onChange={(e) => setKey(e.target.value)}
            />
          </>
        ) : (
          <>
            <span className="dt-date-label dt-empty">
              <b>{emptyLabel === "清空" ? "未设置" : emptyLabel}</b>
              <span>点这里选日期</span>
            </span>
            <input
              type="date"
              className="dt-native"
              value=""
              min={minKey}
              max={maxKey}
              disabled={disabled}
              aria-label={ariaLabel}
              onChange={(e) => setKey(e.target.value)}
            />
          </>
        )}
      </div>
      {chips.length > 0 && (
        <div className="dt-quick">
          {chips.map(([label, key]) => (
            <button
              key={label}
              type="button"
              className={`mini${key === value ? " on" : ""}`}
              disabled={disabled}
              onClick={() => setKey(key)}
              title={key ? key : emptyLabel}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {hint && <span className="dt-hint">滚轮 ±1 天 · Shift ±7 天</span>}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* TimeField                                                           */
/* ------------------------------------------------------------------ */

interface TimeFieldProps {
  /** HH:mm */
  value: string;
  onChange: (value: string) => void;
  minMinute?: number;
  maxMinute?: number;
  disabled?: boolean;
  hint?: boolean;
  ariaLabel?: string;
  /** 右侧额外按钮，如「现在」 */
  extra?: ReactNode;
}

export function TimeField({
  value,
  onChange,
  minMinute = 0,
  maxMinute = 1439,
  disabled = false,
  hint = true,
  ariaLabel,
  extra,
}: TimeFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const base = timeToMinutes(value) ?? 0;
  const clamp = (min: number) => Math.max(minMinute, Math.min(maxMinute, min));
  const commit = (min: number) => {
    setDraft(null);
    setInvalid(false);
    onChange(minutesToTime(clamp(min)));
  };
  const commitDraft = (): boolean => {
    if (draft == null) return true;
    const parsed = parseTimeText(draft, base);
    if (parsed == null) {
      setInvalid(true);
      return false;
    }
    commit(parsed);
    return true;
  };
  const adjust = (delta: number) => {
    // 如果正在输入草稿，以草稿里的完整时间为基准加减，别把用户刚打的字丢掉
    const fromDraft = draft != null ? parseTimeText(draft, base) : null;
    commit((fromDraft ?? base) + delta);
  };

  const ref = useWheelAdjust((dir, ev) => {
    if (disabled) return false;
    const step = ev.ctrlKey || ev.metaKey ? 15 : ev.shiftKey ? 5 : 1;
    adjust(dir * step);
    return true;
  });

  // 左右拖动 scrub：1px = 1 分钟，从按下位置的当前值起算；输入框内按下不算
  const dragRef = useRef<{ x: number; base: number } | null>(null);
  const onBoxPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (disabled || dragRef.current) return;
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    const fromDraft = draft != null ? parseTimeText(draft, base) : null;
    dragRef.current = { x: e.clientX, base: fromDraft ?? base };
    e.currentTarget.setPointerCapture(e.pointerId);
    e.preventDefault();
  };
  const onBoxPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const target = d.base + Math.round(e.clientX - d.x);
    if (target !== timeToMinutes(value)) commit(target);
  };
  const onBoxPointerEnd = () => {
    dragRef.current = null;
  };

  return (
    <div className="dt-field dt-time">
      <div
        ref={ref}
        className={`dt-time-box${disabled ? " disabled" : ""}`}
        title="滚轮 ±1 分钟，Shift ±5，Ctrl ±15；↑↓ 微调；左右拖动按分钟调"
        onPointerDown={onBoxPointerDown}
        onPointerMove={onBoxPointerMove}
        onPointerUp={onBoxPointerEnd}
        onPointerCancel={onBoxPointerEnd}
      >
        <input
          ref={inputRef}
          className={`dt-time-input${invalid ? " invalid" : ""}`}
          value={draft ?? value}
          disabled={disabled}
          aria-label={ariaLabel}
          inputMode="numeric"
          placeholder="10:59"
          onFocus={() => {
            setDraft(value);
            setInvalid(false);
            requestAnimationFrame(() => inputRef.current?.select());
          }}
          onChange={(e) => {
            setDraft(e.target.value);
            setInvalid(false);
          }}
          onBlur={() => {
            // 失焦时：能看懂就应用，看不懂就还原，别把坏值带出去
            if (draft != null && !commitDraft()) setDraft(null);
            setInvalid(false);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const step = e.ctrlKey || e.metaKey ? 15 : e.shiftKey ? 5 : 1;
              adjust(e.key === "ArrowUp" ? step : -step);
              return;
            }
            if (e.key === "Enter") {
              e.preventDefault();
              commitDraft();
              inputRef.current?.blur();
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setDraft(null);
              setInvalid(false);
              inputRef.current?.blur();
            }
          }}
        />
        <span className="dt-time-unit">时:分</span>
        {extra}
      </div>
      {hint && <span className="dt-hint">滚轮 ±1 分 · Shift ±5 · Ctrl ±15 · 拖动微调 · 直接输入 10:59 / +5</span>}
    </div>
  );
}

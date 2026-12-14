import { accountIdForWindow, isTauri, OWNER_ID } from "../account";

/** 旧版设置存 localStorage；新版本按账号存进各自 SQLite，这里只做一次性迁移。 */
export const LEGACY_SETTINGS_KEY = "timestack.settings.v1";
export const SETTINGS_KEY = LEGACY_SETTINGS_KEY;

export function settingsKey(accountId: string): string {
  return `${LEGACY_SETTINGS_KEY}.${accountId}`;
}

/** 内存缓存：界面在渲染期同步读设置，不阻塞在 IPC 上。 */
const cache = new Map<string, string | null>();
const loaded = new Set<string>();
const timers = new Map<string, number>();

function readLegacy(accountId: string): string | null {
  try {
    const own = localStorage.getItem(settingsKey(accountId));
    if (own !== null) return own;
    // 主人账号兼容更早的全局 key
    if (accountId === OWNER_ID) return localStorage.getItem(LEGACY_SETTINGS_KEY);
    return null;
  } catch {
    return null;
  }
}

function clearLegacy(accountId: string): void {
  try {
    localStorage.removeItem(settingsKey(accountId));
    if (accountId === OWNER_ID) localStorage.removeItem(LEGACY_SETTINGS_KEY);
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

async function invokeCmd<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/**
 * 启动时预加载该账号设置（渲染前 await）。设置以账号 SQLite 为准；
 * 首次升级时把旧的 localStorage 设置迁进库里，迁移成功后删掉旧 key。
 */
export async function preloadSettings(accountId: string): Promise<void> {
  if (loaded.has(accountId)) return;
  loaded.add(accountId);
  if (!isTauri()) {
    cache.set(accountId, readLegacy(accountId));
    return;
  }
  try {
    const raw = await invokeCmd<string | null>("settings_load", { accountId });
    if (raw !== null) {
      cache.set(accountId, raw);
      clearLegacy(accountId);
      return;
    }
    const legacy = readLegacy(accountId);
    cache.set(accountId, legacy);
    if (legacy !== null) {
      await invokeCmd("settings_save", { accountId, data: legacy });
      clearLegacy(accountId);
    }
  } catch {
    // 后端暂不可用：退回旧 localStorage，至少别让界面崩
    cache.set(accountId, readLegacy(accountId));
  }
}

/** 同步读设置原文（走内存缓存） */
export function readSettingsRaw(accountId: string): string | null {
  if (cache.has(accountId)) return cache.get(accountId) ?? null;
  return readLegacy(accountId);
}

/** 写设置：先更新缓存，再防抖写回该账号的库 */
export function writeSettingsRaw(accountId: string, value: string): void {
  cache.set(accountId, value);
  if (!isTauri()) {
    try {
      localStorage.setItem(settingsKey(accountId), value);
    } catch {
      /* localStorage 不可用时忽略 */
    }
    return;
  }
  const prev = timers.get(accountId);
  if (prev) window.clearTimeout(prev);
  timers.set(
    accountId,
    window.setTimeout(() => {
      timers.delete(accountId);
      void invokeCmd("settings_save", { accountId, data: value }).catch(() => {
        /* 保存失败下次变更会再写 */
      });
    }, 250),
  );
}

/** 立刻把该账号的设置写回库（退出前用：别让 250ms 防抖里的改动丢掉） */
export function flushSettings(accountId: string): Promise<void> {
  const prev = timers.get(accountId);
  if (prev === undefined) return Promise.resolve();
  window.clearTimeout(prev);
  timers.delete(accountId);
  const value = cache.get(accountId);
  if (!isTauri() || value === undefined || value === null) return Promise.resolve();
  return invokeCmd("settings_save", { accountId, data: value })
    .then(() => undefined)
    .catch(() => undefined);
}

/** 补时浮条的自动弹出阈值（分钟；0 = 从不自动弹）。默认读当前窗口所属账号。 */
export function readBackfillThresholdMin(accountId = accountIdForWindow()): number {
  try {
    const raw = readSettingsRaw(accountId);
    const v = raw ? (JSON.parse(raw) as { backfill?: { thresholdMin?: number } }) : null;
    const n = v?.backfill?.thresholdMin;
    return typeof n === "number" && n >= 0 ? n : 5;
  } catch {
    return 5;
  }
}

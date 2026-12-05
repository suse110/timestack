import { accountIdForWindow, OWNER_ID } from "../account";

/** 旧版全局设置 key；新版本按账号存，主人账号首次读取时自动从旧 key 迁移 */
export const LEGACY_SETTINGS_KEY = "timestack.settings.v1";
export const SETTINGS_KEY = LEGACY_SETTINGS_KEY;

export function settingsKey(accountId: string): string {
  return `${LEGACY_SETTINGS_KEY}.${accountId}`;
}

/** 读设置原文：先读账号 key；主人账号没有时从旧全局 key 复制一份（只迁移一次） */
export function readSettingsRaw(accountId: string): string | null {
  try {
    const key = settingsKey(accountId);
    const own = localStorage.getItem(key);
    if (own !== null) return own;
    if (accountId === OWNER_ID) {
      const legacy = localStorage.getItem(LEGACY_SETTINGS_KEY);
      if (legacy !== null) {
        localStorage.setItem(key, legacy);
        return legacy;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function writeSettingsRaw(accountId: string, value: string): void {
  try {
    localStorage.setItem(settingsKey(accountId), value);
  } catch {
    /* localStorage 不可用时忽略 */
  }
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

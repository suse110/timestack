/** 设置的 localStorage key 与跨层读取的小工具（App 与 actions 共用，避免循环引用） */
export const SETTINGS_KEY = "timestack.settings.v1";

/** 补时浮条的自动弹出阈值（分钟；0 = 从不自动弹） */
export function readBackfillThresholdMin(): number {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const v = raw ? (JSON.parse(raw) as { backfill?: { thresholdMin?: number } }) : null;
    const n = v?.backfill?.thresholdMin;
    return typeof n === "number" && n >= 0 ? n : 5;
  } catch {
    return 5;
  }
}

import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { core } from "../store";

export function useCore(): TimeStackCoreType {
  useSyncExternalStore(core.subscribe, core.getVersion, core.getVersion);
  return core;
}

import type { TimeStackCore as TimeStackCoreType } from "../core/TimeStackCore";
import type { Slot } from "../core/types";

/** 每秒触发一次重渲染，用于计时显示 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [intervalMs]);
  return now;
}

export interface CtxItem {
  label: string;
  danger?: boolean;
  fn: () => void;
}

export interface UiApi {
  toast(msg: string): void;
  /** 自动恢复挂起任务时的强提示横幅（比 toast 更醒目、停留更久） */
  resumeBanner(msg: string): void;
  openBackfill(opts?: { gapMin?: number; prefillMin?: number }): void;
  openRollback(segId: string): void;
  openNote(segId: string): void;
  /** 编辑既有记录：归属方块、事项名、起止时间与备注 */
  openSegEdit(segId: string): void;
  /** 安排任务：日期、时间、持续天数（多天 = 每天一条独立任务） */
  openPlanTask(taskId: string): void;
  /** 重命名已添加的任务 */
  openRenameTask(taskId: string): void;
  /** 编辑任务本身的备注（不写进时间流水） */
  openTaskNote(taskId: string): void;
  openSlotEditor(slotId: string | null): void;
  openImport(prefill?: string): void;
  /** 编辑模板；name 为 null 表示新建（fromCurrent= true 时用当前方块做初始内容） */
  openTemplateEdit(name: string | null, fromCurrent?: boolean): void;
  /** 新建或更新（同名覆盖）一个用户模板 */
  saveUserTemplate(tpl: { name: string; slots: Slot[] }): void;
  /** 在某方块里快速加一条子项 */
  openItemAdd(slotId: string): void;
  /** 开始计时并立刻弹出补时浮条（「开始并提前补记时间」） */
  startWithBackfill(slotId: string): void;
  openGap(startMs: number, endMs: number): void;
  openCtx(x: number, y: number, header: string, items: (CtxItem | "sep")[]): void;
  /** dayStart：跳到「今天做了什么」时指定看哪一天 */
  go(view: "grid" | "today" | "reports", dayStart?: number): void;
  closeModal(): void;
  openSettings(): void;
  /** 聚焦顶部唯一加任务输入框 */
  focusQuickAdd(): void;
}

export const UiContext = createContext<UiApi | null>(null);

export function useUi(): UiApi {
  const ui = useContext(UiContext);
  if (!ui) throw new Error("UiContext missing");
  return ui;
}

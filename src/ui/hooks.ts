import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { core } from "../store";

export function useCore(): TimeStackCoreType {
  useSyncExternalStore(core.subscribe, core.getVersion, core.getVersion);
  return core;
}

/** 只在数据真的变了才重渲染：滚轮改展示位置不会触发。重视图（计划页）用它 */
export function useCoreData(): TimeStackCoreType {
  useSyncExternalStore(core.subscribe, core.getDataVersion, core.getDataVersion);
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
  /** prefillMin：刚离座归来时按离座时长预填；awayStartMs / awayEndMs：那段离座的时间范围（用于「做别的…」） */
  openBackfill(opts?: { gapMin?: number; prefillMin?: number; awayStartMs?: number; awayEndMs?: number }): void;
  openRollback(segId: string): void;
  openNote(segId: string): void;
  /** 编辑既有记录：归属方块、事项名、起止时间与备注 */
  openSegEdit(segId: string): void;
  /** 安排任务：日期、时间、持续天数（多天 = 每天一条独立任务） */
  openPlanTask(taskId: string): void;
  /** 编辑任务本身的备注（不写进时间流水） */
  openTaskNote(taskId: string): void;
  /** 任务设置总入口：名称/分类/估时/排期/截止/重复/提醒/备注 + 标签/清单/依赖 */
  openTaskDetail(taskId: string): void;
  /** 打开专注模式弹窗 */
  openFocus(): void;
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
  /** 无任务时的那段离座：问「刚才在做什么」，记成一条单独的记录 */
  openAway(startMs: number, endMs: number): void;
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

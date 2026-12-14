import type { TapResult } from "../core/types";
import type { TimeStackCore } from "../core/TimeStackCore";
import { sfx } from "../core/sound";
import { startOfDay } from "../core/format";
import { readBackfillThresholdMin } from "../ui/settingsStore";
import { presence } from "../ui/presence";
import type { UiApi } from "../ui/hooks";

/**
 * 补时浮条的自动弹出闸门：只有「可能有没记上的时间」才弹。
 *  - 今天第一段：最典型的「忘按开始」，弹；
 *  - 距今天最后一段结束 ≥ 阈值（设置，默认 5 分钟）：弹；
 *  - 打断/切换：上一段刚好在点击时刻闭合，没有空白 → 不弹。
 */
function maybeBackfill(core: TimeStackCore, ui: UiApi) {
  const thresholdMin = readBackfillThresholdMin();
  const dayStart = startOfDay(Date.now());
  let lastEnd = 0;
  for (const s of core.segments) {
    if (s.endMs > dayStart && s.endMs > lastEnd) lastEnd = s.endMs;
  }
  // 刚结束的无任务离座（≤3 分钟内点方块才算新鲜）：把离座时长预填进补时，提示而非猜测
  const away = presence.lastAway;
  const freshAway =
    away && Date.now() - away.endedAt <= 3 * 60_000 && away.awayMs >= 60_000
      ? Math.min(Math.round(away.awayMs / 60000), 240)
      : 0;
  // 那段离座的时间范围：浮条里可以改成「做别的…」，单独记一条
  const awayRange = away ? { awayStartMs: away.endedAt - away.awayMs, awayEndMs: away.endedAt } : {};
  if (lastEnd === 0) {
    // 今天第一段：最典型的「忘按开始」，弹；有离座信号则预填
    ui.openBackfill(freshAway ? { prefillMin: freshAway, ...awayRange } : undefined);
    if (freshAway) presence.lastAway = null;
    return;
  }
  const gapMs = Date.now() - lastEnd;
  if (thresholdMin > 0 && gapMs >= thresholdMin * 60_000) {
    const gapMin = Math.round(gapMs / 60_000);
    if (freshAway) {
      ui.openBackfill({ gapMin, prefillMin: Math.min(freshAway, gapMin), ...awayRange });
      presence.lastAway = null;
    } else {
      ui.openBackfill({ gapMin });
    }
  }
}

/** 统一的「点按方块」入口：改状态、放音效、提示、按需弹出补时浮条 */
export function tapSlot(core: TimeStackCore, ui: UiApi, slotId: string, mode: "interrupt" | "switch" = "interrupt"): TapResult {
  return applyTap(core, ui, core.tap(slotId, mode));
}

/** 按「方块 + 子项名」精确开始/恢复（迷你条多级菜单用） */
export function tapItemSlot(core: TimeStackCore, ui: UiApi, slotId: string, itemName: string): TapResult {
  return applyTap(core, ui, core.tapItem(slotId, itemName));
}

/** 快速切换面板：回车当前项 = 挂起它，并接着做最近挂起的另一项 */
export function suspendActiveAction(core: TimeStackCore, ui: UiApi): TapResult {
  return applyTap(core, ui, core.suspendActive());
}

function applyTap(core: TimeStackCore, ui: UiApi, res: TapResult): TapResult {
  switch (res.type) {
    case "start":
      sfx.start();
      ui.toast(`开始计时：${res.active.itemName}`);
      maybeBackfill(core, ui);
      break;
    case "interrupt":
      sfx.interrupt();
      ui.toast(`已挂起「${res.interrupted.itemName}」→ 切入「${res.active.itemName}」`);
      maybeBackfill(core, ui);
      break;
    case "stop":
      sfx.stop();
      if (res.finished) {
        ui.toast(`已结束「${res.finished.itemName}」`);
        ui.openRollback(res.finished.id);
      } else ui.toast("不足 5 秒，已当作误触忽略");
      break;
    case "stop_and_resume": {
      sfx.resume();
      // 自动恢复是「app 替用户开始计时」，必须强提示，不能只走 2.5 秒的 toast
      const held = res.resumed.suspendedAt ? Math.max(1, Math.round((Date.now() - res.resumed.suspendedAt) / 60000)) : null;
      ui.resumeBanner(held ? `已恢复「${res.resumed.itemName}」· 挂起了 ${held} 分钟` : `已恢复「${res.resumed.itemName}」继续计时`);
      if (res.finished) ui.openRollback(res.finished.id);
      break;
    }
    case "resume": {
      sfx.resume();
      const held = res.active.suspendedAt ? Math.max(1, Math.round((Date.now() - res.active.suspendedAt) / 60000)) : null;
      ui.resumeBanner(held ? `已恢复「${res.active.itemName}」· 挂起了 ${held} 分钟` : `恢复「${res.active.itemName}」`);
      break;
    }
    case "suspend": {
      if (res.resumed) {
        sfx.resume();
        const held = res.resumed.suspendedAt ? Math.max(1, Math.round((Date.now() - res.resumed.suspendedAt) / 60000)) : null;
        ui.resumeBanner(
          held
            ? `已挂起「${res.suspended.itemName}」→ 恢复「${res.resumed.itemName}」· 挂起了 ${held} 分钟`
            : `已挂起「${res.suspended.itemName}」→ 恢复「${res.resumed.itemName}」`,
        );
      } else {
        sfx.stop();
        ui.toast(`已挂起「${res.suspended.itemName}」，栈里没有别的项`);
      }
      break;
    }
    case "blocked":
      sfx.ui();
      ui.toast(`先完成「${res.by.map((t) => t.text).join("」「")}」才能开始：${res.task.text}`);
      break;
    case "amend":
      sfx.wheel();
      ui.toast(`不足 1 分钟，已改记为「${res.newName}」`);
      break;
    case "split":
      sfx.start();
      ui.toast(`已切片：「${res.oldName}」→「${res.newName}」`);
      maybeBackfill(core, ui);
      break;
    case "noop":
      break;
  }
  return res;
}

export function longPressSlot(core: TimeStackCore, ui: UiApi, slotId: string) {
  const r = core.longPress(slotId);
  if (r === "edit") {
    sfx.ui();
    ui.openSlotEditor(slotId);
    return;
  }
  if (!r) return;
  sfx.stop();
  ui.toast(r.cleared > 1 ? `已收工，清空 ${r.cleared} 项挂起` : "已停止");
  if (r.finished) ui.openRollback(r.finished.id);
}

export function markDone(core: TimeStackCore, ui: UiApi, slotId: string) {
  const d = core.markCurrentDone(slotId);
  if (d) {
    sfx.done();
    ui.toast(`已完成「${d.text}」`);
  } else {
    sfx.ui();
    ui.toast("方块至少保留一条子项");
  }
}

/** 按子项 id 精确完成（今日计划用，不依赖滚轮当前项） */
export function markItemDone(core: TimeStackCore, ui: UiApi, slotId: string, itemId: string) {
  const d = core.markItemDone(slotId, itemId);
  if (d) {
    sfx.done();
    ui.toast(`已完成「${d.text}」`);
  } else {
    sfx.ui();
    ui.toast("方块至少保留一条子项");
  }
}

/** 任务开始/停止/打断/恢复，复用与方块一致的音效与 toast */
export function tapTaskAction(core: TimeStackCore, ui: UiApi, taskId: string): TapResult {
  return applyTap(core, ui, core.tapTask(taskId));
}

export function markTaskDoneAction(core: TimeStackCore, ui: UiApi, taskId: string) {
  const task = core.markTaskDone(taskId);
  if (task) {
    sfx.done();
    const next = task.recur
      ? core.tasks.find((t) => !t.done && t.text === task.text && t.plannedDate)
      : null;
    ui.toast(next?.plannedDate ? `已完成「${task.text}」，下次 ${next.plannedDate}` : `已完成「${task.text}」`);
  }
  return task;
}

/** 已完成 → 待办；保留原排期，不自动开始计时 */
export function unmarkTaskDoneAction(core: TimeStackCore, ui: UiApi, taskId: string) {
  const task = core.unmarkTaskDone(taskId);
  if (task) {
    sfx.ui();
    ui.toast(`已恢复为待办：${task.text}`);
  }
  return task;
}

export function deleteTaskAction(core: TimeStackCore, ui: UiApi, taskId: string) {
  const task = core.deleteTask(taskId);
  if (task) {
    sfx.ui();
    ui.toast(`已删除任务「${task.text}」，8 秒内可撤销`);
  }
  return task;
}

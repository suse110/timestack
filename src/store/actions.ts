import type { TapResult } from "../core/types";
import type { TimeStackCore } from "../core/TimeStackCore";
import { sfx } from "../core/sound";
import type { UiApi } from "../ui/hooks";

/** 统一的「点按方块」入口：改状态、放音效、提示、按需弹出补时浮条 */
export function tapSlot(core: TimeStackCore, ui: UiApi, slotId: string, mode: "interrupt" | "switch" = "interrupt"): TapResult {
  const res = core.tap(slotId, mode);
  switch (res.type) {
    case "start":
      sfx.start();
      ui.toast(`开始计时：${res.active.itemName}`);
      ui.openBackfill();
      break;
    case "interrupt":
      sfx.interrupt();
      ui.toast(`已挂起「${res.interrupted.itemName}」→ 切入「${res.active.itemName}」`);
      ui.openBackfill();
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
    case "amend":
      sfx.wheel();
      ui.toast(`不足 1 分钟，已改记为「${res.newName}」`);
      break;
    case "split":
      sfx.start();
      ui.toast(`已切片：「${res.oldName}」→「${res.newName}」`);
      ui.openBackfill();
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

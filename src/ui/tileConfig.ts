/** 方块手势可绑定的动作。左右滑各自独立配置。 */
export type TileSwipeAction =
  | "none"
  | "complete"
  | "note"
  | "backfill"
  | "prev"
  | "next"
  | "toggle";

export interface TileSwipeMap {
  left: TileSwipeAction;
  right: TileSwipeAction;
}

export const TILE_SWIPE_LABELS: Record<TileSwipeAction, string> = {
  none: "无",
  complete: "完成当前子项",
  note: "备注（进行中 / 最近一段）",
  backfill: "调整开始时间",
  prev: "上一项",
  next: "下一项",
  toggle: "开始 / 停止",
};

export const DEFAULT_TILE_SWIPE: TileSwipeMap = { left: "complete", right: "note" };

/** 方块尺寸：wide = 2 列 × 1 行，large = 2×2 */
export type SlotSize = "normal" | "wide" | "large";

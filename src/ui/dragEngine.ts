/**
 * 方块与子项的流畅拖拽 + FLIP 布局动画引擎。
 *
 * 设计要点：
 *  1. 拖拽浮层走纯 GPU transform（rAF 驱动），拖拽移动期间 0 次 React 重渲染。
 *  2. 碰撞判定始终基于「静息目标矩形」（扣除正在播放中的 FLIP translate 矩阵），
 *     配合换位滞后防抖（hysteresis），彻底避免宽窄混排与连续拖动时的抽搐抖动。
 *  3. 任何顺序变更前后由 FlipAnimator 自动执行 First-Last-Invert-Play 补间。
 */

export interface SwapStamp {
  id: string;
  px: number;
  py: number;
  time: number;
}

const FLIP_DURATION_MS = 280;
const FLIP_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";
const SETTLE_DURATION_MS = 230;

/** 读取元素当前的 translate(tx, ty) 矩阵分量 */
function currentTranslate(el: HTMLElement): { tx: number; ty: number } {
  const t = getComputedStyle(el).transform;
  if (!t || t === "none") return { tx: 0, ty: 0 };
  try {
    const m = new DOMMatrixReadOnly(t);
    return { tx: m.m41, ty: m.m42 };
  } catch {
    return { tx: 0, ty: 0 };
  }
}

/**
 * 读取元素的「静息目标矩形」（扣除自身及祖先 FLIP 动画尚未走完的平移量）。
 * 这样在 280ms 动画进行期间，碰撞检测拿到的仍然是准确的目标槽位坐标。
 */
export function getRestRect(el: HTMLElement): DOMRect {
  const r = el.getBoundingClientRect();
  let ox = 0;
  let oy = 0;
  let cur: HTMLElement | null = el;
  let depth = 0;
  while (cur && depth < 3) {
    if (cur.hasAttribute("data-flip-id")) {
      const { tx, ty } = currentTranslate(cur);
      ox += tx;
      oy += ty;
      depth++;
    }
    cur = cur.parentElement;
  }
  return new DOMRect(r.left - ox, r.top - oy, r.width, r.height);
}

/**
 * FLIP 布局动画器。
 * 在会引发重排的操作前调用 capture()，在 React commit 后的 useLayoutEffect 中调用 play()。
 */
export class FlipAnimator {
  private before = new Map<string, { left: number; top: number }>();
  private cleanups = new Map<HTMLElement, () => void>();

  capture(root: HTMLElement | null, skipFlipId?: string | null) {
    this.before.clear();
    if (!root) return;
    const nodes = root.querySelectorAll<HTMLElement>("[data-flip-id]");
    for (const el of nodes) {
      const id = el.getAttribute("data-flip-id");
      if (!id || id === skipFlipId) continue;
      // 读取此刻屏幕上的实时视觉位置（即使上一段动画还在中途，也能无缝打断接力）
      const r = el.getBoundingClientRect();
      this.before.set(id, { left: r.left, top: r.top });
    }
  }

  play(root: HTMLElement | null, skipFlipId?: string | null) {
    if (!root || this.before.size === 0) {
      this.before.clear();
      return;
    }
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      this.before.clear();
      return;
    }

    const nodes = Array.from(root.querySelectorAll<HTMLElement>("[data-flip-id]"));
    // 1. 批量清理旧动画状态，准备测纯净的 Last 位置
    for (const el of nodes) {
      const cleanup = this.cleanups.get(el);
      if (cleanup) {
        cleanup();
        this.cleanups.delete(el);
      }
      el.style.transition = "";
      el.style.transform = "";
    }

    // 2. 批量测量 Last（仅一次布局读取，避免 layout thrashing）
    const moving: Array<{ el: HTMLElement; dx: number; dy: number }> = [];
    for (const el of nodes) {
      const id = el.getAttribute("data-flip-id");
      if (!id || id === skipFlipId) continue;
      const prev = this.before.get(id);
      if (!prev) continue;
      const next = el.getBoundingClientRect();
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
        moving.push({ el, dx, dy });
      }
    }
    this.before.clear();
    if (moving.length === 0) return;

    // 3. Invert：瞬间拉回旧视觉位置
    for (const { el, dx, dy } of moving) {
      el.style.transition = "none";
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
    }

    // 4. 强制提交一次 reflow，然后 Play 到 0
    void root.offsetHeight;

    for (const { el } of moving) {
      el.style.transition = `transform ${FLIP_DURATION_MS}ms ${FLIP_EASING}`;
      el.style.transform = "translate3d(0, 0, 0)";
      const finish = () => {
        clearTimeout(timer);
        el.removeEventListener("transitionend", onEnd);
        el.style.transition = "";
        el.style.transform = "";
        this.cleanups.delete(el);
      };
      const onEnd = (e: TransitionEvent) => {
        if (e.target === el && e.propertyName === "transform") finish();
      };
      const timer = window.setTimeout(finish, FLIP_DURATION_MS + 60);
      el.addEventListener("transitionend", onEnd);
      this.cleanups.set(el, () => {
        clearTimeout(timer);
        el.removeEventListener("transitionend", onEnd);
      });
    }
  }

  dispose() {
    for (const fn of this.cleanups.values()) fn();
    this.cleanups.clear();
    this.before.clear();
  }
}

export interface OverlayHandle {
  root: HTMLDivElement;
  inner: HTMLDivElement;
  liftScale: number;
  setPose: (x: number, y: number, tiltDeg: number) => void;
  setReject: (rejected: boolean, badge?: string | null) => void;
  settle: (targetRect: DOMRect, mode: "land" | "absorb", onDone: () => void) => void;
  destroy: () => void;
}

/**
 * 创建高保真实体拖拽浮层：
 *  - 外层 root 仅做 rAF 的 translate3d + rotate（零延迟贴手）
 *  - 内层 inner 做拎起 scale / 立体阴影 / 落位回弹过渡
 */
export function createDragOverlay(
  sourceEl: HTMLElement,
  rect: DOMRect,
  accent: string,
  grabX: number,
  grabY: number,
): OverlayHandle {
  const root = document.createElement("div");
  root.className = "drag-overlay";
  root.style.width = `${rect.width}px`;
  root.style.height = `${rect.height}px`;
  root.style.setProperty("--accent", accent);
  root.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;

  const inner = document.createElement("div");
  inner.className = "drag-overlay-inner";
  // 以抓握点为中心缩放，拎起和放回时卡片都不会相对指针跳动
  inner.style.transformOrigin = `${grabX}px ${grabY}px`;

  const clone = sourceEl.cloneNode(true) as HTMLElement;
  clone.classList.remove("pressing", "lift-ready", "is-dragging-source", "is-drop-absorb", "is-drop-group-active", "just-received");
  clone.style.transform = "";
  clone.style.transition = "";
  clone.style.opacity = "";
  // 清理克隆体内的长按条、提示徽标等临时节点
  clone.querySelectorAll(".lp-bar, .absorb-badge").forEach((n) => n.remove());
  // 去掉 clone 内的 data-flip-id / data-slot-id，防止被碰撞或 FLIP 误选
  clone.removeAttribute("data-flip-id");
  clone.removeAttribute("data-slot-id");
  clone.removeAttribute("data-item-id");
  clone.querySelectorAll("[data-flip-id],[data-slot-id],[data-item-id]").forEach((n) => {
    n.removeAttribute("data-flip-id");
    n.removeAttribute("data-slot-id");
    n.removeAttribute("data-item-id");
  });

  if (clone.classList.contains("tile")) {
    // .tile 本身是 position:absolute; inset:0，完美贴合 inner
    clone.style.pointerEvents = "none";
  } else {
    clone.style.width = "100%";
    clone.style.height = "100%";
    clone.style.margin = "0";
    clone.style.pointerEvents = "none";
  }

  const badgeEl = document.createElement("div");
  badgeEl.className = "drag-reject-badge";

  inner.appendChild(clone);
  inner.appendChild(badgeEl);
  root.appendChild(inner);
  document.body.appendChild(root);

  // 超宽/超高的整组拖起时略微缩小方便看清底下空位，普通方块/小方块略微放大呈浮起感
  const isLargeGroup = rect.width > 420 || rect.height > 280;
  const liftScale = isLargeGroup ? 0.94 : 1.038;

  // 下一帧触发拎起弹起效果
  let alive = true;
  requestAnimationFrame(() => {
    if (!alive) return;
    inner.classList.add("lifted");
    inner.style.transform = `scale(${liftScale})`;
  });

  let settleTimer = 0;

  return {
    root,
    inner,
    liftScale,
    setPose(x, y, tiltDeg) {
      root.style.transform = `translate3d(${x}px, ${y}px, 0) rotate(${tiltDeg.toFixed(2)}deg)`;
    },
    setReject(rejected, text) {
      inner.classList.toggle("rejected", rejected);
      if (rejected && text) {
        badgeEl.textContent = text;
        badgeEl.classList.add("show");
      } else {
        badgeEl.classList.remove("show");
      }
    },
    settle(targetRect, mode, onDone) {
      if (!alive) {
        onDone();
        return;
      }
      badgeEl.classList.remove("show");
      inner.classList.remove("rejected");

      const finish = () => {
        if (!alive) return;
        alive = false;
        clearTimeout(settleTimer);
        root.remove();
        onDone();
      };

      if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        finish();
        return;
      }

      root.style.transition = `transform ${SETTLE_DURATION_MS}ms ${FLIP_EASING}`;
      inner.style.transition = `transform ${SETTLE_DURATION_MS}ms ${FLIP_EASING}, opacity ${SETTLE_DURATION_MS}ms ease, box-shadow ${SETTLE_DURATION_MS}ms ease`;
      inner.classList.remove("lifted");

      if (mode === "absorb") {
        // 小方块吸入普通方块中心并缩放淡出
        const tx = targetRect.left + targetRect.width / 2 - rect.width / 2;
        const ty = targetRect.top + targetRect.height / 2 - rect.height / 2;
        inner.style.transformOrigin = "50% 50%";
        root.style.transform = `translate3d(${tx}px, ${ty}px, 0) rotate(0deg)`;
        inner.style.transform = "scale(0.38)";
        inner.style.opacity = "0";
      } else {
        // 精准滑翔回目标槽位并回正
        const sx = rect.width > 0 ? targetRect.width / rect.width : 1;
        const sy = rect.height > 0 ? targetRect.height / rect.height : 1;
        inner.style.transformOrigin = "0 0";
        root.style.transform = `translate3d(${targetRect.left}px, ${targetRect.top}px, 0) rotate(0deg)`;
        inner.style.transform = Math.abs(sx - 1) > 0.02 || Math.abs(sy - 1) > 0.02 ? `scale(${sx}, ${sy})` : "scale(1)";
      }

      const onEnd = (e: TransitionEvent) => {
        if (e.target === root && e.propertyName === "transform") finish();
      };
      root.addEventListener("transitionend", onEnd, { once: true });
      settleTimer = window.setTimeout(finish, SETTLE_DURATION_MS + 60);
    },
    destroy() {
      alive = false;
      clearTimeout(settleTimer);
      root.remove();
    },
  };
}

function pointInRect(px: number, py: number, r: DOMRect, pad = 0): boolean {
  return px >= r.left - pad && px <= r.right + pad && py >= r.top - pad && py <= r.bottom + pad;
}

/**
 * 计算拖动顶层方块/拆分组时的新目标下标（支持头、中、尾、跨行、宽窄混排、防抖）。
 */
export function findSlotTargetIndex(
  gridEl: HTMLElement,
  dragSlotId: string,
  slotIds: string[],
  px: number,
  py: number,
  lastSwap: SwapStamp | null,
): { toIndex: number; swappedId: string } | null {
  const selfIdx = slotIds.indexOf(dragSlotId);
  if (selfIdx < 0) return null;

  const els = Array.from(gridEl.querySelectorAll<HTMLElement>("[data-slot-id]"));
  const rects = new Map<string, DOMRect>();
  for (const el of els) {
    const id = el.getAttribute("data-slot-id");
    if (id) rects.set(id, getRestRect(el));
  }
  const selfRect = rects.get(dragSlotId);
  if (!selfRect) return null;

  const now = performance.now();
  const isLocked = (id: string) =>
    !!lastSwap && lastSwap.id === id && now - lastSwap.time < 300 && Math.hypot(px - lastSwap.px, py - lastSwap.py) < 22;

  // 1. 优先命中其他方块/拆分组的静息矩形
  for (let i = 0; i < slotIds.length; i++) {
    const id = slotIds[i];
    if (id === dragSlotId) continue;
    const r = rects.get(id);
    if (!r) continue;
    if (!pointInRect(px, py, r, -2)) continue;
    if (isLocked(id)) return null;

    const selfCy = selfRect.top + selfRect.height / 2;
    const targetCy = r.top + r.height / 2;
    const sameRow = Math.abs(selfCy - targetCy) < Math.min(selfRect.height, r.height) * 0.65;

    if (sameRow) {
      // 宽窄混排防抖：需越过有效越线再交换
      if (selfIdx < i) {
        const line = r.left + Math.min(r.width * 0.44, selfRect.width * 0.52);
        if (px < line) return null;
      } else {
        const line = r.right - Math.min(r.width * 0.44, selfRect.width * 0.52);
        if (px > line) return null;
      }
    }
    return { toIndex: i, swappedId: id };
  }

  // 2. 在自己占位槽内：不动
  if (pointInRect(px, py, selfRect, 4)) return null;

  // 3. 拖到「＋新增方块」按钮或网格最尾部空白：直接排到最后
  const addBtn = gridEl.querySelector<HTMLElement>(".tile-add");
  if (addBtn && selfIdx < slotIds.length - 1) {
    const ar = getRestRect(addBtn);
    if (pointInRect(px, py, ar, 6) && !isLocked("__add__")) {
      return { toIndex: slotIds.length - 1, swappedId: "__add__" };
    }
  }

  const others = slotIds
    .map((id, idx) => ({ id, idx, r: rects.get(id) }))
    .filter((x): x is { id: string; idx: number; r: DOMRect } => x.id !== dragSlotId && !!x.r);
  if (others.length === 0) return null;

  const first = others[0];
  if (selfIdx > 0 && (py < first.r.top - 4 || (py <= first.r.bottom + 4 && px < first.r.left - 4))) {
    if (!isLocked("__head__")) return { toIndex: 0, swappedId: "__head__" };
  }

  const last = others[others.length - 1];
  if (selfIdx < slotIds.length - 1 && (py > last.r.bottom + 4 || (py >= last.r.top - 4 && px > last.r.right + 4))) {
    if (!isLocked("__tail__")) return { toIndex: slotIds.length - 1, swappedId: "__tail__" };
  }

  return null;
}

export type ItemDropAction =
  | { type: "reorder"; slotId: string; toIdx: number; swappedId: string }
  | { type: "move_into_group"; toSlotId: string; toIdx: number }
  | { type: "absorb_tile"; toSlotId: string }
  | { type: "none" };

/**
 * 计算拖动拆分组小方块时的实时目标动作：
 *  - 同组内：精准重排到任意位置
 *  - 另一拆分组：精准插入目标组的对应位置
 *  - 普通折叠方块：准备松手吸入
 */
export function findItemDropAction(
  gridEl: HTMLElement,
  curSlotId: string,
  dragItemId: string,
  px: number,
  py: number,
  lastSwap: SwapStamp | null,
): ItemDropAction {
  const now = performance.now();
  const isLocked = (id: string) =>
    !!lastSwap && lastSwap.id === id && now - lastSwap.time < 280 && Math.hypot(px - lastSwap.px, py - lastSwap.py) < 18;

  // 1. 先检查所有拆分组
  const groups = Array.from(gridEl.querySelectorAll<HTMLElement>(".spread-group[data-slot-id]"));
  for (const g of groups) {
    const gSlotId = g.getAttribute("data-slot-id")!;
    const gRect = getRestRect(g);
    if (!pointInRect(px, py, gRect, 4)) continue;

    const isVert = g.classList.contains("sv");
    const items = Array.from(g.querySelectorAll<HTMLElement>(".spread-tile[data-item-id]")).map((el, idx) => ({
      el,
      id: el.getAttribute("data-item-id")!,
      idx,
      r: getRestRect(el),
    }));

    if (gSlotId === curSlotId) {
      // 同组内重排
      const self = items.find((x) => x.id === dragItemId);
      if (!self) return { type: "none" };

      for (const it of items) {
        if (it.id === dragItemId) continue;
        if (!pointInRect(px, py, it.r, 2)) continue;
        if (isLocked(it.id)) return { type: "none" };
        if (isVert) {
          if (self.idx < it.idx && py < it.r.top + it.r.height * 0.35) return { type: "none" };
          if (self.idx > it.idx && py > it.r.bottom - it.r.height * 0.35) return { type: "none" };
        } else {
          if (self.idx < it.idx && px < it.r.left + it.r.width * 0.35) return { type: "none" };
          if (self.idx > it.idx && px > it.r.right - it.r.width * 0.35) return { type: "none" };
        }
        return { type: "reorder", slotId: curSlotId, toIdx: it.idx, swappedId: it.id };
      }

      if (pointInRect(px, py, self.r, 4)) return { type: "none" };

      const others = items.filter((x) => x.id !== dragItemId);
      if (others.length > 0) {
        const first = others[0];
        const last = others[others.length - 1];
        if (self.idx > 0 && (isVert ? py < first.r.top : px < first.r.left) && !isLocked("__ghead__")) {
          return { type: "reorder", slotId: curSlotId, toIdx: 0, swappedId: "__ghead__" };
        }
        if (self.idx < items.length - 1 && (isVert ? py > last.r.bottom : px > last.r.right) && !isLocked("__gtail__")) {
          return { type: "reorder", slotId: curSlotId, toIdx: items.length - 1, swappedId: "__gtail__" };
        }
      }
      return { type: "none" };
    }

    // 跨入另一个拆分组：按中心线算精确插入位置
    let insertAt = 0;
    for (const it of items) {
      const mid = isVert ? it.r.top + it.r.height / 2 : it.r.left + it.r.width / 2;
      if ((isVert ? py : px) > mid) insertAt++;
    }
    return { type: "move_into_group", toSlotId: gSlotId, toIdx: insertAt };
  }

  // 2. 检查普通折叠方块（松手吸入）
  const tiles = Array.from(gridEl.querySelectorAll<HTMLElement>(".tile-wrap[data-slot-id]"));
  for (const t of tiles) {
    const sid = t.getAttribute("data-slot-id")!;
    if (sid === curSlotId) continue;
    if (pointInRect(px, py, getRestRect(t), 2)) {
      return { type: "absorb_tile", toSlotId: sid };
    }
  }

  return { type: "none" };
}

/** 拖拽接近网格或拆分组边缘时平滑自动滚动 */
export function applyAutoScroll(gridEl: HTMLElement, px: number, py: number) {
  const gr = gridEl.getBoundingClientRect();
  const edgeY = 52;
  const maxSpeed = 12;
  if (py < gr.top + edgeY) {
    const ratio = Math.min(1, (gr.top + edgeY - py) / edgeY);
    gridEl.scrollTop -= Math.ceil(ratio * maxSpeed);
  } else if (py > gr.bottom - edgeY) {
    const ratio = Math.min(1, (py - (gr.bottom - edgeY)) / edgeY);
    gridEl.scrollTop += Math.ceil(ratio * maxSpeed);
  }

  // 同时支持可滚动的拆分组内部边缘滚动
  const bodies = gridEl.querySelectorAll<HTMLElement>(".spread-body");
  for (const body of bodies) {
    const br = body.getBoundingClientRect();
    if (!pointInRect(px, py, br, 8)) continue;
    const edge = 36;
    if (body.scrollWidth > body.clientWidth + 2) {
      if (px < br.left + edge) body.scrollLeft -= Math.ceil(((br.left + edge - px) / edge) * 9);
      else if (px > br.right - edge) body.scrollLeft += Math.ceil(((px - (br.right - edge)) / edge) * 9);
    }
    if (body.scrollHeight > body.clientHeight + 2) {
      if (py < br.top + edge) body.scrollTop -= Math.ceil(((br.top + edge - py) / edge) * 9);
      else if (py > br.bottom - edge) body.scrollTop += Math.ceil(((py - (br.bottom - edge)) / edge) * 9);
    }
  }
}

import { useEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent, TouchEvent as ReactTouchEvent } from "react";

/**
 * 侧栏 Bot 列表同服务拖拽排序（桌面按住拖动 / 触屏长按抬起后拖动）。
 *
 * - 只处理同一 `#group-<serverId>` 内的行：插入位置与落点线始终按本服务行计算，跨服务拖不生效。
 * - 桌面：左键按下后移动超过阈值即开始拖动；松开时若位置变化就调 `onReorder` 自动保存。
 * - 触屏：按住约 500ms 抬起（震动反馈）；抬起后移动进入拖动，按住不动直接松开仍打开原长按菜单。
 *   长按成立前的移动交给原生滚动，不阻止页面滚动。
 * - 拖动行用 transform 跟手，落点用固定定位的插入线标出；不改列表 DOM 顺序，松手后由 store 更新并保存。
 */

export interface RosterDropLine {
  serverId: string;
  top: number;
  left: number;
  width: number;
}

export interface RosterDragOptions {
  enabled: boolean;
  onSelect: (botId: string) => void;
  onMenu: (botId: string, x: number, y: number) => void;
  onReorder: (serverId: string, botId: string, beforeId: string | null) => void;
}

export interface RosterRowBindings {
  onClick: () => void;
  onContextMenu: (e: ReactMouseEvent<HTMLElement>) => void;
  onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void;
  onTouchStart: (e: ReactTouchEvent<HTMLElement>) => void;
}

interface PressState {
  pointerType: "mouse" | "touch";
  serverId: string;
  botId: string;
  rowEl: HTMLButtonElement;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  lifted: boolean;
  dragging: boolean;
  timer: number | null;
  targetBeforeId: string | null;
  line: RosterDropLine | null;
  inUpdate: boolean;
  scrollBound: boolean;
  /** 跟随指针浮起的根行副本（挂在 #roster 内，拖完移除） */
  ghost: HTMLElement | null;
  rowBox: { left: number; width: number; height: number } | null;
}

const MOUSE_THRESHOLD = 5;
const TOUCH_SCROLL_THRESHOLD = 10;
const TOUCH_DRAG_THRESHOLD = 4;
const LONG_PRESS_MS = 500;
const EDGE_ZONE = 34;
const EDGE_STEP = 12;
const CLICK_SUPPRESS_MS = 400;

function activeRows(serverId: string): HTMLButtonElement[] {
  const group = document.getElementById("group-" + serverId);
  if (!group) return [];
  return Array.from(group.querySelectorAll<HTMLButtonElement>(":scope > button.row:not(.archivedRow)"));
}

function createEngine(
  optsRef: { current: RosterDragOptions },
  setDropLine: (line: RosterDropLine | null) => void,
  suppressUntilRef: { current: number },
) {
  let press: PressState | null = null;

  /** 长按松开弹菜单后，手抬起的那一次 click 在捕获阶段吞掉：不触发选中，也不会立刻关掉刚弹出的菜单 */
  const swallowNextClick = () => {
    let timer = 0;
    const cleanup = () => {
      window.clearTimeout(timer);
      window.removeEventListener("click", onCapture, true);
    };
    const onCapture = (e: MouseEvent) => {
      e.stopPropagation();
      e.preventDefault();
      cleanup();
    };
    timer = window.setTimeout(cleanup, 600);
    window.addEventListener("click", onCapture, true);
  };

  const clearTimer = (p: PressState) => {
    if (p.timer !== null) {
      clearTimeout(p.timer);
      p.timer = null;
    }
  };

  const clearRow = (p: PressState) => {
    p.rowEl.classList.remove("rowLifted", "rowDragging");
    p.ghost?.remove();
    p.ghost = null;
  };

  const onRosterScroll = () => {
    const p = press;
    if (!p || !p.dragging) return;
    updateDrag(p, p.lastY, true);
  };

  const cleanup = (p: PressState) => {
    clearTimer(p);
    if (p.scrollBound) {
      document.getElementById("roster")?.removeEventListener("scroll", onRosterScroll);
      p.scrollBound = false;
    }
    clearRow(p);
    if (p.line) {
      p.line = null;
      setDropLine(null);
    }
  };

  const setLine = (p: PressState, line: RosterDropLine | null) => {
    const prev = p.line;
    const same =
      (!prev && !line) ||
      (!!prev &&
        !!line &&
        prev.serverId === line.serverId &&
        prev.top === line.top &&
        prev.left === line.left &&
        prev.width === line.width);
    if (same) return;
    p.line = line;
    setDropLine(line);
  };

  /** 按本服务当前行位置算插入点：落在某行上半区就插到它前面，否则末尾；line 为插入线（视口坐标） */
  const computeTarget = (
    serverId: string,
    botId: string,
    clientY: number,
  ): { beforeId: string | null; line: RosterDropLine | null } => {
    const group = document.getElementById("group-" + serverId);
    const rows = activeRows(serverId).filter((row) => row.dataset.botId !== botId);
    if (!group || rows.length === 0) return { beforeId: null, line: null };
    const rect = group.getBoundingClientRect();
    const left = rect.left + 6;
    const width = Math.max(0, rect.width - 12);
    for (const row of rows) {
      const r = row.getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        return { beforeId: row.dataset.botId ?? null, line: { serverId, top: r.top - 2, left, width } };
      }
    }
    const last = rows[rows.length - 1].getBoundingClientRect();
    return { beforeId: null, line: { serverId, top: last.bottom, left, width } };
  };

  /** 把 botId 插到 beforeId 前（null 为末尾）是否会改变当前行序 */
  const wouldChange = (serverId: string, botId: string, beforeId: string | null): boolean => {
    const ids = activeRows(serverId)
      .map((row) => row.dataset.botId ?? "")
      .filter((id) => id !== "");
    const rest = ids.filter((id) => id !== botId);
    const index = beforeId === null ? rest.length : rest.indexOf(beforeId);
    rest.splice(index < 0 ? rest.length : index, 0, botId);
    return rest.join("\n") !== ids.join("\n");
  };

  /** 拖动行位移限制在本服务的首行到末行之间（跨服务的区域不接收） */
  const clampGhostTop = (p: PressState, top: number, height: number): number => {
    const rows = activeRows(p.serverId);
    if (rows.length === 0) return top;
    const first = rows[0].getBoundingClientRect().top;
    const last = rows[rows.length - 1].getBoundingClientRect().bottom;
    return Math.min(Math.max(top, first), Math.max(first, last - height));
  };

  /** 浮起行贴在指针上方，留出落点线位置；限制在本服务行的纵向范围内，不进入其他服务 */
  const positionGhost = (p: PressState, clientY: number) => {
    if (!p.ghost || !p.rowBox) return;
    const top = clampGhostTop(p, clientY - p.rowBox.height - 14, p.rowBox.height);
    p.ghost.style.top = `${top}px`;
  };

  const updateDrag = (p: PressState, clientY: number, scrollOnly = false) => {
    if (p.inUpdate) return;
    p.inUpdate = true;
    try {
      const roster = document.getElementById("roster");
      if (roster && !scrollOnly) {
        const rect = roster.getBoundingClientRect();
        if (clientY < rect.top + EDGE_ZONE) roster.scrollTop -= EDGE_STEP;
        else if (clientY > rect.bottom - EDGE_ZONE) roster.scrollTop += EDGE_STEP;
      }
      positionGhost(p, clientY);
      const target = computeTarget(p.serverId, p.botId, clientY);
      p.targetBeforeId = target.beforeId;
      setLine(p, wouldChange(p.serverId, p.botId, target.beforeId) ? target.line : null);
    } finally {
      p.inUpdate = false;
    }
  };

  const beginDrag = (p: PressState) => {
    p.dragging = true;
    clearTimer(p);
    const rect = p.rowEl.getBoundingClientRect();
    p.rowBox = { left: rect.left, width: rect.width, height: rect.height };
    const ghost = p.rowEl.cloneNode(true) as HTMLElement;
    ghost.classList.add("rosterGhost");
    ghost.classList.remove("selected", "unread", "rowLifted", "rowDragging");
    ghost.removeAttribute("data-bot-id");
    ghost.setAttribute("aria-hidden", "true");
    ghost.tabIndex = -1;
    ghost.style.left = `${rect.left}px`;
    ghost.style.top = `${rect.top}px`;
    ghost.style.width = `${rect.width}px`;
    ghost.style.height = `${rect.height}px`;
    document.getElementById("roster")?.appendChild(ghost);
    p.ghost = ghost;
    p.rowEl.classList.add("rowDragging");
    // 绑到 #roster 的滚动：拖动中滚轮/自动滚动后重新计算落点
    const roster = document.getElementById("roster");
    if (roster && !p.scrollBound) {
      roster.addEventListener("scroll", onRosterScroll, { passive: true });
      p.scrollBound = true;
    }
  };

  const finishDrag = (p: PressState) => {
    const beforeId = p.targetBeforeId;
    const changed = wouldChange(p.serverId, p.botId, beforeId);
    cleanup(p);
    suppressUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
    if (changed) optsRef.current.onReorder(p.serverId, p.botId, beforeId);
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    const p = press;
    if (!p || p.pointerType !== "mouse") return;
    if (!p.dragging) {
      if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < MOUSE_THRESHOLD) return;
      beginDrag(p);
    }
    p.lastY = e.clientY;
    updateDrag(p, e.clientY);
  };

  const onPointerUp = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    const p = press;
    if (!p || p.pointerType !== "mouse") return;
    press = null;
    if (p.dragging) finishDrag(p);
    else cleanup(p);
  };

  const onPointerCancel = (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    const p = press;
    if (!p || p.pointerType !== "mouse") return;
    press = null;
    cleanup(p);
  };

  const onBlur = () => {
    const p = press;
    if (!p) return;
    press = null;
    cleanup(p);
  };

  const onTouchMove = (e: TouchEvent) => {
    const p = press;
    if (!p || p.pointerType !== "touch") return;
    const t = e.touches[0];
    if (!t) return;
    if (!p.lifted) {
      // 长按抬起前的移动视为滚动列表：放弃本次长按，不阻止滚动
      if (Math.hypot(t.clientX - p.startX, t.clientY - p.startY) > TOUCH_SCROLL_THRESHOLD) {
        cleanup(p);
        press = null;
      }
      return;
    }
    // 长按已抬起：阻止页面滚动，转为拖动
    if (e.cancelable) e.preventDefault();
    p.lastX = t.clientX;
    p.lastY = t.clientY;
    if (!p.dragging) {
      if (
        Math.abs(t.clientY - p.startY) < TOUCH_DRAG_THRESHOLD &&
        Math.abs(t.clientX - p.startX) < TOUCH_DRAG_THRESHOLD
      ) {
        return;
      }
      beginDrag(p);
    }
    updateDrag(p, t.clientY);
  };

  const onTouchEnd = () => {
    const p = press;
    if (!p || p.pointerType !== "touch") return;
    press = null;
    if (p.dragging) {
      finishDrag(p);
      return;
    }
    if (p.lifted) {
      // 长按抬起但没拖动：松开打开既有的 Bot 菜单
      cleanup(p);
      suppressUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
      swallowNextClick();
      optsRef.current.onMenu(p.botId, p.lastX, p.lastY);
      return;
    }
    cleanup(p);
  };

  const onTouchCancel = () => {
    const p = press;
    if (!p || p.pointerType !== "touch") return;
    press = null;
    cleanup(p);
  };

  const armLift = (p: PressState) => {
    p.timer = window.setTimeout(() => {
      p.timer = null;
      if (press !== p) return;
      p.lifted = true;
      p.rowEl.classList.add("rowLifted");
      navigator.vibrate?.(10);
    }, LONG_PRESS_MS);
  };

  const bind = (serverId: string, botId: string): RosterRowBindings => ({
    onClick: () => {
      if (Date.now() < suppressUntilRef.current) {
        suppressUntilRef.current = 0;
        return;
      }
      optsRef.current.onSelect(botId);
    },
    onContextMenu: (e) => {
      e.preventDefault();
      if (Date.now() < suppressUntilRef.current) return;
      optsRef.current.onMenu(botId, e.clientX, e.clientY);
    },
    onPointerDown: (e) => {
      if (e.pointerType !== "mouse" || e.button !== 0) return;
      if (!optsRef.current.enabled) return;
      const rowEl = e.currentTarget as HTMLButtonElement;
      if (press) cleanup(press);
      press = {
        pointerType: "mouse",
        serverId,
        botId,
        rowEl,
        startX: e.clientX,
        startY: e.clientY,
        lastX: e.clientX,
        lastY: e.clientY,
        lifted: false,
        dragging: false,
        timer: null,
        targetBeforeId: null,
        line: null,
        inUpdate: false,
        scrollBound: false,
        ghost: null,
        rowBox: null,
      };
    },
    onTouchStart: (e) => {
      if (!optsRef.current.enabled || e.touches.length !== 1 || press) return;
      const t = e.touches[0];
      const rowEl = e.currentTarget as HTMLButtonElement;
      const p: PressState = {
        pointerType: "touch",
        serverId,
        botId,
        rowEl,
        startX: t.clientX,
        startY: t.clientY,
        lastX: t.clientX,
        lastY: t.clientY,
        lifted: false,
        dragging: false,
        timer: null,
        targetBeforeId: null,
        line: null,
        inUpdate: false,
        scrollBound: false,
        ghost: null,
        rowBox: null,
      };
      press = p;
      armLift(p);
    },
  });

  const attach = () => {
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    window.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("blur", onBlur);
    window.addEventListener("touchmove", onTouchMove, { passive: false });
    window.addEventListener("touchend", onTouchEnd);
    window.addEventListener("touchcancel", onTouchCancel);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
      window.removeEventListener("touchcancel", onTouchCancel);
      if (press) {
        cleanup(press);
        press = null;
      }
    };
  };

  return { bind, attach };
}

export function useRosterDrag(options: RosterDragOptions) {
  const optsRef = useRef(options);
  optsRef.current = options;
  const suppressUntilRef = useRef(0);
  const [dropLine, setDropLine] = useState<RosterDropLine | null>(null);
  const engine = useMemo(() => createEngine(optsRef, setDropLine, suppressUntilRef), []);
  useEffect(() => engine.attach(), [engine]);
  return { dropLine, bind: engine.bind };
}

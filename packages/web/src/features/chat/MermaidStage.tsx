import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";
import type { DiagramViewBox } from "./mermaid";

/** 最大缩放：100% = SVG 原生 1 单位 = 1 CSS px（实际比例），上限 800% */
const MAX_SCALE = 8;
/** 初始最小可读字号：主题字号 15 SVG 单位 → 缩放到文字 ≥12px */
const FONT_UNITS = 15;
const READABLE_PX = 12;
const TAP_SLOP = 6;
/** 双击/双触判定：两次按下的间隔与落点容差 */
const DBL_TAP_MS = 320;
const DBL_TAP_DIST = 28;

interface View {
  /** 1 = SVG 原生尺寸（100%）；与窗口无关，标签直接显示 s×100% */
  s: number;
  x: number;
  y: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * 图表全屏查看层：按布局尺寸缩放（SVG 以目标尺寸重新栅格化，矢量清晰，不做栅格放大），
 * 自持滚轮/拖动/双指捏合（指针锚定、边界约束、窗口变化重算、复位=适应窗口）。
 * 不改图片查看器的 useViewerGestures / useViewTransform。
 */
export function MermaidStage({
  url,
  name,
  vb,
  host,
  onClose,
  onExport,
}: {
  url: string;
  name: string;
  vb: DiagramViewBox;
  host: HTMLElement | null;
  onClose: () => void;
  onExport: () => void;
}) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View>({ s: 1, x: 0, y: 0 });
  const viewRef = useRef(view);
  const [dragging, setDragging] = useState(false);
  const [atFit, setAtFit] = useState(false);
  // 初始缩放（可读字号）与适应窗口（整图可见）两种基准
  const fitRef = useRef(1);
  const fitModeRef = useRef(false);
  // 双击/双触放大前后的视图，用于「再次双击缩小」还原到双击前的位置
  const dblRef = useRef<{ zoomed: View; base: View; baseFit: boolean } | null>(null);
  // 触屏双触已由自定义检测处理，之后浏览器若补发 dblclick 用该时刻去重
  const lastTouchDblRef = useRef(0);
  const nw = vb.width || 1;
  const nh = vb.height || 1;

  const commit = useCallback((next: View) => {
    viewRef.current = next;
    setView(next);
  }, []);

  /** 舞台可用区与屏幕中心（用于指针锚定） */
  const geom = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return { availW: 1, availH: 1, cx: 0, cy: 0 };
    const cs = getComputedStyle(stage);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const padB = parseFloat(cs.paddingBottom) || 0;
    const availW = Math.max(1, stage.clientWidth - padL - padR);
    const availH = Math.max(1, stage.clientHeight - padT - padB);
    const rect = stage.getBoundingClientRect();
    return {
      availW,
      availH,
      cx: rect.left + padL + availW / 2,
      cy: rect.top + padT + availH / 2,
    };
  }, []);

  const fitOf = useCallback(
    (w: number, h: number) => Math.min(1, w / nw, h / nh),
    [nw, nh],
  );
  // 可读字号对应的最小比例（80%：15 单位字号 → 12px）。低于它文字必然过小读不清，
  // 因此缩放只停留两档语义：≥可读比例，或直接到「适应窗口」全貌，不落在中间的模糊小字档。
  const READABLE_SCALE = Math.min(1, READABLE_PX / FONT_UNITS);

  /**
   * 边界按轴独立：某轴图大于可视区时该轴四条边可贴边（不拖出空白）；
   * 该轴图小于等于可视区时不设边界，可任意方向自由拖动（与图片查看器一致）。
   */
  const clampView = useCallback(
    (s: number, x: number, y: number): View => {
      const { availW, availH } = geom();
      const w = nw * s;
      const h = nh * s;
      const nx = w > availW + 0.5 ? clamp(x, -(w - availW) / 2, (w - availW) / 2) : x;
      const ny = h > availH + 0.5 ? clamp(y, -(h - availH) / 2, (h - availH) / 2) : y;
      return { s, x: nx, y: ny };
    },
    [geom, nw, nh],
  );

  /** 以屏幕点 (px,py) 为锚缩放：锚点下的图内容保持不动 */
  const zoomAt = useCallback(
    (target: number, px?: number, py?: number) => {
      const { availW, availH, cx, cy } = geom();
      const fit = fitOf(availW, availH);
      const cur = viewRef.current;
      let ns = clamp(target, fit, MAX_SCALE);
      // 落在「全貌 < 比例 < 可读」之间的小字档一律归到全貌（居中适应），避免停在文字过小、看着发糊的中间比例
      if (ns < READABLE_SCALE - 1e-4 && ns > fit + 1e-4) {
        if (Math.abs(fit - cur.s) < 1e-6) return;
        fitRef.current = fit;
        fitModeRef.current = true;
        dblRef.current = null;
        setAtFit(true);
        commit({ s: fit, x: 0, y: 0 });
        return;
      }
      if (Math.abs(ns - cur.s) < 1e-6) return;
      const ax = px ?? cx;
      const ay = py ?? cy;
      const k = ns / cur.s;
      const nx = ax - cx - (ax - cx - cur.x) * k;
      const ny = ay - cy - (ay - cy - cur.y) * k;
      const atFitNow = ns <= fit * 1.001;
      fitModeRef.current = atFitNow;
      setAtFit(atFitNow);
      dblRef.current = null;
      commit(clampView(ns, nx, ny));
    },
    [clampView, fitOf, geom, commit],
  );

  /** 适应窗口：整图可见并居中 */
  const fitWindow = useCallback(() => {
    const { availW, availH } = geom();
    const fit = fitOf(availW, availH);
    fitRef.current = fit;
    fitModeRef.current = true;
    dblRef.current = null;
    setAtFit(true);
    commit({ s: fit, x: 0, y: 0 });
  }, [geom, fitOf, commit]);

  /** 初始/双击回读：至少可读字号；图大于可视区时贴左上起点边，否则居中 */
  const readable = useCallback(() => {
    const { availW, availH } = geom();
    const fit = fitOf(availW, availH);
    fitRef.current = fit;
    const target = Math.min(MAX_SCALE, Math.max(fit, READABLE_SCALE));
    const s = Math.min(MAX_SCALE, Math.max(target, fit));
    const w = nw * s;
    const h = nh * s;
    const x = w > availW ? (w - availW) / 2 : 0;
    const y = h > availH ? (h - availH) / 2 : 0;
    fitModeRef.current = false;
    dblRef.current = null;
    setAtFit(false);
    commit({ s, x, y });
  }, [geom, fitOf, nw, nh, commit]);

  const oneToOne = useCallback(() => {
    const { availW, availH, cx, cy } = geom();
    const fit = fitOf(availW, availH);
    if (fit > 1) return; // 小图不会缩到 100% 以下
    if (Math.abs(viewRef.current.s - 1) < 1e-6) return;
    zoomAt(1, cx, cy);
  }, [geom, fitOf, zoomAt]);

  // 打开即按可读字号初始化（首次布局完成后）
  useLayoutEffect(() => {
    readable();
    setAtFit(false);
  }, [readable]);

  // 窗口尺寸变化：保持视野中心相对位置，并重新约束边界；适应窗口模式继续适应
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const cur = viewRef.current;
      if (fitModeRef.current) {
        fitWindow();
        return;
      }
      const { availW, availH } = geom();
      const fit = fitOf(availW, availH);
      fitRef.current = fit;
      const ns = Math.max(cur.s, fit);
      const k = ns / cur.s;
      // 以可视区中心为锚，避免窗口变化时图跳动
      commit(clampView(ns, cur.x * k, cur.y * k));
    });
    ro.observe(stage);
    return () => ro.disconnect();
  }, [clampView, fitOf, fitWindow, geom, commit]);

  /**
   * 双击/双触切换：当前未放大（≤ 适应窗口）时以落点 (px,py) 为锚放大到「可读或 2.5 倍适应」；
   * 已是双击放大态时再次双击还原到双击前的视图（位置与比例都不变）。
   */
  const dblToggle = useCallback(
    (px: number, py: number) => {
      const { availW, availH, cx, cy } = geom();
      const fit = fitOf(availW, availH);
      const cur = viewRef.current;
      const prev = dblRef.current;
      if (prev && Math.abs(cur.s - prev.zoomed.s) < 1e-6) {
        dblRef.current = null;
        fitModeRef.current = prev.baseFit;
        setAtFit(prev.baseFit);
        commit(clampView(prev.base.s, prev.base.x, prev.base.y));
        return;
      }
      const readableS = Math.min(MAX_SCALE, Math.max(fit, READABLE_SCALE));
      const target = Math.min(MAX_SCALE, Math.max(cur.s * 2.5, readableS));
      if (target <= cur.s + 1e-6) return;
      const k = target / cur.s;
      // 落点在舞台坐标内才作为锚（点在标题/工具栏不参与）
      const ax = clamp(px, cx - availW / 2, cx + availW / 2);
      const ay = clamp(py, cy - availH / 2, cy + availH / 2);
      const next = clampView(target, ax - cx - (ax - cx - cur.x) * k, ay - cy - (ay - cy - cur.y) * k);
      dblRef.current = { zoomed: next, base: { ...cur }, baseFit: fitModeRef.current };
      fitModeRef.current = false;
      setAtFit(false);
      commit(next);
    },
    [clampView, commit, fitOf, geom],
  );

  // 滚轮：指针处锚定缩放；阻止冒泡，不带动背后聊天滚动
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      const factor = Math.exp(-e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.0015));
      zoomAt(viewRef.current.s * factor, e.clientX, e.clientY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [zoomAt]);

  // 键盘：Esc 关闭（不连带关闭文档查看器）、+/- 缩放、0 适应窗口、1 实际比例
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomAt(viewRef.current.s * 1.25);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomAt(viewRef.current.s / 1.25);
      } else if (e.key === "0") {
        e.preventDefault();
        fitWindow();
      } else if (e.key === "1") {
        e.preventDefault();
        oneToOne();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [fitWindow, oneToOne, onClose, zoomAt]);

  /**
   * 画布外空白关闭：立即执行；只拦截随后「落在同一落点」的 click/mouse 补发事件（触屏 click、双击第二击），
   * 避免点穿到背后的聊天/文件；其它位置的点击（例如立刻去点另一个图卡）不受影响。
   */
  const closeFromStage = useCallback((px: number, py: number) => {
    const types = ["click", "dblclick", "mousedown", "mouseup"];
    const block = (ev: Event) => {
      const m = ev as MouseEvent;
      // 触屏「触摸调整」会把合成 click 吸附到最近可点元素（实测落点可偏移约 8px），容差放宽到 36px
      if (Math.abs(m.clientX - px) > 36 || Math.abs(m.clientY - py) > 36) return;
      ev.stopPropagation();
      ev.preventDefault();
    };
    for (const t of types) window.addEventListener(t, block, true);
    window.setTimeout(() => {
      for (const t of types) window.removeEventListener(t, block, true);
    }, 400);
    onClose();
  }, [onClose]);

  // 拖动 / 双指捏合（指针与中点锚定、边界约束）
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const pointers = new Map<number, { x: number; y: number }>();
    type Gesture =
      | { type: "drag"; px: number; py: number; x: number; y: number; moved: boolean; target: EventTarget | null }
      | { type: "pinch"; d0: number; mid0: { x: number; y: number }; s0: number; x0: number; y0: number };
    let gesture: Gesture | null = null;
    // 仅记录落在画布（img）上的触屏轻触，用于双触检测；空白处不参与双击
    let tap: { t: number; x: number; y: number } | null = null;
    const dragFrom = (p: { x: number; y: number }, moved: boolean): Gesture => ({
      type: "drag",
      px: p.x,
      py: p.y,
      x: viewRef.current.x,
      y: viewRef.current.y,
      moved,
      target: null,
    });
    const onDown = (e: PointerEvent) => {
      if (e.button) return;
      stage.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size >= 2) tap = null;
      if (pointers.size === 1) {
        gesture = {
          type: "drag",
          px: e.clientX,
          py: e.clientY,
          x: viewRef.current.x,
          y: viewRef.current.y,
          moved: false,
          target: e.target,
        };
        setDragging(true);
      } else if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        gesture = {
          type: "pinch",
          d0: Math.hypot(a.x - b.x, a.y - b.y) || 1,
          mid0: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          s0: viewRef.current.s,
          x0: viewRef.current.x,
          y0: viewRef.current.y,
        };
      }
    };
    const onMove = (e: PointerEvent) => {
      const p = pointers.get(e.pointerId);
      if (!p) return;
      p.x = e.clientX;
      p.y = e.clientY;
      if (!gesture) return;
      if (gesture.type === "drag" && pointers.size === 1) {
        const dx = e.clientX - gesture.px;
        const dy = e.clientY - gesture.py;
        if (!gesture.moved && Math.hypot(dx, dy) > TAP_SLOP) {
          gesture.moved = true;
          tap = null;
        }
        if (gesture.moved) commit(clampView(viewRef.current.s, gesture.x + dx, gesture.y + dy));
      } else if (gesture.type === "pinch" && pointers.size >= 2) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y) || 1;
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const { availW, availH, cx, cy } = geom();
        const fit = fitOf(availW, availH);
        let ns = clamp((gesture.s0 * d) / gesture.d0, fit, MAX_SCALE);
        // 捏合同样不落在可读与全貌之间的小字档：低于可读且高于全貌时归到居中全貌
        if (ns < READABLE_SCALE - 1e-4 && ns > fit + 1e-4) {
          fitModeRef.current = true;
          dblRef.current = null;
          setAtFit(true);
          commit({ s: fit, x: 0, y: 0 });
          return;
        }
        // 初始双指中点下的图内容点跟随当前中点：缩放与双指平移同时成立
        const qx = (gesture.mid0.x - cx - gesture.x0) / gesture.s0;
        const qy = (gesture.mid0.y - cy - gesture.y0) / gesture.s0;
        fitModeRef.current = false;
        commit(clampView(ns, mid.x - cx - qx * ns, mid.y - cy - qy * ns));
      }
    };
    const onUp = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return;
      if (stage.hasPointerCapture(e.pointerId)) stage.releasePointerCapture(e.pointerId);
      const g = gesture;
      if (pointers.size === 0) {
        gesture = null;
        setDragging(false);
        if (g && g.type === "drag" && !g.moved) {
          if (g.target === stage) {
            // 画布外空白：有效单击/轻触立即关闭（不等双击）；双击缩放只在画布内生效
            tap = null;
            closeFromStage(e.clientX, e.clientY);
          } else if (e.pointerType !== "mouse") {
            // 画布内触屏（touch-action:none 下浏览器不发 dblclick）：自行判定双触缩放
            const now = performance.now();
            if (tap && now - tap.t <= DBL_TAP_MS && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) <= DBL_TAP_DIST) {
              tap = null;
              lastTouchDblRef.current = now;
              dblToggle(e.clientX, e.clientY);
            } else {
              tap = { t: now, x: e.clientX, y: e.clientY };
            }
          }
        }
      } else if (pointers.size === 1) {
        const [a] = [...pointers.values()];
        gesture = dragFrom(a, true);
      }
    };
    const onCancel = (e: PointerEvent) => {
      if (!pointers.delete(e.pointerId)) return;
      if (pointers.size === 0) {
        tap = null;
        gesture = null;
        setDragging(false);
      } else if (pointers.size === 1) {
        const [a] = [...pointers.values()];
        gesture = dragFrom(a, true);
      }
    };
    stage.addEventListener("pointerdown", onDown);
    stage.addEventListener("pointermove", onMove);
    stage.addEventListener("pointerup", onUp);
    stage.addEventListener("pointercancel", onCancel);
    return () => {
      stage.removeEventListener("pointerdown", onDown);
      stage.removeEventListener("pointermove", onMove);
      stage.removeEventListener("pointerup", onUp);
      stage.removeEventListener("pointercancel", onCancel);
    };
  }, [clampView, closeFromStage, commit, dblToggle, fitOf, geom]);

  const onDoubleClick = useCallback(
    (e: { clientX: number; clientY: number; target: EventTarget | null }) => {
      // 双击缩放只限画布内（按落点是否在图上判断；指针捕获会把事件 target 改为舞台）
      const im = stageRef.current?.querySelector("img");
      const r = im?.getBoundingClientRect();
      if (!r || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
      // 触屏双触已由自定义检测处理，忽略随后浏览器可能补发的 dblclick
      if (performance.now() - lastTouchDblRef.current < 420) return;
      dblToggle(e.clientX, e.clientY);
    },
    [dblToggle],
  );

  /**
   * 图像按设备像素对齐摆放：宽高与左上角都取整到物理像素，再用 left/top（不再用 transform 平移），
   * 避免非整数比例（如 50% → 526.5px）或 flex 居中半像素偏移导致浏览器对已栅格化位图再采样发虚。
   * SVG 仍按目标物理尺寸重新栅格化（矢量，不放大位图）。
   */
  const layout = (() => {
    const dpr = typeof window !== "undefined" && window.devicePixelRatio ? window.devicePixelRatio : 1;
    const stage = stageRef.current;
    if (!stage) return null;
    const cs = getComputedStyle(stage);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const padB = parseFloat(cs.paddingBottom) || 0;
    const availW = Math.max(1, stage.clientWidth - padL - padR);
    const availH = Math.max(1, stage.clientHeight - padT - padB);
    const rect = stage.getBoundingClientRect();
    const wP = Math.max(1, Math.round(nw * view.s * dpr));
    const hP = Math.max(1, Math.round(nh * view.s * dpr));
    const wCss = wP / dpr;
    const hCss = hP / dpr;
    const leftVp = rect.left + padL + availW / 2 + view.x - wCss / 2;
    const topVp = rect.top + padT + availH / 2 + view.y - hCss / 2;
    const leftP = Math.round(leftVp * dpr) - Math.round(rect.left * dpr);
    const topP = Math.round(topVp * dpr) - Math.round(rect.top * dpr);
    return { left: `${leftP / dpr}px`, top: `${topP / dpr}px`, width: `${wCss}px`, height: `${hCss}px` };
  })();

  if (!host) return null;
  const percent = Math.round(view.s * 100);
  return createPortal(
    <div className="dgViewer" role="dialog" aria-modal="true" aria-label={name}>
      <header className="dgViewerHead">
        <span className="dgViewerName grow">{name}</span>
        <span className="dgZoomLabel">{percent}%</span>
        <button type="button" className="ib" title="导出 PNG" aria-label="导出 PNG" onClick={onExport}>
          <Icon name="download" />
        </button>
        <button type="button" className="ib" title="关闭" aria-label="关闭" onClick={onClose}>
          <Icon name="x" />
        </button>
      </header>
      <div
        ref={stageRef}
        className={`dgStage${dragging ? " dragging" : ""}`}
        onDoubleClick={onDoubleClick}
      >
        <img
          src={url}
          alt={name}
          draggable={false}
          style={layout ?? { width: `${nw * view.s}px`, height: `${nh * view.s}px` }}
        />
      </div>
      <div className="dgToolbar">
        <button type="button" className="ib" title="缩小" aria-label="缩小" onClick={() => zoomAt(viewRef.current.s / 1.25)}>
          <Icon name="zoom-out" />
        </button>
        <button type="button" className="ib" title="放大" aria-label="放大" onClick={() => zoomAt(viewRef.current.s * 1.25)}>
          <Icon name="zoom-in" />
        </button>
        <button
          type="button"
          className="ib"
          title="适应窗口"
          aria-label="适应窗口"
          aria-pressed={atFit}
          onClick={fitWindow}
        >
          <Icon name="maximize" />
        </button>
        <button type="button" className="ib dgOne" title="实际比例 100%" aria-label="实际比例 100%" onClick={oneToOne}>
          1:1
        </button>
      </div>
    </div>,
    host,
  );
}

import { useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";
import { useViewerGestures } from "../viewer/useViewerGestures";

/**
 * 图表全屏查看层：复用查看器的图片手势（滚轮 / 双击 / 拖动 / 捏合 / 复位）。
 * 用 portal 渲染到聊天页 body 或文档查看器对话内，避免替换并销毁父文档。
 */
export function MermaidStage({
  url,
  name,
  host,
  onClose,
  onExport,
}: {
  url: string;
  name: string;
  host: HTMLElement | null;
  onClose: () => void;
  onExport: () => void;
}) {
  const { stageRef, view, viewRef, dragging, applyView, setScale, stageHandlers } =
    useViewerGestures({ kind: "image", resetDeps: [url], onStageTap: onClose });
  const imgRef = useRef<HTMLImageElement>(null);

  /** 初始视图：整图过小时按可读字号放大，长图靠起始边（左上）露出，复位也回到这里 */
  const fitReadable = useCallback(() => {
    const stage = stageRef.current;
    const img = imgRef.current;
    if (!stage || !img) return;
    const dw = img.clientWidth;
    const dh = img.clientHeight;
    if (!dw || !dh) return;
    const intrinsic = dw / (img.naturalWidth || dw);
    const scale = Math.min(6, Math.max(1, 12 / (15 * intrinsic)));
    const cw = dw * scale;
    const ch = dh * scale;
    const sr = stage.getBoundingClientRect();
    const ir = img.getBoundingClientRect();
    const cs = getComputedStyle(stage);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const left0 = ir.left - sr.left;
    const top0 = ir.top - sr.top;
    // 以图中心缩放：算出把左上角贴到内边距处的平移；图比可视区小就居中
    const x = cw > sr.width - padL * 2 ? padL - (left0 + dw / 2) + cw / 2 : 0;
    const y = ch > sr.height - padT * 2 ? padT - (top0 + dh / 2) + ch / 2 : 0;
    applyView({ scale, rotate: 0, x, y });
  }, [applyView, stageRef]);

  // blob 可能已缓存，onLoad 来不及挂上：挂载后补一次
  useEffect(() => {
    const t = setTimeout(() => {
      if (imgRef.current?.complete) fitReadable();
    }, 120);
    return () => clearTimeout(t);
  }, [fitReadable]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  if (!host) return null;
  return createPortal(
    <div className="dgViewer" role="dialog" aria-modal="true" aria-label={name}>
      <header className="dgViewerHead">
        <span className="dgViewerName grow">{name}</span>
        <span className="dgZoomLabel">{Math.round(view.scale * 100)}%</span>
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
        {...stageHandlers}
      >
        <img
          ref={imgRef}
          src={url}
          alt={name}
          draggable={false}
          onLoad={() => fitReadable()}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale}) rotate(${view.rotate}deg)` }}
        />
      </div>
      <div className="dgToolbar">
        <button type="button" className="ib" title="缩小" aria-label="缩小" onClick={() => setScale(viewRef.current.scale / 1.4)}>
          <Icon name="zoom-out" />
        </button>
        <button type="button" className="ib" title="放大" aria-label="放大" onClick={() => setScale(viewRef.current.scale * 1.4)}>
          <Icon name="zoom-in" />
        </button>
        <button type="button" className="ib" title="复位适屏" aria-label="复位适屏" onClick={fitReadable}>
          <Icon name="maximize" />
        </button>
      </div>
    </div>,
    host,
  );
}

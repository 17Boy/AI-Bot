import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Icon } from "../../components/Icon";
import { MermaidStage } from "./MermaidStage";
import { useAppStore } from "../../store/appStore";
import {
  DiagramError,
  diagramKindLabel,
  renderMermaid,
  svgToPngBlob,
  type DiagramRender,
} from "./mermaid";

/** 流式回复期间先显示源码，等这条消息结束后再渲染图表 */
export const MermaidStreaming = createContext(false);
/** 文档查看器内的 Markdown 围栏与 .mmd 一样恒为直显（不缩成紧凑卡），由 Markdown 透传 */
export const MermaidDocContext = createContext(false);

type Phase = "idle" | "rendering" | "ready" | "error";

function useColorScheme(): "light" | "dark" {
  const read = () =>
    document.documentElement.classList.contains("light") ? "light" : "dark";
  const [scheme, setScheme] = useState<"light" | "dark">(read);
  useEffect(() => {
    const obs = new MutationObserver(() => setScheme(read()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);
  return scheme;
}

function triggerDownload(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function fallbackNote(error: string): string {
  if (error === "oversize") return "图表源码过长，已按原文显示";
  if (error === "unsupported") return "无法识别的图表源码，已按原文显示";
  return "图表渲染失败，已按原文显示";
}

/**
 * Markdown「mermaid 围栏」与 .mmd 附件共用的图卡。
 * 简单图直显、复杂图收成紧凑缩略图；点击进全屏查看层（滚轮/双击/拖动/捏合/复位）。
 * 整块标 data-no-index：图内文字与操作文字不进入正文批注索引。
 */
export function MermaidBlock({
  source,
  variant = "chat",
  name,
}: {
  source: string;
  variant?: "chat" | "doc";
  name?: string;
}) {
  const streaming = useContext(MermaidStreaming);
  const isDoc = variant === "doc" || useContext(MermaidDocContext);
  const dark = useColorScheme() === "dark";
  const showToast = useAppStore((s) => s.showToast);
  const rootRef = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [render, setRender] = useState<DiagramRender | null>(null);
  const [errorKind, setErrorKind] = useState("");
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [stageHost, setStageHost] = useState<HTMLElement | null>(null);
  const displayName = name || "mermaid";

  // 进入可视区（留 200px 余量）再懒加载引擎；普通聊天不带图就不触发异步块
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          obs.disconnect();
        }
      },
      { rootMargin: "200px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, []);

  useEffect(() => {
    if (streaming || !visible) {
      setPhase("idle");
      return;
    }
    if (!source.trim()) {
      setErrorKind("unsupported");
      setPhase("error");
      return;
    }
    let cancelled = false;
    setPhase("rendering");
    renderMermaid(source, dark, { eager: isDoc })
      .then((result) => {
        if (cancelled) return;
        setRender(result);
        setErrorKind("");
        setPhase("ready");
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setErrorKind(error instanceof DiagramError ? error.kind : "render");
        setPhase("error");
      });
    return () => {
      cancelled = true;
    };
  }, [source, dark, visible, streaming, isDoc]);

  useEffect(() => {
    if (!render) {
      setBlobUrl(null);
      return;
    }
    const url = URL.createObjectURL(new Blob([render.svg], { type: "image/svg+xml" }));
    setBlobUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [render]);

  const kindLabel = useMemo(() => diagramKindLabel(source), [source]);

  const openStage = () => {
    if (!blobUrl) return;
    setStageHost(rootRef.current?.closest("dialog") ?? document.body);
  };

  const exportPng = async () => {
    if (!render) return;
    try {
      const blob = await svgToPngBlob(render.svg, render.viewBox, dark);
      triggerDownload(blob, `${displayName.replace(/\.mmd$/i, "")}.png`);
    } catch {
      showToast("导出失败");
    }
  };

  const copySource = () => {
    void navigator.clipboard?.writeText(source).then(
      () => showToast("已复制"),
      () => showToast("复制失败"),
    );
  };

  const downloadSource = () => {
    triggerDownload(new Blob([source], { type: "text/plain;charset=utf-8" }), `${displayName.replace(/\.mmd$/i, "")}.mmd`);
  };

  const fallback = (
    <div className="dgbFallback">
      <div className="dgbFallbackHead">
        <span className="grow">
          {phase === "rendering" ? "图表渲染中" : phase === "error" ? fallbackNote(errorKind) : "图表源码"}
        </span>
        {phase === "error" && (
          <button type="button" className="ib" title="复制源码" aria-label="复制源码" onClick={copySource}>
            <Icon name="copy" />
          </button>
        )}
      </div>
      <pre className="dgbRaw">{source}</pre>
    </div>
  );

  return (
    <div className="dgb" data-no-index ref={rootRef}>
      {phase !== "ready" || streaming ? (
        fallback
      ) : (
        <div className={`dgbCard${!isDoc && render?.compact ? " compact" : " direct"}`}>
          <button type="button" className="dgbOpen" title="查看大图" aria-label="查看大图" onClick={openStage}>
            {blobUrl && render && (
              <img
                src={blobUrl}
                alt={kindLabel}
                className="dgbImg"
                draggable={false}
                style={{
                  // 只用 viewBox 决定固有宽，不回读容器宽度：容器窄了由 CSS max-width:100% 收窄，
                  // 避免「图变宽 → 气泡变宽 → 图更宽」的渐进放大与反复重排
                  width: `${
                    isDoc || !render.compact
                      ? Math.round(render.viewBox.width)
                      : Math.round(
                          Math.min(render.viewBox.width, 1200, Math.max(268, render.viewBox.width * 0.75)),
                        )
                  }px`,
                }}
              />
            )}
          </button>
          <div className="dgbBar">
            <span className="dgbKind">{kindLabel}</span>
            <span className="grow" />
            <button type="button" className="ib" title="复制源码" aria-label="复制源码" onClick={copySource}>
              <Icon name="copy" />
            </button>
            <button type="button" className="ib" title="下载 .mmd 源码" aria-label="下载 .mmd 源码" onClick={downloadSource}>
              <Icon name="file-text" />
            </button>
            <button type="button" className="ib" title="导出 PNG" aria-label="导出 PNG" onClick={() => void exportPng()}>
              <Icon name="download" />
            </button>
            <button type="button" className="ib" title="全屏" aria-label="全屏" onClick={openStage}>
              <Icon name="maximize" />
            </button>
          </div>
        </div>
      )}
      {blobUrl && render && stageHost && (
        <MermaidStage
          url={blobUrl}
          name={kindLabel}
          vb={render.viewBox}
          host={stageHost}
          onClose={() => setStageHost(null)}
          onExport={() => void exportPng()}
        />
      )}
    </div>
  );
}

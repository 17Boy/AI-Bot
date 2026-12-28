import { createContext, memo, useContext } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { MermaidBlock, MermaidDocContext, MermaidStreaming } from "./MermaidBlock";

/** 插件与组件定义保持同一引用：每次渲染都换新引用会让表格、链接子树被卸载重建 */
const PLUGINS = [remarkGfm];

/** 从 <pre> 的 <code> 子元素里取出围栏语言与原文；只有 mermaid 围栏进图卡，其余照常 */
function mermaidFence(children: React.ReactNode): string | null {
  const child = Array.isArray(children) ? children[0] : children;
  if (!child || typeof child !== "object" || !("props" in child)) return null;
  const props = (child as { props?: { className?: unknown; children?: unknown } }).props;
  if (!props) return null;
  const cls = props.className;
  if (!(typeof cls === "string" && /\blanguage-mermaid\b/.test(cls))) return null;
  const raw = props.children;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return raw.filter((part): part is string => typeof part === "string").join("");
  return "";
}

/** 文档消息内联图片映射：只有显式提供映射时才接管 img，未登记或不存在的图片只显示替代文本 */
const DocImagesContext = createContext<Record<string, string> | null>(null);

function normalizeImageKey(value: string): string {
  let text = value.trim();
  try {
    text = decodeURIComponent(text);
  } catch {
    // 保留原样，按字面匹配
  }
  return text.replace(/\\/g, "/").replace(/^\.\//, "");
}

function resolveDocImage(src: string, images: Record<string, string>): string | undefined {
  if (src in images) return images[src];
  const normalized = normalizeImageKey(src);
  for (const [key, url] of Object.entries(images)) {
    if (normalizeImageKey(key) === normalized) return url;
  }
  return undefined;
}

function DocImage({
  src,
  alt,
  title,
}: {
  src?: string | Blob;
  alt?: string;
  title?: string;
}) {
  const images = useContext(DocImagesContext);
  if (images === null) return <img src={typeof src === "string" ? src : undefined} alt={alt} title={title} />;
  const url = typeof src === "string" ? resolveDocImage(src, images) : undefined;
  if (!url) return <span className="docImgFallback">{alt || "图片"}</span>;
  return <img src={url} alt={alt} title={title} />;
}

const COMPONENTS = {
  a: ({ href, children }: { href?: string; children?: React.ReactNode }) => (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  ),
  img: ({ node: _node, src, alt, title }: { node?: unknown; src?: string | Blob; alt?: string; title?: string }) => (
    <DocImage src={src} alt={alt} title={title} />
  ),
  table: ({ node: _node, ...props }: { node?: unknown } & React.TableHTMLAttributes<HTMLTableElement>) => (
    <div className="mdTable">
      <table {...props} />
    </div>
  ),
  pre: ({ node: _node, children }: { node?: unknown; children?: React.ReactNode }) => {
    const source = mermaidFence(children);
    if (source !== null) return <MermaidBlock source={source} variant="chat" />;
    return <pre>{children}</pre>;
  },
};

/** 文本与类名不变就不重渲染：查看器里正文 DOM 会被批注高亮直接改写，不能让 React 重建子树 */
export const Markdown = memo(function Markdown({
  text,
  className,
  streaming = false,
  docDiagrams = false,
  docImages,
}: {
  text: string;
  className?: string;
  /** 流式回复：mermaid 围栏先显示源码，消息结束后再渲染 */
  streaming?: boolean;
  /** 文档查看器内：mermaid 围栏按文档口径直显（不缩成紧凑卡） */
  docDiagrams?: boolean;
  /** 文档消息的图片映射：仅在提供时接管 img，未提供时保持普通 Markdown 行为 */
  docImages?: Record<string, string>;
}) {
  return (
    <div className={className ? `md ${className}` : "md"}>
      <DocImagesContext.Provider value={docImages ?? null}>
        <MermaidStreaming.Provider value={streaming}>
          <MermaidDocContext.Provider value={docDiagrams}>
            <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>
              {text}
            </ReactMarkdown>
          </MermaidDocContext.Provider>
        </MermaidStreaming.Provider>
      </DocImagesContext.Provider>
    </div>
  );
});

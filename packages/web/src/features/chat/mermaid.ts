/**
 * Mermaid 渲染内核：懒加载、串行队列、同源去重、缓存、SVG 净化与尺寸读取。
 * 只接受标准 Mermaid 原文，不改写标签、不注入 classDef；配色只走 themeVariables。
 * 原文不可信：strict + htmlLabels=false + startOnLoad=false，渲染结果再净化后只以 Blob + <img> 展示。
 */

export interface DiagramViewBox {
  width: number;
  height: number;
}

/** 图表画布底色：不透明，与页面/气泡区分；随图一起缩放平移（画进 SVG 背景矩形） */
export const DIAGRAM_CANVAS = { light: "#f6f9fd", dark: "#111823" } as const;
const SVG_NS = "http://www.w3.org/2000/svg";

export interface DiagramRender {
  svg: string;
  viewBox: DiagramViewBox;
  /** 渲染后按固有尺寸判断：复杂图收成紧凑缩略图，简单图直显 */
  compact: boolean;
}

export type DiagramPhase = "idle" | "rendering" | "ready" | "error" | "oversize";

/** 单份源码上限（字符）：超出直接回退源码，不进入引擎 */
export const MERMAID_MAX_SOURCE_CHARS = 120_000;
/** 渲染结果缓存条数（简单 LRU：超过按插入顺序丢最早一条） */
const CACHE_MAX = 40;
/** 单次导出 PNG 的像素上限（长边），避免大图撑爆 canvas 内存 */
export const MERMAID_EXPORT_MAX_PX = 4096;

interface MermaidLike {
  initialize: (config: Record<string, unknown>) => void;
  render: (id: string, code: string) => Promise<{ svg: string }>;
}

let mermaidPromise: Promise<MermaidLike> | null = null;
let idSeed = 0;
/**
 * 渲染串行队列：mermaid 同 id 并发 render 会互相清掉已插入的 SVG，必须逐个来。
 * 分优先级：用户主动打开（文档查看器 / 全屏）为 eager，聊天预览懒渲染为 lazy；
 * lazy 在任一 eager 执行或等待时不启动，避免聊天滚进来的一堆图卡挡住刚打开的文档。
 */
let eagerChain: Promise<unknown> = Promise.resolve();
let lazyChain: Promise<unknown> = Promise.resolve();
let eagerPending = 0;
const cache = new Map<string, DiagramRender>();

/** 现代业务 B 的两套主题变量（浅/深）。只取交接配色里能直接作用到全局主题的部分。 */
function themeVariables(dark: boolean): Record<string, unknown> {
  if (dark) {
    return {
      fontFamily: '"Segoe UI","Microsoft YaHei",system-ui,sans-serif',
      fontSize: "15px",
      background: DIAGRAM_CANVAS.dark,
      darkMode: "true",
      primaryColor: "#243049",
      primaryBorderColor: "#5b8def",
      primaryTextColor: "#eaf1ff",
      secondaryColor: "#243a34",
      secondaryBorderColor: "#2f9c82",
      secondaryTextColor: "#dff7ef",
      tertiaryColor: "#2b2f3a",
      tertiaryBorderColor: "#4b5563",
      tertiaryTextColor: "#e5e7eb",
      lineColor: "#8899b0",
      textColor: "#e5e7eb",
      mainBkg: "#1b202a",
      nodeBorder: "#5b8def",
      clusterBkg: "#242a35",
      clusterBorder: "#3b4351",
      titleColor: "#eaf1ff",
      edgeLabelBackground: "#1b202a",
      noteBkgColor: "#3d2e12",
      noteBorderColor: "#c77a12",
      noteTextColor: "#ffe9c2",
      actorBkg: "#243a34",
      actorBorder: "#2f9c82",
      actorTextColor: "#dff7ef",
      signalColor: "#cbd5e1",
      signalTextColor: "#e5e7eb",
      labelBoxBkgColor: "#243a34",
      labelBoxBorderColor: "#2f9c82",
      labelBoxTextColor: "#dff7ef",
      loopTextColor: "#e5e7eb",
      activationBkgColor: "#2b2f3a",
      activationBorderColor: "#5b8def",
      sectionBkgColor: "#242a35",
      altSectionBkgColor: "#1b202a",
      gridColor: "#3b4351",
      taskBkgColor: "#243049",
      taskBorderColor: "#5b8def",
      taskTextColor: "#eaf1ff",
      taskTextDarkColor: "#eaf1ff",
      activeTaskBkgColor: "#2f6fd0",
      activeTaskBorderColor: "#5b8def",
      doneTaskBkgColor: "#1f3d33",
      doneTaskBorderColor: "#2f9c82",
      critBkgColor: "#5a2436",
      critBorderColor: "#c2466a",
      todayLineColor: "#c77a12",
      cScale0: "#243049",
      cScale1: "#243a34",
      cScale2: "#40331e",
      cScale3: "#33284a",
      cScale4: "#1f3a3f",
      cScale5: "#2b2f3a",
      cScale6: "#33284a",
      cScale7: "#1f3a3f",
      pie1: "#5b8def",
      pie2: "#2f9c82",
      pie3: "#c77a12",
      pie4: "#8b6de0",
      pie5: "#2aa8bd",
      // xychart 自己画绘图区背景和坐标轴，取主题变量而非外层画布，否则深色下是一块白底
      xyChart: {
        backgroundColor: DIAGRAM_CANVAS.dark,
        titleColor: "#eaf1ff",
        xAxisLabelColor: "#c3d0e4",
        xAxisTitleColor: "#c3d0e4",
        xAxisTickColor: "#c3d0e4",
        xAxisLineColor: "#5b6b85",
        yAxisLabelColor: "#c3d0e4",
        yAxisTitleColor: "#c3d0e4",
        yAxisTickColor: "#c3d0e4",
        yAxisLineColor: "#5b6b85",
        plotColorPalette: "#5b8def,#2f9c82",
      },
    };
  }
  return {
    fontFamily: '"Segoe UI","Microsoft YaHei",system-ui,sans-serif',
    fontSize: "15px",
    background: DIAGRAM_CANVAS.light,
    darkMode: "false",
    primaryColor: "#eaf1ff",
    primaryBorderColor: "#2f6fd0",
    primaryTextColor: "#12305f",
    secondaryColor: "#e6f7f2",
    secondaryBorderColor: "#1c8f73",
    secondaryTextColor: "#0d3b30",
    tertiaryColor: "#f2f4f7",
    tertiaryBorderColor: "#6b7280",
    tertiaryTextColor: "#1f2937",
    lineColor: "#8899b0",
    textColor: "#1f2937",
    mainBkg: "#fdfdff",
    nodeBorder: "#2f6fd0",
    clusterBkg: "#f8fafc",
    clusterBorder: "#cbd5e1",
    titleColor: "#12305f",
    edgeLabelBackground: "#ffffff",
    noteBkgColor: "#fff3df",
    noteBorderColor: "#c77a12",
    noteTextColor: "#4a2c05",
    actorBkg: "#e6f7f2",
    actorBorder: "#1c8f73",
    actorTextColor: "#0d3b30",
    signalColor: "#1f2937",
    signalTextColor: "#1f2937",
    labelBoxBkgColor: "#e6f7f2",
    labelBoxBorderColor: "#1c8f73",
    labelBoxTextColor: "#0d3b30",
    loopTextColor: "#1f2937",
    activationBkgColor: "#f1eaff",
    activationBorderColor: "#6d45c9",
    sectionBkgColor: "#f8fafc",
    altSectionBkgColor: "#ffffff",
    gridColor: "#cbd5e1",
    taskBkgColor: "#eaf1ff",
    taskBorderColor: "#2f6fd0",
    taskTextColor: "#12305f",
    taskTextDarkColor: "#12305f",
    activeTaskBkgColor: "#2f6fd0",
    activeTaskBorderColor: "#2f6fd0",
    doneTaskBkgColor: "#e6f7f2",
    doneTaskBorderColor: "#1c8f73",
    critBkgColor: "#ffe1e8",
    critBorderColor: "#c2466a",
    todayLineColor: "#c77a12",
    cScale0: "#eaf1ff",
    cScale1: "#e6f7f2",
    cScale2: "#fff3df",
    cScale3: "#f1eaff",
    cScale4: "#e8fbfd",
    cScale5: "#f2f4f7",
    cScale6: "#f1eaff",
    cScale7: "#e8fbfd",
    pie1: "#2f6fd0",
    pie2: "#1c8f73",
    pie3: "#c77a12",
    pie4: "#6d45c9",
    pie5: "#0e7c8c",
    xyChart: {
      backgroundColor: "#ffffff",
      titleColor: "#12305f",
      xAxisLabelColor: "#1f2937",
      xAxisTitleColor: "#1f2937",
      xAxisTickColor: "#1f2937",
      xAxisLineColor: "#64748b",
      yAxisLabelColor: "#1f2937",
      yAxisTitleColor: "#1f2937",
      yAxisTickColor: "#1f2937",
      yAxisLineColor: "#64748b",
      plotColorPalette: "#2f6fd0,#1c8f73",
    },
  };
}

function mermaidConfig(dark: boolean): Record<string, unknown> {
  return {
    startOnLoad: false,
    // strict：不执行源内 click/回调，不解析标签内 HTML；htmlLabels:false 让文字走 <text>，缩放不重排
    securityLevel: "strict",
    htmlLabels: false,
    theme: "base",
    look: "classic",
    darkMode: dark,
    fontFamily: '"Segoe UI","Microsoft YaHei",system-ui,sans-serif',
    fontSize: 15,
    maxTextSize: MERMAID_MAX_SOURCE_CHARS,
    maxEdges: 500,
    suppressErrorRendering: true,
    themeVariables: themeVariables(dark),
    flowchart: {
      htmlLabels: false,
      useMaxWidth: false,
      wrappingWidth: 320,
      curve: "basis",
    },
    sequence: { useMaxWidth: false, wrap: false, mirrorActors: true, actorMargin: 64, messageMargin: 34, boxMargin: 12, noteMargin: 12 },
    // gantt 的宽度取自渲染临时容器的 offsetWidth，嵌在窄容器里会塌成几十像素；固定基准宽再靠 CSS 缩放
    gantt: { useMaxWidth: false, useWidth: 1100 },
    journey: { useMaxWidth: false, textPlacement: "tspan" },
    er: { useMaxWidth: false },
    state: { useMaxWidth: false },
    mindmap: { useMaxWidth: false, padding: 14 },
    architecture: { useMaxWidth: false },
    xyChart: { useMaxWidth: false },
    quadrantChart: { useMaxWidth: false },
  };
}

async function getMermaid(dark: boolean): Promise<MermaidLike> {
  if (!mermaidPromise) {
    mermaidPromise = (async () => {
      // 动态 import：只在真的要渲染图表时才拉取异步块，普通聊天不加载
      const mod = (await import("mermaid")) as unknown as { default?: MermaidLike } & MermaidLike;
      return (mod.default ?? mod) as MermaidLike;
    })();
  }
  const mermaid = await mermaidPromise;
  mermaid.initialize(mermaidConfig(dark));
  return mermaid;
}

/** 删掉脚本 / 事件 / 外链 / foreignObject，只保留内部片段引用与 data:image */
function sanitizeSvg(raw: string): string {
  const doc = new DOMParser().parseFromString(raw, "image/svg+xml");
  const root = doc.documentElement;
  if (!root || root.nodeName.toLowerCase() !== "svg" || doc.getElementsByTagName("parsererror").length) {
    throw new Error("bad-svg");
  }
  const drop = ["script", "foreignobject", "iframe", "object", "embed", "audio", "video", "canvas", "form", "input", "textarea", "select", "animate", "set"];
  for (const el of Array.from(root.querySelectorAll("*"))) {
    const tag = el.nodeName.toLowerCase();
    if (drop.includes(tag)) {
      el.remove();
      continue;
    }
    if (tag === "a") {
      // 外链不可点：保留文字，去掉链接语义
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "xlink:href" || name === "src") {
        const v = attr.value.trim();
        if (!v.startsWith("#") && !v.startsWith("data:image/")) el.removeAttribute(attr.name);
        continue;
      }
    }
    const style = el.getAttribute("style");
    if (style && /url\(\s*[^#)]*http/i.test(style)) el.setAttribute("style", style.replace(/url\(\s*[^)]*http[^)]*\)/gi, "none"));
  }
  for (const styleEl of Array.from(root.querySelectorAll("style"))) {
    const text = styleEl.textContent || "";
    styleEl.textContent = text
      .replace(/@import[^;]+;/gi, "")
      .replace(/url\(\s*[^#)]*http[^)]*\)/gi, "none");
  }
  return new XMLSerializer().serializeToString(root);
}

interface ViewBoxAll {
  x: number;
  y: number;
  width: number;
  height: number;
}

function parseViewBox(svg: string): ViewBoxAll {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  const vb = root.getAttribute("viewBox");
  if (vb) {
    const nums = vb.trim().split(/[\s,]+/).map(Number);
    if (nums.length === 4 && nums.every((n) => Number.isFinite(n)) && nums[2] > 0 && nums[3] > 0) {
      return { x: nums[0], y: nums[1], width: nums[2], height: nums[3] };
    }
  }
  const w = parseFloat(root.getAttribute("width") || "");
  const h = parseFloat(root.getAttribute("height") || "");
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) return { x: 0, y: 0, width: w, height: h };
  return { x: 0, y: 0, width: 0, height: 0 };
}

/**
 * 画布底色矩形 + 个别图型的对比度覆盖：
 * - 架构图分组虚线框写死 `#000`，深色底下几乎不可见；
 * - 甘特图坐标轴刻度写死 `#000`，深色底下不可见；
 * - 旅程图任务块/分区/连线用固定深色，深色底下与画布对比不足。
 */
function decorateSvg(svg: string, vb: ViewBoxAll, dark: boolean): string {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  const bg = doc.createElementNS(SVG_NS, "rect");
  bg.setAttribute("x", String(vb.x));
  bg.setAttribute("y", String(vb.y));
  bg.setAttribute("width", String(vb.width));
  bg.setAttribute("height", String(vb.height));
  bg.setAttribute("fill", dark ? DIAGRAM_CANVAS.dark : DIAGRAM_CANVAS.light);
  bg.setAttribute("data-dg-bg", "1");
  root.insertBefore(bg, root.firstChild);

  const css: string[] = [];
  // 架构图：分组虚线框
  css.push(`.node-bkg { stroke: ${dark ? "#8aa2c4" : "#64748b"} !important; }`);
  if (dark) {
    css.push(`.grid text { fill: #cbd5e1 !important; }`);
    css.push(`.task { fill: #2f4f6f !important; }`);
    css.push(`text.task { fill: #eaf2ff !important; }`);
    css.push(`.journey-section { fill: rgba(255,255,255,0.08) !important; }`);
    css.push(`text.journey-section { fill: #dbe4f0 !important; }`);
    css.push(`.task-line { stroke: #7c8ea6 !important; }`);
    css.push(`line[stroke="black"] { stroke: #7c8ea6 !important; }`);
    css.push(`.face { stroke: #94a3b8 !important; }`);
    css.push(`text.legend { fill: #cbd5e1 !important; }`);
  }
  const style = doc.createElementNS(SVG_NS, "style");
  style.textContent = css.join("\n");
  root.appendChild(style);
  return new XMLSerializer().serializeToString(root);
}

/** 简单图直显、复杂图收紧：按渲染后的固有尺寸判断，避免靠源码行数猜 */
function isCompact(vb: DiagramViewBox): boolean {
  if (vb.width <= 0 || vb.height <= 0) return false;
  const aspect = vb.height / vb.width;
  // 宽超过 900 时在气泡宽度下必然缩小到读不清，收成紧凑缩略图（可读比例、起点裁显）
  return vb.height > 620 || vb.width > 900 || vb.width * vb.height > 1_050_000 || aspect > 2.2;
}

function sourceLooksSupported(source: string): boolean {
  const first = source.replace(/^\s*%{2,}.*$/m, "").trimStart().split(/\r?\n/)[0]?.trim().toLowerCase() || "";
  const head = first.split(/\s+/)[0];
  return [
    "flowchart", "graph", "mindmap", "sequencediagram", "statediagram", "statediagram-v2",
    "erdiagram", "gantt", "journey", "architecture", "architecture-beta", "xychart", "xychart-beta",
  ].includes(head);
}

export class DiagramError extends Error {
  constructor(public readonly kind: "oversize" | "unsupported" | "render" | "unsafe") {
    super(kind);
  }
}

/**
 * 渲染一份 Mermaid 原文。串行执行，相同「主题 + 原文」命中缓存；调用方应按 memo 结果判断是否过期。
 * 抛 DiagramError 时上层回退源码。
 */
export async function renderMermaid(
  source: string,
  dark: boolean,
  opts: { eager?: boolean } = {},
): Promise<DiagramRender> {
  const text = source.replace(/\r\n/g, "\n");
  if (!text.trim()) throw new DiagramError("unsupported");
  if (text.length > MERMAID_MAX_SOURCE_CHARS) throw new DiagramError("oversize");
  if (!sourceLooksSupported(text)) throw new DiagramError("unsupported");
  const key = `${dark ? "d" : "l"}|${text}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const run = async (): Promise<DiagramRender> => {
    // 排队期间同源可能已被前一个任务渲染完，直接复用
    const ready = cache.get(key);
    if (ready) return ready;
    const mermaid = await getMermaid(dark);
    const id = `sb-mdg-${++idSeed}`;
    let raw: string;
    try {
      const result = await mermaid.render(id, text);
      raw = result.svg;
    } catch {
      // 引擎失败会留下临时节点，清一次避免污染页面
      document.getElementById(`d${id}`)?.remove();
      document.getElementById(id)?.remove();
      throw new DiagramError("render");
    }
    const clean = sanitizeSvg(raw);
    const full = parseViewBox(clean);
    if (full.width <= 0 || full.height <= 0) throw new DiagramError("unsafe");
    const svg = decorateSvg(clean, full, dark);
    const viewBox: DiagramViewBox = { width: full.width, height: full.height };
    const out: DiagramRender = { svg, viewBox, compact: isCompact(viewBox) };
    cache.set(key, out);
    if (cache.size > CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return out;
  };

  if (opts.eager) {
    eagerPending += 1;
    const task = eagerChain.then(run, run);
    eagerChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task.finally(() => {
      eagerPending -= 1;
    });
  }
  const lazyRun = async (): Promise<DiagramRender> => {
    // 等用户触发的渲染先做完（最多保持一段让出，避免无限等待）
    let idle = 0;
    while (eagerPending > 0 && idle < 200) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      idle += 1;
    }
    return run();
  };
  const task = lazyChain.then(lazyRun, lazyRun);
  // 队列链吞掉失败，避免一次失败让后续全部拒绝
  lazyChain = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/** 按当前视图缩放把净化 SVG 转成 PNG；长图按长边上限等比缩小，限制画布像素 */
export async function svgToPngBlob(svg: string, vb: DiagramViewBox, dark: boolean): Promise<Blob> {
  const svgUrl = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const img = new Image();
    img.decoding = "sync";
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error("svg-load"));
      img.src = svgUrl;
    });
    const long = Math.max(vb.width, vb.height);
    let scale = 2;
    if (long * scale > MERMAID_EXPORT_MAX_PX) scale = MERMAID_EXPORT_MAX_PX / long;
    if (long < 900) scale = Math.min(3, Math.max(2, scale));
    const w = Math.max(1, Math.round(vb.width * scale));
    const h = Math.max(1, Math.round(vb.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(MERMAID_EXPORT_MAX_PX, w);
    canvas.height = Math.min(MERMAID_EXPORT_MAX_PX, h);
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no-canvas");
    ctx.fillStyle = dark ? DIAGRAM_CANVAS.dark : DIAGRAM_CANVAS.light;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("png-encode");
    return blob;
  } finally {
    URL.revokeObjectURL(svgUrl);
  }
}

/** 常见图型的中文标签（仅用于卡片角标，不参与渲染） */
export function diagramKindLabel(source: string): string {
  const first = source.trimStart().split(/\r?\n/)[0]?.trim().toLowerCase() || "";
  const head = first.split(/\s+/)[0];
  if (head === "flowchart" || head === "graph") return "流程图";
  if (head === "mindmap") return "思维导图";
  if (head === "sequencediagram") return "时序图";
  if (head.startsWith("statediagram")) return "状态图";
  if (head === "erdiagram") return "ER 图";
  if (head === "gantt") return "甘特图";
  if (head === "journey") return "旅程图";
  if (head.startsWith("architecture")) return "架构图";
  if (head.startsWith("xychart")) return "数据图";
  return "图表";
}

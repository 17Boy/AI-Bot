/**
 * 选区归属：把浏览器选区按「消息正文块（`.msgBody`）」与「引用块（`.quoteItem[data-quote-id]`）」
 * 切成若干段，每段归属到真正包含这段文字且可批注的消息：
 * - 正文里的选区归当前消息；
 * - 引用块里的选区归被引用的原消息（快照只做定位，原文与偏移取原消息正文）；
 * - 跨消息选区（含引用块+正文、两条消息之间）按各消息拆段，同一意见批注到各段所属消息。
 */
import type { MessageView } from "../../../types";
import { buildIndex } from "../../viewer/docText";
import { EXCERPT_MAX_CHARS } from "../../notes/noteShared";
import { isAnnotatableMessage } from "./annotatable";
import { captureMessageRange } from "./noteText";

export interface MessageSelectionPart {
  messageId: string;
  role: "user" | "bot";
  start: number;
  end: number;
  excerpt: string;
  clipped: boolean;
}

export interface SelectionCapture {
  parts: MessageSelectionPart[];
  /** 各段原文按顺序拼起来用于编辑器展示 */
  excerpt: string;
  clipped: boolean;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 把浏览器选区裁到某个元素内部；不相交或在元素内为空返回 null */
function clipRange(range: Range, el: Element): Range | null {
  if (!range.intersectsNode(el)) return null;
  const out = document.createRange();
  out.selectNodeContents(el);
  if (range.compareBoundaryPoints(Range.START_TO_START, out) > 0) {
    out.setStart(range.startContainer, range.startOffset);
  }
  if (range.compareBoundaryPoints(Range.END_TO_END, out) < 0) {
    out.setEnd(range.endContainer, range.endOffset);
  }
  return out.collapsed ? null : out;
}

/** 在正文里按归一文本找到一段原文的 Range（引用快照 → 原消息定位用） */
function rangeForText(body: HTMLElement, text: string): Range | null {
  const needle = normalizeText(text);
  if (!needle) return null;
  const index = buildIndex(body);
  const at = index.text.indexOf(needle);
  if (at < 0) return null;
  const end = at + needle.length - 1;
  const startNode = index.charNode[at];
  const endNode = index.charNode[end];
  if (startNode < 0 || endNode < 0) return null;
  const range = document.createRange();
  range.setStart(index.nodes[startNode], index.charStart[at]);
  range.setEnd(index.nodes[endNode], index.charEnd[end]);
  return range;
}

function messageOfArticle(el: Element | null, messages: MessageView[]): MessageView | null {
  const article = el?.closest<HTMLElement>("article[data-id]");
  const id = article?.dataset.id;
  if (!id) return null;
  return messages.find((m) => m.id === id) ?? null;
}

function bodyArticle(body: HTMLElement): HTMLElement | null {
  const article = body.closest<HTMLElement>("article[data-id]");
  return article && article.closest("#messages") ? article : null;
}

/**
 * 抓取当前系统选区在各消息里的归属段。
 * `scope` 缺省为整个消息区（桌面上方选区悬浮条用）；传单个 article 时只认落在该消息内的选区
 * （移动端长按菜单用，保证只对选区所在消息显示「批注」）。
 */
export function selectionParts(
  messages: MessageView[],
  scope?: Element | null,
): SelectionCapture | null {
  if (typeof window === "undefined") return null;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const root = scope ?? document.getElementById("messages");
  if (!root || !range.intersectsNode(root)) return null;

  const parts: MessageSelectionPart[] = [];
  const pushPart = (part: MessageSelectionPart | null) => {
    if (!part || !part.excerpt.trim()) return;
    if (parts.some((p) => p.messageId === part.messageId && p.start === part.start && p.end === part.end)) return;
    parts.push(part);
  };

  const candidates = root.querySelectorAll<HTMLElement>(".msgBody, .quoteItem[data-quote-id]");
  for (const el of Array.from(candidates)) {
    if (el.classList.contains("msgBody")) {
      if (!bodyArticle(el)) continue;
      const msg = messageOfArticle(el, messages);
      if (!msg || !isAnnotatableMessage(msg)) continue;
      const clipped = clipRange(range, el);
      if (!clipped) continue;
      const captured = captureMessageRange(el, clipped, EXCERPT_MAX_CHARS);
      if (!captured) continue;
      pushPart({
        messageId: msg.id,
        role: msg.role === "user" ? "user" : "bot",
        start: captured.start,
        end: captured.end,
        excerpt: captured.excerpt,
        clipped: captured.clipped,
      });
      continue;
    }
    // 引用块：选区归被引用的原消息；找不到原消息正文/原消息不可批注时不提供
    const quoteId = el.dataset.quoteId;
    if (!quoteId || quoteId.startsWith("stream:")) continue;
    const quoteText = el.querySelector<HTMLElement>(".quoteText");
    if (!quoteText) continue;
    const clipped = clipRange(range, quoteText);
    if (!clipped) continue;
    const source = messages.find((m) => m.id === quoteId);
    if (!source || !isAnnotatableMessage(source)) continue;
    const sourceBody = document.querySelector<HTMLElement>(
      `#messages article[data-id="${CSS.escape(quoteId)}"] .msgBody`,
    );
    if (!sourceBody) continue;
    const originalRange = rangeForText(sourceBody, clipped.toString());
    if (!originalRange) continue;
    const captured = captureMessageRange(sourceBody, originalRange, EXCERPT_MAX_CHARS);
    if (!captured) continue;
    pushPart({
      messageId: source.id,
      role: source.role === "user" ? "user" : "bot",
      start: captured.start,
      end: captured.end,
      excerpt: captured.excerpt,
      clipped: captured.clipped,
    });
  }
  if (parts.length === 0) return null;
  return {
    parts,
    excerpt: parts.map((p) => p.excerpt).join("\n\n"),
    clipped: parts.some((p) => p.clipped),
  };
}

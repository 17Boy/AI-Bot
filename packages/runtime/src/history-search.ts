/**
 * 主 Bot 历史消息检索（纯函数）：输入是已按用户可见投影得到的消息数组（跨压缩的完整主会话），
 * 输出带命中片段、可选前后文、有限结果与续查提示的结构化结果。
 * 不读原始 entries、不访问存储、不调用模型；不做任何写入。
 */
import type { MessageQuote, MessageRole, MessageView } from "@sbot/protocol";
import type {
  HistoryHit,
  HistorySearchInput,
  HistorySearchResult,
  HistorySnippet,
} from "./types.ts";

export const HISTORY_DEFAULT_LIMIT = 10;
export const HISTORY_MAX_LIMIT = 20;
export const HISTORY_CONTEXT_MAX = 3;
/** 单条命中片段上限（字符） */
export const HISTORY_HIT_CHARS = 500;
/** 命中前后文单条上限（字符） */
export const HISTORY_CONTEXT_CHARS = 200;
/** 按 id 取原文时单条上限（字符） */
export const HISTORY_DETAIL_CHARS = 4000;
/** 单次返回片段总字符预算（不含格式标记） */
export const HISTORY_BUDGET_CHARS = 8000;

const ROLES: readonly MessageRole[] = ["user", "bot", "system"];

function timeMs(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NaN;
}

/** 解析 from/to：`YYYY-MM-DD` 按本地日 00:00 起算，其余按 ISO 时间解析 */
function parseBoundary(value: string | undefined, field: "from" | "to"): number | undefined {
  if (value === undefined) return undefined;
  const raw = value.trim();
  if (raw === "") return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const ms = Date.parse(dateOnly ? `${raw}T00:00:00` : raw);
  if (!Number.isFinite(ms)) throw new Error(`${field} 时间格式无效：${value}（可用 YYYY-MM-DD 或 ISO 时间）`);
  return ms;
}

function searchTerms(query: string | undefined): string[] {
  return (query ?? "").trim().toLowerCase().split(/\s+/).filter((term) => term.length > 0);
}

/** 消息的引用快照：非空 quotes 优先，否则把旧单条 quote 包装成一项 */
function quotesOf(message: MessageView): MessageQuote[] {
  if (message.quotes?.length) return message.quotes;
  return message.quote ? [message.quote] : [];
}

/** 消息的可检索文本：正文 + 附件名 + 引用/批注/提问等可见字段（不含内部字段与 id/path） */
function haystackOf(message: MessageView): string {
  const parts: string[] = [message.text ?? ""];
  if (message.document) parts.push(message.document.markdown ?? "");
  if (message.wake) parts.push(message.wake);
  for (const attachment of message.attachments ?? []) parts.push(attachment.name ?? "");
  for (const quote of quotesOf(message)) {
    parts.push(quote.text ?? "");
    for (const attachment of quote.attachments ?? []) parts.push(attachment.name ?? "");
  }
  if (message.docQuote) {
    parts.push(message.docQuote.name ?? "");
    for (const item of message.docQuote.items ?? []) parts.push(item.excerpt ?? "", item.comment ?? "");
  }
  for (const note of message.messageNotes ?? []) parts.push(note.excerpt ?? "", note.comment ?? "");
  for (const choice of message.question?.choices ?? []) parts.push(choice);
  return parts.filter((part) => part.length > 0).join("\n");
}

/** 展示/计长用正文：无正文时用可见附件/引用/批注字段替代，保证命中片段有内容可看 */
function displayTextOf(message: MessageView): string {
  const text = (message.text ?? "").trim();
  if (message.document && message.document.markdown.trim() !== "") {
    return text ? `${text}\n${message.document.markdown}` : message.document.markdown;
  }
  if (text.length > 0) return text;
  const parts: string[] = [];
  if (message.attachments?.length) parts.push(`[附件] ${message.attachments.map((item) => item.name).join("、")}`);
  const quotes = quotesOf(message);
  const quoteTexts = quotes.filter((quote) => quote.text);
  if (quoteTexts.length) parts.push(`[引用] ${quoteTexts.map((quote) => quote.text).join(" / ")}`);
  const quoteAttachments = quotes.flatMap((quote) => quote.attachments ?? []);
  if (quoteAttachments.length) parts.push(`[引用附件] ${quoteAttachments.map((item) => item.name).join("、")}`);
  if (message.docQuote) {
    parts.push(`[文档批注] ${message.docQuote.name || message.docQuote.path}`);
    for (const item of message.docQuote.items ?? []) parts.push([item.excerpt, item.comment].filter(Boolean).join("："));
  }
  if (message.messageNotes?.length) {
    for (const note of message.messageNotes) parts.push(`[消息批注] ${[note.excerpt, note.comment].filter(Boolean).join("：")}`);
  }
  if (message.question?.choices.length) parts.push(`[选项] ${message.question.choices.join(" / ")}`);
  return parts.filter((part) => part.length > 0).join(" ");
}

function snippetOf(message: MessageView, maxChars: number): { snippet: HistorySnippet; truncated: boolean } {
  const full = displayTextOf(message);
  const chars = full.length;
  const truncated = chars > maxChars;
  const excerpt = truncated ? `${full.slice(0, maxChars)}…` : full;
  return {
    truncated,
    snippet: {
      id: message.id,
      time: message.time,
      role: message.role,
      kind: message.kind,
      excerpt,
      chars,
      truncated,
    },
  };
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number, field: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${field} 必须是数字`);
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function contextSnippets(
  messages: readonly MessageView[],
  index: number,
  context: number,
  hit: HistoryHit,
  budget: { used: number; truncatedContext: number; omittedContext: number },
): void {
  if (context <= 0) return;
  for (let i = Math.max(0, index - context); i < index; i++) {
    const { snippet, truncated } = snippetOf(messages[i], HISTORY_CONTEXT_CHARS);
    if (budget.used + snippet.excerpt.length > HISTORY_BUDGET_CHARS) {
      budget.omittedContext += 1;
      continue;
    }
    budget.used += snippet.excerpt.length;
    if (truncated) budget.truncatedContext += 1;
    hit.before.push(snippet);
  }
  for (let i = index + 1; i < Math.min(messages.length, index + context + 1); i++) {
    const { snippet, truncated } = snippetOf(messages[i], HISTORY_CONTEXT_CHARS);
    if (budget.used + snippet.excerpt.length > HISTORY_BUDGET_CHARS) {
      budget.omittedContext += 1;
      continue;
    }
    budget.used += snippet.excerpt.length;
    if (truncated) budget.truncatedContext += 1;
    hit.after.push(snippet);
  }
}

/**
 * 检索已投影的用户可见历史消息。
 * - query 按空白分词（AND，大小写不敏感子串）；role/from/to 可单独或组合使用；
 * - 默认返回最新 limit 条命中（升序输出），before 传命中或任意消息 id 可继续向更早翻；
 * - context 给命中前后各 N 条相邻消息；messageId 精确定位单条（用于查看被截断的原文）。
 */
export function searchProjectedHistory(
  messages: readonly MessageView[],
  input: HistorySearchInput,
): HistorySearchResult {
  const limit = clampInt(input.limit, HISTORY_DEFAULT_LIMIT, 1, HISTORY_MAX_LIMIT, "limit");
  const context = clampInt(input.context, 0, 0, HISTORY_CONTEXT_MAX, "context");
  const role = input.role;
  if (role !== undefined && !ROLES.includes(role)) {
    throw new Error(`role 只能是 ${ROLES.join("、")} 或省略`);
  }
  const fromMs = parseBoundary(input.from, "from");
  const toMs = parseBoundary(input.to, "to");
  if (fromMs !== undefined && toMs !== undefined && fromMs >= toMs) {
    throw new Error("时间范围无效：from 必须早于 to");
  }

  const base = {
    totalMessages: messages.length,
    contextRequested: context,
    budgetChars: HISTORY_BUDGET_CHARS,
    omitted: { byLimit: 0, byBudget: 0, truncatedHits: 0, truncatedContext: 0, omittedContext: 0 },
  };

  const messageId = input.messageId?.trim();
  if (messageId) {
    const index = messages.findIndex((message) => message.id === messageId);
    if (index < 0) throw new Error(`找不到用户可见的历史消息：${messageId}`);
    const message = messages[index];
    const { snippet, truncated } = snippetOf(message, Math.min(HISTORY_DETAIL_CHARS, HISTORY_BUDGET_CHARS));
    const budget = { used: snippet.excerpt.length, truncatedContext: 0, omittedContext: 0 };
    const hit: HistoryHit = { ...snippet, before: [], after: [] };
    contextSnippets(messages, index, context, hit, budget);
    return {
      ...base,
      hits: [hit],
      totalHits: 1,
      hasMore: false,
      usedChars: budget.used,
      omitted: {
        ...base.omitted,
        truncatedHits: truncated ? 1 : 0,
        truncatedContext: budget.truncatedContext,
        omittedContext: budget.omittedContext,
      },
    };
  }

  const terms = searchTerms(input.query);
  if (terms.length === 0 && role === undefined && fromMs === undefined && toMs === undefined) {
    throw new Error("请至少提供关键词、角色或时间范围之一（或提供 messageId 查看单条消息）");
  }

  let beforeIndex: number | undefined;
  const beforeId = input.before?.trim();
  if (beforeId) {
    const found = messages.findIndex((message) => message.id === beforeId);
    if (found < 0) throw new Error(`before 游标对应的消息不存在：${beforeId}`);
    beforeIndex = found;
  }

  const candidateIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (beforeIndex !== undefined && i >= beforeIndex) continue;
    const message = messages[i];
    if (role !== undefined && message.role !== role) continue;
    if (fromMs !== undefined || toMs !== undefined) {
      const ms = timeMs(message.time);
      if (!Number.isFinite(ms)) continue;
      if (fromMs !== undefined && ms < fromMs) continue;
      if (toMs !== undefined && ms >= toMs) continue;
    }
    if (terms.length > 0) {
      const haystack = haystackOf(message).toLowerCase();
      if (!terms.every((term) => haystack.includes(term))) continue;
    }
    candidateIndices.push(i);
  }

  const totalHits = candidateIndices.length;
  const picked: HistoryHit[] = [];
  const budget = { used: 0, truncatedContext: 0, omittedContext: 0 };
  let truncatedHits = 0;
  let stoppedByBudget = false;
  for (let cursor = candidateIndices.length - 1; cursor >= 0; cursor--) {
    if (picked.length >= limit) break;
    const index = candidateIndices[cursor];
    const { snippet, truncated } = snippetOf(messages[index], HISTORY_HIT_CHARS);
    if (picked.length > 0 && budget.used + snippet.excerpt.length > HISTORY_BUDGET_CHARS) {
      stoppedByBudget = true;
      break;
    }
    budget.used += snippet.excerpt.length;
    const hit: HistoryHit = { ...snippet, before: [], after: [] };
    contextSnippets(messages, index, context, hit, budget);
    if (truncated) truncatedHits += 1;
    picked.push(hit);
  }
  picked.reverse();

  const returned = picked.length;
  const omittedByBudget = stoppedByBudget ? totalHits - returned : 0;
  const omittedByLimit = totalHits - returned - omittedByBudget;
  return {
    ...base,
    hits: picked,
    totalHits,
    hasMore: totalHits > returned,
    ...(totalHits > returned && picked.length > 0 ? { nextBefore: picked[0].id } : {}),
    usedChars: budget.used,
    omitted: {
      byLimit: Math.max(0, omittedByLimit),
      byBudget: Math.max(0, omittedByBudget),
      truncatedHits,
      truncatedContext: budget.truncatedContext,
      omittedContext: budget.omittedContext,
    },
  };
}


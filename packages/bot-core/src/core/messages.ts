/** 消息、引用、附件与用量 */
import fs from "node:fs";
import path from "node:path";
import type { AnswerQuestionRequest, Attachment, DocQuote, DocumentMessage, MessageNoteItem, MessageQuote, MessagesPage, MessageView, MultiQuoteSendRequest, QuoteSelection, SendMessageRequest, SendMessageResponse, UsageRange, UsageSourceFilter, UsageSummary } from "@sbot/protocol";
import { MULTI_QUOTE_MAX_ITEMS, annotationQuoteText, mergeQuoteSelections } from "@sbot/protocol";
import { ContinueRunError, messageIdFor, type BotInputDraft } from "@sbot/runtime";
import { writeBotJson, type StoredBot } from "../botData.ts";
import type { UploadFileInput, RegisterDirectoryRequest, RegisterFileRequest } from "../service.ts";
import { badRequest, classifyKind, conflict, ensureDir, isFile, logJson, newId, notFound, resolveInside, resolveRealInside, sanitizeFileName } from "../util.ts";
import type { Core } from "./types.ts";
import { QUOTE_MAX_CHARS, isAnnotatableSource, normalizeDocQuote, normalizeMessageNotes } from "./shared.ts";
import { SCHEDULER_PRIORITY, type SchedulerPriority } from "../tasks.ts";
import { withArchivedHistory } from "./archivedHistory.ts";

function schedulerEventId(requestId: string): string {
  return `scheduler:${requestId}`;
}

export type SchedulerPayload = {
  text: string;
  attachments?: Attachment[];
  /** 旧单条引用；多条引用只写 quotes */
  quote?: MessageQuote;
  /** 多条引用快照（非空数组优先于 quote） */
  quotes?: MessageQuote[];
  docQuote?: DocQuote;
  /** 普通消息批注（多条合并发送），与 docQuote 互斥；role 已按来源消息回填 */
  messageNotes?: MessageNoteItem[];
  wake?: string;
  visible?: boolean;
  from?: "user" | "wake";
  peerOrigin?: BotInputDraft["peer"];
  /** 后端收到请求的时刻（epoch ms）；只用于响应耗时统计的「接收→运行」段 */
  receivedAt?: number;
};

/** 批处理字符口径：正文 + 引用（含附件路径）+ 文档批注 + 消息批注（批注消息正文可以为空，不能只按正文算体积） */
function payloadChars(payload: SchedulerPayload): number {
  return (
    payload.text.length +
    (payload.quote ? JSON.stringify(payload.quote).length : 0) +
    (payload.quotes ? JSON.stringify(payload.quotes).length : 0) +
    (payload.docQuote ? JSON.stringify(payload.docQuote).length : 0) +
    (payload.messageNotes ? JSON.stringify(payload.messageNotes).length : 0)
  );
}

export function encodeSchedulerPayload(source: string, payload: SchedulerPayload): string {
  return `${source}|payload:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
}

export function decodeSchedulerPayload(source: string): { source: string } & SchedulerPayload | null {
  const marker = "|payload:";
  const index = source.indexOf(marker);
  if (index < 0) return null;
  try {
    const payload = JSON.parse(Buffer.from(source.slice(index + marker.length), "base64url").toString("utf8")) as {
      text?: unknown; attachments?: unknown; quote?: unknown; quotes?: unknown; docQuote?: unknown; messageNotes?: unknown; wake?: unknown; visible?: unknown; from?: unknown;
      peerOrigin?: { botId?: unknown; name?: unknown };
      receivedAt?: unknown;
    };
    if (typeof payload.text !== "string") return null;
    const peer = payload.peerOrigin;
    return {
      source: source.slice(0, index),
      text: payload.text,
      ...(Array.isArray(payload.attachments) ? { attachments: payload.attachments as Attachment[] } : {}),
      ...(payload.quote && typeof payload.quote === "object" ? { quote: payload.quote as MessageQuote } : {}),
      ...(Array.isArray(payload.quotes) ? { quotes: payload.quotes as MessageQuote[] } : {}),
      ...(payload.docQuote && typeof payload.docQuote === "object" && !Array.isArray(payload.docQuote) ? { docQuote: payload.docQuote as DocQuote } : {}),
      ...(Array.isArray(payload.messageNotes) ? { messageNotes: payload.messageNotes as MessageNoteItem[] } : {}),
      ...(typeof payload.wake === "string" ? { wake: payload.wake } : {}),
      ...(typeof payload.visible === "boolean" ? { visible: payload.visible } : {}),
      ...(payload.from === "user" || payload.from === "wake" ? { from: payload.from } : {}),
      ...(payload.visible === false && typeof peer?.botId === "string" && peer.botId && typeof peer.name === "string"
        ? { peerOrigin: { botId: peer.botId, name: peer.name } }
        : {}),
      ...(typeof payload.receivedAt === "number" && Number.isFinite(payload.receivedAt) ? { receivedAt: payload.receivedAt } : {}),
    };
  } catch {
    return null;
  }
}

async function recordSchedulerEvent(core: Core, botId: string, input: { requestId: string; type: string; source: string; priority: SchedulerPriority; payload: SchedulerPayload }): Promise<string> {
  const event = await core.appendMatterEvent(botId, {
    id: schedulerEventId(input.requestId),
    type: input.type,
    source: encodeSchedulerPayload(input.source, input.payload),
    priority: input.priority,
  });
  return event.id;
}

const USER_BATCH_WINDOW_MS = 300;
const USER_BATCH_MAX_COUNT = 8;
const USER_BATCH_MAX_CHARS = 12_000;

type SchedulerAdmission = {
  botId: string;
  eventId: string;
  requestId: string;
};

/** 文档消息标题：可缺省，去掉末尾 .md，空时回退「文档」；不抽取正文 */
function normalizeDocumentTitle(value: string | undefined): string {
  const title = (value ?? "").trim().replace(/\.md$/i, "").trim();
  return title !== "" ? title : "文档";
}

/** 从 Markdown 正文提取图片节点目标：忽略围栏代码块、行内代码与转义，按出现顺序返回（可重复） */
function markdownImageTargets(markdown: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let fence: { marker: string; len: number } | null = null;
  for (const line of lines) {
    const open = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      const marker = open[1];
      if (!fence) {
        fence = { marker: marker[0], len: marker.length };
        kept.push("");
        continue;
      }
      if (marker[0] === fence.marker && marker.length >= fence.len && /^\s{0,3}(`{3,}|~{3,})\s*$/.test(line)) {
        fence = null;
        kept.push("");
        continue;
      }
    }
    kept.push(fence ? "" : line);
  }
  const text = kept.join("\n");
  const targets: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === "`") {
      let k = 1;
      while (i + k < n && text[i + k] === "`") k++;
      const run = "`".repeat(k);
      const end = text.indexOf(run, i + k);
      if (end >= 0) {
        i = end + k;
        continue;
      }
      i += k;
      continue;
    }
    if (c === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    if (c !== "!" || text[i + 1] !== "[") {
      i++;
      continue;
    }
    let j = i + 2;
    let depth = 1;
    while (j < n && depth > 0) {
      if (text[j] === "\\" && j + 1 < n) {
        j += 2;
        continue;
      }
      if (text[j] === "[") depth++;
      else if (text[j] === "]") depth--;
      j++;
    }
    if (depth !== 0 || text[j] !== "(") {
      i++;
      continue;
    }
    j++;
    while (j < n && /\s/.test(text[j])) j++;
    let dest = "";
    if (text[j] === "<") {
      j++;
      while (j < n && text[j] !== ">") {
        if (text[j] === "\\" && j + 1 < n) {
          dest += text[j + 1];
          j += 2;
          continue;
        }
        dest += text[j++];
      }
      if (text[j] === ">") j++;
    } else {
      let paren = 0;
      while (j < n) {
        const d = text[j];
        if (d === "\\" && j + 1 < n) {
          dest += text[j + 1];
          j += 2;
          continue;
        }
        if (/\s/.test(d) && paren === 0) break;
        if (d === "(") {
          paren++;
          dest += d;
          j++;
          continue;
        }
        if (d === ")") {
          if (paren === 0) break;
          paren--;
          dest += d;
          j++;
          continue;
        }
        dest += d;
        j++;
      }
    }
    while (j < n && text[j] !== ")") {
      if (text[j] === "\\" && j + 1 < n) j += 2;
      else j++;
    }
    if (text[j] === ")") {
      targets.push(dest.trim());
      i = j + 1;
      continue;
    }
    i++;
  }
  return targets;
}

/** 把文档内联图片解析到 Bot files/ 内真实图片并登记为附件，返回 源引用→受控地址 映射 */
async function resolveDocumentImages(core: Core, botId: string, markdown: string): Promise<Record<string, string>> {
  const filesRoot = path.join(core.botDirOf(botId), "files");
  const entries = new Map<string, { rel: string; name: string; raws: Set<string> }>();
  for (const raw of markdownImageTargets(markdown)) {
    if (raw === "") continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      if (/^(?:\.\/)?files\//.test(raw)) throw badRequest(`文档图片路径无效：${raw}`, "document_image_invalid");
      continue;
    }
    const normalized = decoded.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!normalized.startsWith("files/")) continue;
    const rest = normalized.slice("files/".length);
    const segs = rest.split(/[\\/]+/).filter((part) => part.length > 0);
    if (segs.length === 0) throw badRequest(`文档图片路径无效：${raw}`, "document_image_invalid");
    if (segs.some((part) => part === "..")) throw badRequest(`文档图片路径越界：${raw}`, "document_image_invalid");
    const rel = segs.filter((part) => part !== ".").join("/");
    if (rel === "") throw badRequest(`文档图片路径无效：${raw}`, "document_image_invalid");
    const abs = resolveInside(filesRoot, rel);
    if (!isFile(abs)) throw badRequest(`文档图片不存在：${raw}`, "document_image_missing");
    const real = resolveRealInside(filesRoot, abs, "图片路径越界");
    const name = path.basename(real);
    if (classifyKind(name) !== "image") throw badRequest(`文档图片不是图片文件：${raw}`, "document_image_invalid");
    const existing = entries.get(rel);
    if (existing) existing.raws.add(raw);
    else entries.set(rel, { rel, name, raws: new Set([raw]) });
  }
  const images: Record<string, string> = {};
  for (const entry of entries.values()) {
    const att = await core.resolveAttachmentInput(core.readBot(botId), { type: "path", path: `files/${entry.rel}`, name: entry.name });
    for (const raw of entry.raws) images[raw] = att.url;
  }
  return images;
}

/**
 * 按被引用消息生成引用快照：文本超 2000 字截断；带 attachmentPath 时只取该附件且不带原文；
 * 文档消息只给短标题与消息 id，不读正文、不接受附件选择；
 * 已发送的批注消息（docQuote / messageNotes）整条引用时给「文档名/批注类型 + 每条原文与意见 + 整体回复」摘要，
 * 同样受 2000 字上限约束（整条的可带附件快照；只引用其中某个附件时仍只给该附件）。label 用于多条引用的序号前缀。
 */
function quoteSnapshotOf(
  message: MessageView | null | undefined,
  messageId: string | undefined,
  attachmentPath: string | undefined,
  label = "",
): MessageQuote | undefined {
  if (!messageId) return undefined;
  if (!message) throw notFound(`${label}引用的消息不存在：${messageId}`, "quoted_message_not_found");
  if (message.role !== "user" && message.role !== "bot") {
    throw badRequest(`${label}只能引用用户消息或 Bot 消息`, "quote_unsupported");
  }
  if (message.document) {
    if (attachmentPath !== undefined) throw badRequest(`${label}被引用的附件不存在`, "quote_attachment_not_found");
    return { id: message.id, role: message.role, text: `[文档] ${message.text.trim() || "文档"}` };
  }
  const all = (message.attachments ?? []).map((att) => ({
    name: att.name,
    kind: att.kind,
    path: att.path,
    ...(att.id ? { id: att.id } : {}),
  }));
  const attachments = attachmentPath === undefined ? all : all.filter((att) => att.path === attachmentPath);
  if (attachmentPath !== undefined && attachments.length === 0) {
    throw badRequest(`${label}被引用的附件不存在`, "quote_attachment_not_found");
  }
  // 批注消息（文档批注 / 普通消息批注）：整条引用时快照写文档名/条目摘要与整体回复，不再因正文为空拒绝
  if (message.docQuote || message.messageNotes?.length) {
    if (attachmentPath !== undefined) {
      return { id: message.id, role: message.role, text: "", attachments };
    }
    const summary = annotationQuoteText(message);
    return {
      id: message.id,
      role: message.role,
      text: summary.length > QUOTE_MAX_CHARS ? `${summary.slice(0, QUOTE_MAX_CHARS)}…` : summary,
      ...(attachments.length ? { attachments } : {}),
    };
  }
  if (attachmentPath === undefined && message.text.trim() === "" && attachments.length === 0) {
    throw badRequest(`${label}被引用的消息没有文字或附件`, "quote_empty");
  }
  return {
    id: message.id,
    role: message.role,
    text: attachmentPath === undefined ? (message.text.length > QUOTE_MAX_CHARS ? `${message.text.slice(0, QUOTE_MAX_CHARS)}…` : message.text) : "",
    ...(attachments.length ? { attachments } : {}),
  };
}

/** 多引用选择归并：与客户端共用 mergeQuoteSelections，错误按原序号定位 */
function mergeSelectionsWithIndex(
  current: Array<{ selection: QuoteSelection; index: number }>,
  next: QuoteSelection,
  index: number,
): { kept: Array<{ selection: QuoteSelection; index: number }>; outcome: "added" | "duplicate" | "covered" | "limit" | "locked" } {
  const outcome = mergeQuoteSelections(current.map((item) => item.selection), next).outcome;
  if (outcome !== "added") return { kept: current, outcome };
  if (next.attachmentPath !== undefined) {
    return { kept: [...current, { selection: next, index }], outcome };
  }
  const earliest = current.findIndex((item) => item.selection.messageId === next.messageId);
  if (earliest < 0) return { kept: [...current, { selection: next, index }], outcome };
  const rest = current.filter((item) => item.selection.messageId !== next.messageId);
  rest.splice(earliest, 0, { selection: next, index });
  return { kept: rest, outcome };
}

export function createMessages(core: Core) {
  const drainTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const draining = new Set<string>();
  const drainAgain = new Set<string>();

  const pendingEvents = (botId: string) => core.listMatterEvents(botId)
    .filter((event) => event?.handledStatus === "pending" && typeof event.id === "string" && typeof event.source === "string" && decodeSchedulerPayload(event.source))
    .sort((a, b) => (SCHEDULER_PRIORITY[a.priority] - SCHEDULER_PRIORITY[b.priority]) || (a.sequence - b.sequence));

  const drain = async (botId: string): Promise<void> => {
    if (core.readBotOrNull(botId)?.archivedAt) return;
    if (!core.handles.has(botId) || retryTimers.has(botId)) return;
    if (draining.has(botId)) {
      drainAgain.add(botId);
      return;
    }
    draining.add(botId);
    let hasMore = false;
    try {
      // Select a bounded batch, but submit each message separately so message identity and order remain visible.
      const pending = pendingEvents(botId);
      const selected: typeof pending = [];
      let userChars = 0;
      for (const event of pending) {
        const payload = decodeSchedulerPayload(event.source);
        if (!payload) continue;
        const isUser = event.priority === "user";
        if (isUser && selected.some((item) => item.priority !== "user")) continue;
        const chars = payloadChars(payload);
        if (isUser && (selected.length >= USER_BATCH_MAX_COUNT || (selected.length > 0 && userChars + chars > USER_BATCH_MAX_CHARS))) break;
        selected.push(event);
        if (isUser) userChars += chars;
        if (selected.length >= USER_BATCH_MAX_COUNT || userChars >= USER_BATCH_MAX_CHARS) break;
      }
      hasMore = pending.length > selected.length;
      const admitted: Array<{ eventId: string; input: BotInputDraft; requestId: string }> = [];
      for (const event of selected) {
        const payload = decodeSchedulerPayload(event.source);
        if (!payload) continue;
        const requestId = event.id.startsWith("scheduler:") ? event.id.slice("scheduler:".length) : event.id;
        if (payload.visible !== false) {
          await core.runtimeOf(botId).admitUserMessage({
            text: payload.text,
            ...(payload.attachments ? { attachments: payload.attachments } : {}),
            ...(payload.quote ? { quote: payload.quote } : {}),
            ...(payload.quotes ? { quotes: payload.quotes } : {}),
            ...(payload.docQuote ? { docQuote: payload.docQuote } : {}),
            ...(payload.messageNotes ? { messageNotes: payload.messageNotes } : {}),
            visible: true,
            from: payload.from,
            wake: payload.wake,
            requestId,
          });
        }
        admitted.push({
          eventId: event.id,
          requestId,
          input: {
            text: payload.text,
            ...(payload.attachments ? { attachments: payload.attachments } : {}),
            ...(payload.quote ? { quote: payload.quote } : {}),
            ...(payload.quotes ? { quotes: payload.quotes } : {}),
            ...(payload.docQuote ? { docQuote: payload.docQuote } : {}),
            ...(payload.messageNotes ? { messageNotes: payload.messageNotes } : {}),
            visible: payload.visible ?? true,
            from: payload.from ?? (payload.visible === false ? "wake" : "user"),
            ...(payload.wake ? { wake: payload.wake } : {}),
            ...(payload.peerOrigin ? { peer: payload.peerOrigin } : {}),
            requestId,
            ...(payload.visible !== false ? { admitted: true } : {}),
            ...(payload.receivedAt !== undefined ? { receivedAt: payload.receivedAt } : {}),
          },
        });
      }
      if (admitted.length > 0) {
        await core.runtimeOf(botId).submitInputBatch(admitted.map((item) => item.input));
        for (const item of admitted) await core.updateMatterEvent(botId, item.eventId, "handled");
      }
    } catch {
      if (!retryTimers.has(botId)) {
        retryTimers.set(botId, setTimeout(() => {
          retryTimers.delete(botId);
          scheduleDrain(botId, true);
        }, 1_000));
      }
    } finally {
      draining.delete(botId);
      // 失败由 retryTimer 负责，不能在 finally 同步重入并绕过退避。
      if ((drainAgain.delete(botId) || hasMore) && !retryTimers.has(botId)) scheduleDrain(botId, true);
    }
  };

  const scheduleDrain = (botId: string, immediate = false): void => {
    if (immediate) {
      void drain(botId);
      return;
    }
    if (drainTimers.has(botId)) return;
    drainTimers.set(botId, setTimeout(() => {
      drainTimers.delete(botId);
      void drain(botId);
    }, USER_BATCH_WINDOW_MS));
  };

  const admitSchedulerEvent = async (input: SchedulerAdmission): Promise<void> => {
    const pending = pendingEvents(input.botId);
    const event = pending.find((item) => item.id === input.eventId);
    const payload = event ? decodeSchedulerPayload(event.source) : null;
    let userCharsThroughEvent = 0;
    let userCountThroughEvent = 0;
    for (const item of pending) {
      if (item.priority !== "user") continue;
      const itemPayload = decodeSchedulerPayload(item.source);
      if (!itemPayload) continue;
      userCharsThroughEvent += payloadChars(itemPayload);
      userCountThroughEvent += 1;
      if (item.id === input.eventId) break;
    }
    const immediate = event?.priority !== "user" || pending.some((item) => item.priority !== "user") ||
      userCountThroughEvent >= USER_BATCH_MAX_COUNT || userCharsThroughEvent >= USER_BATCH_MAX_CHARS ||
      (payload ? payloadChars(payload) : 0) >= USER_BATCH_MAX_CHARS;
    scheduleDrain(input.botId, immediate);
  };

  return {
    async enqueueSchedulerEvent(botId: string, input: { requestId: string; type: string; source: string; priority: SchedulerPriority; payload: SchedulerPayload }): Promise<string> {
      return core.withAdmissionLock(async () => {
        core.assertActive(botId);
        const eventId = await recordSchedulerEvent(core, botId, input);
        const payload = input.payload;
        if (payload.visible !== false) {
          await core.runtimeOf(botId).admitUserMessage({
            text: payload.text,
            ...(payload.attachments ? { attachments: payload.attachments } : {}),
            ...(payload.quote ? { quote: payload.quote } : {}),
            ...(payload.quotes ? { quotes: payload.quotes } : {}),
            ...(payload.docQuote ? { docQuote: payload.docQuote } : {}),
            ...(payload.messageNotes ? { messageNotes: payload.messageNotes } : {}),
            visible: true,
            from: payload.from,
            wake: payload.wake,
            requestId: input.requestId,
          });
        }
        await admitSchedulerEvent({ botId, eventId, requestId: input.requestId });
        return eventId;
      });
    },

    async replayPendingSchedulerEvents(botId: string): Promise<void> {
      if (core.readBotOrNull(botId)?.archivedAt) return;
      await drain(botId);
    },

    async _drainSchedulerEvents(botId: string): Promise<void> {
      await drain(botId);
    },

    async listMessages(botId: string, options: { before?: string; around?: string; after?: string; limit?: number }): Promise<MessagesPage> {
      const bot = core.readBot(botId);
      if (bot.archivedAt) {
        return core.withAdmissionLock(async () => {
          if (!core.readBot(botId).archivedAt) return core.runtimeOf(botId).listMessages(options ?? {});
          const dir = core.botDirOf(botId);
          if (!fs.existsSync(path.join(dir, "runtime.sqlite"))) return { items: [], hasMore: false, hasNewer: false };
          return withArchivedHistory(dir, (runtime) => runtime.listMessages(options ?? {}));
        });
      }
      return core.runtimeOf(botId).listMessages(options ?? {});
    },

    async searchMessages(botId: string, options: { query: string; limit?: number }): Promise<MessageView[]> {
      const bot = core.readBot(botId);
      if (bot.archivedAt) {
        return core.withAdmissionLock(async () => {
          if (!core.readBot(botId).archivedAt) return core.runtimeOf(botId).searchMessages(options);
          const dir = core.botDirOf(botId);
          if (!fs.existsSync(path.join(dir, "runtime.sqlite"))) return [];
          return withArchivedHistory(dir, (runtime) => runtime.searchMessages(options));
        });
      }
      return core.runtimeOf(botId).searchMessages(options);
    },

    async sendMessage(botId: string, req: SendMessageRequest): Promise<SendMessageResponse> {
      // 处理请求的当前动作都算在「接收」之后：入口处取时刻，只用于耗时统计
      const receivedAt = Date.now();
      const bot = core.readBot(botId);
      const text = typeof req.text === "string" ? req.text : "";
      const inputs = req.attachments ?? [];
      // 文档批注单独成一条消息：带选文批注时正文与附件都可以为空；不选文时 items 为空，正文必填
      let docQuote = req.docQuote === undefined ? undefined : normalizeDocQuote(req.docQuote);
      if (docQuote?.messageId) {
        if (docQuote.path.trim() !== "") throw badRequest("文档消息批注不接受文件路径", "doc_quote_invalid");
        const source = (await core.runtimeOf(botId).getMessagesByIds([docQuote.messageId])).get(docQuote.messageId);
        if (!source || !source.document) throw badRequest("批注的文档消息不存在或不是文档消息", "doc_quote_invalid");
        docQuote = { ...docQuote, path: "", name: source.text.trim() || "文档" };
      }
      // 普通消息批注：先校验结构与长度（在解析附件之前，不合法时不留下已上传/复制的附件）
      const rawNotes = req.messageNotes === undefined ? undefined : normalizeMessageNotes(req.messageNotes);
      if (docQuote && rawNotes) throw badRequest("文档批注与消息批注不能同时发送", "message_note_conflict");
      let messageNotes: MessageNoteItem[] | undefined;
      if (rawNotes) {
        // 一次扫描批量取来源消息，逐条校验可批注性并回填服务端权威的作者角色
        const sources = await core.runtimeOf(botId).getMessagesByIds(rawNotes.map((note) => note.messageId));
        messageNotes = rawNotes.map((note, index) => {
          const source = sources.get(note.messageId);
          if (!source || !isAnnotatableSource(source)) {
            throw badRequest(`第 ${index + 1} 条批注的原消息不存在或不可批注`, "message_note_source_invalid");
          }
          return { messageId: note.messageId, role: source.role as MessageNoteItem["role"], excerpt: note.excerpt, comment: note.comment };
        });
      }
      if (text.trim() === "" && inputs.length === 0 && !docQuote?.items.length && !messageNotes) throw badRequest("消息内容为空");
      const attachments: Attachment[] = [];
      for (const input of inputs) {
        attachments.push(await core.resolveAttachmentInput(bot, input));
      }
      // 带文档批注时不解析引用回复：文件来源由 docQuote.path 承担
      const quote = docQuote ? undefined : await core.resolveQuote(botId, req.quoteMessageId, req.quoteAttachmentPath);
      const requestId = req.requestId || newId("req_");
      await this.enqueueSchedulerEvent(botId, {
        requestId,
        type: "user_message",
        source: "user",
        priority: "user",
        payload: {
          text,
          attachments,
          quote,
          ...(docQuote ? { docQuote } : {}),
          ...(messageNotes ? { messageNotes } : {}),
          visible: true,
          from: "user",
          receivedAt,
        },
      });
      return { accepted: true, messageId: messageIdFor(requestId) };
    },

    /** 引用回复：按消息 id 取被引用消息的作者、文本与附件摘要快照；给 attachmentPath 时只引用该附件。 */
    async resolveQuote(botId: string, messageId: string | undefined, attachmentPath?: string): Promise<MessageQuote | undefined> {
      if (!messageId) return undefined;
      return quoteSnapshotOf(await core.runtimeOf(botId).getMessage(messageId), messageId, attachmentPath);
    },

    /** 多条引用的发送：解析引用（先于本次附件）与普通消息批注，任一无效整次不入队 */
    async sendMultiQuoteMessage(botId: string, req: MultiQuoteSendRequest): Promise<SendMessageResponse> {
      const receivedAt = Date.now();
      const bot = core.readBot(botId);
      const text = typeof req.text === "string" ? req.text : "";
      const inputs = req.attachments ?? [];
      if (!Array.isArray(req.quotes) || req.quotes.length === 0) {
        throw badRequest("引用不能为空", "quotes_empty");
      }
      if (req.quotes.length > MULTI_QUOTE_MAX_ITEMS) {
        throw badRequest(`一次最多引用 ${MULTI_QUOTE_MAX_ITEMS} 条`, "quotes_too_many");
      }
      const rawNotes = req.messageNotes === undefined ? undefined : normalizeMessageNotes(req.messageNotes);
      let messageNotes: MessageNoteItem[] | undefined;
      if (rawNotes) {
        const sources = await core.runtimeOf(botId).getMessagesByIds(rawNotes.map((note) => note.messageId));
        messageNotes = rawNotes.map((note, index) => {
          const source = sources.get(note.messageId);
          if (!source || !isAnnotatableSource(source)) {
            throw badRequest(`第 ${index + 1} 条批注的原消息不存在或不可批注`, "message_note_source_invalid");
          }
          return { messageId: note.messageId, role: source.role as MessageNoteItem["role"], excerpt: note.excerpt, comment: note.comment };
        });
      }
      if (text.trim() === "" && inputs.length === 0 && !messageNotes) throw badRequest("消息内容为空");
      // 先归并选择（与客户端同一规则），再一次性批取来源消息；错误按提交时的原序号定位
      let kept: Array<{ selection: QuoteSelection; index: number }> = [];
      req.quotes.forEach((selection, index) => {
        if (!selection || typeof selection.messageId !== "string" || selection.messageId.trim() === "") {
          throw badRequest(`第 ${index + 1} 条引用缺少原消息`, "quotes_invalid");
        }
        if (selection.attachmentPath !== undefined && typeof selection.attachmentPath !== "string") {
          throw badRequest(`第 ${index + 1} 条引用的附件路径必须是字符串`, "quotes_invalid");
        }
        const merged = mergeSelectionsWithIndex(kept, { messageId: selection.messageId, ...(selection.attachmentPath !== undefined ? { attachmentPath: selection.attachmentPath } : {}) }, index);
        if (merged.outcome === "limit") throw badRequest(`一次最多引用 ${MULTI_QUOTE_MAX_ITEMS} 条`, "quotes_too_many");
        kept = merged.kept;
      });
      const sources = await core.runtimeOf(botId).getMessagesByIds(kept.map((item) => item.selection.messageId));
      const quotes = kept.map((item) => {
        const quote = quoteSnapshotOf(sources.get(item.selection.messageId), item.selection.messageId, item.selection.attachmentPath, `第 ${item.index + 1} 条引用：`);
        if (!quote) throw badRequest(`第 ${item.index + 1} 条引用缺少原消息`, "quotes_invalid");
        return quote;
      });
      const attachments: Attachment[] = [];
      for (const input of inputs) {
        attachments.push(await core.resolveAttachmentInput(bot, input));
      }
      const requestId = req.requestId || newId("req_");
      await this.enqueueSchedulerEvent(botId, {
        requestId,
        type: "user_message",
        source: "user",
        priority: "user",
        payload: {
          text,
          attachments,
          quotes,
          ...(messageNotes ? { messageNotes } : {}),
          visible: true,
          from: "user",
          receivedAt,
        },
      });
      return { accepted: true, messageId: messageIdFor(requestId) };
    },

    /** Bot 工具 send_document：把 Markdown 正文作为文档消息发给用户，不落实体文件 */
    async sendDocumentToUser(botId: string, input: { title?: string; markdown: string }): Promise<{ title: string }> {
      const markdown = typeof input.markdown === "string" ? input.markdown : "";
      if (markdown.trim() === "") throw badRequest("文档正文不能为空", "document_empty");
      const title = normalizeDocumentTitle(input.title);
      const images = await resolveDocumentImages(core, botId, markdown);
      const document: DocumentMessage = {
        markdown,
        ...(Object.keys(images).length ? { images } : {}),
      };
      await core.runtimeOf(botId).appendBotMessage({ text: title, document });
      logJson("info", "bot.document_sent", { botId, title, images: Object.keys(images).length });
      return { title };
    },

    attachmentFromRecord(botId: string, record: StoredBot["attachments"][string]): Attachment {
      const abs = record.external ? record.path : path.resolve(core.botDirOf(botId), ...record.path.split("/"));
      return {
        id: record.id,
        name: record.name,
        size: record.size,
        kind: record.kind,
        path: abs,
        // 目录引用没有可下载的字节流，不给文件 URL
        url: record.kind === "dir" ? "" : `/api/bots/${botId}/files/${record.id}`,
      };
    },

    async resolveAttachmentInput(bot: StoredBot, input: NonNullable<SendMessageRequest["attachments"]>[number]): Promise<Attachment> {
      if (input.type === "uploaded") {
        const record = bot.attachments?.[input.attachmentId];
        if (!record) throw notFound(`附件不存在：${input.attachmentId}`, "attachment_not_found");
        return core.attachmentFromRecord(bot.id, record);
      }
      if (input.type === "local-path") {
        return core.registerFile(bot.id, {
          path: input.path,
          copy: input.copy,
          name: input.name,
          size: input.size,
          kind: input.kind,
        });
      }
      if (input.type === "local-dir") {
        return core.registerDirectory(bot.id, { path: input.path, name: input.name });
      }
      if (input.type === "path") {
        const rel = input.path;
        let abs: string;
        if (rel.startsWith("files/")) abs = resolveInside(core.botDirOf(bot.id), rel);
        else if (path.isAbsolute(rel)) abs = resolveRealInside(core.botDirOf(bot.id), rel, "附件路径越界");
        else abs = resolveInside(core.botDirOf(bot.id), rel);
        if (!isFile(abs)) throw notFound(`文件不存在：${rel}`, "file_not_found");
        const botDir = core.botDirOf(bot.id);
        const relPath = path.relative(botDir, abs).split(path.sep).join("/");
        return core.withDefsLock(async () => {
          const fresh = core.readBot(bot.id);
          const existing = Object.values(fresh.attachments ?? {}).find((record) => record.path === relPath);
          if (existing) return core.attachmentFromRecord(bot.id, existing);
          const stat = fs.statSync(abs);
          const name = sanitizeFileName(input.name ?? path.basename(abs));
          const record = { id: newId("file_"), name, size: stat.size, kind: input.kind ?? classifyKind(name), path: relPath };
          fresh.attachments = { ...(fresh.attachments ?? {}), [record.id]: record };
          writeBotJson(core.botDirOf(bot.id), fresh);
          return core.attachmentFromRecord(bot.id, record);
        });
      }
      throw badRequest("未知的附件引用类型", "invalid_attachment");
    },

    async uploadFiles(botId: string, files: UploadFileInput[]): Promise<Attachment[]> {
      return core.withDefsLock(async () => {
        const bot = core.readBot(botId);
        bot.attachments = bot.attachments ?? {};
        const out: Attachment[] = [];
        const filesRoot = path.join(core.botDirOf(botId), "files");
        ensureDir(filesRoot);
        for (const file of files) {
          const name = sanitizeFileName(file.name || "file");
          const id = newId("file_");
          const relPath = `files/${id}__${name}`;
          const abs = path.join(filesRoot, `${id}__${name}`);
          fs.writeFileSync(abs, file.data);
          const record = {
            id,
            name,
            size: file.data.length,
            kind: classifyKind(name, file.mime),
            path: relPath,
          };
          bot.attachments[id] = record;
          out.push(core.attachmentFromRecord(botId, record));
        }
        writeBotJson(core.botDirOf(botId), bot);
        return out;
      });
    },

    async registerFile(botId: string, req: RegisterFileRequest): Promise<Attachment> {
      return core.withDefsLock(async () => {
        const rawPath = String(req.path ?? "").trim();
        if (rawPath === "" || rawPath.includes("\0")) throw badRequest("文件路径不合法", "invalid_path");
        if (!path.isAbsolute(rawPath)) throw badRequest("必须提供本机绝对路径", "invalid_path");
        let stat: fs.Stats;
        try {
          stat = fs.statSync(rawPath);
        } catch {
          throw notFound(`文件不存在：${rawPath}`, "file_not_found");
        }
        if (!stat.isFile()) throw badRequest("不是一个文件", "invalid_path");
        const bot = core.readBot(botId);
        bot.attachments = bot.attachments ?? {};
        const name = sanitizeFileName(req.name ?? path.basename(rawPath));
        const kind = req.kind ?? classifyKind(name);
        const id = newId("file_");
        let record: StoredBot["attachments"][string];
        if (req.copy) {
          if (stat.size > 200 * 1024 * 1024) throw badRequest("文件过大（上限 200MB）", "too_large");
          const filesRoot = path.join(core.botDirOf(botId), "files");
          ensureDir(filesRoot);
          const relPath = `files/${id}__${name}`;
          fs.copyFileSync(rawPath, path.join(filesRoot, `${id}__${name}`));
          record = { id, name, size: stat.size, kind, path: relPath };
        } else {
          record = { id, name, size: req.size && Number.isInteger(req.size) ? req.size : stat.size, kind, path: rawPath, external: true };
        }
        bot.attachments[id] = record;
        writeBotJson(core.botDirOf(botId), bot);
        return core.attachmentFromRecord(botId, record);
      });
    },

    async registerDirectory(botId: string, req: RegisterDirectoryRequest): Promise<Attachment> {
      return core.withDefsLock(async () => {
        const rawPath = String(req.path ?? "").trim();
        if (rawPath === "" || rawPath.includes("\0")) throw badRequest("目录路径不合法", "invalid_path");
        if (!path.isAbsolute(rawPath)) throw badRequest("必须提供本机绝对路径", "invalid_path");
        let stat: fs.Stats;
        try {
          stat = fs.statSync(rawPath);
        } catch {
          throw notFound(`目录不存在：${rawPath}`, "dir_not_found");
        }
        if (!stat.isDirectory()) throw badRequest("不是一个目录", "invalid_path");
        const bot = core.readBot(botId);
        bot.attachments = bot.attachments ?? {};
        const name = sanitizeFileName(req.name ?? path.basename(rawPath));
        const id = newId("file_");
        // 目录只登记原路径引用，不复制内容也不打包
        const record = { id, name, size: 0, kind: "dir", path: rawPath, external: true };
        bot.attachments[id] = record;
        writeBotJson(core.botDirOf(botId), bot);
        return core.attachmentFromRecord(botId, record);
      });
    },

    async resolveFile(botId: string, fileId: string): Promise<{ path: string; name: string; kind: string } | null> {
      const bot = core.readBotOrNull(botId);
      if (!bot) return null;
      const record = bot.attachments?.[fileId];
      if (!record) return null;
      const abs = record.external ? record.path : path.resolve(core.botDirOf(botId), ...record.path.split("/"));
      if (!isFile(abs)) return null;
      return { path: abs, name: record.name, kind: record.kind };
    },

    async answerQuestion(botId: string, messageId: string, req: AnswerQuestionRequest): Promise<{ ok: true }> {
      if (typeof req?.choice !== "string" || req.choice.trim() === "") throw badRequest("请选择或输入回复内容");
      await core.runtimeOf(botId).answerQuestion(messageId, req.choice);
      return { ok: true };
    },

    async abortBot(botId: string): Promise<{ ok: true }> {
      await core.runtimeOf(botId).abortRoot();
      return { ok: true };
    },

    /** 失败后继续运行：只接受当前可恢复的失败提示，委托 runtime 走 pi-durable 原生 continue（不发新消息） */
    async continueBot(botId: string, req: { messageId: string }): Promise<{ ok: true }> {
      core.assertActive(botId);
      const messageId = typeof req?.messageId === "string" ? req.messageId.trim() : "";
      if (!messageId) throw badRequest("缺少失败提示的消息 id", "invalid_message");
      try {
        await core.runtimeOf(botId).continueRoot({ failureMessageId: messageId });
      } catch (error) {
        if (error instanceof ContinueRunError) {
          const code = error.code === "busy" ? "busy" : error.code === "not_recoverable" ? "not_recoverable" : "no_failure";
          throw conflict(error.message, code);
        }
        throw error;
      }
      return { ok: true };
    },

    async queryUsage(botId: string, range: UsageRange, source: UsageSourceFilter = "all", provider = ""): Promise<UsageSummary> {
      return await core.runtimeOf(botId).queryUsage(range, source, provider);
    },
  };
}

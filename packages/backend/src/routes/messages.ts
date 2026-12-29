import type { FastifyInstance } from "fastify";
import type { ContinueRunRequest, MultiQuoteSendRequest, SendMessageRequest } from "@sbot/protocol";
import type { SbotService } from "@sbot/bot-core";
import { badRequest, requireObject } from "../errors.ts";
import { objectBody, parseLimit, requireLocalClient, requireString, type BotParams, type MessageParams } from "./shared.ts";

const SEND_MESSAGE_BODY = objectBody({
  text: { type: "string" },
  attachments: { type: "array" },
  quoteMessageId: { type: "string" },
  quoteAttachmentPath: { type: "string" },
  docQuote: { type: "object" },
  messageNotes: { type: "array" },
  requestId: { type: "string" },
});

const MULTI_QUOTE_BODY = objectBody({
  text: { type: "string" },
  attachments: { type: "array" },
  quotes: { type: "array" },
  messageNotes: { type: "array" },
  requestId: { type: "string" },
});

export function registerMessageRoutes(app: FastifyInstance, service: SbotService): void {
  app.get<{ Params: BotParams; Querystring: { before?: string; around?: string; after?: string; limit?: string } }>(
    "/api/bots/:botId/messages",
    async (req) => {
      return service.listMessages(req.params.botId, {
        before: req.query.before || undefined,
        around: req.query.around || undefined,
        after: req.query.after || undefined,
        limit: parseLimit(req.query.limit),
      });
    },
  );

  app.get<{ Params: BotParams; Querystring: { q?: string; limit?: string } }>(
    "/api/bots/:botId/messages/search",
    async (req) => {
      const items = await service.searchMessages(req.params.botId, {
        query: typeof req.query.q === "string" ? req.query.q : "",
        limit: parseLimit(req.query.limit),
      });
      req.log.info({ botId: req.params.botId, query: req.query.q ?? "", hits: items.length }, "messages searched");
      return { items };
    },
  );

  app.post<{ Params: BotParams; Body: SendMessageRequest }>(
    "/api/bots/:botId/messages",
    { schema: { body: SEND_MESSAGE_BODY } },
    async (req) => {
      const body = req.body;
      if (typeof body.text !== "string") throw badRequest("text 必须是字符串");
      if (body.attachments !== undefined && !Array.isArray(body.attachments)) throw badRequest("attachments 必须是数组");
      if (body.quoteMessageId !== undefined && typeof body.quoteMessageId !== "string") throw badRequest("quoteMessageId 必须是字符串");
      if (body.quoteAttachmentPath !== undefined && typeof body.quoteAttachmentPath !== "string") throw badRequest("quoteAttachmentPath 必须是字符串");
      if (body.docQuote !== undefined && (typeof body.docQuote !== "object" || body.docQuote === null || Array.isArray(body.docQuote))) throw badRequest("docQuote 必须是对象");
      if (body.messageNotes !== undefined && !Array.isArray(body.messageNotes)) throw badRequest("messageNotes 必须是数组");
      if (body.attachments?.some((item) => item?.type === "local-path" || item?.type === "local-dir")) requireLocalClient(req);
      const result = await service.sendMessage(req.params.botId, body);
      req.log.info({ botId: req.params.botId, messageId: result.messageId, attachments: body.attachments?.length ?? 0, quoteMessageId: body.quoteMessageId, quoteAttachmentPath: body.quoteAttachmentPath, docQuoteItems: body.docQuote?.items?.length ?? 0, messageNotes: body.messageNotes?.length ?? 0 }, "message accepted");
      return result;
    },
  );

  // 多条引用：专用路径，旧后端没有该路由会直接 404，客户端保留草稿、不回退重发
  app.post<{ Params: BotParams; Body: MultiQuoteSendRequest }>(
    "/api/bots/:botId/messages/multi-quote",
    { schema: { body: MULTI_QUOTE_BODY } },
    async (req) => {
      const body = req.body;
      if (typeof body.text !== "string") throw badRequest("text 必须是字符串");
      if (body.attachments !== undefined && !Array.isArray(body.attachments)) throw badRequest("attachments 必须是数组");
      if (!Array.isArray(body.quotes) || body.quotes.length === 0) throw badRequest("quotes 必须是非空数组");
      if (body.messageNotes !== undefined && !Array.isArray(body.messageNotes)) throw badRequest("messageNotes 必须是数组");
      const bodyRecord = body as unknown as Record<string, unknown>;
      if (bodyRecord.quoteMessageId !== undefined || bodyRecord.quoteAttachmentPath !== undefined || bodyRecord.docQuote !== undefined) {
        throw badRequest("多条引用不能混用单条引用字段或文档批注", "quotes_conflict");
      }
      if (body.attachments?.some((item) => item?.type === "local-path" || item?.type === "local-dir")) requireLocalClient(req);
      const result = await service.sendMultiQuoteMessage(req.params.botId, body);
      req.log.info({ botId: req.params.botId, messageId: result.messageId, attachments: body.attachments?.length ?? 0, quotes: body.quotes.length, messageNotes: body.messageNotes?.length ?? 0 }, "multi-quote message accepted");
      return result;
    },
  );

  app.post<{ Params: MessageParams }>("/api/bots/:botId/messages/:messageId/answer", async (req) => {
    const body = requireObject(req.body, "请求体");
    const choice = requireString(body.choice, "choice");
    const requestId = typeof body.requestId === "string" && body.requestId.length > 0 ? body.requestId : undefined;
    return service.answerQuestion(req.params.botId, req.params.messageId, { choice, requestId });
  });

  app.post<{ Params: BotParams }>("/api/bots/:botId/abort", async (req) => service.abortBot(req.params.botId));

  // 失败后继续运行：只接受当前可恢复的失败提示（messageId 必填）；不发新消息，重复提交幂等
  app.post<{ Params: BotParams; Body: ContinueRunRequest }>(
    "/api/bots/:botId/continue",
    { schema: { body: { type: "object", required: ["messageId"], properties: { messageId: { type: "string" } } } } },
    async (req) => {
      const messageId = typeof req.body?.messageId === "string" ? req.body.messageId.trim() : "";
      if (!messageId) throw badRequest("messageId 必须是非空字符串");
      return service.continueBot(req.params.botId, { messageId });
    },
  );
}

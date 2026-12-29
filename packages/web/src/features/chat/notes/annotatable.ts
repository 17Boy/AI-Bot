import type { MessageView } from "../../../types";

/** 可以批注的消息：用户或 Bot 的普通文本消息与询问用户提问消息（排除系统/唤醒行、协作折叠、流式占位、纯附件/文档消息与批注汇总本身） */
export function isAnnotatableMessage(message: MessageView): boolean {
  return (
    (message.role === "user" || message.role === "bot") &&
    (message.kind === "message" || message.kind === "question") &&
    !message.peer &&
    !message.wake &&
    !message.streaming &&
    !message.id.startsWith("stream:") &&
    !message.document &&
    !message.docQuote &&
    !message.messageNotes?.length &&
    message.text.trim() !== ""
  );
}

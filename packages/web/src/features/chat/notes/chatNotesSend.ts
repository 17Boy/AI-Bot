/**
 * 消息批注的发送动作（列表面板与底部「发送」共用）：
 * - sendAllChatNotes：一键把全部待发批注（草稿 + 上次失败）+ 整体回复 + 附件合成一条消息；
 * - sendChatReplyOnly：只发整体回复（不带 messageNotes 的普通消息），草稿与高亮保留。
 * 发送前先按 /api/health 的 features 判定服务端是否支持消息批注；不支持时恢复条目状态并保留草稿。
 * `sending` 在任何 await 之前同步置位，连点不会重复提交；同包重试复用同一 requestId。
 */
import * as api from "../../../api/client";
import { errorText, locateBot, serverRef } from "../../../store/helpers";
import { useAppStore } from "../../../store/appStore";
import { uid } from "../../../lib/utils";
import type { Bot, MessageNoteItem } from "../../../types";
import { NOTES_SEND_MAX } from "../../notes/noteShared";
import {
  EMPTY_BOT_STATE,
  orderNotes,
  pendingNotes,
  useMessageNotes,
} from "./messageNotesStore";

const toast = (msg: string) => useAppStore.getState().showToast(msg);

/** 服务端是否支持消息批注：每次发送前按 /api/health 的 features 判定（旧服拦截并保留草稿） */
export async function notesSupported(botId: string): Promise<boolean> {
  const loc = locateBot(useAppStore.getState(), botId);
  if (!loc) return false;
  try {
    const health = await api.getServerHealth(serverRef(loc.server));
    return Array.isArray(health.features) && health.features.includes("messageNotes");
  } catch {
    return false;
  }
}

export type ChatNotesSendResult = "sent" | "failed" | "skipped";

export async function sendAllChatNotes(
  bot: Bot,
  opts: { touch: boolean; onSent: () => void },
): Promise<ChatNotesSendResult> {
  const botId = bot.id;
  const store = useMessageNotes.getState();
  const cur = store.bots[botId] ?? EMPTY_BOT_STATE;
  const list = pendingNotes(cur.notes).filter((n) => n.status !== "sending");
  if (!list.length || cur.sending) return "skipped";
  if (list.length > NOTES_SEND_MAX) {
    toast(`一次最多发送 ${NOTES_SEND_MAX} 条`);
    return "skipped";
  }
  const text = cur.reply.trim();
  const files = [...cur.files];
  const dirs = [...cur.dirs];
  const sorted = orderNotes(list, bot.messages);
  const notes: MessageNoteItem[] = sorted.map((n) => ({
    messageId: n.messageId,
    excerpt: n.excerpt,
    comment: n.comment,
  }));
  const ids = sorted.map((n) => n.id);
  const prevStatus = new Map(list.map((n) => [n.id, n.status] as const));
  const sig = JSON.stringify({
    text,
    notes: notes.map((n) => [n.messageId, n.excerpt, n.comment]),
    files: files.map((f) => [f.id, f.file.name, f.file.size, f.file.lastModified]),
  });
  const prev = cur.lastAttempt;
  const requestId = prev && prev.sig === sig ? prev.requestId : uid();
  // 先同步置位发送中并记下本次 requestId：连点两次时第二次直接返回，失败重试复用同一 requestId
  useMessageNotes.getState().patchBot(botId, {
    sending: true,
    lastAttempt: { sig, requestId },
  });
  useMessageNotes.getState().setStatus(botId, ids, "sending");
  if (!(await notesSupported(botId))) {
    // 旧服务器：恢复条目原状态与发送标记，整体回复/附件/草稿都保留
    const now = useMessageNotes.getState().bots[botId] ?? EMPTY_BOT_STATE;
    useMessageNotes.getState().patchBot(botId, {
      notes: now.notes.map((n) =>
        prevStatus.has(n.id) ? { ...n, status: prevStatus.get(n.id)! } : n,
      ),
      sending: false,
      ...(prev ? { lastAttempt: prev } : { lastAttempt: undefined }),
    });
    toast("当前服务器版本不支持消息批注");
    return "skipped";
  }
  try {
    await useAppStore.getState().sendMessageNotes(botId, {
      text,
      notes,
      files: files.map((f) => f.file),
      dirs,
      requestId,
    });
    useMessageNotes.getState().commitSent(botId, { ids, text, touch: opts.touch });
    toast("已发送");
    opts.onSent();
    return "sent";
  } catch (error) {
    useMessageNotes.getState().restoreAttempt(botId, { ids, text });
    toast(errorText(error));
    return "failed";
  }
}

export async function sendChatReplyOnly(
  botId: string,
  opts: { touch: boolean; onSent: () => void },
): Promise<ChatNotesSendResult> {
  const cur = useMessageNotes.getState().bots[botId] ?? EMPTY_BOT_STATE;
  const text = cur.reply.trim();
  if (!text || cur.sending) return "skipped";
  const files = [...cur.files];
  const dirs = [...cur.dirs];
  useMessageNotes.getState().patchBot(botId, { sending: true });
  try {
    await useAppStore.getState().sendMessageNotes(botId, {
      text,
      notes: [],
      files: files.map((f) => f.file),
      dirs,
      requestId: uid(),
    });
    useMessageNotes.getState().commitSent(botId, { ids: [], text, touch: opts.touch });
    toast("已发送");
    opts.onSent();
    return "sent";
  } catch (error) {
    useMessageNotes.getState().restoreAttempt(botId, { ids: [], text });
    toast(errorText(error));
    return "failed";
  }
}

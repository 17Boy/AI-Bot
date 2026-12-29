/**
 * 普通消息批注的内存状态（刷新丢失，与文档批注一致）：直接在聊天界面原位批注。
 * 按 botId 保存批注（草稿/发送中/失败/已发送）、整体回复、待发附件与列表面板开关；
 * 轻量编辑器（quick）是全局单例，带 botId。不读写主聊天窗口与输入框草稿。
 */
import { create } from "zustand";
import { uid } from "../../../lib/utils";
import type { DraftDir, DraftFile, MessageView } from "../../../types";
import type { MenuAnchor } from "../../../components/ActionMenu";

export type ChatNoteStatus = "draft" | "sending" | "failed" | "sent";

/** 单条消息批注（与后端 MessageNoteItem 对应；start/end 是原文在消息正文归一文本里的偏移） */
export interface MessageNoteDraft {
  id: string;
  messageId: string;
  role: "user" | "bot";
  excerpt: string;
  comment: string;
  start: number;
  end: number;
  status: ChatNoteStatus;
  seq: number;
}

/** 带序号的消息批注视图（按对话顺序编号） */
export interface OrderedNote extends MessageNoteDraft {
  number: number;
}

/** 一次选区的归属段（跨消息/引用块+正文时可能多段，完成时各落一条草稿、共用同一意见） */
export interface ChatQuickPart {
  messageId: string;
  role: "user" | "bot";
  start: number;
  end: number;
  excerpt: string;
}

/** 选文后打开的轻量编辑器 */
export interface ChatQuick {
  botId: string;
  /** 选区各段所属消息（至少一段）；单消息选区只有一段 */
  parts: ChatQuickPart[];
  /** 主段（第一段）的消息 id，用于滚动锚点 */
  messageId: string;
  role: "user" | "bot";
  start: number;
  end: number;
  /** 各段原文拼起来用于编辑器展示 */
  excerpt: string;
  comment: string;
  /** 桌面贴选区摆放用的客户区矩形；触屏不用（贴底部） */
  anchor?: MenuAnchor;
}

export interface ChatQuickInput {
  botId: string;
  parts: ChatQuickPart[];
  anchor?: MenuAnchor;
}

export interface ChatNotesBotState {
  notes: MessageNoteDraft[];
  reply: string;
  replyOpen: boolean;
  files: DraftFile[];
  dirs: DraftDir[];
  panelOpen: boolean;
  /** 移动端底部弹层档位 */
  sheet: "half" | "full";
  activeId: string | null;
  sending: boolean;
  editing: { id: string; comment: string } | null;
  /** 点原文高亮/编号/就地批注条弹出的单条查看编辑层：同一处高亮可覆盖多条（按 ids 切换） */
  peek: { ids: string[]; index: number } | null;
  lastAttempt?: { sig: string; requestId: string };
}

/** 批注状态文案（列表卡片、就地批注条共用） */
export const NOTE_STATUS_TEXT: Record<ChatNoteStatus, string> = {
  draft: "草稿",
  sending: "正在发送",
  failed: "发送失败",
  sent: "已发送",
};

export const emptyBotState = (): ChatNotesBotState => ({
  notes: [],
  reply: "",
  replyOpen: false,
  files: [],
  dirs: [],
  panelOpen: false,
  sheet: "half",
  activeId: null,
  sending: false,
  editing: null,
  peek: null,
});

/** 稳定引用：没改过的 bot 使用同一空状态，避免选择器每次返回新对象 */
export const EMPTY_BOT_STATE: ChatNotesBotState = emptyBotState();

export type ChatNotesPatch = Partial<ChatNotesBotState>;

interface MessageNotesState {
  bots: Record<string, ChatNotesBotState>;
  quick: ChatQuick | null;
  seq: number;

  patchBot: (botId: string, patch: ChatNotesPatch) => void;
  /** 选文入口：打开轻量编辑器（不打开列表）；跨消息/引用选区按归属段传入 parts */
  openQuick: (input: ChatQuickInput) => void;
  setQuickComment: (comment: string) => void;
  cancelQuick: () => void;
  /** 轻量编辑器点「完成」：加入草稿并收起编辑器，列表保持原来的状态 */
  addQuickDraft: (comment: string) => string | null;
  setActive: (botId: string, id: string | null) => void;
  /** 直接查看某一条（高亮/编号/就地批注条）：不打开列表 */
  openPeek: (botId: string, ids: string[], index?: number) => void;
  setPeekIndex: (botId: string, index: number) => void;
  closePeek: (botId: string) => void;
  /** 单条查看层里保存意见（草稿与失败可改） */
  setComment: (botId: string, id: string, comment: string) => void;
  setPanelOpen: (botId: string, open: boolean) => void;
  togglePanel: (botId: string) => void;
  setSheet: (botId: string, sheet: "half" | "full") => void;
  startEditing: (botId: string, id: string) => void;
  setEditingComment: (botId: string, comment: string) => void;
  cancelEditing: (botId: string) => void;
  saveEditing: (botId: string, latest?: string) => void;
  removeNote: (botId: string, id: string) => void;
  /** 短时撤销删除：按原数组位置放回原条目（保留失败态/原文/意见/id） */
  restoreNote: (botId: string, note: MessageNoteDraft, index: number) => void;
  setReply: (botId: string, text: string) => void;
  setReplyOpen: (botId: string, open: boolean) => void;
  addFiles: (botId: string, files: File[]) => void;
  removeFile: (botId: string, id: string) => void;
  setSending: (botId: string, sending: boolean) => void;
  setStatus: (botId: string, ids: string[], status: ChatNoteStatus) => void;
  setLastAttempt: (botId: string, sig: string, requestId: string | undefined) => void;
  /** 发送成功：本次条目标记「已发送」保留（原文高亮继续显示），整体回复与附件清空 */
  commitSent: (botId: string, sent: { ids: string[]; text: string; touch: boolean }) => void;
  /** 发送失败：本次条目置「发送失败」留在原位，整体回复与附件未被清空，供修改后重发 */
  restoreAttempt: (botId: string, sent: { ids: string[]; text: string }) => void;
}

/**
 * 按消息在窗口中的先后 + 原文偏移 + 加入顺序排序并编号。
 * 只给待发（草稿/发送中/失败）的批注编号 1..N，已发送的编号为 0（不再进列表、不显示编号角标）；
 * 发送成功后待发编号从 1 重新连续，列表、原文角标与单条切换的序号始终一致。
 */
export function orderNotes(notes: MessageNoteDraft[], messages: MessageView[] = []): OrderedNote[] {
  const order = new Map(messages.map((m, i) => [m.id, i]));
  let seq = 0;
  return [...notes]
    .sort((a, b) => {
      const ia = order.get(a.messageId) ?? Number.MAX_SAFE_INTEGER;
      const ib = order.get(b.messageId) ?? Number.MAX_SAFE_INTEGER;
      return ia - ib || a.start - b.start || a.seq - b.seq;
    })
    .map((note) => ({ ...note, number: note.status === "sent" ? 0 : ++seq }));
}

export const pendingNotes = (notes: MessageNoteDraft[]) =>
  notes.filter((n) => n.status !== "sent");

export const useMessageNotes = create<MessageNotesState>()((set, get) => ({
  bots: {},
  quick: null,
  seq: 1,

  patchBot: (botId, patch) =>
    set((s) => {
      const cur = s.bots[botId] ?? EMPTY_BOT_STATE;
      return { bots: { ...s.bots, [botId]: { ...cur, ...patch } } };
    }),
  openQuick: (input) =>
    set((s) => {
      const cur = s.bots[input.botId] ?? EMPTY_BOT_STATE;
      const parts = input.parts.filter((p) => p.excerpt.trim() !== "");
      if (parts.length === 0) return {};
      const first = parts[0];
      return {
        quick: {
          botId: input.botId,
          parts,
          messageId: first.messageId,
          role: first.role,
          start: first.start,
          end: first.end,
          excerpt: parts.map((p) => p.excerpt).join("\n\n"),
          comment: "",
          ...(input.anchor ? { anchor: input.anchor } : {}),
        },
        bots: { ...s.bots, [input.botId]: { ...cur, panelOpen: false, editing: null, peek: null } },
      };
    }),
  setQuickComment: (comment) =>
    set((s) => (s.quick ? { quick: { ...s.quick, comment } } : {})),
  cancelQuick: () => set({ quick: null }),
  addQuickDraft: (comment) => {
    const s = get();
    const q = s.quick;
    if (!q || q.parts.length === 0) return null;
    const cur = s.bots[q.botId] ?? EMPTY_BOT_STATE;
    const text = comment.trim();
    const added: MessageNoteDraft[] = q.parts.map((part, i) => ({
      id: uid(),
      messageId: part.messageId,
      role: part.role,
      excerpt: part.excerpt,
      comment: text,
      start: part.start,
      end: part.end,
      status: "draft",
      seq: s.seq + i,
    }));
    const firstId = added[0].id;
    return (
      set({
        seq: s.seq + added.length,
        quick: null,
        bots: {
          ...s.bots,
          [q.botId]: { ...cur, notes: [...cur.notes, ...added], activeId: firstId, peek: null },
        },
      }),
      firstId
    );
  },
  setActive: (botId, id) => get().patchBot(botId, { activeId: id }),
  openPeek: (botId, ids, index = 0) => {
    if (!ids.length) return;
    const i = Math.max(0, Math.min(index, ids.length - 1));
    get().patchBot(botId, { peek: { ids, index: i }, activeId: ids[i] });
  },
  setPeekIndex: (botId, index) => {
    const peek = get().bots[botId]?.peek;
    if (!peek) return;
    const i = Math.max(0, Math.min(index, peek.ids.length - 1));
    get().patchBot(botId, { peek: { ids: peek.ids, index: i }, activeId: peek.ids[i] ?? null });
  },
  closePeek: (botId) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    if (!cur.peek) return;
    const activeInPeek = !!cur.activeId && cur.peek.ids.includes(cur.activeId);
    get().patchBot(botId, { peek: null, ...(activeInPeek ? { activeId: null } : {}) });
  },
  setComment: (botId, id, comment) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    get().patchBot(botId, {
      notes: cur.notes.map((n) =>
        n.id === id && (n.status === "draft" || n.status === "failed")
          ? { ...n, comment: comment.trim() }
          : n,
      ),
    });
  },
  setPanelOpen: (botId, open) =>
    get().patchBot(botId, {
      panelOpen: open,
      editing: open ? (get().bots[botId]?.editing ?? null) : null,
      // 新打开时清掉上次的当前条并收起单条查看层，列表从第一条开始显示（定位某条仍走 openNotesPanel 带 id）
      ...(open ? { sheet: "half" as const, activeId: null, peek: null } : {}),
    }),
  togglePanel: (botId) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    get().setPanelOpen(botId, !cur.panelOpen);
  },
  setSheet: (botId, sheet) => get().patchBot(botId, { sheet }),
  startEditing: (botId, id) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    const note = cur.notes.find((n) => n.id === id);
    if (!note || note.status === "sending" || note.status === "sent") return;
    get().patchBot(botId, { editing: { id, comment: note.comment }, activeId: id });
  },
  setEditingComment: (botId, comment) =>
    set((s) => {
      const cur = s.bots[botId] ?? EMPTY_BOT_STATE;
      if (!cur.editing) return {};
      return { bots: { ...s.bots, [botId]: { ...cur, editing: { ...cur.editing, comment } } } };
    }),
  cancelEditing: (botId) => get().patchBot(botId, { editing: null }),
  saveEditing: (botId, latest) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    const editing = cur.editing;
    if (!editing) return;
    const notes = cur.notes.map((n) =>
      n.id === editing.id ? { ...n, comment: (latest ?? editing.comment).trim() } : n,
    );
    get().patchBot(botId, { notes, editing: null });
  },
  removeNote: (botId, id) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    let peek = cur.peek;
    if (peek && peek.ids.includes(id)) {
      const ids = peek.ids.filter((x) => x !== id);
      peek = ids.length ? { ids, index: Math.min(peek.index, ids.length - 1) } : null;
    }
    get().patchBot(botId, {
      notes: cur.notes.filter((n) => n.id !== id),
      editing: cur.editing?.id === id ? null : cur.editing,
      activeId: cur.activeId === id ? null : cur.activeId,
      ...(peek !== cur.peek ? { peek } : {}),
    });
  },
  restoreNote: (botId, note, index) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    if (cur.notes.some((n) => n.id === note.id)) return;
    const notes = [...cur.notes];
    notes.splice(Math.max(0, Math.min(index, notes.length)), 0, { ...note });
    get().patchBot(botId, { notes });
  },
  setReply: (botId, text) => get().patchBot(botId, { reply: text }),
  setReplyOpen: (botId, replyOpen) => get().patchBot(botId, { replyOpen }),
  addFiles: (botId, files) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    get().patchBot(botId, {
      files: [...cur.files, ...files.map((file) => ({ id: uid(), file }))],
    });
  },
  removeFile: (botId, id) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    get().patchBot(botId, { files: cur.files.filter((f) => f.id !== id) });
  },
  setSending: (botId, sending) => get().patchBot(botId, { sending }),
  setStatus: (botId, ids, status) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    get().patchBot(botId, {
      notes: cur.notes.map((n) => (ids.includes(n.id) ? { ...n, status } : n)),
    });
  },
  setLastAttempt: (botId, sig, requestId) =>
    get().patchBot(botId, { lastAttempt: requestId ? { sig, requestId } : undefined }),
  commitSent: (botId, sent) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    const ids = new Set(sent.ids);
    get().patchBot(botId, {
      notes: cur.notes.map((n) => (ids.has(n.id) ? { ...n, status: "sent" } : n)),
      reply: cur.reply.trim() === sent.text ? "" : cur.reply,
      replyOpen: false,
      files: [],
      dirs: [],
      sending: false,
      lastAttempt: undefined,
      activeId: null,
      editing: null,
      // 单条查看层指向本次发送的条目时一并收起（已发送不再可编辑）
      peek: cur.peek && cur.peek.ids.some((id) => ids.has(id)) ? null : cur.peek,
      // 手机：发送成功即收起弹层回到普通聊天（桌面固定面板保持打开）
      ...(sent.touch ? { panelOpen: false } : {}),
    });
  },
  restoreAttempt: (botId, sent) => {
    const cur = get().bots[botId] ?? EMPTY_BOT_STATE;
    const ids = new Set(sent.ids);
    get().patchBot(botId, {
      notes: cur.notes.map((n) => (ids.has(n.id) ? { ...n, status: "failed" } : n)),
      reply: cur.reply.trim() === "" ? sent.text : cur.reply,
      sending: false,
    });
  },
}));

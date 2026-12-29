import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent as ReactChangeEvent,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Icon } from "../../../components/Icon";
import { submitOnEnter } from "../../notes/NoteEditor";
import { COMMENT_MAX_CHARS } from "../../notes/noteShared";
import type { Bot, DraftFile } from "../../../types";
import {
  EMPTY_BOT_STATE,
  orderNotes,
  pendingNotes,
  useMessageNotes,
} from "./messageNotesStore";
import { focusChatNote } from "./actions";
import { sendAllChatNotes, sendChatReplyOnly } from "./chatNotesSend";
import { toastNoteDeleted } from "../../notes/noteDelete";

const STATUS_TEXT: Record<string, string> = {
  draft: "草稿",
  sending: "正在发送",
  failed: "发送失败",
  sent: "已发送",
};

function autosize(el: HTMLTextAreaElement | null, max = 120): void {
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, max)}px`;
}

export function ChatNotesPanel({
  bot,
  touch,
  onSent,
}: {
  bot: Bot;
  touch: boolean;
  onSent: () => void;
}) {
  const botId = bot.id;
  const st = useMessageNotes((s) => s.bots[botId] ?? EMPTY_BOT_STATE);
  const asideRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const replyRef = useRef<HTMLTextAreaElement>(null);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const editLoadedRef = useRef<string | null>(null);
  const [typing, setTyping] = useState(false);
  // 手机清单式列表：长意见按条展开（只影响展示，不写状态）
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // 发送失败后把失败条目滚进可视区，保证手机列表里能直接看到「发送失败」提示
  const [failTick, setFailTick] = useState(0);
  const blurTimer = useRef<number | undefined>(undefined);
  const dragRef = useRef<{ y: number; h: number; moved: boolean } | null>(null);

  const ordered = orderNotes(st.notes, bot.messages);
  // 列表只列本次未发（草稿/发送中）与发送失败的批注：已发送的保留原文高亮与历史消息，不再进列表
  const listed = ordered.filter((n) => n.number > 0);
  const count = pendingNotes(st.notes).length;
  const editing = st.editing;
  const activeId = st.activeId;

  // 输入态（软键盘弹起）：铺满可视区上方，列表保留可读高度；失焦延迟退出，让按钮点击前不抖动
  const onFocusCapture = (e: ReactFocusEvent) => {
    window.clearTimeout(blurTimer.current);
    if (e.target instanceof HTMLTextAreaElement) {
      setTyping(true);
      const card = e.target.closest<HTMLElement>("[data-card]");
      if (card) requestAnimationFrame(() => card.scrollIntoView({ block: "nearest" }));
    }
  };
  const onBlurCapture = (e: ReactFocusEvent) => {
    if (!(e.target instanceof HTMLTextAreaElement)) return;
    window.clearTimeout(blurTimer.current);
    blurTimer.current = window.setTimeout(() => {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement && asideRef.current?.contains(active)) return;
      setTyping(false);
    }, 300);
  };
  useEffect(() => () => window.clearTimeout(blurTimer.current), []);

  // 点原文角标/批注条后：把对应卡片滚进列表可视区
  useEffect(() => {
    if (!activeId) return;
    const card = listRef.current?.querySelector<HTMLElement>(`[data-card="${activeId}"]`);
    card?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  useEffect(() => {
    if (!failTick) return;
    listRef.current?.querySelector<HTMLElement>('[data-status="failed"]')?.scrollIntoView({ block: "nearest" });
  }, [failTick]);

  // 编辑态：文字按内容自增；桌面聚焦输入框（手机不主动弹键盘）
  useEffect(() => {
    if (!editing) {
      editLoadedRef.current = null;
      return;
    }
    autosize(editRef.current, 160);
    if (editLoadedRef.current === editing.id) return;
    editLoadedRef.current = editing.id;
    if (!touch) {
      requestAnimationFrame(() => {
        const ta = editRef.current;
        if (!ta) return;
        ta.focus({ preventScroll: true });
        ta.setSelectionRange(ta.value.length, ta.value.length);
      });
    }
  }, [editing, touch]);

  // 整体回复按内容自增
  useEffect(() => {
    autosize(replyRef.current, 96);
  }, [st.reply, st.replyOpen]);

  // 发送全部待发（草稿 + 失败）+ 整体回复 + 附件；发送/失败恢复都在共享动作里，连点不会重复提交
  const sendAll = useCallback(async () => {
    const res = await sendAllChatNotes(bot, { touch, onSent });
    if (res === "failed") setFailTick((n) => n + 1);
  }, [bot, onSent, touch]);

  // 只发整体回复：不带批注的普通消息，发完草稿保留
  const sendReply = useCallback(async () => {
    await sendChatReplyOnly(botId, { touch, onSent });
  }, [botId, onSent, touch]);

  const close = () => useMessageNotes.getState().setPanelOpen(botId, false);

  const onHandleDown = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const aside = asideRef.current;
    if (!aside) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { y: e.clientY, h: aside.offsetHeight, moved: false };
  };
  const onHandleMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    const aside = asideRef.current;
    if (!d || !aside) return;
    const delta = e.clientY - d.y;
    if (!d.moved && Math.abs(delta) < 6) return;
    d.moved = true;
    const host = aside.parentElement?.parentElement ?? aside.parentElement;
    const max = (host?.clientHeight ?? window.innerHeight) * 0.92;
    const nh = Math.max(120, Math.min(max, d.h - delta));
    aside.style.height = `${nh}px`;
    d.h = nh;
  };
  const onHandleUp = () => {
    const d = dragRef.current;
    dragRef.current = null;
    const aside = asideRef.current;
    if (!d || !aside) return;
    aside.style.height = "";
    const host = aside.parentElement?.parentElement ?? aside.parentElement;
    const ah = host?.clientHeight ?? window.innerHeight;
    if (!d.moved) {
      useMessageNotes.getState().setSheet(botId, st.sheet === "full" ? "half" : "full");
    } else if (d.h < ah * 0.4) {
      // 半档为 80%：松手低于半档的一半视为下拉收起，高于半档与全档（92%）中点才切全屏
      close();
    } else {
      useMessageNotes.getState().setSheet(botId, d.h > ah * 0.86 ? "full" : "half");
    }
  };

  const onCardClick = (n: { id: string }) => {
    if (st.editing) return;
    focusChatNote(botId, n.id, { fromList: true });
  };

  const onFilesPicked = (files: FileList | null) => {
    if (!files?.length) return;
    useMessageNotes.getState().addFiles(botId, Array.from(files));
  };

  const removeFile = (f: DraftFile) => useMessageNotes.getState().removeFile(botId, f.id);

  return (
    <aside
      ref={asideRef}
      className={`notesPanel${touch ? ` notesSheet sheet-${st.sheet}` : ""}${typing ? " typing" : ""}`}
      aria-label="批注"
      data-typing={typing ? "1" : "0"}
      onFocusCapture={onFocusCapture}
      onBlurCapture={onBlurCapture}
    >
      {touch && (
        <button
          type="button"
          className="npHandle"
          aria-label={st.sheet === "full" ? "收起批注" : "展开批注"}
          onPointerDown={onHandleDown}
          onPointerMove={onHandleMove}
          onPointerUp={onHandleUp}
          onPointerCancel={() => (dragRef.current = null)}
        >
          <span />
        </button>
      )}
      <div className="npHead">
        <strong>批注</strong>
        <span className="npCount">{count ? (touch ? `${count} 条` : `${count} 条待发`) : ""}</span>
        <span className="grow" />
        <button type="button" className="ib" title="收起批注" aria-label="收起批注" onClick={close}>
          <Icon name="x" />
        </button>
      </div>
      <div className="npList" ref={listRef} data-list={touch ? "a" : undefined}>
        {!listed.length && <div className="npEmpty">没有待发批注</div>}
        {listed.map((n) => {
          const isEditing = editing?.id === n.id;
          const active = activeId === n.id;
          const editable = n.status === "draft" || n.status === "failed";
          const isFailed = n.status === "failed";
          const open = !!expanded[n.id];
          const longComment = Array.from(n.comment).length > 60;
          const acts =
            editable && !isEditing ? (
              <>
                <button
                  type="button"
                  className="ib"
                  title="编辑"
                  aria-label="编辑"
                  onClick={(e) => {
                    e.stopPropagation();
                    useMessageNotes.getState().startEditing(botId, n.id);
                  }}
                >
                  <Icon name="pencil" />
                </button>
                <button
                  type="button"
                  className="ib"
                  title="删除"
                  aria-label="删除"
                  onClick={(e) => {
                    e.stopPropagation();
                    const store = useMessageNotes.getState();
                    const list = store.bots[botId]?.notes ?? [];
                    const index = list.findIndex((item) => item.id === n.id);
                    if (index < 0) return;
                    const removed = { ...list[index] };
                    store.removeNote(botId, n.id);
                    toastNoteDeleted(() => useMessageNotes.getState().restoreNote(botId, removed, index));
                  }}
                >
                  <Icon name="trash-2" />
                </button>
              </>
            ) : null;
          const editBlock = isEditing ? (
            <div className="npEdit" onClick={(e) => e.stopPropagation()}>
              <div className="npEx">{n.excerpt || "整篇"}</div>
              <textarea
                ref={editRef}
                aria-label="意见"
                rows={2}
                maxLength={COMMENT_MAX_CHARS}
                value={editing?.comment ?? ""}
                onChange={(e) => {
                  useMessageNotes.getState().setEditingComment(botId, e.target.value);
                  autosize(e.target, 160);
                }}
                onKeyDown={(e: ReactKeyboardEvent<HTMLTextAreaElement>) =>
                  submitOnEnter(e, () => useMessageNotes.getState().saveEditing(botId, editRef.current?.value))
                }
              />
              <div className="npActs">
                <button
                  type="button"
                  className="secondary"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => useMessageNotes.getState().cancelEditing(botId)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="primary"
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={() => useMessageNotes.getState().saveEditing(botId, editRef.current?.value)}
                >
                  保存
                </button>
              </div>
            </div>
          ) : null;

          // 手机：清单式条目（序号 + 两行原文 + 三行意见，右侧编辑删除，长意见按需展开）
          if (touch) {
            return (
              <div
                key={n.id}
                className={`npItem${active ? " active" : ""}`}
                data-card={n.id}
                data-status={n.status}
                onClick={() => onCardClick(n)}
              >
                <button
                  type="button"
                  className="npTop"
                  aria-label={`定位原文：${n.excerpt || "整篇"}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCardClick(n);
                  }}
                >
                  <span className="npNum">{n.number}</span>
                  <span className="npQ">{n.excerpt || "整篇"}</span>
                </button>
                {acts && (
                  <div className="npItemActs" onClick={(e) => e.stopPropagation()}>
                    {acts}
                  </div>
                )}
                {isEditing ? (
                  editBlock
                ) : (
                  <>
                    <div className={`npC${n.comment ? "" : " none"}${open ? " full" : ""}`}>
                      {n.comment || "只选了原文，未写意见"}
                    </div>
                    {longComment && !open && (
                      <button
                        type="button"
                        className="npMore"
                        onClick={(e) => {
                          e.stopPropagation();
                          setExpanded((prev) => ({ ...prev, [n.id]: true }));
                        }}
                      >
                        展开
                      </button>
                    )}
                    {isFailed && (
                      <div className="npBad">发送失败，可重发</div>
                    )}
                  </>
                )}
              </div>
            );
          }

          return (
            <div
              key={n.id}
              className={`npCard${active ? " active" : ""}`}
              data-card={n.id}
              data-status={n.status}
              onClick={() => onCardClick(n)}
            >
              <div className="npCardHead">
                <span className="npNum">{n.number}</span>
                <span className="npSrc">{n.role === "user" ? "你" : bot.name}</span>
                <span className={`npStatus${n.status === "failed" ? " bad" : ""}`}>
                  {STATUS_TEXT[n.status] ?? n.status}
                </span>
                <span className="grow" />
                {acts}
              </div>
              {isEditing ? (
                editBlock
              ) : (
                <>
                  <div className="npEx">{n.excerpt || "整篇"}</div>
                  <div className={`npComment${n.comment ? "" : " none"}`}>
                    {n.comment || "只选了原文，未写意见"}
                  </div>
                </>
              )}
            </div>
          );
        })}
      </div>
      <div className={`npFoot${touch ? " aFoot" : ""}`}>
        {(touch || st.replyOpen) && (
          <textarea
            ref={replyRef}
            className="npReply"
            aria-label="整体回复"
            placeholder="整体回复"
            rows={1}
            value={st.reply}
            onChange={(e) => {
              useMessageNotes.getState().setReply(botId, e.target.value);
              autosize(e.target, 96);
            }}
          />
        )}
        {st.files.length > 0 && (
          <div className="npFiles">
            {st.files.map((f) => (
              <span key={f.id} className="npFile">
                <Icon name="file" />
                <span className="npFileName">{f.file.name}</span>
                <button
                  type="button"
                  className="ib"
                  aria-label={`移除附件 ${f.file.name}`}
                  onClick={() => removeFile(f)}
                >
                  <Icon name="x" />
                </button>
              </span>
            ))}
          </div>
        )}
        {touch ? (
          <div className="npRow aRow">
            <button
              type="button"
              className="ib npAttach"
              title="添加附件"
              aria-label="添加附件"
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="plus" />
            </button>
            {count > 0 && !!st.reply.trim() && (
              <button
                type="button"
                className="secondary npOnly"
                disabled={st.sending}
                onClick={() => void sendReply()}
              >
                只发回复
              </button>
            )}
            <button
              type="button"
              className="primary"
              disabled={st.sending || (!count && !st.reply.trim())}
              onClick={() => void (count ? sendAll() : sendReply())}
            >
              {st.sending
                ? "正在发送"
                : count
                  ? `合并发送 ${count} 条`
                  : st.reply.trim()
                    ? "发送回复"
                    : "发送"}
            </button>
          </div>
        ) : (
          <div className="npRow">
            <button
              type="button"
              className="secondary"
              aria-pressed={st.replyOpen}
              onClick={() => useMessageNotes.getState().setReplyOpen(botId, !st.replyOpen)}
            >
              整体回复
            </button>
            <button
              type="button"
              className="secondary"
              onClick={() => fileRef.current?.click()}
            >
              <Icon name="plus" />
              <span>附件</span>
            </button>
            <button
              type="button"
              className="primary"
              disabled={!count || st.sending}
              onClick={sendAll}
            >
              {st.sending ? "正在发送" : `发送 ${count} 条`}
            </button>
          </div>
        )}
      </div>
      <input
        ref={fileRef}
        type="file"
        multiple
        hidden
        onChange={(e: ReactChangeEvent<HTMLInputElement>) => {
          onFilesPicked(e.target.files);
          e.target.value = "";
        }}
      />
    </aside>
  );
}

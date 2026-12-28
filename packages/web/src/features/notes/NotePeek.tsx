import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import { COMMENT_MAX_CHARS } from "./noteShared";
import { submitOnEnter } from "./NoteEditor";
import { Icon } from "../../components/Icon";
import type { MenuAnchor } from "../../components/ActionMenu";

export interface NotePeekTab {
  id: string;
  label: string;
}

export interface NotePeekReply {
  preview: string;
  onJumpReply: () => void;
  onJumpMessage: () => void;
}

/**
 * 单条批注弹层（聊天与文档共用）：点高亮/编号直接看这一条的原文与意见，
 * 可编辑、删除，不必先打开批注列表。
 * 桌面贴高亮上方/下方（放不下翻转并 Clamp 在弹层内）；触屏贴底部（打开键盘时贴键盘上沿）。
 * 点外部、按 Esc 或点右上角关闭；由调用方用 key 切换当前条（切换即重置编辑态）。
 */
export function NotePeek({
  excerpt,
  comment,
  statusLabel,
  failed = false,
  editable = false,
  tabs,
  tabId,
  onTab,
  onSave,
  onDelete,
  onClose,
  reply = null,
  dialog,
  touch,
  anchor,
}: {
  excerpt: string;
  comment: string;
  statusLabel?: string;
  failed?: boolean;
  editable?: boolean;
  /** 同一处高亮被多条批注覆盖时的切换（序号） */
  tabs?: NotePeekTab[];
  tabId?: string;
  onTab?: (id: string) => void;
  onSave?: (value: string) => void;
  onDelete?: () => void;
  onClose: () => void;
  reply?: NotePeekReply | null;
  /** 桌面定位参照（聊天是 <main>，文档是查看器对话框） */
  dialog: HTMLElement | null;
  touch: boolean;
  /** 桌面：高亮的客户区矩形（滚动时由调用方更新）；触屏忽略 */
  anchor: MenuAnchor | null;
}) {
  const boxRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const id = useId();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment);
  const [expanded, setExpanded] = useState(false);
  const [kbOpen, setKbOpen] = useState(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const editingRef = useRef(editing);
  editingRef.current = editing;

  // 整篇意见没有原文，评论必填；带原文的允许只选不评
  const required = !excerpt;
  const canSave = !required || !!draft.trim();

  const startEdit = useCallback(() => {
    // 同步渲染出输入框再聚焦：桌面直接可打字，触屏只有用户手势内的聚焦才弹键盘
    flushSync(() => {
      setDraft(comment);
      setEditing(true);
    });
    const ta = taRef.current;
    if (!ta) return;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }, [comment]);

  const cancelEdit = useCallback(() => {
    taRef.current?.blur();
    setDraft(comment);
    setEditing(false);
  }, [comment]);

  const save = useCallback(() => {
    const latest = taRef.current?.value ?? draft;
    if (required && !latest.trim()) return;
    taRef.current?.blur();
    setEditing(false);
    onSave?.(latest.trim());
  }, [draft, onSave, required]);

  // 输入自增高度，超出上限后输入框内部滚动
  useLayoutEffect(() => {
    const ta = taRef.current;
    if (!editing || !ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 160)}px`;
  }, [draft, editing]);

  // 触屏：可视视口被键盘压缩时贴键盘上沿
  useLayoutEffect(() => {
    if (!touch) return;
    const vv = window.visualViewport;
    const syncKb = () => {
      const kb = (vv?.height ?? window.innerHeight) < window.innerHeight - 80;
      setKbOpen(kb);
      // 键盘弹起时贴键盘上沿（可视视口被压缩的部分补到 bottom 上）
      const box = boxRef.current;
      if (!box) return;
      const overlap = kb && vv ? Math.max(0, window.innerHeight - vv.height - (vv.offsetTop || 0)) : 0;
      box.style.bottom = overlap > 0 ? `${Math.round(overlap) + 8}px` : "";
    };
    syncKb();
    vv?.addEventListener("resize", syncKb);
    vv?.addEventListener("scroll", syncKb);
    window.addEventListener("resize", syncKb);
    return () => {
      vv?.removeEventListener("resize", syncKb);
      vv?.removeEventListener("scroll", syncKb);
      window.removeEventListener("resize", syncKb);
    };
  }, [touch]);

  // 桌面贴高亮：按实际高度决定放高亮下方还是上方，并 Clamp 在弹层内
  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box || touch || !anchor || !dialog) return;
    const place = () => {
      if (!box.isConnected || !dialog.isConnected) return;
      const dr = dialog.getBoundingClientRect();
      const h = box.offsetHeight;
      const w = box.offsetWidth;
      const gap = 8;
      const pad = 8;
      const below = dr.bottom - anchor.bottom - gap - pad;
      const above = anchor.top - dr.top - gap - pad;
      const top = below >= h || below >= above ? anchor.bottom + gap : anchor.top - gap - h;
      box.style.top = `${Math.max(pad, Math.min(top - dr.top, dr.height - h - pad))}px`;
      box.style.left = `${Math.max(pad, Math.min((anchor.left + anchor.right) / 2 - w / 2 - dr.left, dr.width - w - pad))}px`;
    };
    place();
    const ro = new ResizeObserver(place);
    ro.observe(box);
    window.addEventListener("resize", place);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor, dialog, touch, editing, tabId, comment, reply?.preview]);

  // 点外部关闭（点高亮/底部入口/列表/确认弹窗时不在这里关，由它们自己处理）；Esc 先退编辑再关
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const box = boxRef.current;
      const t = e.target as Element | null;
      if (!box || !t) return;
      if (box.contains(t)) return;
      if (
        t.closest?.(
          "mark.mk, mark.docMark, .notesDock, .docDock, .notesPanel, .docNotes, .noteQuick, #dialog, #settingsModal",
        )
      )
        return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (
        document.querySelector(
          "#dialog[open], #settingsModal[open], .docSelectMenu:popover-open, .msgMenu:popover-open, .customSelect.open",
        )
      )
        return;
      e.stopPropagation();
      e.preventDefault();
      if (editingRef.current) {
        taRef.current?.blur();
        setDraft(comment);
        setEditing(false);
      } else {
        onCloseRef.current();
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [comment]);

  return (
    <div
      ref={boxRef}
      className={`notePeek${touch ? " touch" : ""}${touch && kbOpen ? " kb-open" : ""}${failed ? " bad" : ""}`}
      role="dialog"
      aria-label="批注"
      data-editing={editing ? "1" : "0"}
    >
      <button
        type="button"
        className="ib pkX"
        title="关闭"
        aria-label="关闭批注"
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => {
          taRef.current?.blur();
          onClose();
        }}
      >
        <Icon name="x" />
      </button>
      <div className="pkBody">
        {tabs && tabs.length > 1 && (
          <div className="pkTabs" role="tablist">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                className={`pkTab${t.id === tabId ? " on" : ""}`}
                aria-selected={t.id === tabId}
                onClick={() => {
                  if (t.id === tabId) return;
                  setEditing(false);
                  setExpanded(false);
                  onTab?.(t.id);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
        {excerpt ? (
          <div
            className={`pkEx${expanded ? " open" : ""}`}
            role="button"
            tabIndex={0}
            aria-expanded={expanded}
            title={expanded ? "收起原文" : "展开原文"}
            onClick={() => setExpanded((v) => !v)}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setExpanded((v) => !v);
              }
            }}
          >
            {excerpt}
          </div>
        ) : (
          <div className="pkEx pkWhole">整篇</div>
        )}
        {editing ? (
          <>
            <label className="pkLabel" htmlFor={id} hidden>
              意见
            </label>
            <textarea
              ref={taRef}
              id={id}
              rows={2}
              required={required}
              placeholder="写下你的意见或问题"
              aria-label="意见"
              maxLength={COMMENT_MAX_CHARS}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e: ReactKeyboardEvent<HTMLTextAreaElement>) => submitOnEnter(e, save)}
            />
          </>
        ) : (
          <>
            <div className={`pkComment${comment ? "" : " none"}`}>
              {comment || "只选了原文，未写意见"}
            </div>
            {reply && (
              <div className="pkReply">
                <span className="pkReplyText">{reply.preview}</span>
                <div className="pkLinks">
                  <button type="button" className="quiet" onClick={reply.onJumpReply}>
                    查看回复
                  </button>
                  <button type="button" className="quiet" onClick={reply.onJumpMessage}>
                    在对话中查看
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
      <div className="pkFoot">
        {editing ? (
          <>
            <span className="grow" />
            <button
              type="button"
              className="secondary"
              onPointerDown={(e) => e.preventDefault()}
              onClick={cancelEdit}
            >
              取消
            </button>
            <button
              type="button"
              className="primary"
              disabled={!canSave}
              onPointerDown={(e) => e.preventDefault()}
              onClick={save}
            >
              保存
            </button>
          </>
        ) : (
          <>
            {!!statusLabel && <span className={`pkStatus${failed ? " bad" : ""}`}>{statusLabel}</span>}
            <span className="grow" />
            {editable && onDelete && (
              <button
                type="button"
                className="secondary pkDel"
                onPointerDown={(e) => e.preventDefault()}
                onClick={onDelete}
              >
                删除
              </button>
            )}
            {editable && (
              <button
                type="button"
                className="primary"
                onPointerDown={(e) => e.preventDefault()}
                onClick={startEdit}
              >
                编辑
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

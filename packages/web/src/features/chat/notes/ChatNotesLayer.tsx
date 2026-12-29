import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import type { Bot } from "../../../types";
import type { MenuAnchor } from "../../../components/ActionMenu";
import { Icon } from "../../../components/Icon";
import { NotePeek } from "../../notes/NotePeek";
import { QuickNoteEditor } from "../../notes/QuickNoteEditor";
import { EXCERPT_MAX_CHARS, NOTES_SEND_MAX, isTouchLayout } from "../../notes/noteShared";
import { useAppStore } from "../../../store/appStore";
import { selectionParts, type MessageSelectionPart } from "./selection";
import {
  EMPTY_BOT_STATE,
  orderNotes,
  useMessageNotes,
  type OrderedNote,
} from "./messageNotesStore";
import { closeNotesPanel, findMarkForNote } from "./actions";
import { ChatNotesPanel } from "./ChatNotesPanel";
import { toastNoteDeleted } from "../../notes/noteDelete";

/** 选区悬浮条与选区的间距 */
const GAP = 8;

interface Picked {
  parts: MessageSelectionPart[];
  /** 主段（第一段） */
  messageId: string;
  role: "user" | "bot";
  start: number;
  end: number;
  /** 各段原文拼接，用于复制按钮 */
  excerpt: string;
  rect: MenuAnchor;
  /** 选区落在同一个气泡里时记下气泡范围，用于把操作条摆在选区所在的这条消息内 */
  bubble: MenuAnchor | null;
}

function rectAnchor(r: DOMRect): MenuAnchor {
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}

const toast = (msg: string) => useAppStore.getState().showToast(msg);

function hostMain(el: HTMLElement | null): HTMLElement | null {
  return (el?.parentElement as HTMLElement | null) ?? null;
}

/**
 * 聊天页的消息批注浮层（挂在 <main> 内，与消息流/输入框同一坐标系）：
 * - 选区悬浮条「复制｜批注」：桌面与移动共用同一条（PC 原位选字后的操作条），都紧贴选区并优先落在
 *   选区所在气泡内，避免看起来贴到相邻消息；长按菜单在有选区时也直接给「批注」；
 * - 就近编辑器：桌面贴选区，移动贴键盘上沿（常驻取消/完成）；
 * - 单条查看层：点原文高亮/角标直接弹出这一条的原文与意见，可编辑、删除（不先打开列表）；
 * - 批注列表：桌面右侧栏，移动底部弹层（只在主动点「查看批注 (N)」时打开）。
 */
export function ChatNotesLayer({ bot, onSent }: { bot: Bot; onSent: () => void }) {
  const botId = bot.id;
  const quick = useMessageNotes((s) => (s.quick && s.quick.botId === botId ? s.quick : null));
  const panelOpen = useMessageNotes((s) => s.bots[botId]?.panelOpen ?? false);
  const peek = useMessageNotes((s) => s.bots[botId]?.peek ?? null);
  const notesAll = useMessageNotes((s) => s.bots[botId]?.notes ?? EMPTY_BOT_STATE.notes);
  const orderedNotes = useMemo(() => orderNotes(notesAll, bot.messages), [notesAll, bot.messages]);
  const peekList = peek
    ? peek.ids
        .map((id) => orderedNotes.find((n) => n.id === id))
        .filter((n): n is OrderedNote => !!n)
    : [];
  const peekNote = peek ? (peekList[Math.min(peek.index, Math.max(0, peekList.length - 1))] ?? null) : null;
  const [peekAnchor, setPeekAnchor] = useState<MenuAnchor | null>(null);
  const [touch, setTouch] = useState(isTouchLayout);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [barStyle, setBarStyle] = useState<{ top: number; left: number; dock: boolean } | null>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const barStyleRef = useRef(barStyle);
  barStyleRef.current = barStyle;
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  // 打开编辑器前记录的原文锚点（滚动位置 + 当时可见高度），收起后等可视区恢复再滚回去
  const anchorRef = useRef<{ messageId: string; topInLog: number; logH: number } | null>(null);

  useEffect(() => {
    const on = () => setTouch(isTouchLayout());
    window.addEventListener("resize", on);
    window.matchMedia("(hover: none) and (pointer: coarse)").addEventListener?.("change", on);
    return () => {
      window.removeEventListener("resize", on);
      window.matchMedia("(hover: none) and (pointer: coarse)").removeEventListener?.("change", on);
    };
  }, []);

  const clearPicked = useCallback(() => {
    setPicked(null);
    setBarStyle(null);
  }, []);

  // 选文捕获：桌面与移动任意可批注消息（移动端系统选字后同样出「复制｜批注」）
  useEffect(() => {
    let timer: number | undefined;
    const run = () => {
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        setPicked(null);
        return;
      }
      const st = useMessageNotes.getState();
      if (st.quick && st.quick.botId === botId) {
        setPicked(null);
        return;
      }
      const bs = st.bots[botId] ?? EMPTY_BOT_STATE;
      if (bs.editing) {
        setPicked(null);
        return;
      }
      const captured = selectionParts(bot.messages);
      if (!captured) {
        setPicked(null);
        return;
      }
      if (captured.clipped) toast(`原文最多 ${EXCERPT_MAX_CHARS} 字，已取前段`);
      const range = sel.getRangeAt(0);
      const rect = rectAnchor(range.getBoundingClientRect());
      const elOf = (n: Node): Element | null =>
        n.nodeType === Node.TEXT_NODE ? n.parentElement : (n as Element);
      const bubbleEl = elOf(range.startContainer)?.closest<HTMLElement>(".bubble") ?? null;
      const bubbleEnd = elOf(range.endContainer)?.closest<HTMLElement>(".bubble") ?? null;
      const bubble = bubbleEl && bubbleEl === bubbleEnd ? rectAnchor(bubbleEl.getBoundingClientRect()) : null;
      const first = captured.parts[0];
      const prev = pickedRef.current;
      const sig = captured.parts.map((p) => `${p.messageId}:${p.start}:${p.end}`).join("|");
      if (
        prev &&
        prev.parts.map((p) => `${p.messageId}:${p.start}:${p.end}`).join("|") === sig &&
        prev.rect.top === rect.top &&
        prev.rect.left === rect.left
      ) {
        return;
      }
      setPicked({
        parts: captured.parts,
        messageId: first.messageId,
        role: first.role,
        start: first.start,
        end: first.end,
        excerpt: captured.excerpt,
        rect,
        bubble,
      });
    };
    const onSel = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(run, touch ? 160 : 80);
    };
    document.addEventListener("selectionchange", onSel);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("selectionchange", onSel);
    };
  }, [bot.messages, botId, touch]);

  // 滚动/尺寸变化：选区位置失效则收起入口（不让它停在错误位置），并重算停靠
  useEffect(() => {
    const log = document.getElementById("log");
    const onScroll = () => {
      if (pickedRef.current) clearPicked();
      else if (barStyleRef.current) setBarStyle(null);
    };
    const onResize = () => {
      if (!pickedRef.current) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) {
        clearPicked();
        return;
      }
      setPicked((p) => (p ? { ...p, rect: rectAnchor(sel.getRangeAt(0).getBoundingClientRect()) } : p));
    };
    log?.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      log?.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, [clearPicked]);

  // 悬浮条摆放（桌面与移动同一套）：紧贴选区上方/下方，并优先落在选区所在气泡内，
  // 避免操作条跨出气泡后看起来贴在相邻消息；上下都放不下时退回底部入口上方
  const place = useCallback(() => {
    const bar = barRef.current;
    const host = hostMain(layerRef.current);
    const p = pickedRef.current;
    if (!bar || !host || !p) return;
    const ar = host.getBoundingClientRect();
    const h = bar.offsetHeight;
    const w = bar.offsetWidth;
    const safe = parseFloat(getComputedStyle(host).getPropertyValue("--safe-b")) || 0;
    const minTop = ar.top + 6;
    const maxBottom = ar.bottom - 6;
    let bottomLimit = ar.bottom - safe;
    const composer = document.getElementById("composer");
    if (composer) {
      const cs = getComputedStyle(composer);
      if (cs.display !== "none" && composer.offsetHeight >= 4) {
        bottomLimit = Math.min(bottomLimit, composer.getBoundingClientRect().top);
      }
    }
    // 有待发批注时底部入口浮在输入框上方：选区操作条不能压住「查看批注 (N)／发送」
    const dock = host.querySelector<HTMLElement>(".notesDock");
    if (dock) bottomLimit = Math.min(bottomLimit, dock.getBoundingClientRect().top);
    const sel = p.rect;
    // 候选位置统一用客户区坐标算，落样式时再换回相对 main 的坐标
    const left = Math.max(8, Math.min((sel.left + sel.right) / 2 - w / 2 - ar.left, ar.width - w - 8));
    const absLeft = ar.left + left;
    // 不遮选区本身（含 4px 容差）；其余只避开主区域上下沿与底部输入框/待发入口
    const hitsSel = (top: number) =>
      absLeft < sel.right + 4 && absLeft + w > sel.left - 4 && top < sel.bottom + 4 && top + h > sel.top - 4;
    const fits = (top: number) =>
      top >= minTop + 4 && top + h <= maxBottom - 4 && top + h <= bottomLimit + 0.5 && !hitsSel(top);
    const aboveTop = sel.top - GAP - h;
    const belowTop = sel.bottom + GAP;
    const aboveFits = fits(aboveTop);
    const belowFits = fits(belowTop);
    const bubble = p.bubble;
    const aboveInBubble = !!bubble && aboveTop >= bubble.top - 2;
    const belowInBubble = !!bubble && belowTop + h <= bubble.bottom + 2;
    let chosen: { top: number; dock: boolean } | null = null;
    if (aboveFits && aboveInBubble) {
      chosen = { top: aboveTop, dock: false };
    } else if (belowFits && belowInBubble) {
      chosen = { top: belowTop, dock: false };
    } else if (aboveFits || belowFits) {
      // 选区在气泡首/末行：气泡内放不下时，优先朝气泡内空间更大的一侧（首行放下方、末行放上方）
      const preferAbove = bubble ? sel.top - bubble.top > bubble.bottom - sel.bottom : true;
      chosen = preferAbove
        ? { top: aboveFits ? aboveTop : belowTop, dock: false }
        : { top: belowFits ? belowTop : aboveTop, dock: false };
    } else {
      const dockTop = bottomLimit - 10 - h;
      if (fits(dockTop)) chosen = { top: dockTop, dock: true };
    }
    if (!chosen) {
      setBarStyle(null);
      return;
    }
    const top = chosen.top - ar.top;
    setBarStyle((prev) => {
      if (prev && prev.top === top && prev.left === left && prev.dock === chosen!.dock) return prev;
      return { top, left, dock: chosen!.dock };
    });
  }, [touch]);

  useLayoutEffect(() => {
    if (!picked) {
      setBarStyle(null);
      return;
    }
    place();
  }, [picked, place]);

  // 移动键盘/可视区变化时重排
  useEffect(() => {
    const on = () => {
      if (pickedRef.current) place();
    };
    window.visualViewport?.addEventListener("resize", on);
    return () => window.visualViewport?.removeEventListener("resize", on);
  }, [place]);

  const copyPicked = useCallback(() => {
    const p = pickedRef.current;
    if (!p) return;
    const done = () => {
      window.getSelection()?.removeAllRanges();
      clearPicked();
      toast("已复制");
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(p.excerpt).then(done, () => fallbackCopy(p.excerpt, done));
    } else fallbackCopy(p.excerpt, done);
  }, [clearPicked]);

  const startQuick = useCallback(() => {
    const p = pickedRef.current;
    if (!p) return;
    const log = document.getElementById("log");
    const body = document.querySelector<HTMLElement>(
      `#messages article[data-id="${p.messageId}"] .msgBody`,
    );
    anchorRef.current =
      log && body
        ? {
            messageId: p.messageId,
            topInLog: body.getBoundingClientRect().top - log.getBoundingClientRect().top,
            logH: log.clientHeight,
          }
        : null;
    const st = useMessageNotes.getState();
    flushSync(() => {
      st.openQuick({
        botId,
        parts: p.parts,
        anchor: touch ? undefined : p.rect,
      });
    });
    window.getSelection()?.removeAllRanges();
    clearPicked();
    requestAnimationFrame(() => {
      layerRef.current?.querySelector<HTMLTextAreaElement>(".notesQuick textarea")?.focus({ preventScroll: true });
    });
  }, [botId, clearPicked, touch]);

  // 移动端编辑器打开期间：把原文锚点留在键盘上方可见处（键盘遮住下半屏时向上滚）
  const keepAnchorVisible = useCallback(() => {
    const a = anchorRef.current;
    const box = layerRef.current?.querySelector<HTMLElement>(".notesQuick");
    const log = document.getElementById("log");
    if (!a || !box || !log) return;
    const body = document.querySelector<HTMLElement>(
      `#messages article[data-id="${a.messageId}"] .msgBody`,
    );
    if (!body) return;
    const sr = log.getBoundingClientRect();
    const boxR = box.getBoundingClientRect();
    const er = body.getBoundingClientRect();
    // 可见带：消息区上沿到编辑器上沿之间
    const topBound = sr.top;
    const bottomBound = Math.min(boxR.top, sr.bottom) - 12;
    const avail = bottomBound - topBound;
    if (avail > 20) {
      if (er.height <= avail) {
        // 原文块能完整放进可见带：整块露出，靠上留少量上下文
        const desiredTop = topBound + Math.min(12, Math.max(0, avail - er.height));
        if (Math.abs(er.top - desiredTop) > 1) log.scrollTop += er.top - desiredTop;
      } else if (er.bottom > bottomBound) {
        log.scrollTop += er.bottom - bottomBound;
      } else if (er.top < topBound) {
        log.scrollTop += er.top - topBound;
      }
    } else if (er.bottom > bottomBound) {
      log.scrollTop += er.bottom - bottomBound;
    }
  }, []);

  // 长按菜单打开编辑器（未经过选区悬浮条）：记下原文锚点，收起后按它回正滚动位置
  useLayoutEffect(() => {
    if (!quick || !touch || anchorRef.current) return;
    const log = document.getElementById("log");
    const body = document.querySelector<HTMLElement>(
      `#messages article[data-id="${quick.messageId}"] .msgBody`,
    );
    if (log && body) {
      anchorRef.current = {
        messageId: quick.messageId,
        topInLog: body.getBoundingClientRect().top - log.getBoundingClientRect().top,
        logH: log.clientHeight,
      };
    }
  }, [quick, touch]);

  // 编辑器打开时：键盘/尺寸变化或输入自增都保持锚点可见
  useLayoutEffect(() => {
    if (!quick || !touch) return;
    const box = layerRef.current?.querySelector<HTMLElement>(".notesQuick");
    let raf = 0;
    const schedule = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        keepAnchorVisible();
      });
    };
    const vv = window.visualViewport;
    vv?.addEventListener("resize", schedule);
    vv?.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    const ro = box ? new ResizeObserver(schedule) : null;
    if (box) ro?.observe(box);
    schedule();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv?.removeEventListener("resize", schedule);
      vv?.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      ro?.disconnect();
    };
  }, [quick, touch, keepAnchorVisible]);

  // 编辑器收起后：等可视区（键盘）恢复原高度，再把原文滚回收起前的位置（误差 ≤2px）
  const wasQuick = useRef(false);
  const restoreRaf = useRef(0);
  useEffect(() => {
    const open = !!quick;
    if (wasQuick.current && !open && touch) {
      const a = anchorRef.current;
      anchorRef.current = null;
      if (a) {
        const start = performance.now();
        let stable = 0;
        cancelAnimationFrame(restoreRaf.current);
        const step = () => {
          restoreRaf.current = 0;
          const log = document.getElementById("log");
          if (!log) return;
          const settled = Math.abs(log.clientHeight - a.logH) <= 2;
          const timedOut = performance.now() - start > 900;
          if (!settled && !timedOut) {
            restoreRaf.current = requestAnimationFrame(step);
            return;
          }
          const body = document.querySelector<HTMLElement>(
            `#messages article[data-id="${a.messageId}"] .msgBody`,
          );
          if (!body) return;
          const nowTop = body.getBoundingClientRect().top - log.getBoundingClientRect().top;
          const delta = nowTop - a.topInLog;
          if (Math.abs(delta) > 0.5) {
            // 可能同时发生滚动锚定调整：逐帧回调到原位（稳定 3 帧或最多再等 600ms）
            log.scrollTop += delta;
            if (settled) stable = 0;
          } else if (settled) {
            stable += 1;
          }
          if ((stable < 3 || Math.abs(delta) > 0.5) && performance.now() - start < 1600) {
            restoreRaf.current = requestAnimationFrame(step);
          }
        };
        restoreRaf.current = requestAnimationFrame(step);
      }
    }
    wasQuick.current = open;
  }, [quick, touch]);
  useEffect(() => () => cancelAnimationFrame(restoreRaf.current), []);

  // 单条查看层跟着高亮走：滚动消息流时更新锚点，滚出可视区就收起（桌面贴高亮用，触屏贴底部不看锚点）
  const peekId = peekNote?.id ?? null;
  useEffect(() => {
    if (!peekId) {
      setPeekAnchor(null);
      return;
    }
    const log = document.getElementById("log");
    const measure = () => {
      const el = findMarkForNote(peekId);
      if (!el || !log) return;
      const r = el.getBoundingClientRect();
      const lr = log.getBoundingClientRect();
      if (r.bottom < lr.top + 4 || r.top > lr.bottom - 4) {
        useMessageNotes.getState().closePeek(botId);
        return;
      }
      setPeekAnchor({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    };
    measure();
    let raf = 0;
    const on = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(measure);
    };
    log?.addEventListener("scroll", on, { passive: true });
    window.addEventListener("resize", on);
    window.visualViewport?.addEventListener("resize", on);
    return () => {
      cancelAnimationFrame(raf);
      log?.removeEventListener("scroll", on);
      window.removeEventListener("resize", on);
      window.visualViewport?.removeEventListener("resize", on);
    };
  }, [peekId, botId]);

  // 批注编辑器/面板/单条层打开时 Esc 逐层收起（优先于 App 的全局 Esc，弹窗确认时不拦截）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("#dialog[open], #settingsModal[open], .customSelect.open")) return;
      const st = useMessageNotes.getState();
      const cur = st.bots[botId] ?? EMPTY_BOT_STATE;
      if (st.quick && st.quick.botId === botId) {
        (document.activeElement as HTMLElement | null)?.blur?.();
        st.cancelQuick();
      } else if (cur.peek) {
        st.closePeek(botId);
      } else if (cur.editing) {
        st.cancelEditing(botId);
      } else if (cur.panelOpen) {
        closeNotesPanel(botId);
      } else return;
      e.preventDefault();
      e.stopPropagation();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [botId]);

  const submitQuick = useCallback(
    (latest: string) => {
      const st = useMessageNotes.getState();
      const bs = st.bots[botId] ?? EMPTY_BOT_STATE;
      if (bs.notes.length + (st.quick?.parts.length ?? 1) > NOTES_SEND_MAX) {
        toast(`一次最多批注 ${NOTES_SEND_MAX} 处`);
        return;
      }
      st.addQuickDraft(latest);
    },
    [botId],
  );

  return (
    <div className="notesLayer" ref={layerRef}>
      {picked && (
        <div
          ref={barRef}
          className="notesSelbar"
          role="toolbar"
          aria-label="选文操作"
          data-dock={barStyle?.dock ? "1" : undefined}
          style={
            barStyle
              ? { top: barStyle.top, left: barStyle.left, visibility: "visible" }
              : { visibility: "hidden" }
          }
          onMouseDown={(e) => e.preventDefault()}
        >
          <button
            type="button"
            onPointerDown={(e) => e.preventDefault()}
            onClick={copyPicked}
          >
            <Icon name="copy" />
            <span>复制</span>
          </button>
          <button
            type="button"
            onPointerDown={(e) => e.preventDefault()}
            onClick={startQuick}
          >
            <Icon name="pencil" />
            <span>批注</span>
          </button>
        </div>
      )}
      {quick && (
        <QuickNoteEditor
          excerpt={quick.excerpt}
          value={quick.comment}
          onChange={(v) => useMessageNotes.getState().setQuickComment(v)}
          onSubmit={submitQuick}
          onCancel={() => useMessageNotes.getState().cancelQuick()}
          dialog={touch ? null : hostMain(layerRef.current)}
          touch={touch}
          anchor={touch ? null : quick.anchor}
          className="notesQuick"
        />
      )}
      {peekNote && (
        <NotePeek
          key={peekNote.id}
          excerpt={peekNote.excerpt}
          comment={peekNote.comment}
          statusLabel={
            peekNote.number > 0
              ? peekNote.status === "failed"
                ? "发送失败"
                : peekNote.status === "sending"
                  ? "正在发送"
                  : ""
              : "已发送"
          }
          failed={peekNote.status === "failed"}
          editable={peekNote.status === "draft" || peekNote.status === "failed"}
          tabs={
            peekList.length > 1
              ? peekList.map((n) => ({ id: n.id, label: n.number > 0 ? String(n.number) : "已发" }))
              : undefined
          }
          tabId={peekNote.id}
          onTab={(id) => {
            const i = peekList.findIndex((n) => n.id === id);
            if (i >= 0) useMessageNotes.getState().setPeekIndex(botId, i);
          }}
          onSave={(value) => useMessageNotes.getState().setComment(botId, peekNote.id, value)}
          onDelete={() => {
            const store = useMessageNotes.getState();
            const list = store.bots[botId]?.notes ?? [];
            const index = list.findIndex((n) => n.id === peekNote.id);
            if (index < 0) return;
            const removed = { ...list[index] };
            store.removeNote(botId, peekNote.id);
            toastNoteDeleted(() => useMessageNotes.getState().restoreNote(botId, removed, index));
          }}
          onClose={() => useMessageNotes.getState().closePeek(botId)}
          dialog={touch ? null : hostMain(layerRef.current)}
          touch={touch}
          anchor={touch ? null : peekAnchor}
        />
      )}
      {panelOpen && <ChatNotesPanel bot={bot} touch={touch} onSent={onSent} />}
    </div>
  );
}

function fallbackCopy(text: string, done: () => void): void {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
    done();
  } catch {
    toast("复制失败");
  }
}

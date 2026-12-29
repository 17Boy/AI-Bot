import { useAppStore, currentBot } from "../../store/appStore";
import { Icon } from "../../components/Icon";
import { ChatHeader } from "./ChatHeader";
import { ChatComposer } from "./ChatComposer";
import { MessageLog } from "./MessageLog";
import { useChatScroll, useFileIntake } from "./useChatUi";
import { useMessageNotes } from "./notes/messageNotesStore";
import { ChatNotesLayer } from "./notes/ChatNotesLayer";
import { exitNotesMode, openNotesPanel } from "./notes/actions";
import { sendAllChatNotes } from "./notes/chatNotesSend";
import { isTouchLayout } from "../notes/noteShared";

export function ChatView() {
  const bot = useAppStore(currentBot) ?? null;
  const servers = useAppStore((s) => s.servers);
  const messages = bot?.messages || [];
  // 已经在跑但还没拿到第一条文字：消息区需要看到 Bot 在等。
  // 末尾已有 Bot 消息时由那条消息自己的头像承担，不再额外挂一个等待头像。
  // 看搜索跳转得到的历史窗口时不挂等待头像：正在跑的回复属于最新窗口。
  const lastMessage = messages[messages.length - 1];
  const waiting =
    !!bot &&
    !bot.hasNewer &&
    bot.status === "running" &&
    !messages.some((m) => m.streaming) &&
    !(lastMessage && lastMessage.role === "bot");
  const { logRef, onScroll, follow, atBottom, hasNew, scrollToBottom } =
    useChatScroll(bot, messages, lastMessage, waiting);
  const returnToLatest = useAppStore((s) => s.returnToLatest);
  const restoreBot = useAppStore((s) => s.restoreBot);
  const dragActive = useFileIntake(bot?.archivedAt ? null : bot);
  const backToLatest = () => {
    if (!bot) return;
    follow();
    if (bot.hasNewer) void returnToLatest(bot.id);
    else scrollToBottom();
  };
  const botId = bot?.id;
  const notesMode = useMessageNotes((s) => (botId ? (s.bots[botId]?.mode ?? false) : false));
  const selBlocked = useMessageNotes((s) => (botId ? (s.bots[botId]?.selBlocked ?? false) : false));
  const pendingNotes = useMessageNotes((s) =>
    botId ? (s.bots[botId]?.notes ?? []).filter((n) => n.status !== "sent").length : 0,
  );
  const notesPanelOpen = useMessageNotes((s) => (botId ? (s.bots[botId]?.panelOpen ?? false) : false));
  const quickOpen = useMessageNotes((s) => !!s.quick && s.quick.botId === botId);
  const peekOpen = useMessageNotes((s) => (botId ? !!s.bots[botId]?.peek : false));
  const notesSending = useMessageNotes((s) => (botId ? (s.bots[botId]?.sending ?? false) : false));
  // 底部入口：有待发批注且没在看列表/写意见时出现；手机单条查看层占着底部时让位。
  // 两个入口分开：「查看批注 (N)」主动打开列表；「发送」一键把全部待发 + 整体回复 + 附件合发，不要求预览或确认。
  const showDock = !!bot && pendingNotes > 0 && !notesPanelOpen && !quickOpen && !(peekOpen && isTouchLayout());
  const onNotesSent = () => {
    follow();
    if (bot?.hasNewer) void returnToLatest(bot.id);
    else scrollToBottom();
  };

  return (
    <main className={notesMode ? "notes-mode" : undefined}>
      <ChatHeader bot={bot} />
      {bot && notesMode && (
        <div className="notesModeBar" role="status">
          <Icon name="pencil" />
          <span className="notesModeText grow">
            {selBlocked
              ? "这里放不下入口，滚动后再选"
              : "批注模式"}
          </span>
          <button type="button" className="secondary" onClick={() => exitNotesMode(bot.id)}>
            退出
          </button>
        </div>
      )}
      <MessageLog
        bot={bot}
        servers={servers}
        messages={messages}
        waiting={waiting}
        logRef={logRef}
        onScroll={onScroll}
        onReturnToLatest={backToLatest}
      />
      {bot && !atBottom && messages.length > 0 && (
        <div className="jumpWrap">
          <button
            type="button"
            className={bot.hasNewer ? "ib jumpBottom jumpLabel" : "ib jumpBottom"}
            title={bot.hasNewer ? "回到最新" : "回到底部"}
            aria-label={bot.hasNewer ? "回到最新" : "回到底部"}
            onClick={backToLatest}
          >
            <Icon name="arrow-down" />
            {bot.hasNewer && bot.unseenMessages ? (
              <span className="jumpLabelText">有新消息</span>
            ) : null}
            {hasNew && <span className="jumpDot" aria-hidden="true" />}
          </button>
        </div>
      )}
      <div id="dropOverlay" hidden={!dragActive}>
        <Icon name="upload" />
        <span>{bot ? `松开添加到 ${bot.name}` : "松开添加"}</span>
      </div>
      {bot && showDock && (
        <div className="notesDock" id="notesDock">
          <button type="button" className="secondary notesDockView" onClick={() => openNotesPanel(bot.id)}>
            {`查看批注 (${pendingNotes})`}
          </button>
          <button
            type="button"
            className="primary notesDockSend"
            disabled={notesSending}
            onClick={() => void sendAllChatNotes(bot, { touch: isTouchLayout(), onSent: onNotesSent })}
          >
            发送
          </button>
        </div>
      )}
      {bot?.archivedAt ? (
        <div id="archivedBar" className="archivedBar">
          <span className="grow">{bot.inheritPending ? "已归档 · 历史只读 · 继承有更新" : "已归档 · 历史只读"}</span>
          <button type="button" className="secondary" onClick={() => void restoreBot(bot.id)}>
            恢复 Bot
          </button>
        </div>
      ) : (
        <ChatComposer bot={bot} onBeforeSend={follow} />
      )}
      {bot && (
        <ChatNotesLayer bot={bot} onSent={onNotesSent} />
      )}
    </main>
  );
}

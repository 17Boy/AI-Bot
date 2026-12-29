import { useState, type MouseEvent } from "react";
import { useAppStore } from "../../store/appStore";
import { absoluteUrl } from "../../api/client";
import { Icon } from "../../components/Icon";
import { locateBot, serverRef } from "../../store/helpers";
import type { DraftQuote, MessageQuote, QuotedAttachment } from "../../types";

/** 紧凑引用列表默认展示的条数，其余折叠为展开入口 */
const VISIBLE_QUOTES = 3;

function authorLabel(role: MessageQuote["role"]): string {
  return role === "user" ? "你" : "Bot";
}

/** 引用里最多显示的图片缩略张数，其余折叠成 +N */
const VISIBLE_THUMBS = 3;

/** 图片缩略图地址：本机上传的附件带记录 id，按当前服务器重建受控 URL；外部/无 id 的不显示缩略图 */
function thumbUrl(att: QuotedAttachment, botId: string, server: Parameters<typeof absoluteUrl>[0] | null): string {
  if (!server || att.kind !== "image" || !att.id) return "";
  return absoluteUrl(server, `/api/bots/${botId}/files/${att.id}`);
}

/** 引用项里的附件摘要：图片显示可辨认的缩略图（最多 3 张 + 张数），其余显示图标与名称/数量 */
function attachmentSummary(quote: MessageQuote, botId: string, server: Parameters<typeof absoluteUrl>[0] | null) {
  const attachments = quote.attachments ?? [];
  if (attachments.length === 0) return null;
  const images = attachments.filter((att) => thumbUrl(att, botId, server) !== "");
  if (images.length > 0) {
    const shown = images.slice(0, VISIBLE_THUMBS);
    const rest = images.length - shown.length;
    return (
      <span className="quoteAttach">
        <span className="quoteThumbs">
          {shown.map((att) => (
            <img
              key={att.id || att.path}
              className="quoteThumb"
              src={thumbUrl(att, botId, server)}
              alt={att.name}
              title={att.name}
              loading="lazy"
            />
          ))}
          {rest > 0 && <span className="quoteThumbMore">{`+${rest}`}</span>}
        </span>
        {attachments.length > images.length && (
          <span className="quoteFile" title={attachments.map((att) => att.name).join("、")}>
            <Icon name="file-text" />
            <span className="quoteFileName">
              {attachments.length - images.length === 1
                ? attachments.find((att) => thumbUrl(att, botId, server) === "")?.name
                : `${attachments.length - images.length} 个附件`}
            </span>
          </span>
        )}
      </span>
    );
  }
  if (attachments.length === 1) {
    const att = attachments[0];
    return (
      <span className="quoteFile">
        <Icon name={att.kind === "dir" ? "folder" : "file-text"} />
        <span className="quoteFileName">{att.name}</span>
      </span>
    );
  }
  return (
    <span className="quoteFile" title={attachments.map((att) => att.name).join("、")}>
      <Icon name="file-text" />
      <span className="quoteFileName">{attachments.length} 个附件</span>
    </span>
  );
}

/**
 * 输入区与已发气泡共用的紧凑引用列表：每项一行作者 + 摘要或附件名/数量，默认前三项、余项可展开；
 * 每项可单独跳到原消息（正在拖选文字时不跳）；草稿另有逐项移除与整体清空。
 */
export function QuoteList({
  quotes,
  botId,
  editable = false,
  locked = false,
  onRemove,
  onClear,
}: {
  quotes: ((MessageQuote | DraftQuote) & { attachmentPath?: string })[];
  botId: string;
  editable?: boolean;
  /** 发送期间锁定编辑：移除与清空按钮禁用 */
  locked?: boolean;
  onRemove?: (index: number) => void;
  onClear?: () => void;
}) {
  const jumpToMessage = useAppStore((s) => s.jumpToMessage);
  const server = useAppStore((s) => locateBot(s, botId)?.server ?? null);
  const [expanded, setExpanded] = useState(false);
  if (quotes.length === 0) return null;
  const shown = expanded ? quotes : quotes.slice(0, VISIBLE_QUOTES);
  const hidden = quotes.length - shown.length;

  const jump = (quote: MessageQuote) => {
    if (!quote.id || quote.id.startsWith("stream:")) return;
    void jumpToMessage(botId, quote.id);
  };

  const row = (quote: MessageQuote, index: number) => {
    const content = (
      <>
        <span className="quoteWho">{authorLabel(quote.role)}</span>
        {quote.text && <span className="quoteText quoteItemText">{quote.text}</span>}
        {attachmentSummary(quote, botId, server ? serverRef(server) : null)}
      </>
    );
    const remove = editable && onRemove ? (
      <button
        type="button"
        className="ib quoteRemove"
        title="移除引用"
        disabled={locked}
        onClick={(e: MouseEvent) => {
          e.stopPropagation();
          onRemove(index);
        }}
      >
        <Icon name="x" />
      </button>
    ) : null;
    if (!quote.id) {
      return (
        <div className="quoteItem" key={index} data-quote-index={index}>
          {content}
          {remove}
        </div>
      );
    }
    return (
      <div
        className="quoteItem clickable"
        role="button"
        tabIndex={0}
        title="跳转到原消息"
        key={index}
        data-quote-id={quote.id}
        data-quote-index={index}
        onClick={(e) => {
          // 正在卡片内拖选文字时不触发跳转
          const selection = window.getSelection();
          if (
            selection &&
            !selection.isCollapsed &&
            selection.toString() &&
            selection.anchorNode &&
            e.currentTarget.contains(selection.anchorNode)
          )
            return;
          jump(quote);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            jump(quote);
          }
        }}
      >
        {content}
        {remove}
      </div>
    );
  };

  return (
    <div className="quote quoteList">
      <div className="quoteHead">
        <span className="quoteWho">
          {quotes.length > 1 ? `引用 ${quotes.length} 条` : "引用"}
        </span>
        {editable && onClear && (
          <button
            type="button"
            className="ib quoteClear"
            title="取消全部引用"
            disabled={locked}
            onClick={onClear}
          >
            <Icon name="x" />
          </button>
        )}
      </div>
      {shown.map((quote, index) => row(quote, index))}
      {hidden > 0 && (
        <button
          type="button"
          className="quoteMore"
          onClick={() => setExpanded(true)}
        >
          展开其余 {hidden} 条
        </button>
      )}
      {expanded && quotes.length > VISIBLE_QUOTES && (
        <button
          type="button"
          className="quoteMore"
          onClick={() => setExpanded(false)}
        >
          收起
        </button>
      )}
    </div>
  );
}

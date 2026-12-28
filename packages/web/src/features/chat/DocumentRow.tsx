import { Icon } from "../../components/Icon";
import type { MessageView, PreviewItem, PreviewSource } from "../../types";
import { messageTodoSource } from "../todos/todos";
import { TodoMark } from "../todos/TodoMark";

/** 文档消息的查看器条目：内联正文与图片映射，来源为整条文档消息（不是附件） */
export function documentPreviewItem(
  message: MessageView,
  serverId: string,
  botId: string,
): PreviewItem | null {
  if (!message.document) return null;
  const source = messageTodoSource(serverId, botId, message);
  const previewSource: PreviewSource | undefined = source
    ? {
        serverId: source.serverId,
        botId: source.botId,
        role: source.role,
        messageId: source.messageId,
      }
    : undefined;
  return {
    url: "",
    kind: "text",
    name: message.text.trim() || "文档",
    document: message.document,
    ...(previewSource ? { source: previewSource } : {}),
  };
}

/** 文档消息行：沿用 Markdown 附件行的外观与交互，不展示目录/下载等无意义文件操作 */
export function DocumentRow({
  message,
  serverId,
  botId,
  onOpenViewer,
  onReply,
}: {
  message: MessageView;
  serverId: string;
  botId: string;
  onOpenViewer: (items: PreviewItem[], index: number) => void;
  onReply: (() => void) | null;
}) {
  const item = documentPreviewItem(message, serverId, botId);
  if (!item) return null;
  const source = messageTodoSource(serverId, botId, message);
  const open = () => onOpenViewer([item], 0);
  return (
    <div className="row file docFile">
      <button
        type="button"
        className="fileOpen"
        title={item.name}
        onClick={open}
      >
        <Icon name="file-text" />
        <span className="grow">{item.name}</span>
      </button>
      {source && <TodoMark source={source} removable />}
      {onReply && (
        <button
          type="button"
          className="ib fileAction"
          title="引用回复"
          aria-label="引用回复"
          onClick={onReply}
        >
          <Icon name="reply" />
        </button>
      )}
      <button
        type="button"
        className="ib fileAction"
        title="预览"
        aria-label="预览"
        onClick={open}
      >
        <Icon name="eye" />
      </button>
    </div>
  );
}

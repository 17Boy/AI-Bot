import { useAppStore } from "../../store/appStore";
import { hasUsableModelNotice } from "../../lib/utils";
import { Icon } from "../../components/Icon";
import { QuoteList } from "./QuoteList";
import type { Bot, DraftQuote } from "../../types";

export function ComposerNotice({ bot }: { bot: Bot | null }) {
  const setPanel = useAppStore((s) => s.setPanel);
  if (!bot || !hasUsableModelNotice(bot)) return null;
  return (
    <button
      type="button"
      className="composerNotice"
      onClick={() => setPanel("models")}
    >
      <Icon name="cpu" />
      <span className="grow">未配置可用模型，无法回复</span>
      <span>去配置</span>
      <Icon name="chevron-right" />
    </button>
  );
}

export function ComposerQuote({
  bot,
  quotes,
}: {
  bot: Bot | null;
  quotes: DraftQuote[] | undefined;
}) {
  const removeBotQuote = useAppStore((s) => s.removeBotQuote);
  const clearBotQuotes = useAppStore((s) => s.clearBotQuotes);
  if (!bot || !quotes?.length) return null;
  return (
    <div className="composerQuote">
      <QuoteList
        quotes={quotes}
        botId={bot.id}
        editable
        locked={!!bot.sending}
        onRemove={(index) => removeBotQuote(bot.id, index)}
        onClear={() => clearBotQuotes(bot.id)}
      />
    </div>
  );
}

export function ComposerToolbar({
  canSend,
  uploading,
  locked,
  onAttach,
  onSend,
}: {
  canSend: boolean;
  uploading: boolean;
  locked?: boolean;
  onAttach: () => void;
  onSend: (trusted: boolean) => void | Promise<void>;
}) {
  return (
    <div className="composerTools">
      <button
        className="ib"
        title="添加附件"
        disabled={uploading || locked}
        onClick={onAttach}
      >
        <Icon name="plus" />
      </button>
      <span className="composerHint">
        {uploading ? "正在发送附件" : "Enter 发送 · Shift + Enter 换行"}
      </span>
      <span className="grow" />
      <button
        className="ib"
        id="send"
        title="发送"
        disabled={!canSend}
        onClick={(e) => void onSend(e.nativeEvent.isTrusted)}
      >
        <Icon name="arrow-up" />
      </button>
    </div>
  );
}

import { useAppStore } from "../store/appStore";
import { useMessageNotes } from "../features/chat/notes/messageNotesStore";
import { useDocNotes } from "../features/viewer/docNotes";

/**
 * 桌面壳更新桥：
 * - 只在本机 Electron 窗口存在 `window.sbotDesktop` 时生效；
 * - 响应主进程发起的草稿查询（只回是否有未发内容，不上传草稿内容）；
 * - 把主进程返回的命令结果与失败核验结果用现有 toast 反馈（成功更新不通知）。
 */
export function computeDesktopDraftState(): { hasDraft: boolean } {
  const app = useAppStore.getState();
  let hasDraft = false;
  for (const server of app.servers) {
    for (const bot of server.bots) {
      if (
        (bot.draft || "").trim() ||
        (bot.draftFiles?.length ?? 0) > 0 ||
        (bot.draftDirs?.length ?? 0) > 0 ||
        (bot.draftQuotes?.length ?? 0) > 0 ||

        bot.sending ||
        bot.uploading
      ) {
        hasDraft = true;
      }
    }
  }

  const notes = useMessageNotes.getState();
  if (notes.quick || Object.values(notes.bots).some((b) =>
    b.sending ||
    !!b.editing ||
    b.notes.some((n) => n.status !== "sent") ||
    !!b.reply.trim() ||
    b.files.length > 0 ||
    b.dirs.length > 0
  )) {
    hasDraft = true;
  }

  const doc = useDocNotes.getState();
  if (
    doc.quick ||
    doc.editing ||
    Object.values(doc.notes).some((list) => list.some((item) => item.status !== "sent")) ||
    Object.values(doc.reply).some((text) => (text || "").trim().length > 0)
  ) {
    hasDraft = true;
  }

  return { hasDraft };
}

export function installDesktopUpdateBridge(): void {
  const bridge = window.sbotDesktop;
  if (!bridge) return;
  bridge.onUpdateCommandResult?.((result) => {
    if (result?.message) useAppStore.getState().showToast(result.message);
  });
  bridge.onUpdateResult?.((result) => {
    if (result?.ok === false && result?.message) useAppStore.getState().showToast(result.message);
  });
  bridge.onDraftStateQuery?.((queryId) => {
    const state = computeDesktopDraftState();
    bridge.replyDraftState?.(queryId, state);
  });
}

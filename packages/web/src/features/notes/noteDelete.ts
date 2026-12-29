import { useAppStore } from "../../store/appStore";

/** 删除批注不弹确认：直接删，用 5 秒短时「撤销」兜住误触（聊天/文档、列表/单条层共用） */
export function toastNoteDeleted(undo: () => void): void {
  useAppStore.getState().showToast("已删除批注", { label: "撤销", run: undo });
}

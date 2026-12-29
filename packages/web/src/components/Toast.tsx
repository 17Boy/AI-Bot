import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useAppStore } from "../store/appStore";

export function Toast() {
  const toast = useAppStore((s) => s.toast);
  const action = useAppStore((s) => s.toastAction);
  const hideToast = useAppStore((s) => s.hideToast);
  const viewer = useAppStore((s) => s.viewer);
  const ref = useRef<HTMLDivElement>(null);
  // 文档查看器是 showModal 的 dialog（顶层）：toast 挂在它内部，保证「撤销」等操作不被模态层拦截
  const host = viewer ? (document.getElementById("viewer") ?? document.body) : document.body;

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    try {
      if (toast) el.showPopover();
      else if (el.matches(":popover-open")) el.hidePopover();
    } catch {
      // Popover API not available; CSS fallback still shows text.
    }
  }, [toast, host]);

  return createPortal(
    <div id="toast" role="status" popover="manual" ref={ref}>
      {toast && <span>{toast}</span>}
      {toast && action && (
        <button
          type="button"
          className="toastUndo"
          onClick={() => {
            const run = action.run;
            hideToast();
            run();
          }}
        >
          {action.label}
        </button>
      )}
    </div>,
    host,
  );
}

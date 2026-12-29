const bridge = window.sbotPower;
const status = document.getElementById("status");
const count = document.getElementById("count");
const skip = document.getElementById("skip");

function paint(state) {
  const phase = state?.phase;
  if (phase === "counting") {
    status.textContent = "本机将在倒计时结束后关机";
    count.textContent = String(Math.max(0, Math.ceil(Number(state.secondsLeft) || 0)));
  } else if (phase === "stopped") {
    status.textContent = "已中止";
    count.textContent = "";
  } else if (phase === "skipped") {
    status.textContent = "已跳过本时段";
    count.textContent = "";
  } else {
    status.textContent = "";
    count.textContent = "";
  }
}

bridge?.onState?.(paint);

skip.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  bridge?.skip?.();
});

// 首帧绘制完成后再确认可见，主进程据此才开始完整倒计时。
requestAnimationFrame(() => {
  requestAnimationFrame(() => bridge?.ready?.());
});
setInterval(() => bridge?.heartbeat?.(), 1000);

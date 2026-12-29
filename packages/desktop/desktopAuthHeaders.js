/**
 * 桌面私有头注入决策（纯函数，不依赖 Electron，便于隔离自测）。
 *
 * 只做两件事：
 * 1. 既有的本机后端 HTTP 请求（origin 完全等于 baseOrigin）：附桌面私有头（行为不变）。
 * 2. 渲染层对本机后端聊天订阅的 WS（仅 ws://本机 host:port/api/watch）：当请求来自可信主窗口
 *    webContents 时附同一个桌面私有头——渲染层拿不到凭据、URL 与日志里也不出现。
 * 其他外站、其他端口、其他路径、wss、非可信来源一律不附；缺 token 时什么都不做。
 */
export const DESKTOP_TOKEN_HEADER = "x-sbot-desktop-token";

export function desktopAuthHeadersFor(details, { desktopToken, baseOrigin, trustedWebContentsId }) {
  const headers = { ...(details.requestHeaders || {}) };
  if (!desktopToken) return headers;
  let url;
  try {
    url = new URL(details.url);
  } catch {
    return headers;
  }
  if (url.origin === baseOrigin) {
    headers[DESKTOP_TOKEN_HEADER] = desktopToken;
    return headers;
  }
  const wsOrigin = baseOrigin.replace(/^http/, "ws");
  const trusted =
    typeof trustedWebContentsId === "number" && details.webContentsId === trustedWebContentsId;
  if (
    url.protocol === "ws:" &&
    url.origin === wsOrigin &&
    url.pathname === "/api/watch" &&
    trusted
  ) {
    headers[DESKTOP_TOKEN_HEADER] = desktopToken;
  }
  return headers;
}

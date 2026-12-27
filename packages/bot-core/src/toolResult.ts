/** Bot / Worker 工具的共用返回形状：成功输出文本，失败带 `isError` 与中文前缀。 */

import { errMessage } from "./util.ts";

/** `control.terminate`：本轮工具结果全部要求终止时，Pi Durable 直接结算本轮、不再请求模型。 */
export type ToolResult = {
  output: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  control?: { terminate?: boolean };
};

export function ok(text: string, control?: ToolResult["control"]): ToolResult {
  return { output: [{ type: "text", text }], ...(control ? { control } : {}) };
}

export function fail(error: unknown): ToolResult {
  return { output: [{ type: "text", text: `错误：${errMessage(error)}` }], isError: true };
}

/** 静默结束本轮：不产生消息、不再请求模型；工具失败时不得使用。 */
export function silentFinish(): ToolResult {
  return ok("已静默结束本轮。", { terminate: true });
}

/** 成功派工且调用方声明本轮无需再说话时，让本轮直接结束（失败结果不终止）。 */
export function endTurnIf(requested: boolean | undefined, result: ToolResult): ToolResult {
  if (!requested || result.isError) return result;
  return { ...result, control: { ...result.control, terminate: true } };
}

/** 结构化日志与凭据脱敏。 */

/** 凭据脱敏规则：命中部分替换为 [redacted]，保留字段名/前导字面以便定位 */
const SECRET_PATTERNS: Array<[RegExp, (match: string, g1: string | undefined) => string]> = [
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, () => "[redacted]"],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, () => "Bearer [redacted]"],
  [/("?(?:apiKey|api_key|access_token|refresh_token|access|refresh)"?\s*[:=]\s*)"[^"]*"/gi, (_m, g1) => `${g1}"[redacted]"`],
  // URL 查询串里的 key/token/secret（供应商错误常把请求 URL 带进详情）
  [/([?&](?:api[_-]?key|key|token|access[_-]?token|secret)=)[^&#\s"']+/gi, (_m, g1) => `${g1}[redacted]`],
  // 未加引号的 x-api-key / api_key: xxx / token=xxx 形式
  [/((?:x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token)\s*[:=]\s*)[^\s",}]+/gi, (_m, g1) => `${g1}[redacted]`],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, replace] of SECRET_PATTERNS) out = out.replace(re, (m, g1: string | undefined) => replace(m, g1));
  return out;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Logger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

function safeValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (value instanceof Error) return { name: value.name, message: redact(String(value.message)) };
  if (typeof value === "string") return redact(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  try {
    return JSON.parse(redact(JSON.stringify(value)));
  } catch {
    return redact(String(value));
  }
}

export function createLogger(base: Record<string, unknown>): Logger {
  const emit = (level: LogLevel, message: string, fields?: Record<string, unknown>) => {
    const line: Record<string, unknown> = { ts: new Date().toISOString(), level, ...base, msg: redact(message) };
    if (fields) {
      for (const [k, v] of Object.entries(fields)) {
        const safe = safeValue(v);
        if (safe !== undefined) line[k] = safe;
      }
    }
    const text = JSON.stringify(line);
    if (level === "error") console.error(text);
    else if (level === "warn") console.warn(text);
    else console.log(text);
  };
  return {
    debug: (m, f) => emit("debug", m, f),
    info: (m, f) => emit("info", m, f),
    warn: (m, f) => emit("warn", m, f),
    error: (m, f) => emit("error", m, f),
  };
}

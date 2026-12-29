/**
 * 空闲关机纯策略：配置校验、时段计算与后端活动快照判定。
 * 不依赖 Electron，便于在隔离环境用假时钟与假快照验证。
 */

export const POWER_DEFAULT_CONFIG = {
  enabled: false,
  start: "22:00",
  end: "07:00",
  idleMinutes: 10,
  skippedPeriod: "",
  attemptedPeriod: "",
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MIN_IDLE_MINUTES = 1;
const MAX_IDLE_MINUTES = 1440;

function minutesOf(value) {
  const [h, m] = value.split(":");
  return Number(h) * 60 + Number(m);
}

function localDateKey(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

function addDays(date, days) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function parseClockTime(value) {
  if (typeof value !== "string") return null;
  if (!TIME_RE.test(value)) return null;
  return minutesOf(value);
}

/** 校验并规范化配置；非法输入整份拒绝，不武装任何一部分。 */
export function validatePowerConfig(raw) {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "config_not_object" };
  if (typeof raw.enabled !== "boolean") return { ok: false, reason: "enabled_not_boolean" };
  const start = parseClockTime(raw.start);
  const end = parseClockTime(raw.end);
  if (start === null) return { ok: false, reason: "start_invalid" };
  if (end === null) return { ok: false, reason: "end_invalid" };
  if (start === end) return { ok: false, reason: "range_empty" };
  if (!Number.isInteger(raw.idleMinutes) || raw.idleMinutes < MIN_IDLE_MINUTES || raw.idleMinutes > MAX_IDLE_MINUTES) {
    return { ok: false, reason: "idle_minutes_invalid" };
  }
  if (raw.idleMinutes * 60 > Number.MAX_SAFE_INTEGER) return { ok: false, reason: "idle_overflow" };
  if (typeof raw.skippedPeriod !== "string") return { ok: false, reason: "skipped_invalid" };
  if (typeof raw.attemptedPeriod !== "string") return { ok: false, reason: "attempted_invalid" };
  return {
    ok: true,
    reason: "",
    config: {
      enabled: raw.enabled,
      start: raw.start,
      end: raw.end,
      idleMinutes: raw.idleMinutes,
      skippedPeriod: raw.skippedPeriod,
      attemptedPeriod: raw.attemptedPeriod,
    },
  };
}

/** 读取配置失败或非法时退回默认（默认关、不武装）。 */
export function normalizePowerConfig(raw) {
  const validated = validatePowerConfig(raw);
  if (!validated.ok) return { ...POWER_DEFAULT_CONFIG };
  return validated.config;
}

/** 当前本地时段 [起, 止)；结束早于开始视为跨午夜，相等已在配置校验拒绝。 */
export function powerPeriodFor(now, config) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return null;
  const start = parseClockTime(config?.start);
  const end = parseClockTime(config?.end);
  if (start === null || end === null || start === end) return null;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const crossMidnight = end < start;
  let startDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (crossMidnight) {
    if (nowMinutes >= start) {
      // 起点在今天的该时段
    } else if (nowMinutes < end) {
      // 已过午夜，仍属于昨天开始的时段
      startDay = addDays(startDay, -1);
    } else {
      return null;
    }
  } else if (!(nowMinutes >= start && nowMinutes < end)) {
    return null;
  }
  const startMs = dayStart(startDay) + start * 60_000;
  const endDay = addDays(startDay, crossMidnight ? 1 : 0);
  const endMs = dayStart(endDay) + end * 60_000;
  if (now.getTime() < startMs || now.getTime() >= endMs) return null;
  return {
    key: `${localDateKey(startDay)}|${config.start}|${config.end}`,
    startMs,
    endMs,
  };
}

/** 系统空闲秒数门槛；config 已校验，换算不会溢出。 */
export function requiredIdleSeconds(config) {
  return config.idleMinutes * 60;
}

function isNonNegativeSafeInteger(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 后端关机活动快照是否可判定为空闲：任何字段缺失、类型不对或查询失败均不放行。 */
export function isPowerSnapshotIdle(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return false;
  if (snapshot.idle !== true) return false;
  if (typeof snapshot.generation !== "string" || snapshot.generation.length === 0) return false;
  if (!isNonNegativeSafeInteger(snapshot.activitySeq)) return false;
  if (!Array.isArray(snapshot.bots)) return false;
  return snapshot.bots.every((bot) => {
    if (!bot || typeof bot !== "object") return false;
    if (bot.error) return false;
    return (
      bot.rootBusy === false &&
      isNonNegativeSafeInteger(bot.queuedSubmissions) &&
      bot.queuedSubmissions === 0 &&
      isNonNegativeSafeInteger(bot.runningWorkers) &&
      bot.runningWorkers === 0 &&
      isNonNegativeSafeInteger(bot.activeTasks) &&
      bot.activeTasks === 0 &&
      bot.compactionActive === false &&
      isNonNegativeSafeInteger(bot.schedulerPending) &&
      bot.schedulerPending === 0 &&
      isNonNegativeSafeInteger(bot.routineDue) &&
      bot.routineDue === 0
    );
  });
}

export { MAX_IDLE_MINUTES, MIN_IDLE_MINUTES };

/** 汇聚事件是否属于本机后端；带 serverId 的远程事件一律不参与本机空闲判定。 */
export function isPowerLocalEvent(serverId, localServerId) {
  if (serverId === undefined || serverId === null || serverId === "") return true;
  if (typeof serverId !== "string" || typeof localServerId !== "string" || !localServerId) return false;
  return serverId === localServerId;
}

/** 唤醒/解锁后是否已重新累计满清醒空闲时长；null 表示尚未发生唤醒，不做额外等待。 */
export function isPowerAwakeReady(nowMono, awakeSinceMono, requiredSeconds) {
  if (awakeSinceMono === null || awakeSinceMono === undefined) return true;
  return typeof awakeSinceMono === "number" && nowMono - awakeSinceMono >= requiredSeconds * 1000;
}

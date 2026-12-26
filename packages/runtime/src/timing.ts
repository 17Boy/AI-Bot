/**
 * 响应耗时统计：按轮记录少量时间点，读到统计时与逐请求用量事实关联后聚合。
 * 见 docs/用量统计.md「响应耗时」。只记时间戳与归属，不存正文、token 与累计总量；
 * 写入失败不影响模型请求与业务。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type {
  UsageRange,
  UsageSourceFilter,
  UsageTimingDispatch,
  UsageTimingMedian,
  UsageTimingRow,
  UsageTimingSamples,
  UsageTimingSummary,
} from "@sbot/protocol";
import { usageRangeBounds, type UsageRequestFact } from "./usage.ts";

export type TurnSource = "bot" | "worker";

/** 一轮（Bot 主会话的一次运行，或 Worker anchor 的一次提交到结算）的耗时事实 */
interface TurnRecord {
  id: string;
  conversationId: string;
  source: TurnSource;
  /** 后端收到用户消息的时刻（无则视为不可测，不参与该段） */
  receivedAt?: number;
  /** 输入纳入运行、开始排队的时刻 */
  admittedAt?: number;
  /** 运行开始 */
  startedAt: number;
  /** 首个模型文本增量 */
  firstDeltaAt?: number;
  /** 首个用户可见回复（Bot 主会话首次投影出可见正文；Worker 取首个增量） */
  firstVisibleAt?: number;
  endedAt?: number;
  /** 期间观测到阻塞压缩 */
  blockingCompaction?: boolean;
  status: "running" | "completed" | "no_reply" | "failed" | "aborted" | "unmeasured";
  failureReason?: string;
}

interface DispatchRecord {
  id: string;
  conversationId: string;
  createdAt: number;
}

type TimingLine =
  | ({ t: "turn" } & TurnRecord)
  | ({ t: "dispatch" } & DispatchRecord);
type PersistedTurn = TurnRecord & { t: "turn" };
type PersistedDispatch = DispatchRecord & { t: "dispatch" };

export interface BeginTurnInput {
  conversationId: string;
  source: TurnSource;
  startedAt: number;
  receivedAt?: number;
  admittedAt?: number;
}

export interface EndTurnInput {
  endedAt: number;
  /** 失败/中止原因；无则由是否有首个可见回复判定 completed / no_reply */
  failed?: { status: "failed" | "aborted"; reason?: string };
}

export class TimingStore {
  private turns: TurnRecord[] = [];
  private dispatches: DispatchRecord[] = [];
  private active = new Map<string, TurnRecord>();
  private queuedInputs: Array<{ receivedAt?: number; admittedAt: number }> = [];
  private loaded = false;

  constructor(private readonly filePath: string) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  load(): void {
    this.turns = [];
    this.dispatches = [];
    this.active.clear();
    this.queuedInputs = [];
    let text = "";
    try {
      text = fs.readFileSync(this.filePath, "utf8");
    } catch {
      this.loaded = true;
      return;
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      let parsed: TimingLine;
      try {
        parsed = JSON.parse(line) as TimingLine;
      } catch {
        continue;
      }
      if (!parsed || typeof parsed.id !== "string") continue;
      if (parsed.t === "turn") {
        const rest = parsed as PersistedTurn;
        if (!Number.isFinite(rest.startedAt)) continue;
        const turn: TurnRecord = { ...rest };
        if (turn.status === "running") turn.status = "unmeasured"; // 未正常收尾的轮次不当作有效样本
        this.turns.push(turn);
      } else if (parsed.t === "dispatch") {
        const rest = parsed as PersistedDispatch;
        if (!Number.isFinite(rest.createdAt) || typeof rest.conversationId !== "string") continue;
        this.dispatches.push({ ...rest });
      }
    }
    this.loaded = true;
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load();
  }

  private append(line: TimingLine): void {
    try {
      fs.appendFileSync(this.filePath, JSON.stringify(line) + "\n", "utf8");
    } catch {
      /* 耗时统计写入失败不应影响业务 */
    }
  }

  /** 直接开始的轮次（空闲时用户消息已由本次提交起轮） */
  beginTurn(input: BeginTurnInput): void {
    this.ensureLoaded();
    const existing = this.active.get(input.conversationId);
    if (existing) {
      // 运行边界可能先于提交返回被观测到：把精确的接收/接纳时刻并入同一轮，不重复计时
      if (existing.receivedAt === undefined && input.receivedAt !== undefined) existing.receivedAt = input.receivedAt;
      if (existing.admittedAt === undefined && input.admittedAt !== undefined) existing.admittedAt = input.admittedAt;
      if (input.startedAt < existing.startedAt) existing.startedAt = input.startedAt;
      return;
    }
    const record: TurnRecord = {
      id: crypto.randomUUID(),
      conversationId: input.conversationId,
      source: input.source,
      startedAt: input.startedAt,
      ...(input.receivedAt !== undefined ? { receivedAt: input.receivedAt } : {}),
      ...(input.admittedAt !== undefined ? { admittedAt: input.admittedAt } : {}),
      status: "running",
    };
    this.active.set(input.conversationId, record);
  }

  /** 排队中的输入：运行边界被观测到时取最早的一条配对给新轮 */
  queueInput(input: { receivedAt?: number; admittedAt: number }): void {
    this.queuedInputs.push(input);
  }

  /** 运行边界被观测到（Bot 主会话新 run 或 Worker 提交）；已有活动轮时忽略 */
  beginObservedTurn(input: Omit<BeginTurnInput, "receivedAt" | "admittedAt">): void {
    if (this.active.has(input.conversationId)) return;
    // 排队输入按接纳时刻 FIFO：新轮取最早一条，其余同批输入视为同一轮
    const queued = this.queuedInputs.shift();
    this.queuedInputs = [];
    this.beginTurn({
      ...input,
      ...(queued?.receivedAt !== undefined ? { receivedAt: queued.receivedAt } : {}),
      ...(queued ? { admittedAt: queued.admittedAt } : {}),
    });
  }

  activeOf(conversationId: string): boolean {
    return this.active.has(conversationId);
  }

  noteFirstDelta(conversationId: string, at: number): void {
    const turn = this.active.get(conversationId);
    if (!turn || turn.firstDeltaAt !== undefined) return;
    turn.firstDeltaAt = at;
    // Worker 的回复只在本会话内可见，首增量即首个有效回复
    if (turn.source === "worker" && turn.firstVisibleAt === undefined) turn.firstVisibleAt = at;
  }

  noteFirstVisible(conversationId: string, at: number): void {
    const turn = this.active.get(conversationId);
    if (!turn || turn.firstVisibleAt !== undefined) return;
    turn.firstVisibleAt = at;
  }

  noteBlockingCompaction(conversationId: string): void {
    const turn = this.active.get(conversationId);
    if (turn) turn.blockingCompaction = true;
  }

  endTurn(conversationId: string, input: EndTurnInput): void {
    const turn = this.active.get(conversationId);
    if (!turn) return;
    this.active.delete(conversationId);
    const status: TurnRecord["status"] = input.failed
      ? input.failed.status === "aborted"
        ? "aborted"
        : "failed"
      : turn.firstVisibleAt !== undefined
        ? "completed"
        : "no_reply";
    const final: TurnRecord = {
      ...turn,
      endedAt: input.endedAt,
      status,
      ...(input.failed?.reason ? { failureReason: input.failed.reason } : {}),
    };
    this.turns.push(final);
    this.append({ t: "turn", ...final });
  }

  recordDispatch(workerId: string, createdAt: number): void {
    this.ensureLoaded();
    const record: DispatchRecord = { id: workerId, conversationId: workerId, createdAt };
    this.dispatches.push(record);
    this.append({ t: "dispatch", ...record });
  }

  /** 关闭或重开前收尾所有活动轮：未正常结束的轮次记为不可测，不参与分段中位数 */
  flush(endedAt: number): void {
    for (const conversationId of [...this.active.keys()]) {
      const turn = this.active.get(conversationId);
      if (!turn) continue;
      this.active.delete(conversationId);
      const final: TurnRecord = { ...turn, endedAt, status: "unmeasured" };
      this.turns.push(final);
      this.append({ t: "turn", ...final });
    }
  }

  /** 读统计：轮次按 provider/model 聚合，请求数、用量未知数来自逐请求记录的同一组事实 */
  async query(
    range: UsageRange,
    now: Date,
    source: UsageSourceFilter,
    provider: string,
    requests: UsageRequestFact[],
  ): Promise<UsageTimingSummary> {
    this.ensureLoaded();
    const bounds = usageRangeBounds(
      range,
      now,
      requests.map((item) => ({ sentAt: new Date(item.sentAt).toISOString() })),
    );
    const start = bounds.start.getTime();
    const end = bounds.end.getTime();
    const requestsByConversation = new Map<string, UsageRequestFact[]>();
    for (const item of requests) {
      if (!item.conversationId) continue;
      const list = requestsByConversation.get(item.conversationId) ?? [];
      list.push(item);
      requestsByConversation.set(item.conversationId, list);
    }

    const rows = new Map<string, Accumulator>();
    const overall = new Accumulator("all", "");
    const turnWindow = (turn: TurnRecord): UsageRequestFact[] => {
      const list = requestsByConversation.get(turn.conversationId) ?? [];
      const from = turn.startedAt;
      const to = turn.endedAt ?? Number.POSITIVE_INFINITY;
      return list.filter((item) => item.sentAt >= from && item.sentAt <= to);
    };

    for (const turn of this.turns) {
      if (turn.startedAt < start || turn.startedAt >= end) continue;
      if (source !== "all" && turn.source !== source) continue;
      const related = turnWindow(turn);
      const model = pickModelRequest(related);
      if (provider && model?.provider !== provider) continue;
      overall.addTurn(turn, related);
      if (model) hostRow(rows, model.provider, model.model).addTurn(turn, related);
    }

    const dispatchMs = this.dispatchDurations(start, end, requestsByConversation);
    return {
      rows: [...rows.values()].map((acc) => acc.finish()).sort((a, b) => b.runs - a.runs),
      overall: overall.finish(),
      dispatch: medianOf(dispatchMs),
    };
  }

  private dispatchDurations(
    start: number,
    end: number,
    requestsByConversation: Map<string, UsageRequestFact[]>,
  ): number[] {
    const values: number[] = [];
    for (const dispatch of this.dispatches) {
      if (dispatch.createdAt < start || dispatch.createdAt >= end) continue;
      const first = (requestsByConversation.get(dispatch.conversationId) ?? [])
        .map((item) => item.sentAt)
        .filter((at) => at >= dispatch.createdAt)
        .sort((a, b) => a - b)[0];
      if (first === undefined) continue;
      values.push(first - dispatch.createdAt);
    }
    return values;
  }
}

/** 行的聚合器：各段独立取中位数，另记轮次与请求计数 */
class Accumulator {
  runs = 0;
  requests = 0;
  unknownRequests = 0;
  replied = 0;
  noReply = 0;
  failed = 0;
  unmeasured = 0;
  private readonly values = new Map<keyof UsageTimingMedian, number[]>();

  constructor(readonly provider: string, readonly model: string) {}

  addTurn(turn: TurnRecord, related: UsageRequestFact[]): void {
    this.runs += 1;
    this.requests += related.length;
    this.unknownRequests += related.filter((item) => item.unknown).length;
    if (turn.status === "no_reply") this.noReply += 1;
    else if (turn.status === "failed" || turn.status === "aborted") this.failed += 1;
    else if (turn.status === "unmeasured" || turn.endedAt === undefined) this.unmeasured += 1;
    else this.replied += 1;

    const push = (key: keyof UsageTimingMedian, value: number | undefined) => {
      if (value === undefined || !Number.isFinite(value) || value < 0) return;
      const list = this.values.get(key) ?? [];
      list.push(value);
      this.values.set(key, list);
    };
    if (turn.endedAt !== undefined) push("turn", turn.endedAt - turn.startedAt);
    if (turn.receivedAt !== undefined) {
      push("recvToRun", turn.startedAt - turn.receivedAt);
      if (turn.admittedAt !== undefined) push("batch", turn.admittedAt - turn.receivedAt);
    }
    const first = firstRequestAt(turn, related);
    if (first !== undefined) push("prep", first - turn.startedAt);
    if (turn.firstDeltaAt !== undefined) push("firstDelta", turn.firstDeltaAt - turn.startedAt);
    if (turn.firstVisibleAt !== undefined) push("firstVisible", turn.firstVisibleAt - turn.startedAt);
  }

  finish(): UsageTimingRow {
    const median: UsageTimingMedian = {};
    const samples: UsageTimingSamples = {
      recvToRun: 0,
      batch: 0,
      prep: 0,
      firstDelta: 0,
      firstVisible: 0,
      turn: 0,
    };
    for (const [key, list] of this.values) {
      median[key] = medianValue(list);
      samples[key] = list.length;
    }
    return {
      provider: this.provider,
      model: this.model,
      runs: this.runs,
      requests: this.requests,
      unknownRequests: this.unknownRequests,
      replied: this.replied,
      noReply: this.noReply,
      failed: this.failed,
      unmeasured: this.unmeasured,
      median,
      samples,
    };
  }
}

function hostRow(rows: Map<string, Accumulator>, provider: string, model: string): Accumulator {
  const key = `${provider}/${model}`;
  let acc = rows.get(key);
  if (!acc) {
    acc = new Accumulator(provider, model);
    rows.set(key, acc);
  }
  return acc;
}

/** 轮次归属模型：优先首次生成请求，没有生成请求时取任一首个请求 */
function pickModelRequest(related: UsageRequestFact[]): UsageRequestFact | undefined {
  let fallback: UsageRequestFact | undefined;
  for (const item of related) {
    if (item.kind === "generation") return item;
    fallback ??= item;
  }
  return fallback;
}

function firstRequestAt(turn: TurnRecord, related: UsageRequestFact[]): number | undefined {
  let first: number | undefined;
  for (const item of related) {
    if (item.sentAt < turn.startedAt) continue;
    if (first === undefined || item.sentAt < first) first = item.sentAt;
  }
  return first;
}

function medianValue(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  const value = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(value);
}

function medianOf(values: number[]): UsageTimingDispatch {
  if (values.length === 0) return { samples: 0 };
  return { medianMs: medianValue(values), samples: values.length };
}

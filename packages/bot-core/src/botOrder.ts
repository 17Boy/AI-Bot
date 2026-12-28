/** 同服务 Bot 列表的手动顺序（<dataDir>/bot-order.json）：只保存 id 序列 */
import fs from "node:fs";
import path from "node:path";
import { logJson, writeJsonFile } from "./util.ts";

interface BotOrderFile {
  version: 1;
  ids: string[];
}

export class BotOrderStore {
  private readonly file: string;
  private ids: string[] | null = null;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "bot-order.json");
  }

  private load(): string[] {
    if (this.ids) return this.ids;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<BotOrderFile>;
      const ids = Array.isArray(parsed?.ids)
        ? parsed.ids.filter((id): id is string => typeof id === "string" && id !== "")
        : [];
      this.ids = [...new Set(ids)];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        logJson("warn", "core.bot_order_read_failed", { file: this.file, error: String(error) });
      }
      this.ids = [];
    }
    return this.ids;
  }

  /**
   * 按手动顺序重排默认列表（默认列表已按创建时间升序）：
   * 已记录的 id 按记录顺序在前；未记录的（新建、导入或记录之前就存在）按默认顺序追加末尾。
   */
  sort<T extends { id: string }>(defaults: T[]): T[] {
    const order = this.load();
    const rank = new Map(order.map((id, index) => [id, index]));
    return defaults
      .map((item, index) => ({ item, index, rank: rank.get(item.id) }))
      .sort((a, b) => {
        if (a.rank !== undefined && b.rank !== undefined) return a.rank - b.rank;
        if (a.rank !== undefined) return -1;
        if (b.rank !== undefined) return 1;
        return a.index - b.index;
      })
      .map((entry) => entry.item);
  }

  /** 写入完整顺序并落盘（只写当前存在的 id，顺带清掉已删除 Bot 的残留 id） */
  save(ids: string[]): void {
    const next = [...new Set(ids)];
    writeJsonFile(this.file, { version: 1, ids: next } satisfies BotOrderFile);
    this.ids = next;
  }
}

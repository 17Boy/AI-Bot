import fs from "node:fs";
import path from "node:path";
import { section, type PromptSection } from "@earendil-works/pi-durable";
import type { CoreHost } from "./host.ts";

function readRules(host: CoreHost, botId: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(host.botDirOf(botId), "AGENTS.md"), "utf8").trim();
    return text || undefined;

  } catch {
    // AGENTS.md 不存在或不可读：视为无规则
    return undefined;
  }
}

export function sharedBotPromptSections(host: CoreHost, botId: string): PromptSection[] {
  return [
    section("sbot-rules", () => readRules(host, botId)),
    section("sbot-skills", async () => {
      const skills = await host.skillViews(botId);
      if (skills.length === 0) return undefined;
      return [
        "可用 Skill（Worker 实干的专项流程；Bot 看索引了解能力，不预先读正文；Worker 按需 read 正文执行）：",
        ...skills.map((skill) => `- ${skill.name}: ${skill.description || "无描述"}（skills/${skill.id}/SKILL.md）`),
        "Worker 根据索引判断当前任务相关的 Skill，并使用 read 读取其 SKILL.md 执行；Bot 派发相关任务时，将 Skill 路径交给 Worker。",
      ].join("\n");
    }),
  ];
}

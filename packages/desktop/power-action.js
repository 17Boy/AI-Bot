import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";

/**
 * 唯一的系统关机动作出口。
 * 真实调用必须同时满足：Windows、打包态、非测试模式、显式 SBOT_POWER_ALLOW_REAL=1。
 * 其余情况只写 dry-run 记录，绝不注册系统关机计划、不调用 shell、不预先退出应用。
 */

export const POWER_REAL_ENV = "SBOT_POWER_ALLOW_REAL";

export function resolveShutdownExe(env = process.env) {
  const root = env.SystemRoot || env.windir || "";
  if (!root) return "";
  const candidate = path.resolve(root, "System32", "shutdown.exe");
  if (!path.isAbsolute(candidate)) return "";
  if (path.basename(candidate).toLowerCase() !== "shutdown.exe") return "";
  try {
    return realpathSync(candidate);
  } catch {
    return "";
  }
}

export function realShutdownAllowed({ platform, packaged, testMode, allowReal }) {
  return platform === "win32" && packaged === true && testMode !== true && allowReal === true;
}

function writeDryRunRecord({ dataDir, periodKey, reason }) {
  if (!dataDir) return;
  try {
    mkdirSync(dataDir, { recursive: true });
    appendFileSync(
      path.join(dataDir, "power-actions.jsonl"),
      `${JSON.stringify({
        ts: new Date().toISOString(),
        scope: "power-action",
        action: "shutdown",
        dryRun: true,
        periodKey,
        reason,
      })}\n`,
      "utf8",
    );
  } catch {
    // 测试记录失败不影响判定
  }
}

/**
 * 发起一次优雅关机（`shutdown.exe /s /t 0`，不加 /f、不提权）。
 * 返回 { ok, dryRun, code?, message }；退出码零也不代表已经关机，调用方不得据此重试或提示成功。
 */
export function performShutdownAction({
  platform,
  packaged,
  testMode,
  allowReal,
  dataDir,
  periodKey,
  env = process.env,
}) {
  const allowed = realShutdownAllowed({ platform, packaged, testMode, allowReal });
  if (!allowed) {
    writeDryRunRecord({
      dataDir,
      periodKey,
      reason: `dry_run:${platform}:packaged=${packaged === true}:test=${testMode === true}:allowReal=${allowReal === true}`,
    });
    return Promise.resolve({ ok: true, dryRun: true, code: 0, message: "" });
  }
  const exe = resolveShutdownExe(env);
  if (!exe) {
    return Promise.resolve({ ok: false, dryRun: false, code: "shutdown_exe_missing", message: "找不到系统关机程序，未关机" });
  }
  if (!existsSync(exe)) {
    return Promise.resolve({ ok: false, dryRun: false, code: "shutdown_exe_missing", message: "找不到系统关机程序，未关机" });
  }
  return new Promise((resolve) => {
    execFile(
      exe,
      ["/s", "/t", "0"],
      { windowsHide: true, timeout: 15_000, shell: false },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === "number" || typeof error.code === "string" ? error.code : "shutdown_failed";
          resolve({
            ok: false,
            dryRun: false,
            code,
            message: String(stderr || error.message || "关机请求失败"),
          });
          return;
        }
        resolve({ ok: true, dryRun: false, code: 0, message: "" });
      },
    );
  });
}

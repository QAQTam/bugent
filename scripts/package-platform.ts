#!/usr/bin/env bun
/**
 * 打包时的平台决策 —— 统一构建为无 fork 依赖的标准 Bun 单文件可执行程序。
 */

export interface PackagePlan {
  /** 归档里的可执行文件名：Windows 必须带 `.exe`。 */
  binaryName: string;
  /** 需要 `--asset` 嵌进二进制的文件（相对仓库根）。 */
  assets: readonly string[];
  /** 发布说明里的一句运行时描述。 */
  runtimeNote: string;
}

const SYSTEM_PROMPT_ASSET = "src/prompts/system.md";

export function packagePlan(platform: NodeJS.Platform): PackagePlan {
  return {
    binaryName: platform === "win32" ? "bugent.exe" : "bugent",
    assets: [SYSTEM_PROMPT_ASSET],
    runtimeNote:
      `Single-file Bun executable with embedded system prompt (${platform}). ` +
      `MCP servers are spawned directly via Bun.spawn without a native sandbox fork.`,
  };
}

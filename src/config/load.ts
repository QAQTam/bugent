/**
 * 配置加载。
 *
 * 解析顺序（先命中先用）：
 *   1. `~/.bugent/config.toml`   —— 首选，缺失时自动生成一份带注释的默认配置
 *   2. `./bugent.config.toml` 或 `./.bugent/config.toml` —— 项目级纯数据配置
 *   3. 环境变量                   —— 最后的兜底
 *
 * 项目级配置仅接受纯 TOML（不再动态 import `.ts/.js/.mjs`），避免任意代码
 * 执行风险，同时也解除 AOT 编译下 `--trim` 的 `dynamic-import` 阻塞。
 */

import { join } from "node:path";
import type { BugentConfig } from "./schema.ts";
import { configFilePath, ensureConfigFile, parseConfigToml } from "./toml.ts";

const PROJECT_CONFIG_FILENAMES = ["bugent.config.toml", join(".bugent", "config.toml")];

function configFromEnv(): BugentConfig {
  const apiKey = Bun.env.BUGENT_API_KEY ?? Bun.env.OPENAI_API_KEY;
  const baseUrl = Bun.env.BUGENT_BASE_URL ?? "https://api.openai.com/v1";
  const model = Bun.env.BUGENT_MODEL ?? "gpt-4o-mini";

  return {
    model,
    providers: [
      {
        id: "openai",
        endpoint: "openai-chat",
        baseUrl,
        ...(apiKey !== undefined && apiKey.length > 0 ? { apiKey } : {}),
      },
    ],
  };
}

async function loadTomlConfigFile(path: string): Promise<BugentConfig> {
  const text = await Bun.file(path).text();
  try {
    return parseConfigToml(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`${path} 解析失败：${detail}`);
  }
}

async function loadProjectConfig(cwd: string): Promise<LoadedConfig | undefined> {
  for (const name of PROJECT_CONFIG_FILENAMES) {
    const path = join(cwd, name);
    if (!(await Bun.file(path).exists())) continue;
    return {
      config: await loadTomlConfigFile(path),
      source: path,
      created: false,
    };
  }
  return undefined;
}

export interface LoadConfigOptions {
  cwd?: string;
  /** 跳过所有配置文件，只用环境变量。 */
  ignoreFile?: boolean;
  /** 覆盖 home 目录（测试用）。 */
  home?: string;
  /** 缺失时不生成默认配置（测试用，避免污染真实 HOME）。 */
  noCreate?: boolean;
}

export interface LoadedConfig {
  config: BugentConfig;
  /** 配置来源，用于在 UI 上如实告知用户"读的是哪份配置"。 */
  source: string;
  /** 本次是否新建了默认配置文件。 */
  created: boolean;
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const cwd = options.cwd ?? process.cwd();

  if (!options.ignoreFile) {
    // 1) ~/.bugent/config.toml
    const userPath = configFilePath(options.home);
    const created = options.noCreate === true ? false : await ensureConfigFile(userPath);

    if (await Bun.file(userPath).exists()) {
      return {
        config: await loadTomlConfigFile(userPath),
        source: userPath,
        created,
      };
    }

    // 2) 项目内纯 TOML 配置
    const projectConfig = await loadProjectConfig(cwd);
    if (projectConfig !== undefined) {
      return { ...projectConfig, created };
    }
  }

  // 3) 环境变量
  return { config: configFromEnv(), source: "环境变量", created: false };
}

export type { BugentConfig };

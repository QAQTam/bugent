/**
 * MCP configuration bootstrap.
 *
 * This layer is intentionally separate from the transport and ToolRegistry:
 * it starts configured servers once per process/session runtime and produces
 * the stable manifest used for msgid1.
 */

import type { McpConfig } from "../config/schema.ts";
import { McpManager, type McpManagerOptions } from "./manager.ts";

export interface StartedMcp {
  manager: McpManager | undefined;
  manifest: string | undefined;
  disabledReason?: string;
}

export interface StartMcpOptions {
  config: McpConfig | undefined;
  cwd: string;
  /** Kept for caller compatibility. */
  platform?: NodeJS.Platform;
  onToolsChanged?: McpManagerOptions["onToolsChanged"];
}

export async function startConfiguredMcp(options: StartMcpOptions): Promise<StartedMcp> {
  const servers = options.config?.servers ?? [];
  if (servers.length === 0) return { manager: undefined, manifest: undefined };

  const manager = new McpManager(
    options.onToolsChanged !== undefined ? { onToolsChanged: options.onToolsChanged } : {},
  );
  let currentId = "unknown";
  try {
    for (const server of servers) {
      currentId = server.id;
      const cwd = server.cwd ?? options.cwd;
      await manager.start({
        ...server,
        cwd,
        ...(server.stateDir !== undefined ? { stateDir: server.stateDir } : {}),
      });
    }
    return { manager, manifest: manager.manifest() };
  } catch (error) {
    await manager.close();
    throw new Error(
      `MCP server ${currentId} 启动失败（已停止其余 server）：` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

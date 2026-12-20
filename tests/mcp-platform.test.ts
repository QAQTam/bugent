import { describe, expect, test } from "bun:test";
import { startConfiguredMcp } from "../src/mcp/runtime.ts";

describe("MCP 启动引导", () => {
  test("没有配置 MCP 时不创建 manager", async () => {
    const started = await startConfiguredMcp({ cwd: process.cwd(), config: undefined });
    expect(started.manager).toBeUndefined();
    expect(started.disabledReason).toBeUndefined();
  });
});

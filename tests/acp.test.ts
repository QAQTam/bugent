/**
 * ACP v2 (`@agentclientprotocol/sdk/experimental/v2`) 集成测试：
 *   - 进程内直连：initialize / session/new / session/set_config_option / session/prompt / usage_update / session/list / session/close
 *   - 真实 stdio 子进程：`bun run src/index.ts acp --mock --no-persist`
 */

import { describe, expect, test } from "bun:test";
import {
  client as clientV1,
  PROTOCOL_VERSION as PROTOCOL_VERSION_V1,
} from "@agentclientprotocol/sdk";
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import { createBugentAcpAgent } from "../src/acp/server.ts";
import { ProviderRegistry } from "../src/provider/registry.ts";
import { SkillManager } from "../src/skills/manager.ts";
import { createDefaultTools } from "../src/tools/builtin.ts";

async function buildTestAgent() {
  const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
  const skillManager = await SkillManager.create({ cwd: process.cwd(), disableDefaults: true });
  return createBugentAcpAgent({
    config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" }] },
    registry,
    providerId: "mock",
    model: "echo",
    systemPrompt: "You are a test assistant.",
    cwd: process.cwd(),
    store: undefined,
    defaultMode: "workspace-write",
    allowAllPermissions: true,
    templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
    skillManager,
  });
}

describe("ACP v2 server", () => {
  test("initialize / session/new / set_config_option / prompt / list / close", async () => {
    const app = await buildTestAgent();
    const updates: SessionUpdate[] = [];
    let resolveIdle: (() => void) | undefined;
    const idlePromise = new Promise<void>((resolve) => {
      resolveIdle = resolve;
    });

    const acpClient = client().onNotification("session/update", ({ params }) => {
      updates.push(params.update);
      if (params.update.sessionUpdate === "state_update" && params.update.state === "idle") {
        resolveIdle?.();
      }
    });

    await acpClient.connectWith(app, async (agent) => {
      const init = await agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        info: { name: "test-client", version: "0.0.1" },
      });
      expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
      expect(init.info.name).toBe("bugent");

      const created = await agent.request("session/new", { cwd: process.cwd() });
      expect(created.sessionId.length).toBeGreaterThan(0);
      expect(created.configOptions?.[0]?.configId).toBe("mode");

      const switched = await agent.request("session/set_config_option", {
        sessionId: created.sessionId,
        configId: "mode",
        type: "id",
        value: "read-only",
      });
      expect(switched.configOptions[0]?.type).toBe("select");
      if (switched.configOptions[0]?.type === "select") {
        expect(switched.configOptions[0].currentValue).toBe("read-only");
      }

      const listed = await agent.request("session/list", {});
      expect(listed.sessions.some((session) => session.sessionId === created.sessionId)).toBe(true);

      const promptRes = await agent.request("session/prompt", {
        sessionId: created.sessionId,
        prompt: [{ type: "text", text: "hello acp v2" }],
      });
      expect(promptRes.messageId.length).toBeGreaterThan(0);

      await idlePromise;

      const assistantText = updates
        .filter((u): u is Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }> => {
          return u.sessionUpdate === "agent_message_chunk";
        })
        .map((u) => (u.content.type === "text" ? u.content.text : ""))
        .join("");
      expect(assistantText).toContain("hello acp v2");
      expect(
        updates.some((u) => u.sessionUpdate === "state_update" && u.state === "idle" && u.stopReason === "end_turn"),
      ).toBe(true);
      expect(updates.some((u) => u.sessionUpdate === "config_option_update")).toBe(true);

      await agent.request("session/close", { sessionId: created.sessionId });
    });
  });

  test("stdio 子进程：bugent acp --mock --no-persist", async () => {
    const proc = Bun.spawn(
      [process.execPath, "run", "src/index.ts", "acp", "--mock", "--no-persist"],
      {
        cwd: process.cwd(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const output = new WritableStream<Uint8Array>({
      write(chunk) {
        proc.stdin.write(chunk);
      },
      close() {
        proc.stdin.end();
      },
    });
    const stream = ndJsonStream(output, proc.stdout);

    const chunks: string[] = [];
    let resolveIdle: (() => void) | undefined;
    const idlePromise = new Promise<void>((resolve) => {
      resolveIdle = resolve;
    });

    const acpClient = client().onNotification("session/update", ({ params }) => {
      const update = params.update;
      if (update.sessionUpdate === "agent_message_chunk") {
        const block = (update as Extract<SessionUpdate, { sessionUpdate: "agent_message_chunk" }>).content;
        if (block.type === "text" && typeof block.text === "string") chunks.push(block.text);
      } else if (update.sessionUpdate === "state_update" && update.state === "idle") {
        resolveIdle?.();
      }
    });

    try {
      await acpClient.connectWith(stream, async (agent) => {
        const init = await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          info: { name: "stdio-test", version: "0.0.1" },
        });
        expect(init.info.name).toBe("bugent");
        const created = await agent.request("session/new", { cwd: process.cwd() });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "stdio ping" }],
        });
        await idlePromise;
        expect(chunks.join("")).toContain("stdio ping");
        await agent.request("session/close", { sessionId: created.sessionId });
      });
    } finally {
      proc.kill();
      await proc.exited;
    }
  });

  test("stdio 子进程：ACP v1 客户端（Zed 兼容）", async () => {
    const proc = Bun.spawn(
      [process.execPath, "run", "src/index.ts", "acp", "--mock", "--no-persist"],
      {
        cwd: process.cwd(),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const output = new WritableStream<Uint8Array>({
      write(chunk) {
        proc.stdin.write(chunk);
      },
      close() {
        proc.stdin.end();
      },
    });
    const stream = ndJsonStream(output, proc.stdout);

    const chunks: string[] = [];
    const acpClient = clientV1().onNotification("session/update", ({ params }) => {
      const update = params.update;
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        chunks.push(update.content.text);
      }
    });

    try {
      await acpClient.connectWith(stream, async (agent) => {
        const init = await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "zed-compat-test", version: "0.0.1" },
        });
        expect(init.protocolVersion).toBe(PROTOCOL_VERSION_V1);
        expect(init.agentInfo?.name).toBe("bugent");

        const created = await agent.request("session/new", {
          cwd: process.cwd(),
          mcpServers: [],
        });
        const listed = await agent.request("session/list", {});
        expect(listed.sessions.some((s) => s.sessionId === created.sessionId)).toBe(true);

        const promptRes = await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "zed v1 ping" }],
        });
        expect(promptRes.stopReason).toBe("end_turn");
        expect(chunks.join("")).toContain("zed v1 ping");
        await agent.request("session/close", { sessionId: created.sessionId });
      });
    } finally {
      proc.kill();
      await proc.exited;
    }
  });
});

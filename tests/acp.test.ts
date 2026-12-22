/**
 * ACP v2 (`@agentclientprotocol/sdk/experimental/v2`) 集成测试：
 *   - 进程内直连：initialize / session/new / session/set_config_option / session/prompt / usage_update / session/list / session/close
 *   - 真实 stdio 子进程：`bun run src/index.ts acp --mock --no-persist`
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  client as clientV1,
  PROTOCOL_VERSION as PROTOCOL_VERSION_V1,
  type SessionUpdate as SessionUpdateV1,
} from "@agentclientprotocol/sdk";
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type SessionUpdate,
} from "@agentclientprotocol/sdk/experimental/v2";
import { createBugentAcpAgent } from "../src/acp/server.ts";
import {
  buildEditsPresentation,
  buildPlanEntries,
  buildToolDiffContent,
  deriveSessionTitle,
  extractPromptText,
  firstChangedLine,
  parseModelSelection,
  snapshotFileBeforeEdit,
  toolKindFor,
  toolLocationsFor,
  toolTitleFor,
} from "../src/acp/shared.ts";
import { createBugentAcpV1Agent } from "../src/acp/v1.ts";
import { ProviderRegistry } from "../src/provider/registry.ts";
import { SkillManager } from "../src/skills/manager.ts";
import { SessionStore } from "../src/store/repository.ts";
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

describe("ACP v1 helpers and features", () => {
  test("shared helpers: tool kind, title, locations, diff, plan, prompt, title, model", () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-shared-"));
    try {
      const target = join(dir, "sample.txt");
      writeFileSync(target, "line1\nhello\nline3\n", "utf8");

      expect(toolKindFor("exec")).toBe("execute");
      expect(toolKindFor("bash")).toBe("execute");
      expect(toolKindFor("read_file")).toBe("read");
      expect(toolKindFor("edit_file")).toBe("edit");
      expect(toolKindFor("todo_write")).toBe("think");

      expect(toolTitleFor("read_file", { path: "sample.txt", offset: 2 }, dir)).toBe(
        "Read sample.txt:2",
      );
      expect(toolTitleFor("edit_file", { path: "sample.txt" }, dir)).toBe("Edit sample.txt");
      expect(toolTitleFor("exec", { command: "bun test" }, dir)).toBe("Run bun test");
      expect(toolLocationsFor("read_file", { path: "sample.txt", offset: 2 }, dir)).toEqual([
        { path: target, line: 2 },
      ]);

      const snap = snapshotFileBeforeEdit("edit_file", { path: "sample.txt" }, dir);
      writeFileSync(target, "line1\nworld\nline3\n", "utf8");
      const editDiff = buildToolDiffContent(
        "edit_file",
        { path: "sample.txt", old_string: "hello", new_string: "world" },
        dir,
        snap,
      );
      expect(editDiff).toEqual({
        type: "diff",
        path: target,
        oldText: "line1\nhello\nline3\n",
        newText: "line1\nworld\nline3\n",
      });

      const writeSnap = snapshotFileBeforeEdit("write_file", { path: "new.txt" }, dir);
      expect(writeSnap?.text).toBeNull();
      const writeDiff = buildToolDiffContent(
        "write_file",
        { path: "new.txt", content: "abc\n" },
        dir,
        writeSnap,
      );
      expect(writeDiff).toEqual({
        type: "diff",
        path: join(dir, "new.txt"),
        oldText: null,
        newText: "abc\n",
      });

      expect(
        buildPlanEntries({
          todos: [
            { content: "Do A", status: "completed" },
            { content: "Do B", activeForm: "Doing B", status: "in_progress" },
          ],
        }),
      ).toEqual([
        { content: "Do A", priority: "medium", status: "completed" },
        { content: "Doing B", priority: "medium", status: "in_progress" },
      ]);

      expect(
        extractPromptText([
          { type: "text", text: "Check this:" },
          { type: "resource_link", uri: "file:///a.ts", name: "a.ts" },
          { type: "resource", resource: { uri: "file:///b.ts", text: "const x = 1;" } },
        ]),
      ).toBe("Check this:\n[a.ts](file:///a.ts)\nResource: file:///b.ts\nconst x = 1;");

      expect(deriveSessionTitle("/mode read-only\n  Fix bug in   parser\nmore")).toBe(
        "Fix bug in parser",
      );
      expect(parseModelSelection("mock/gpt-5", "mock", ["mock", "other"])).toEqual({
        providerId: "mock",
        model: "gpt-5",
      });
      expect(parseModelSelection("hy4flash-free", "mock", ["mock"])).toEqual({
        providerId: "mock",
        model: "hy4flash-free",
      });

      expect(firstChangedLine("a\nb\nc\n", "a\nB\nc\n")).toBe(2);
      expect(firstChangedLine("a\nb\n", "a\nb\nc\n")).toBe(3);

      const deletePatch = "*** Begin Patch\n*** Delete File: old.txt\n*** End Patch";
      expect(toolKindFor("apply_patch", { patch: deletePatch })).toBe("delete");
      expect(toolTitleFor("apply_patch", { patch: deletePatch }, dir)).toBe("Patch old.txt");
      expect(toolLocationsFor("apply_patch", { patch: deletePatch }, dir)).toEqual([
        { path: join(dir, "old.txt") },
      ]);

      const multiPres = buildEditsPresentation(
        [
          {
            path: "a.ts",
            before: "line1\nold\n",
            after: "line1\nnew\n",
            beforeExists: true,
            afterExists: true,
          },
          {
            path: "b.ts",
            before: "",
            after: "export const b = 1;\n",
            beforeExists: false,
            afterExists: true,
          },
        ],
        dir,
      );
      expect(multiPres.locations).toEqual([
        { path: join(dir, "a.ts"), line: 2 },
        { path: join(dir, "b.ts"), line: 1 },
      ]);
      expect(multiPres.diffs).toHaveLength(2);
      expect(multiPres.diffs[1]).toEqual({
        type: "diff",
        path: join(dir, "b.ts"),
        oldText: null,
        newText: "export const b = 1;\n",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 in-process: capabilities, commands, title, model switch, slash commands, delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-v1-"));
    const dbPath = join(dir, "sessions.db");
    const store = new SessionStore({ path: dbPath });
    try {
      const registry = new ProviderRegistry().register({
        id: "mock",
        endpoint: "mock",
        contextWindow: 100_000,
      });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: {
          model: "echo",
          providers: [{ id: "mock", endpoint: "mock", contextWindow: 100_000 }],
        },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      const updates: SessionUpdateV1[] = [];
      let assistantText = "";
      const acpClient = clientV1().onNotification("session/update", ({ params }) => {
        updates.push(params.update);
        if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
          assistantText += params.update.content.text;
        }
      });

      await acpClient.connectWith(app, async (agent) => {
        const init = await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-v1", version: "0.0.1" },
        });
        expect(init.agentCapabilities?.promptCapabilities?.embeddedContext).toBe(true);
        expect(init.agentCapabilities?.sessionCapabilities?.delete).toEqual({});
        expect(init.agentCapabilities?.sessionCapabilities?.title).toEqual({});

        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        expect(created.configOptions?.some((o) => o.id === "mode")).toBe(true);
        expect(created.configOptions?.some((o) => o.id === "model" && o.category === "model")).toBe(true);

        // Allow deferred available_commands_update (scheduled after session/new response) to flush.
        await new Promise((resolve) => setTimeout(resolve, 10));

        // First prompt auto-titles the session.
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "First question about ACP" }],
        });
        expect(store.getSession(created.sessionId)?.title).toBe("First question about ACP");
        expect(updates.some((u) => u.sessionUpdate === "available_commands_update")).toBe(true);
        expect(
          updates.some(
            (u) => u.sessionUpdate === "session_info_update" && u.title === "First question about ACP",
          ),
        ).toBe(true);

        // Explicit rename locks the title.
        const renamed = await agent.request("session/set_title", {
          sessionId: created.sessionId,
          title: "  Custom   Title  ",
        });
        expect(renamed.title).toBe("Custom Title");
        expect(store.getSession(created.sessionId)?.title).toBe("Custom Title");

        // Switch model via config option and verify persistence.
        const switched = await agent.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "model",
          value: "mock/alt-model",
        });
        const modelOpt = switched.configOptions.find((o) => o.id === "model");
        expect(modelOpt?.type === "select" ? modelOpt.currentValue : undefined).toBe("mock/alt-model");
        expect(store.getSession(created.sessionId)?.model).toBe("alt-model");

        // Slash commands execute without calling LLM.
        assistantText = "";
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "/mode read-only" }],
        });
        expect(assistantText).toContain("read-only");
        expect(store.getSession(created.sessionId)?.sandboxMode).toBe("read-only");

        assistantText = "";
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "/context" }],
        });
        expect(assistantText).toContain("alt-model");
        expect(assistantText).toContain("100.0k");

        assistantText = "";
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "/clear" }],
        });
        expect(assistantText).toContain("append-only");

        // Delete removes session from both memory and SQLite.
        await agent.request("session/delete", { sessionId: created.sessionId });
        expect(store.hasSession(created.sessionId)).toBe(false);
        const listed = await agent.request("session/list", {});
        expect(listed.sessions.some((s) => s.sessionId === created.sessionId)).toBe(false);
      });
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 tool cards: edit_file diff, locations, todo_write plan, usage_update", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-tools-"));
    const filePath = join(dir, "hello.txt");
    writeFileSync(filePath, "hello old world\n", "utf8");

    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    const prevUsage = Bun.env.BUGENT_MOCK_USAGE;
    try {
      Bun.env.BUGENT_MOCK_USAGE = "1";
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "edit_file",
        args: { path: "hello.txt", old_string: "old", new_string: "new" },
      });

      const registry = new ProviderRegistry().register({
        id: "mock",
        endpoint: "mock",
        contextWindow: 64_000,
      });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: {
          model: "echo",
          providers: [{ id: "mock", endpoint: "mock", contextWindow: 64_000 }],
        },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      const updates: SessionUpdateV1[] = [];
      const acpClient = clientV1().onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      });

      await acpClient.connectWith(app, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-tools", version: "0.0.1" },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "edit the file" }],
        });
      });

      expect(readFileSync(filePath, "utf8")).toBe("hello new world\n");
      const toolStart = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call" }> =>
          u.sessionUpdate === "tool_call",
      );
      expect(toolStart?.title).toBe("Edit hello.txt");
      expect(toolStart?.kind).toBe("edit");
      expect(toolStart?.locations).toEqual([{ path: filePath }]);

      const toolDone = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call_update" }> =>
          u.sessionUpdate === "tool_call_update" && u.status === "completed",
      );
      expect(toolDone?.content?.[0]).toEqual({
        type: "diff",
        path: filePath,
        oldText: "hello old world\n",
        newText: "hello new world\n",
      });

      const usage = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "usage_update" }> =>
          u.sessionUpdate === "usage_update",
      );
      expect(usage?.size).toBe(64_000);
      expect(typeof usage?.used).toBe("number");
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      if (prevUsage === undefined) delete Bun.env.BUGENT_MOCK_USAGE;
      else Bun.env.BUGENT_MOCK_USAGE = prevUsage;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 plan update from todo_write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-plan-"));
    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    try {
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "todo_write",
        args: {
          summary: "Ship ACP v1",
          todos: [
            { content: "Write helpers", status: "completed" },
            { content: "Verify in Zed", activeForm: "Verifying in Zed", status: "in_progress" },
          ],
        },
      });

      const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" }] },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      const updates: SessionUpdateV1[] = [];
      const acpClient = clientV1().onNotification("session/update", ({ params }) => {
        updates.push(params.update);
      });

      await acpClient.connectWith(app, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-plan", version: "0.0.1" },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "plan this" }],
        });
      });

      const plan = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "plan" }> =>
          u.sessionUpdate === "plan",
      );
      expect(plan?.entries).toEqual([
        { content: "Write helpers", priority: "medium", status: "completed" },
        { content: "Verifying in Zed", priority: "medium", status: "in_progress" },
      ]);
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 host fs/read_text_file & fs/write_text_file override disk with unsaved buffer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-fs-"));
    const target = join(dir, "buffer.txt");
    writeFileSync(target, "disk content\n", "utf8");
    const buffers = new Map<string, string>([[target, "unsaved line 1\nunsaved target\n"]]);
    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    try {
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "edit_file",
        args: { path: "buffer.txt", old_string: "target", new_string: "updated" },
      });

      const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" }] },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      const hostCalls: string[] = [];
      const acpClient = clientV1()
        .onRequest("fs/read_text_file", ({ params }) => {
          hostCalls.push(`read:${params.path}`);
          const text = buffers.get(params.path);
          if (text === undefined) throw new Error("missing buffer");
          return { content: text };
        })
        .onRequest("fs/write_text_file", ({ params }) => {
          hostCalls.push(`write:${params.path}`);
          buffers.set(params.path, params.content);
          return {};
        });

      await acpClient.connectWith(app, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-fs", version: "0.0.1" },
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "edit unsaved buffer" }],
        });
      });

      expect(hostCalls).toEqual([`read:${target}`, `write:${target}`]);
      expect(buffers.get(target)).toBe("unsaved line 1\nunsaved updated\n");
      // Disk stayed untouched because host handled the write.
      expect(readFileSync(target, "utf8")).toBe("disk content\n");
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 host terminal/* runs exec and attaches terminal card", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-term-"));
    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    try {
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "exec",
        args: { command: "echo hello-from-host-terminal" },
      });

      const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" }] },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      const termEvents: string[] = [];
      const updates: SessionUpdateV1[] = [];
      const acpClient = clientV1()
        .onNotification("session/update", ({ params }) => {
          updates.push(params.update);
        })
        .onRequest("terminal/create", ({ params }) => {
          termEvents.push(`create:${params.command}`);
          return { terminalId: "term-1" };
        })
        .onRequest("terminal/wait_for_exit", ({ params }) => {
          termEvents.push(`wait:${params.terminalId}`);
          return { exitCode: 0, signal: null };
        })
        .onRequest("terminal/output", ({ params }) => {
          termEvents.push(`output:${params.terminalId}`);
          return {
            output: "hello-from-host-terminal\n",
            truncated: false,
            exitStatus: { exitCode: 0, signal: null },
          };
        })
        .onRequest("terminal/release", ({ params }) => {
          termEvents.push(`release:${params.terminalId}`);
          return {};
        });

      await acpClient.connectWith(app, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-term", version: "0.0.1" },
          clientCapabilities: { terminal: true },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "run command" }],
        });
      });

      expect(termEvents.some((e) => e.startsWith("create:"))).toBe(true);
      expect(termEvents).toContain("wait:term-1");
      expect(termEvents).toContain("output:term-1");
      expect(termEvents).toContain("release:term-1");

      const done = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call_update" }> =>
          u.sessionUpdate === "tool_call_update" && u.status === "completed",
      );
      expect(done?.content?.[0]).toEqual({ type: "terminal", terminalId: "term-1" });
      expect(String(done?.rawOutput)).toContain("hello-from-host-terminal");
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 elicitation/create maps ask_user to native form", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-elicit-"));
    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    try {
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "ask_user",
        args: {
          questions: [
            { question: "Which flavor?", options: ["Vanilla", "Chocolate"] },
          ],
        },
      });

      const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" }] },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      let sawMode: string | undefined;
      const updates: SessionUpdateV1[] = [];
      const acpClient = clientV1()
        .onNotification("session/update", ({ params }) => {
          updates.push(params.update);
        })
        .onRequest("elicitation/create", ({ params }) => {
          sawMode = params.mode;
          return { action: "accept", content: { q0: "1", q0_custom: "extra sprinkles" } };
        });

      await acpClient.connectWith(app, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-elicit", version: "0.0.1" },
          clientCapabilities: { elicitation: { form: {} } },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "ask me" }],
        });
      });

      expect(sawMode).toBe("form");
      const done = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call_update" }> =>
          u.sessionUpdate === "tool_call_update" && u.status === "completed",
      );
      expect(String(done?.rawOutput)).toContain("B");
      expect(String(done?.rawOutput)).toContain("extra sprinkles");
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 apply_patch emits multi-file diffs, exact changed lines, and uses host fs/*", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-patch-"));
    const aPath = join(dir, "a.ts");
    const bPath = join(dir, "b.ts");
    writeFileSync(aPath, "const x = 1;\nconst y = 2;\n", "utf8");
    const buffers = new Map<string, string>([
      [aPath, "const x = 1;\nconst y = 20;\n"],
    ]);
    const patch = [
      "*** Begin Patch",
      "*** Update File: a.ts",
      "@@",
      " const x = 1;",
      "-const y = 20;",
      "+const y = 200;",
      "*** Add File: b.ts",
      "+export const b = true;",
      "*** End Patch",
    ].join("\n");

    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    try {
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "apply_patch",
        args: { patch },
      });

      const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const app = createBugentAcpV1Agent({
        config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" }] },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "workspace-write",
        allowAllPermissions: true,
        templateRules: createDefaultTools({ mode: "workspace-write" }).registry.defaultPermissionRules(),
        skillManager,
      });

      const updates: SessionUpdateV1[] = [];
      const acpClient = clientV1()
        .onNotification("session/update", ({ params }) => {
          updates.push(params.update);
        })
        .onRequest("fs/read_text_file", ({ params }) => {
          const text = buffers.get(params.path);
          if (text === undefined) throw new Error("missing buffer");
          return { content: text };
        })
        .onRequest("fs/write_text_file", ({ params }) => {
          buffers.set(params.path, params.content);
          return {};
        });

      await acpClient.connectWith(app, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-patch", version: "0.0.1" },
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true } },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "apply multi-file patch" }],
        });
      });

      const toolStart = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call" }> =>
          u.sessionUpdate === "tool_call",
      );
      expect(toolStart?.title).toBe("Patch a.ts, b.ts");
      expect(toolStart?.kind).toBe("edit");

      const done = updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call_update" }> =>
          u.sessionUpdate === "tool_call_update" && u.status === "completed",
      );
      expect(done?.locations).toEqual([
        { path: aPath, line: 2 },
        { path: bPath, line: 1 },
      ]);
      expect(done?.content).toEqual([
        {
          type: "diff",
          path: aPath,
          oldText: "const x = 1;\nconst y = 20;\n",
          newText: "const x = 1;\nconst y = 200;\n",
        },
        {
          type: "diff",
          path: bPath,
          oldText: null,
          newText: "export const b = true;\n",
        },
      ]);
      expect(buffers.get(aPath)).toBe("const x = 1;\nconst y = 200;\n");
      expect(buffers.get(bPath)).toBe("export const b = true;\n");
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("v1 & v2 session/request_permission carry the real active toolCallId", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bugent-acp-perm-"));
    const target = join(dir, "perm.txt");
    writeFileSync(target, "before\n", "utf8");
    const prevToolCall = Bun.env.BUGENT_MOCK_TOOL_CALL;
    try {
      Bun.env.BUGENT_MOCK_TOOL_CALL = JSON.stringify({
        name: "write_file",
        args: { path: "perm.txt", content: "after\n" },
      });

      const registry = new ProviderRegistry().register({ id: "mock", endpoint: "mock" });
      const skillManager = await SkillManager.create({ cwd: dir, disableDefaults: true });
      const sharedOptions = {
        config: { model: "echo", providers: [{ id: "mock", endpoint: "mock" as const }] },
        registry,
        providerId: "mock",
        model: "echo",
        systemPrompt: "You are a test assistant.",
        cwd: dir,
        store: undefined,
        defaultMode: "read-only" as const,
        allowAllPermissions: false,
        templateRules: createDefaultTools({ mode: "read-only" }).registry.defaultPermissionRules(),
        skillManager,
      };

      // ACP v1
      const v1Updates: SessionUpdateV1[] = [];
      let v1PermToolCallId: string | undefined;
      const v1App = createBugentAcpV1Agent(sharedOptions);
      const v1Client = clientV1()
        .onNotification("session/update", ({ params }) => {
          v1Updates.push(params.update);
        })
        .onRequest("session/request_permission", ({ params }) => {
          v1PermToolCallId = params.toolCall.toolCallId;
          return { outcome: { outcome: "selected", optionId: "reject_once" } };
        });

      await v1Client.connectWith(v1App, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION_V1,
          clientInfo: { name: "test-perm-v1", version: "0.0.1" },
        });
        const created = await agent.request("session/new", { cwd: dir, mcpServers: [] });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "write file" }],
        });
      });

      const v1ToolCall = v1Updates.find(
        (u): u is Extract<SessionUpdateV1, { sessionUpdate: "tool_call" }> =>
          u.sessionUpdate === "tool_call",
      );
      expect(v1ToolCall?.toolCallId).toBeDefined();
      expect(v1PermToolCallId).toBe(v1ToolCall?.toolCallId);
      expect(v1PermToolCallId?.startsWith("perm-")).toBe(false);

      // ACP v2
      const v2Updates: SessionUpdate[] = [];
      let v2Subject: unknown;
      let resolveIdle: (() => void) | undefined;
      const idlePromise = new Promise<void>((resolve) => {
        resolveIdle = resolve;
      });
      const v2App = createBugentAcpAgent(sharedOptions);
      const v2Client = client()
        .onNotification("session/update", ({ params }) => {
          v2Updates.push(params.update);
          if (params.update.sessionUpdate === "state_update" && params.update.state === "idle") {
            resolveIdle?.();
          }
        })
        .onRequest("session/request_permission", ({ params }) => {
          v2Subject = params.subject;
          return { outcome: { outcome: "selected", optionId: "reject_once" } };
        });

      await v2Client.connectWith(v2App, async (agent) => {
        await agent.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          info: { name: "test-perm-v2", version: "0.0.1" },
        });
        const created = await agent.request("session/new", { cwd: dir });
        await agent.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "write file" }],
        });
        await idlePromise;
      });

      const v2ToolCall = v2Updates.find(
        (u): u is Extract<SessionUpdate, { sessionUpdate: "tool_call_update" }> =>
          u.sessionUpdate === "tool_call_update",
      );
      expect(v2ToolCall?.toolCallId).toBeDefined();
      expect(v2Subject).toMatchObject({
        type: "tool_call",
        toolCall: {
          toolCallId: v2ToolCall?.toolCallId,
          status: "pending",
        },
      });
    } finally {
      if (prevToolCall === undefined) delete Bun.env.BUGENT_MOCK_TOOL_CALL;
      else Bun.env.BUGENT_MOCK_TOOL_CALL = prevToolCall;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

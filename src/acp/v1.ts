/**
 * ACP v1 adapter (`@agentclientprotocol/sdk`) for clients such as current Zed releases.
 *
 * Mounted alongside ACP v2 via `agentProtocolRouter().withV1(...).withV2(...)` so
 * v1 clients (protocolVersion: 1) and v2 clients (protocolVersion: 2) both work
 * against the same `bugent acp` binary.
 */

import {
  agent as agentV1,
  PROTOCOL_VERSION as PROTOCOL_VERSION_V1,
  RequestError,
  type AgentApp,
  type AgentContext,
  type ContentBlock,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type ToolKind,
} from "@agentclientprotocol/sdk";
import { runUserTurn, type LoopHooks } from "../core/loop.ts";
import { storedText } from "../core/message.ts";
import { createSessionRuntime, type SessionRuntime } from "../core/runtime.ts";
import type { AuthorizationOutcome } from "../permission/authorization.ts";
import { isSandboxMode, type SandboxMode } from "../permission/mode.ts";
import {
  ALLOW_ALL_POLICY,
  composePolicy,
  PermissionPolicy,
  type PermissionRequest,
  type PermissionRule,
} from "../permission/policy.ts";
import { newSessionId } from "../util/id.ts";
import { BUGENT_VERSION } from "../version.ts";
import type { BugentAcpOptions } from "./server.ts";

interface V1SessionEntry {
  runtime: SessionRuntime;
  policy: PermissionPolicy;
  cwd: string;
  abort: AbortController | undefined;
  running: Promise<StopReason> | undefined;
  client: AgentContext | undefined;
}

const MODE_OPTIONS: readonly { value: SandboxMode; name: string; description: string }[] = [
  {
    value: "read-only",
    name: "Read-only",
    description: "Read without prompting; prompt before writes or network access.",
  },
  {
    value: "workspace-write",
    name: "Workspace write",
    description: "Allow workspace reads/writes; prompt before external writes or network access.",
  },
  {
    value: "no-sandbox",
    name: "No prompt",
    description: "Approve all tool calls without prompting.",
  },
];

function toolKindFor(name: string): ToolKind {
  switch (name) {
    case "read_file":
      return "read";
    case "write_file":
    case "edit_file":
    case "apply_patch":
      return "edit";
    case "bash":
      return "execute";
    case "todo_write":
      return "think";
    default:
      return "other";
  }
}

function buildModes(entry: V1SessionEntry): SessionModeState {
  return {
    currentModeId: entry.runtime.mode,
    availableModes: MODE_OPTIONS.map((option) => ({
      id: option.value,
      name: option.name,
      description: option.description,
    })),
  };
}

function buildConfigOptions(entry: V1SessionEntry): SessionConfigOption[] {
  return [
    {
      type: "select",
      id: "mode",
      name: "Mode",
      category: "mode",
      description: "Default approval scope for tool calls in this session.",
      currentValue: entry.runtime.mode,
      options: MODE_OPTIONS.map((option) => ({
        value: option.value,
        name: option.name,
        description: option.description,
      })),
    },
  ];
}

function extractPromptText(blocks: readonly ContentBlock[]): string {
  const parts: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      parts.push(block.uri);
    } else if (
      block.type === "resource" &&
      typeof block.resource === "object" &&
      block.resource !== null
    ) {
      const resource = block.resource as { text?: unknown; uri?: unknown };
      if (typeof resource.text === "string") parts.push(resource.text);
      else if (typeof resource.uri === "string") parts.push(resource.uri);
    }
  }
  return parts.join("\n").trim();
}

function literalPermissionRule(request: PermissionRequest): PermissionRule {
  return {
    tool: request.tool,
    ...(request.resource !== undefined ? { resource: request.resource } : {}),
    decision: "allow",
  };
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

async function sendUpdate(
  context: AgentContext,
  sessionId: string,
  update: SessionUpdate,
): Promise<void> {
  await context.notify("session/update", { sessionId, update });
}

export function createBugentAcpV1Agent(options: BugentAcpOptions): AgentApp {
  const sessions = new Map<string, V1SessionEntry>();

  const requireSession = (sessionId: string): V1SessionEntry => {
    const entry = sessions.get(sessionId);
    if (entry === undefined) {
      throw new RequestError(-32002, `Unknown session: ${sessionId}`, { sessionId });
    }
    return entry;
  };

  const askClientPermission = async (
    entry: V1SessionEntry,
    request: PermissionRequest,
    modeChange: boolean,
  ): Promise<AuthorizationOutcome> => {
    if (options.allowAllPermissions) return "approved";
    const client = entry.client;
    if (client === undefined) return "denied";

    const allowOnceId = "allow_once";
    const allowAlwaysId = "allow_always";
    const rejectOnceId = "reject_once";
    const offered = modeChange
      ? [
          { optionId: allowOnceId, name: "Allow once", kind: "allow_once" as const },
          { optionId: rejectOnceId, name: "Reject", kind: "reject_once" as const },
        ]
      : [
          { optionId: allowOnceId, name: "Allow once", kind: "allow_once" as const },
          { optionId: allowAlwaysId, name: "Always allow", kind: "allow_always" as const },
          { optionId: rejectOnceId, name: "Reject", kind: "reject_once" as const },
        ];

    try {
      const response = await client.request<RequestPermissionResponse>(
        "session/request_permission",
        {
          sessionId: entry.runtime.session.id,
          toolCall: {
            toolCallId: `perm-${Date.now()}`,
            title: request.resource ? `${request.tool}: ${request.resource}` : request.tool,
            kind: toolKindFor(request.tool),
            status: "pending",
            rawInput: { tool: request.tool, resource: request.resource, summary: request.summary },
          },
          options: offered,
        },
      );
      if (response.outcome.outcome !== "selected") return "denied";
      const chosen = response.outcome.optionId;
      if (chosen === allowOnceId) return "approved";
      if (chosen === allowAlwaysId && !modeChange) {
        entry.policy.addRule(literalPermissionRule(request));
        return "approved";
      }
      return "denied";
    } catch {
      return "denied";
    }
  };

  const createEntry = (sessionId: string, cwd: string): V1SessionEntry => {
    const existingRecord = options.store?.getSession(sessionId);
    const providerId = existingRecord?.providerId ?? options.providerId;
    const model = existingRecord?.model ?? options.model;
    const providerConfig = existingRecord?.providerConfig;
    const client = options.registry.resolve(
      { provider: providerId, model },
      {
        ...(providerConfig ?? {}),
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      },
    );
    const policy = new PermissionPolicy(
      options.allowAllPermissions
        ? ALLOW_ALL_POLICY
        : composePolicy(options.config.permissions, options.templateRules),
    );

    const entry: V1SessionEntry = {
      runtime: undefined as unknown as SessionRuntime,
      policy,
      cwd,
      abort: undefined,
      running: undefined,
      client: undefined,
    };

    entry.runtime = createSessionRuntime({
      sessionId,
      client,
      model,
      providerId,
      systemPrompt: options.systemPrompt,
      ...(options.mcpManager !== undefined ? { mcpManager: options.mcpManager } : {}),
      skillManager: options.skillManager,
      cwd,
      store: options.store,
      mode: existingRecord?.sandboxMode ?? options.defaultMode,
      ...(options.config.sandbox?.writablePaths !== undefined
        ? { writablePaths: options.config.sandbox.writablePaths }
        : {}),
      ...(options.config.sandbox?.allowNetwork === true ? { allowNetwork: true } : {}),
      ...(options.config.sandbox?.passEnv !== undefined
        ? { passEnv: options.config.sandbox.passEnv }
        : {}),
      policy,
      interaction: {
        askPermission: (request) => askClientPermission(entry, request, false),
        confirmModeChange: (request, _needed) => askClientPermission(entry, request, true),
      },
    });
    sessions.set(sessionId, entry);
    return entry;
  };

  const loadOrCreateEntry = (sessionId: string): V1SessionEntry => {
    const existing = sessions.get(sessionId);
    if (existing !== undefined) return existing;
    if (options.store === undefined || !options.store.hasSession(sessionId)) {
      throw new RequestError(-32002, `Session not found: ${sessionId}`, { sessionId });
    }
    const record = options.store.getSession(sessionId);
    return createEntry(sessionId, record?.cwd ?? options.cwd);
  };

  const replayHistory = async (client: AgentContext, entry: V1SessionEntry): Promise<void> => {
    const sessionId = entry.runtime.session.id;
    const messages = entry.runtime.session.messages;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      const text = storedText(msg);
      if (text.length === 0) continue;
      if (msg.role === "user" && msg.origin === "user") {
        await sendUpdate(client, sessionId, {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text },
        });
      } else if (msg.role === "assistant") {
        await sendUpdate(client, sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text },
        });
      }
    }
  };

  const applyMode = async (
    client: AgentContext,
    entry: V1SessionEntry,
    mode: SandboxMode,
  ): Promise<void> => {
    const sessionId = entry.runtime.session.id;
    entry.runtime.gate.setMode(mode);
    options.store?.setSandboxMode(sessionId, mode);
    await sendUpdate(client, sessionId, {
      sessionUpdate: "current_mode_update",
      currentModeId: mode,
    });
    await sendUpdate(client, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: buildConfigOptions(entry),
    });
  };

  return agentV1()
    .onRequest("initialize", ({ params }) => {
      return {
        protocolVersion: Math.min(params.protocolVersion, PROTOCOL_VERSION_V1),
        agentInfo: {
          name: "bugent",
          title: "Bugent",
          version: BUGENT_VERSION,
        },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            list: {},
            close: {},
            resume: {},
          },
        },
      };
    })
    .onRequest("session/new", ({ params }) => {
      const sessionId = newSessionId();
      const entry = createEntry(sessionId, params.cwd || options.cwd);
      return {
        sessionId,
        modes: buildModes(entry),
        configOptions: buildConfigOptions(entry),
      };
    })
    .onRequest("session/load", async ({ params, client }) => {
      const entry = loadOrCreateEntry(params.sessionId);
      entry.client = client;
      await replayHistory(client, entry);
      return {
        modes: buildModes(entry),
        configOptions: buildConfigOptions(entry),
      };
    })
    .onRequest("session/resume", ({ params, client }) => {
      const entry = loadOrCreateEntry(params.sessionId);
      entry.client = client;
      return {
        modes: buildModes(entry),
        configOptions: buildConfigOptions(entry),
      };
    })
    .onRequest("session/list", () => {
      if (options.store !== undefined) {
        return {
          sessions: options.store.listSessions(50).map((record) => ({
            sessionId: record.id,
            cwd: record.cwd ?? options.cwd,
            ...(record.title !== null ? { title: record.title } : {}),
            updatedAt: new Date(record.updatedAt).toISOString(),
          })),
        };
      }
      return {
        sessions: [...sessions.values()].map((entry) => ({
          sessionId: entry.runtime.session.id,
          cwd: entry.cwd,
        })),
      };
    })
    .onRequest("session/close", async ({ params }) => {
      const entry = sessions.get(params.sessionId);
      if (entry === undefined) return;
      entry.abort?.abort();
      if (entry.running !== undefined) {
        await entry.running.catch(() => undefined);
      }
      entry.runtime.dispose();
      sessions.delete(params.sessionId);
    })
    .onRequest("session/set_mode", async ({ params, client }) => {
      const entry = requireSession(params.sessionId);
      if (!isSandboxMode(params.modeId)) {
        throw new RequestError(
          -32602,
          `Invalid modeId: ${params.modeId}. Expected read-only | workspace-write | no-sandbox`,
        );
      }
      await applyMode(client, entry, params.modeId);
    })
    .onRequest("session/set_config_option", async ({ params, client }) => {
      const entry = requireSession(params.sessionId);
      if (params.configId !== "mode") {
        throw new RequestError(-32602, `Unsupported config option: ${params.configId}`);
      }
      if (typeof params.value !== "string" || !isSandboxMode(params.value)) {
        throw new RequestError(
          -32602,
          `Invalid mode value: ${String(params.value)}. Expected read-only | workspace-write | no-sandbox`,
        );
      }
      await applyMode(client, entry, params.value);
      return { configOptions: buildConfigOptions(entry) };
    })
    .onRequest("session/prompt", async ({ params, client }) => {
      const entry = requireSession(params.sessionId);
      if (entry.running !== undefined) {
        throw new RequestError(-32000, `Session ${params.sessionId} is already running a turn`);
      }

      const text = extractPromptText(params.prompt);
      if (text.length === 0) {
        throw new RequestError(-32602, "Prompt must contain at least one non-empty text block");
      }

      entry.client = client;
      const abortController = new AbortController();
      entry.abort = abortController;

      let updateChain = Promise.resolve();
      const emit = (update: SessionUpdate): void => {
        updateChain = updateChain
          .then(() => sendUpdate(client, params.sessionId, update))
          .catch(() => undefined);
      };

      const hooks: LoopHooks = {
        onText(delta) {
          if (delta.length === 0) return;
          emit({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: delta },
          });
        },
        onReasoning(delta) {
          if (delta.length === 0) return;
          emit({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: delta },
          });
        },
        onToolCall(call) {
          emit({
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title: call.name,
            name: call.name,
            kind: toolKindFor(call.name),
            status: "in_progress",
            rawInput: call.args,
          });
        },
        onToolProgress(call, chunk) {
          if (chunk.length === 0) return;
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            content: [{ type: "content", content: { type: "text", text: chunk } }],
          });
        },
        onToolResult(call, result) {
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            status: result.ok ? "completed" : "failed",
            rawOutput: result.output,
            content: [{ type: "content", content: { type: "text", text: result.output } }],
          });
        },
      };

      const runPromise = (async (): Promise<StopReason> => {
        try {
          const result = await runUserTurn(entry.runtime.session, text, {
            tools: entry.runtime.tools,
            hooks,
            cwd: entry.cwd,
            signal: abortController.signal,
            ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          });
          if (abortController.signal.aborted) return "cancelled";
          if (result.reason === "length") return "max_tokens";
          return "end_turn";
        } catch (error) {
          if (abortController.signal.aborted || isAbortError(error)) return "cancelled";
          throw error;
        } finally {
          await updateChain;
          entry.abort = undefined;
          entry.running = undefined;
        }
      })();

      entry.running = runPromise;
      const stopReason = await runPromise;
      return { stopReason };
    })
    .onNotification("session/cancel", ({ params }) => {
      const entry = sessions.get(params.sessionId);
      entry?.abort?.abort();
    });
}

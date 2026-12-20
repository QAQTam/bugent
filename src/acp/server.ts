/**
 * bugent ACP v2 server (`@agentclientprotocol/sdk/experimental/v2`).
 *
 * Exposes `bugent` sessions over newline-delimited JSON-RPC 2.0 (stdio),
 * mapping `SessionRuntime` / `runUserTurn` / `LoopHooks` directly onto ACP v2:
 *   - `onText`           → `agent_message_chunk`
 *   - `onReasoning`      → `agent_thought_chunk`
 *   - `onToolCall`       → `tool_call_update` (`status: "in_progress"`)
 *   - `onToolProgress`   → `tool_call_content_chunk`
 *   - `onToolResult`     → `tool_call_update` (`status: "completed" | "failed"`)
 *   - `onUsage`          → `usage_update` (`used`)
 *   - `askPermission`    → `session/request_permission`
 *   - `session/cancel`   → aborts active `AbortController`, emits `idle` (`cancelled`)
 *   - `set_config_option`→ switches permission mode (`read-only`/`workspace-write`/`no-sandbox`)
 *
 * All diagnostic output MUST go to stderr; stdout carries ACP JSON-RPC only.
 */

import {
  agent,
  agentProtocolRouter,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentContext,
  type ContentBlock,
  type SessionConfigOption,
  type SessionUpdate,
  type ToolKind,
} from "@agentclientprotocol/sdk/experimental/v2";
import { createBugentAcpV1Agent } from "./v1.ts";
import type { BugentConfig } from "../config/schema.ts";
import { runUserTurn, type LoopHooks } from "../core/loop.ts";
import { storedText } from "../core/message.ts";
import { createSessionRuntime, type SessionRuntime } from "../core/runtime.ts";
import type { McpManager } from "../mcp/manager.ts";
import type { AuthorizationOutcome } from "../permission/authorization.ts";
import { isSandboxMode, type SandboxMode } from "../permission/mode.ts";
import {
  ALLOW_ALL_POLICY,
  composePolicy,
  PermissionPolicy,
  type PermissionRequest,
  type PermissionRule,
} from "../permission/policy.ts";
import type { ProviderRegistry } from "../provider/registry.ts";
import type { SkillManager } from "../skills/manager.ts";
import type { SessionStore } from "../store/repository.ts";
import { newSessionId } from "../util/id.ts";
import { BUGENT_VERSION } from "../version.ts";

export interface BugentAcpOptions {
  config: BugentConfig;
  registry: ProviderRegistry;
  providerId: string;
  model: string;
  systemPrompt: string;
  cwd: string;
  store: SessionStore | undefined;
  defaultMode: SandboxMode;
  allowAllPermissions: boolean;
  templateRules: readonly PermissionRule[];
  mcpManager?: McpManager;
  skillManager: SkillManager;
  apiKey?: string;
  maxSteps?: number;
}

interface AcpSessionEntry {
  runtime: SessionRuntime;
  policy: PermissionPolicy;
  cwd: string;
  abort: AbortController | undefined;
  running: Promise<void> | undefined;
  lastStopReason: "end_turn" | "max_tokens" | "cancelled" | "error" | null;
  msgCounter: number;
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

function buildConfigOptions(entry: AcpSessionEntry): SessionConfigOption[] {
  return [
    {
      type: "select",
      configId: "mode",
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
    } else if (block.type === "resource" && typeof block.resource === "object" && block.resource !== null) {
      const resource = block.resource as { text?: unknown; uri?: unknown };
      if (typeof resource.text === "string") parts.push(resource.text);
      else if (typeof resource.uri === "string") parts.push(resource.uri);
    }
  }
  return parts.join("\n").trim();
}

function nextMessageId(entry: AcpSessionEntry, prefix: string): string {
  entry.msgCounter += 1;
  return `${prefix}-${entry.msgCounter}`;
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

function toIdleUpdate(
  stopReason: AcpSessionEntry["lastStopReason"],
  errorMessage?: string,
): SessionUpdate {
  switch (stopReason) {
    case "end_turn":
      return { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" };
    case "max_tokens":
      return { sessionUpdate: "state_update", state: "idle", stopReason: "max_tokens" };
    case "cancelled":
      return { sessionUpdate: "state_update", state: "idle", stopReason: "cancelled" };
    case "error":
      return {
        sessionUpdate: "state_update",
        state: "idle",
        stopReason: "error",
        error: { code: -32000, message: errorMessage ?? "Turn failed" },
      };
    case null:
      return { sessionUpdate: "state_update", state: "idle" };
  }
}

export function createBugentAcpAgent(options: BugentAcpOptions): AgentApp {
  const sessions = new Map<string, AcpSessionEntry>();

  const requireSession = (sessionId: string): AcpSessionEntry => {
    const entry = sessions.get(sessionId);
    if (entry === undefined) {
      throw new RequestError(-32002, `Unknown session: ${sessionId}`, { sessionId });
    }
    return entry;
  };

  const askClientPermission = async (
    entry: AcpSessionEntry,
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

    const title = request.resource
      ? `${request.tool}: ${request.resource}`
      : `Allow ${request.tool}?`;

    try {
      const response = await client.request(
        "session/request_permission",
        {
          sessionId: entry.runtime.session.id,
          title,
          description: request.summary,
          options: offered,
        },
        entry.abort !== undefined
          ? { cancellationSignal: entry.abort.signal, stopWaitingOnCancel: true }
          : undefined,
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

  const createEntry = (sessionId: string, cwd: string): AcpSessionEntry => {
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

    const entry: AcpSessionEntry = {
      runtime: undefined as unknown as SessionRuntime,
      policy,
      cwd,
      abort: undefined,
      running: undefined,
      lastStopReason: null,
      msgCounter: 0,
      client: undefined,
    };

    const runtime = createSessionRuntime({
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
    entry.runtime = runtime;
    sessions.set(sessionId, entry);
    return entry;
  };

  const replaySessionHistory = async (
    context: AgentContext,
    entry: AcpSessionEntry,
  ): Promise<void> => {
    const sessionId = entry.runtime.session.id;
    const messages = entry.runtime.session.messages;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.role === "user" && msg.origin === "user") {
        const text = storedText(msg);
        if (text.length === 0) continue;
        await sendUpdate(context, sessionId, {
          sessionUpdate: "user_message",
          messageId: `msg-${msg.msgid}`,
          content: [{ type: "text", text }],
        });
      } else if (msg.role === "assistant") {
        const text = storedText(msg);
        if (text.length === 0) continue;
        await sendUpdate(context, sessionId, {
          sessionUpdate: "agent_message",
          messageId: `msg-${msg.msgid}`,
          content: [{ type: "text", text }],
        });
      }
    }
    await sendUpdate(context, sessionId, { sessionUpdate: "replay_complete" });
  };

  const app = agent()
    .onRequest("initialize", ({ params }) => {
      const requested = params.protocolVersion;
      if (requested < PROTOCOL_VERSION) {
        throw new RequestError(
          -32022,
          `Unsupported ACP protocol version ${requested}; server supports ${PROTOCOL_VERSION}`,
        );
      }
      return {
        protocolVersion: PROTOCOL_VERSION,
        info: {
          name: "bugent",
          title: "Bugent",
          version: BUGENT_VERSION,
        },
        capabilities: {
          session: {},
        },
      };
    })
    .onRequest("session/new", ({ params }) => {
      const sessionId = newSessionId();
      const cwd = params.cwd || options.cwd;
      const entry = createEntry(sessionId, cwd);
      return {
        sessionId,
        configOptions: buildConfigOptions(entry),
      };
    })
    .onRequest("session/resume", async (ctx) => {
      const { params, client } = ctx;
      const sessionId = params.sessionId;
      let entry = sessions.get(sessionId);
      if (entry === undefined) {
        if (options.store === undefined || !options.store.hasSession(sessionId)) {
          throw new RequestError(-32002, `Session not found: ${sessionId}`, { sessionId });
        }
        const record = options.store.getSession(sessionId);
        entry = createEntry(sessionId, record?.cwd ?? options.cwd);
      }
      entry.client = client;

      if (params.replayFrom !== undefined && params.replayFrom !== null) {
        await replaySessionHistory(client, entry);
      }

      if (entry.running !== undefined) {
        await sendUpdate(client, sessionId, { sessionUpdate: "state_update", state: "running" });
      } else {
        await sendUpdate(client, sessionId, toIdleUpdate(entry.lastStopReason));
      }

      return {
        configOptions: buildConfigOptions(entry),
      };
    })
    .onRequest("session/list", () => {
      if (options.store !== undefined) {
        const list = options.store.listSessions(50);
        return {
          sessions: list.map((record) => ({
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
    .onRequest("session/set_config_option", async (ctx) => {
      const { params, client } = ctx;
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
      entry.runtime.gate.setMode(params.value);
      options.store?.setSandboxMode(params.sessionId, params.value);
      const configOptions = buildConfigOptions(entry);
      await sendUpdate(client, params.sessionId, {
        sessionUpdate: "config_option_update",
        configOptions,
      });
      return { configOptions };
    })
    .onRequest("session/prompt", async (ctx) => {
      const { params, client } = ctx;
      const entry = requireSession(params.sessionId);
      if (entry.running !== undefined) {
        throw new RequestError(-32000, `Session ${params.sessionId} is already running a turn`);
      }

      const text = extractPromptText(params.prompt);
      if (text.length === 0) {
        throw new RequestError(-32602, "Prompt must contain at least one non-empty text block");
      }

      entry.client = client;
      const userMessageId = nextMessageId(entry, "user");
      const abortController = new AbortController();
      entry.abort = abortController;

      await sendUpdate(client, params.sessionId, {
        sessionUpdate: "user_message",
        messageId: userMessageId,
        content: [{ type: "text", text }],
      });
      await sendUpdate(client, params.sessionId, {
        sessionUpdate: "state_update",
        state: "running",
      });

      let assistantMessageId: string | undefined;
      let thoughtMessageId: string | undefined;

      // Serialize outgoing session/update notifications to guarantee arrival order.
      let updateChain = Promise.resolve();
      const emit = (update: SessionUpdate): void => {
        updateChain = updateChain
          .then(() => sendUpdate(client, params.sessionId, update))
          .catch(() => undefined);
      };

      const hooks: LoopHooks = {
        onText(delta) {
          if (delta.length === 0) return;
          if (assistantMessageId === undefined) {
            assistantMessageId = nextMessageId(entry, "assistant");
          }
          emit({
            sessionUpdate: "agent_message_chunk",
            messageId: assistantMessageId,
            content: { type: "text", text: delta },
          });
        },
        onReasoning(delta) {
          if (delta.length === 0) return;
          if (thoughtMessageId === undefined) {
            thoughtMessageId = nextMessageId(entry, "thought");
          }
          emit({
            sessionUpdate: "agent_thought_chunk",
            messageId: thoughtMessageId,
            content: { type: "text", text: delta },
          });
        },
        onAssistant() {
          assistantMessageId = undefined;
          thoughtMessageId = undefined;
        },
        onToolCall(call) {
          assistantMessageId = undefined;
          thoughtMessageId = undefined;
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            name: call.name,
            title: call.name,
            kind: toolKindFor(call.name),
            status: "in_progress",
            rawInput: call.args,
          });
        },
        onToolProgress(call, chunk) {
          if (chunk.length === 0) return;
          emit({
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: call.id,
            content: {
              type: "content",
              content: { type: "text", text: chunk },
            },
          });
        },
        onToolResult(call, result) {
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            status: result.ok ? "completed" : "failed",
            rawOutput: result.output,
            content: [
              {
                type: "content",
                content: { type: "text", text: result.output },
              },
            ],
          });
        },
        onUsage(usage) {
          emit({
            sessionUpdate: "usage_update",
            used: usage.input + usage.output,
          });
        },
      };

      entry.running = (async () => {
        let stopReason: "end_turn" | "max_tokens" | "cancelled" | "error" = "end_turn";
        let errorMessage: string | undefined;
        try {
          const result = await runUserTurn(entry.runtime.session, text, {
            tools: entry.runtime.tools,
            hooks,
            cwd: entry.cwd,
            signal: abortController.signal,
            ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
          });
          if (abortController.signal.aborted) stopReason = "cancelled";
          else if (result.reason === "length") stopReason = "max_tokens";
          else if (result.reason === "error") stopReason = "error";
          else stopReason = "end_turn";
        } catch (error) {
          if (abortController.signal.aborted || isAbortError(error)) {
            stopReason = "cancelled";
          } else {
            stopReason = "error";
            errorMessage = error instanceof Error ? error.message : String(error);
          }
        } finally {
          await updateChain;
          entry.abort = undefined;
          entry.running = undefined;
          entry.lastStopReason = stopReason;
          await sendUpdate(client, params.sessionId, toIdleUpdate(stopReason, errorMessage)).catch(
            () => undefined,
          );
        }
      })();

      return { messageId: userMessageId };
    })
    .onNotification("session/cancel", ({ params }) => {
      const entry = sessions.get(params.sessionId);
      entry?.abort?.abort();
    });

  return app;
}

export async function runAcpServer(options: BugentAcpOptions): Promise<void> {
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        process.stdout.write(chunk, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
  });
  const input = Bun.stdin.stream();
  const stream = ndJsonStream(output, input);
  const router = agentProtocolRouter()
    .withV1(createBugentAcpV1Agent(options))
    .withV2(createBugentAcpAgent(options));
  const connection = router.connect(stream);
  await connection.closed;
}

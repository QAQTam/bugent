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
  type AvailableCommand,
  type ClientCapabilities,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionConfigSelectOption,
  type SessionModeState,
  type SessionUpdate,
  type StopReason,
  type ToolCallContent,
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
} from "../permission/policy.ts";
import {
  defaultContextWindow,
  probeProviderCatalog,
  type ProviderCatalog,
} from "../provider/model-window.ts";
import { createShellRunner } from "../tools/bash.ts";
import { currentTodoList } from "../tools/todo.ts";
import { newSessionId } from "../util/id.ts";
import { BUGENT_VERSION } from "../version.ts";
import {
  askUserViaElicitation,
  createAcpFileIO,
  createAcpTerminalRunner,
  type AcpHostContext,
} from "./host.ts";
import type { BugentAcpOptions } from "./server.ts";
import {
  buildEditsPresentation,
  buildPlanEntries,
  buildToolDiffContent,
  deriveSessionTitle,
  extractPromptText,
  isAbortError,
  literalPermissionRule,
  MODE_OPTIONS,
  normalizeSessionTitle,
  parseModelSelection,
  snapshotFileBeforeEdit,
  toolKindFor,
  toolLocationsFor,
  toolTitleFor,
  type FileEditSnapshot,
} from "./shared.ts";

interface V1SessionEntry {
  runtime: SessionRuntime;
  policy: PermissionPolicy;
  cwd: string;
  providerId: string;
  model: string;
  title: string | undefined;
  titleLocked: boolean;
  updatedAt: number;
  lastUsedTokens: number | undefined;
  pendingExecCalls: string[];
  terminalIds: Map<string, string>;
  onTerminalCreated: ((terminalId: string, callId?: string) => void) | undefined;
  abort: AbortController | undefined;
  running: Promise<StopReason> | undefined;
  client: AgentContext | undefined;
}

const AVAILABLE_COMMANDS: readonly AvailableCommand[] = [
  {
    name: "mode",
    description: "Show or switch permission mode (read-only, workspace-write, no-sandbox).",
    input: { hint: "read-only | workspace-write | no-sandbox" },
  },
  {
    name: "model",
    description: "Show or switch the active model (supports <provider>/<model>).",
    input: { hint: "model name" },
  },
  {
    name: "context",
    description: "Show message count, token usage, and context window size.",
  },
  {
    name: "clear",
    description: "Clear in-memory conversation history (or advise creating a new thread when persisted).",
  },
];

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

function extractCommand(text: string): { name: string; arg: string } | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return undefined;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (match === null) return undefined;
  const name = match[1]!.toLowerCase();
  if (name !== "mode" && name !== "model" && name !== "context" && name !== "clear") {
    return undefined;
  }
  return { name, arg: (match[2] ?? "").trim() };
}

async function sendUpdate(
  context: AgentContext,
  sessionId: string,
  update: SessionUpdate,
): Promise<void> {
  await context.notify("session/update", { sessionId, update });
}

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function createBugentAcpV1Agent(options: BugentAcpOptions): AgentApp {
  const sessions = new Map<string, V1SessionEntry>();
  const catalogCache = new Map<string, ProviderCatalog>();
  const catalogInFlight = new Set<string>();
  const debugEnabled = Bun.env.BUGENT_ACP_DEBUG === "1";
  let clientCapabilities: ClientCapabilities | undefined;

  const knownProviderIds = (): string[] => options.registry.list().map((p) => p.id);

  const contextWindowFor = (providerId: string, model: string): number | undefined => {
    const provider = options.registry.get(providerId);
    return (
      provider?.contextWindow ??
      catalogCache.get(providerId)?.contextWindows.get(model) ??
      defaultContextWindow(model)
    );
  };

  const buildModelOptions = (entry: V1SessionEntry): SessionConfigSelectOption[] => {
    const providers = knownProviderIds();
    const showProvider = providers.length > 1;
    const seen = new Set<string>();
    const result: SessionConfigSelectOption[] = [];

    const push = (providerId: string, model: string, description?: string): void => {
      const value = `${providerId}/${model}`;
      if (seen.has(value)) return;
      seen.add(value);
      result.push({
        value,
        name: showProvider ? `${providerId} · ${model}` : model,
        ...(description !== undefined ? { description } : {}),
      });
    };

    push(entry.providerId, entry.model, "Active model");
    if (options.providerId !== entry.providerId || options.model !== entry.model) {
      push(options.providerId, options.model, "Default configured model");
    }

    for (let i = 0; i < providers.length; i += 1) {
      const providerId = providers[i]!;
      const catalog = catalogCache.get(providerId);
      if (catalog === undefined) continue;
      for (let j = 0; j < catalog.models.length; j += 1) {
        push(providerId, catalog.models[j]!);
      }
    }

    return result;
  };

  const buildConfigOptions = (entry: V1SessionEntry): SessionConfigOption[] => {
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
      {
        type: "select",
        id: "model",
        name: "Model",
        category: "model",
        description: "Model used for turns in this session.",
        currentValue: `${entry.providerId}/${entry.model}`,
        options: buildModelOptions(entry),
      },
    ];
  };

  const probeCatalogInBackground = (entry: V1SessionEntry): void => {
    const providerId = entry.providerId;
    if (catalogCache.has(providerId) || catalogInFlight.has(providerId)) return;
    const provider = options.registry.get(providerId);
    const baseUrl = provider?.baseUrl;
    if (baseUrl === undefined || baseUrl.length === 0) return;

    catalogInFlight.add(providerId);
    const apiKey = options.apiKey ?? provider?.apiKey;
    void probeProviderCatalog({
      baseUrl,
      ...(apiKey !== undefined ? { apiKey } : {}),
      ...(provider?.headers !== undefined ? { headers: provider.headers } : {}),
    })
      .then(async (catalog) => {
        if (catalog === undefined) return;
        catalogCache.set(providerId, catalog);
        for (const active of sessions.values()) {
          if (active.client === undefined) continue;
          await sendUpdate(active.client, active.runtime.session.id, {
            sessionUpdate: "config_option_update",
            configOptions: buildConfigOptions(active),
          }).catch(() => undefined);
        }
      })
      .finally(() => {
        catalogInFlight.delete(providerId);
      });
  };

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

    const toolCallId = request.toolCallId ?? `perm-${Date.now()}`;
    try {
      const response = await client.request<RequestPermissionResponse>(
        "session/request_permission",
        {
          sessionId: entry.runtime.session.id,
          toolCall: {
            toolCallId,
            title: request.resource ? `${request.tool}: ${request.resource}` : request.tool,
            kind: toolKindFor(request.tool) as ToolKind,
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

  const buildRuntime = (
    entry: V1SessionEntry,
    sessionId: string,
    providerId: string,
    model: string,
    mode: SandboxMode,
    providerConfig?: ReturnType<typeof options.registry.get>,
    restore?: ReturnType<V1SessionEntry["runtime"]["session"]["messages"]["slice"]>,
  ): SessionRuntime => {
    const client = options.registry.resolve(
      { provider: providerId, model },
      {
        ...(providerConfig ?? {}),
        ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      },
    );
    const hostContext: AcpHostContext = {
      getClient: () => entry.client,
      getCapabilities: () => clientCapabilities,
      getSessionId: () => sessionId,
    };
    const fileIO = createAcpFileIO(hostContext);
    const fallbackRunner = createShellRunner(undefined, {
      ...(options.config.sandbox?.passEnv !== undefined
        ? { passEnv: options.config.sandbox.passEnv }
        : {}),
    });
    const runner = createAcpTerminalRunner({
      ...hostContext,
      fallback: fallbackRunner,
      onTerminalCreated: (terminalId, callId) => {
        entry.onTerminalCreated?.(terminalId, callId);
      },
    });
    return createSessionRuntime({
      sessionId,
      client,
      model,
      providerId,
      systemPrompt: options.systemPrompt,
      ...(options.mcpManager !== undefined ? { mcpManager: options.mcpManager } : {}),
      skillManager: options.skillManager,
      cwd: entry.cwd,
      store: options.store,
      ...(restore !== undefined ? { restore } : {}),
      mode,
      ...(options.config.sandbox?.writablePaths !== undefined
        ? { writablePaths: options.config.sandbox.writablePaths }
        : {}),
      ...(options.config.sandbox?.allowNetwork === true ? { allowNetwork: true } : {}),
      ...(options.config.sandbox?.passEnv !== undefined
        ? { passEnv: options.config.sandbox.passEnv }
        : {}),
      fileIO,
      runner,
      policy: entry.policy,
      interaction: {
        askPermission: (request) => askClientPermission(entry, request, false),
        confirmModeChange: (request, _needed) => askClientPermission(entry, request, true),
      },
    });
  };

  const createEntry = (sessionId: string, cwd: string): V1SessionEntry => {
    const existingRecord = options.store?.getSession(sessionId);
    const providerId = existingRecord?.providerId ?? options.providerId;
    const model = existingRecord?.model ?? options.model;
    const providerConfig = existingRecord?.providerConfig;
    const policy = new PermissionPolicy(
      options.allowAllPermissions
        ? ALLOW_ALL_POLICY
        : composePolicy(options.config.permissions, options.templateRules),
    );

    const entry: V1SessionEntry = {
      runtime: undefined as unknown as SessionRuntime,
      policy,
      cwd,
      providerId,
      model,
      title: existingRecord?.title,
      titleLocked: existingRecord?.title !== undefined,
      updatedAt: existingRecord?.updatedAt ?? Date.now(),
      lastUsedTokens: undefined,
      pendingExecCalls: [],
      terminalIds: new Map(),
      onTerminalCreated: undefined,
      abort: undefined,
      running: undefined,
      client: undefined,
    };

    entry.runtime = buildRuntime(
      entry,
      sessionId,
      providerId,
      model,
      existingRecord?.sandboxMode ?? options.defaultMode,
      providerConfig,
    );
    sessions.set(sessionId, entry);
    probeCatalogInBackground(entry);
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

  const scheduleAvailableCommands = (
    client: AgentContext,
    sessionId: string,
    entry: V1SessionEntry,
  ): void => {
    const timer = setTimeout(() => {
      if (sessions.get(sessionId) !== entry) return;
      void sendUpdate(client, sessionId, {
        sessionUpdate: "available_commands_update",
        availableCommands: [...AVAILABLE_COMMANDS],
      }).catch(() => undefined);
    }, 0);
    timer.unref?.();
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

    const todos = currentTodoList(messages).todos;
    if (todos.length > 0) {
      await sendUpdate(client, sessionId, {
        sessionUpdate: "plan",
        entries: todos.map((todo) => ({
          content: todo.status === "in_progress" && todo.activeForm ? todo.activeForm : todo.content,
          priority: "medium" as const,
          status: todo.status,
        })),
      });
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
    entry.updatedAt = Date.now();
    await sendUpdate(client, sessionId, {
      sessionUpdate: "current_mode_update",
      currentModeId: mode,
    });
    await sendUpdate(client, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: buildConfigOptions(entry),
    });
  };

  const applyModel = async (
    client: AgentContext,
    entry: V1SessionEntry,
    rawValue: string,
  ): Promise<void> => {
    if (entry.running !== undefined) {
      throw new RequestError(-32000, "Cannot switch model while a turn is running");
    }
    const trimmed = rawValue.trim();
    if (trimmed.length === 0) {
      throw new RequestError(-32602, "Model value must not be empty");
    }
    const { providerId, model } = parseModelSelection(trimmed, entry.providerId, knownProviderIds());
    if (options.registry.get(providerId) === undefined) {
      throw new RequestError(-32602, `Unknown provider: ${providerId}`);
    }

    const sessionId = entry.runtime.session.id;
    const mode = entry.runtime.mode;
    const existingMessages =
      options.store === undefined ? entry.runtime.session.messages.slice() : undefined;

    options.store?.setModelProvider(sessionId, model, providerId);
    const nextRuntime = buildRuntime(
      entry,
      sessionId,
      providerId,
      model,
      mode,
      undefined,
      existingMessages,
    );
    entry.runtime.dispose();
    entry.runtime = nextRuntime;
    entry.providerId = providerId;
    entry.model = model;
    entry.updatedAt = Date.now();
    probeCatalogInBackground(entry);

    await sendUpdate(client, sessionId, {
      sessionUpdate: "config_option_update",
      configOptions: buildConfigOptions(entry),
    });
  };

  const setTitle = async (
    client: AgentContext | undefined,
    sessionId: string,
    title: string,
    locked: boolean,
  ): Promise<string> => {
    const normalized = normalizeSessionTitle(title);
    if (normalized.length === 0) {
      throw new RequestError(-32602, "Session title must not be empty");
    }
    const entry = sessions.get(sessionId);
    if (entry === undefined && (options.store === undefined || !options.store.hasSession(sessionId))) {
      throw new RequestError(-32002, `Session not found: ${sessionId}`, { sessionId });
    }
    const updatedAt = Date.now();
    if (entry !== undefined) {
      entry.title = normalized;
      if (locked) entry.titleLocked = true;
      entry.updatedAt = updatedAt;
    }
    options.store?.setTitle(sessionId, normalized);
    if (client !== undefined) {
      await sendUpdate(client, sessionId, {
        sessionUpdate: "session_info_update",
        title: normalized,
        updatedAt: new Date(updatedAt).toISOString(),
      });
    }
    return normalized;
  };

  const handleSlashCommand = async (
    client: AgentContext,
    entry: V1SessionEntry,
    name: string,
    arg: string,
  ): Promise<StopReason> => {
    const sessionId = entry.runtime.session.id;
    const reply = async (text: string): Promise<StopReason> => {
      await sendUpdate(client, sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      return "end_turn";
    };

    if (name === "mode") {
      if (arg.length === 0) {
        return reply(`Current mode: \`${entry.runtime.mode}\` (available: read-only, workspace-write, no-sandbox).`);
      }
      if (!isSandboxMode(arg)) {
        return reply(`Invalid mode \`${arg}\`. Expected: read-only, workspace-write, or no-sandbox.`);
      }
      await applyMode(client, entry, arg);
      return reply(`Mode switched to \`${arg}\`.`);
    }

    if (name === "model") {
      if (arg.length === 0) {
        const discovered = catalogCache.get(entry.providerId)?.models ?? [];
        const hint =
          discovered.length > 0 ? `\nAvailable (${entry.providerId}): ${discovered.join(", ")}` : "";
        return reply(`Current model: \`${entry.providerId}/${entry.model}\`.${hint}`);
      }
      try {
        await applyModel(client, entry, arg);
        return reply(`Model switched to \`${entry.providerId}/${entry.model}\`.`);
      } catch (error) {
        return reply(`Failed to switch model: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    if (name === "context") {
      const windowSize = contextWindowFor(entry.providerId, entry.model);
      const count = entry.runtime.session.messages.length;
      const usedText =
        entry.lastUsedTokens !== undefined ? formatNumber(entry.lastUsedTokens) : "unknown";
      const sizeText = windowSize !== undefined ? formatNumber(windowSize) : "unknown";
      const pct =
        entry.lastUsedTokens !== undefined && windowSize !== undefined && windowSize > 0
          ? ` (${Math.round((entry.lastUsedTokens / windowSize) * 100)}%)`
          : "";
      return reply(
        `Session \`${sessionId}\`\n- Model: \`${entry.providerId}/${entry.model}\`\n- Mode: \`${entry.runtime.mode}\`\n- Messages: ${count}\n- Usage: ${usedText} / ${sizeText}${pct}`,
      );
    }

    // /clear
    if (options.store !== undefined) {
      return reply("Persisted sessions are append-only. Start a new thread to clear context.");
    }
    const nextRuntime = buildRuntime(entry, sessionId, entry.providerId, entry.model, entry.runtime.mode);
    entry.runtime.dispose();
    entry.runtime = nextRuntime;
    entry.lastUsedTokens = undefined;
    entry.updatedAt = Date.now();
    return reply("Cleared in-memory conversation history.");
  };

  return agentV1()
    .onRequest("initialize", ({ params }) => {
      clientCapabilities = params.clientCapabilities ?? undefined;
      if (debugEnabled) {
        console.error(
          `[bugent:acp] initialize ${JSON.stringify({
            requestedProtocolVersion: params.protocolVersion,
            clientInfo: params.clientInfo ?? null,
            clientCapabilities: params.clientCapabilities ?? null,
          })}`,
        );
      }
      return {
        protocolVersion: Math.min(params.protocolVersion, PROTOCOL_VERSION_V1),
        agentInfo: {
          name: "bugent",
          title: "Bugent",
          version: BUGENT_VERSION,
        },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {
            embeddedContext: true,
          },
          sessionCapabilities: {
            list: {},
            close: {},
            resume: {},
            delete: {},
            title: {},
          },
        },
      };
    })
    .onRequest("session/new", ({ params, client }) => {
      const sessionId = newSessionId();
      const entry = createEntry(sessionId, params.cwd || options.cwd);
      entry.client = client;
      if (debugEnabled) {
        const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
        console.error(
          `[bugent:acp] session/new ${JSON.stringify({ sessionId, cwd: entry.cwd, mcpServerCount: mcpServers.length })}`,
        );
      }
      scheduleAvailableCommands(client, sessionId, entry);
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
      scheduleAvailableCommands(client, params.sessionId, entry);
      return {
        modes: buildModes(entry),
        configOptions: buildConfigOptions(entry),
      };
    })
    .onRequest("session/resume", ({ params, client }) => {
      const entry = loadOrCreateEntry(params.sessionId);
      entry.client = client;
      scheduleAvailableCommands(client, params.sessionId, entry);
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
            ...(record.title !== undefined ? { title: record.title } : {}),
            updatedAt: new Date(record.updatedAt).toISOString(),
          })),
        };
      }
      return {
        sessions: [...sessions.values()].map((entry) => ({
          sessionId: entry.runtime.session.id,
          cwd: entry.cwd,
          ...(entry.title !== undefined ? { title: entry.title } : {}),
          updatedAt: new Date(entry.updatedAt).toISOString(),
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
    .onRequest("session/delete", async ({ params }) => {
      const entry = sessions.get(params.sessionId);
      const existedInStore = options.store?.hasSession(params.sessionId) ?? false;
      if (entry === undefined && !existedInStore) {
        throw new RequestError(-32002, `Session not found: ${params.sessionId}`, {
          sessionId: params.sessionId,
        });
      }
      if (entry !== undefined) {
        entry.abort?.abort();
        if (entry.running !== undefined) {
          await entry.running.catch(() => undefined);
        }
        entry.runtime.dispose();
        sessions.delete(params.sessionId);
      }
      options.store?.deleteSession(params.sessionId);
      return {};
    })
    .onRequest("session/set_title", async ({ params, client }) => {
      const title = await setTitle(client, params.sessionId, params.title, true);
      return { title };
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
      if (params.configId === "mode") {
        if (typeof params.value !== "string" || !isSandboxMode(params.value)) {
          throw new RequestError(
            -32602,
            `Invalid mode value: ${String(params.value)}. Expected read-only | workspace-write | no-sandbox`,
          );
        }
        await applyMode(client, entry, params.value);
        return { configOptions: buildConfigOptions(entry) };
      }
      if (params.configId === "model") {
        if (typeof params.value !== "string") {
          throw new RequestError(-32602, `Invalid model value: ${String(params.value)}`);
        }
        await applyModel(client, entry, params.value);
        return { configOptions: buildConfigOptions(entry) };
      }
      throw new RequestError(-32602, `Unsupported config option: ${params.configId}`);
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

      const slash = extractCommand(text);
      if (slash !== undefined) {
        const stopReason = await handleSlashCommand(client, entry, slash.name, slash.arg);
        return { stopReason };
      }

      if (!entry.titleLocked && entry.title === undefined) {
        const autoTitle = deriveSessionTitle(text);
        if (autoTitle !== undefined) {
          await setTitle(client, params.sessionId, autoTitle, false).catch(() => undefined);
        }
      }

      const abortController = new AbortController();
      entry.abort = abortController;
      entry.updatedAt = Date.now();
      entry.pendingExecCalls = [];
      entry.terminalIds.clear();
      const snapshots = new Map<string, FileEditSnapshot>();

      let updateChain = Promise.resolve();
      const emit = (update: SessionUpdate): void => {
        updateChain = updateChain
          .then(() => sendUpdate(client, params.sessionId, update))
          .catch(() => undefined);
      };

      entry.onTerminalCreated = (terminalId, callId) => {
        let toolCallId = callId;
        if (toolCallId !== undefined) {
          const idx = entry.pendingExecCalls.indexOf(toolCallId);
          if (idx >= 0) entry.pendingExecCalls.splice(idx, 1);
        } else {
          toolCallId = entry.pendingExecCalls.shift();
        }
        if (toolCallId === undefined) return;
        entry.terminalIds.set(toolCallId, terminalId);
        emit({
          sessionUpdate: "tool_call_update",
          toolCallId,
          content: [{ type: "terminal", terminalId }],
        });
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
          if (call.name === "exec" || call.name === "bash") {
            entry.pendingExecCalls.push(call.id);
          }
          const snapshot = snapshotFileBeforeEdit(call.name, call.args, entry.cwd);
          if (snapshot !== undefined) snapshots.set(call.id, snapshot);
          const locations = toolLocationsFor(call.name, call.args, entry.cwd);
          emit({
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title: toolTitleFor(call.name, call.args, entry.cwd),
            name: call.name,
            kind: toolKindFor(call.name, call.args) as ToolKind,
            status: "in_progress",
            rawInput: call.args,
            ...(locations !== undefined ? { locations } : {}),
          });
        },
        onToolProgress(call, chunk) {
          if (chunk.length === 0) return;
          if (entry.terminalIds.has(call.id)) return;
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            content: [{ type: "content", content: { type: "text", text: chunk } }],
          });
        },
        onToolResult(call, result) {
          const snapshot = snapshots.get(call.id);
          snapshots.delete(call.id);
          const terminalId = entry.terminalIds.get(call.id);
          entry.terminalIds.delete(call.id);
          const editsPresentation =
            result.ok && result.workspace !== undefined && result.workspace.length > 0
              ? buildEditsPresentation(result.workspace, entry.cwd)
              : undefined;
          const fallbackDiff =
            result.ok && editsPresentation === undefined
              ? buildToolDiffContent(call.name, call.args, entry.cwd, snapshot)
              : undefined;
          const content: ToolCallContent[] =
            terminalId !== undefined
              ? [{ type: "terminal", terminalId }]
              : editsPresentation !== undefined && editsPresentation.diffs.length > 0
                ? editsPresentation.diffs
                : fallbackDiff !== undefined
                  ? [fallbackDiff]
                  : [{ type: "content", content: { type: "text", text: result.output } }];
          emit({
            sessionUpdate: "tool_call_update",
            toolCallId: call.id,
            status: result.ok ? "completed" : "failed",
            rawOutput: result.output,
            content,
            ...(editsPresentation !== undefined && editsPresentation.locations.length > 0
              ? { locations: editsPresentation.locations }
              : {}),
          });
          if (result.ok && call.name === "todo_write") {
            const entries = buildPlanEntries(call.args);
            if (entries !== undefined && entries.length > 0) {
              emit({ sessionUpdate: "plan", entries });
            }
          }
        },
        ...(clientCapabilities?.elicitation?.form != null
          ? {
              onAskUser: async (call, questions) => {
                return askUserViaElicitation({
                  client,
                  sessionId: params.sessionId,
                  toolCallId: call.id,
                  questions,
                });
              },
            }
          : {}),
        onUsage(usage) {
          const used = usage.input + usage.output;
          entry.lastUsedTokens = used;
          const size = contextWindowFor(entry.providerId, entry.model);
          if (size !== undefined && size > 0) {
            emit({
              sessionUpdate: "usage_update",
              used,
              size,
            });
          }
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
          entry.updatedAt = Date.now();
          entry.onTerminalCreated = undefined;
          entry.pendingExecCalls = [];
          entry.terminalIds.clear();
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

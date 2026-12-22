#!/usr/bin/env bun
/**
 * bugent CLI 入口。
 *
 * 三种模式：
 *   - 一次性：`bugent -p "你好"`
 *   - TUI：`bugent`（默认，需要 TTY）
 *   - 纯文本 REPL：`bugent --plain`
 *
 * `--mock` 不需要网络和密钥，用来验证链路。
 */

import { createInterface } from "node:readline/promises";
import { runAcpServer } from "./acp/server.ts";
import { combineHooks, runUserTurn, type LoopHooks, type TurnResult } from "./core/loop.ts";
import { ProviderRegistry, parseModelRef, type PersistedProviderConfig } from "./provider/registry.ts";
import { createDefaultTools } from "./tools/builtin.ts";
import { BackgroundTaskManager } from "./tools/background-tasks.ts";
import { loadConfig } from "./config/load.ts";
import { loadSystemPrompt } from "./config/system-prompt.ts";
import type { BugentConfig } from "./config/schema.ts";
import { TuiApp, type RuntimeRequest, type TuiInteraction } from "./tui/app.ts";
import { openSession } from "./core/open-session.ts";
import { createSessionRuntime, syncMcpManifest, syncSkillManifest, type SessionRuntime } from "./core/runtime.ts";
import type { AgentSession } from "./core/session.ts";
import { startConfiguredMcp } from "./mcp/runtime.ts";
import type { McpManager } from "./mcp/manager.ts";
import { startConfiguredSkills } from "./skills/runtime.ts";
import type { SkillManager } from "./skills/manager.ts";
import { BranchService } from "./core/branch-service.ts";
import { PermissionGate, type GateDecision } from "./permission/gate.ts";
import { StdinPrompter } from "./permission/prompt.ts";
import { createAuthorizationAlert } from "./permission/alert.ts";
import { isSandboxMode, type SandboxMode } from "./permission/mode.ts";
import {
  authorizationTimeoutFromEnv,
  type AuthorizationOutcome,
} from "./permission/authorization.ts";
import type { CapabilityEscalation } from "./tools/types.ts";
import type { AskUserAnswer, AskUserQuestion } from "./core/ask-user.ts";
import {
  ALLOW_ALL_POLICY,
  composePolicy,
  PermissionPolicy,
} from "./permission/policy.ts";
import { AuditTrail } from "./store/audit.ts";
import { defaultDatabasePath, SessionStore } from "./store/repository.ts";
import { GoalRepository } from "./store/goal-repository.ts";
import { GoalController } from "./goal/controller.ts";
import { createReadOnlyReviewRunner } from "./goal/review.ts";
import { defaultHandoffRoot } from "./goal/handoff.ts";
import { createGoalTools } from "./tools/goal.ts";
import { createCredentialStore } from "./store/credentials.ts";
import { newSessionId } from "./util/id.ts";
import { BUGENT_VERSION } from "./version.ts";
import { prepareStandaloneRuntime } from "./runtime/standalone.ts";
import { createSubagentExecutor } from "./agent/subagent-executor.ts";
import { createInProcessTransport } from "./agent/transport.ts";
import type { AgentAuthority, AgentCapability } from "./agent/model.ts";

interface CliOptions {
  prompt?: string;
  model?: string;
  mock: boolean;
  cwd: string;
  maxSteps?: number;
  help: boolean;
  version: boolean;
  plain: boolean;
  /** 跳过所有权限确认。 */
  yes: boolean;
  /** 沙箱档位。 */
  mode?: SandboxMode;
  noSandbox: boolean;
  allowNetwork: boolean;
  /** 关闭落盘。 */
  noPersist: boolean;
  /** 恢复指定会话。 */
  resume?: string;
  /** 只列出会话后退出。 */
  sessions: boolean;
  /** 启动 ACP v2 stdio server。 */
  acp: boolean;
}

const HELP = `bugent — 终端里的 AI agent

用法：
  bugent                     交互式对话（TUI）
  bugent -p "写个 hello"      一次性执行
  bugent acp                 启动 ACP v2 stdio 服务（供 IDE / 前端接入）

选项：
  -v, --version              显示版本
  -p, --prompt <text>        一次性执行给定提示词
  -m, --model <ref>          指定模型（纯 model 名，或旧写法 provider/model）
      --mock                 使用内置 mock provider（无需网络与密钥）
      --plain                不使用 TUI，退回纯文本 REPL
      --yes                  跳过权限确认（危险）
      --mode <mode>          档位：read-only | workspace-write | no-sandbox
                             档位 = 默认批准范围，不是隔离开关；沙箱恒开。
                             read-only       读免问；写工作区/写外部/联网逐次批准
                             workspace-write 读+写工作区免问；写外部/联网逐次批准（默认）
                             no-sandbox      全部免问（沙箱仍在，只是不拦截）
      --no-sandbox           等价于 --mode no-sandbox
      --allow-network        一开始就允许联网（默认断网，失败时按次询问）
      --resume <id>          恢复指定会话
      --sessions             列出已保存的会话后退出
      --no-persist           不落盘（会话不写入 SQLite）
      --cwd <dir>            工作目录
      --max-steps <n>        单轮最大工具往返次数（默认 800）
  -h, --help                 显示帮助

TUI 内：
  Enter             发送消息
  Ctrl+J / Alt+Enter 输入换行
  /                 打开命令菜单
  /context          查看当前 session 的 provider / model / sandbox
  /goal <目标>      初始化 Goal Contract
  /goal status      查看当前 Goal
  /goal checkpoints 查看 Checkpoint 进度
  /goal continue    生成 Handoff snapshot 并切换到新 Context Epoch
  /goal finalize    执行最终完成审计
  /goal pause       暂停 Goal
  /goal resume      恢复 Goal
  /goal budget <n>  调整 Goal token 预算（budget_limited 时提额可恢复）
  /goal edit        编辑未进入 planning 的 Goal Contract
  /goal clear       清除 Goal 聚合（保留对话）
  /mode <mode>      切换当前 session 的沙箱档位
  /new              新建会话
  /exit             退出
`;

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    mock: false,
    cwd: process.cwd(),
    help: false,
    version: false,
    plain: false,
    yes: false,
    noSandbox: false,
    allowNetwork: false,
    noPersist: false,
    sessions: false,
    acp: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "acp" && i === 0) {
      options.acp = true;
      continue;
    }
    switch (arg) {
      case "-p":
      case "--prompt": {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} 需要一个值`);
        options.prompt = value;
        break;
      }
      case "-m":
      case "--model": {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} 需要一个值`);
        options.model = value;
        break;
      }
      case "--cwd": {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} 需要一个值`);
        options.cwd = value;
        break;
      }
      case "--max-steps": {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} 需要一个值`);
        options.maxSteps = Number.parseInt(value, 10);
        break;
      }
      case "--mock":
        options.mock = true;
        break;
      case "--plain":
        options.plain = true;
        break;
      case "--yes":
      case "-y":
        options.yes = true;
        break;
      case "--no-sandbox":
        options.noSandbox = true;
        break;
      case "--mode": {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} 需要一个值`);
        if (!isSandboxMode(value)) {
          throw new Error(`未知档位 "${value}"，可选：read-only / workspace-write / no-sandbox`);
        }
        options.mode = value;
        break;
      }
      case "--allow-network":
        options.allowNetwork = true;
        break;
      case "--no-persist":
        options.noPersist = true;
        break;
      case "--sessions":
        options.sessions = true;
        break;
      case "--resume": {
        const value = argv[++i];
        if (value === undefined) throw new Error(`${arg} 需要一个值`);
        options.resume = value;
        break;
      }
      case "-v":
      case "--version":
        options.version = true;
        break;
      case "-h":
      case "--help":
        options.help = true;
        break;
      default:
        throw new Error(`未知参数：${arg}（用 --help 查看用法）`);
    }
  }

  return options;
}

/**
 * 解析启动时用的模型引用。
 *
 * CLI `--model` 继续接受旧写法 `provider/model`（一次指定两者）；
 * 省略时用 `model`（纯 model 名）+ `provider`（缺省 providers[0]）。
 */
function buildRegistry(
  options: CliOptions,
  config: BugentConfig,
): { registry: ProviderRegistry; providerId: string; model: string } {
  const registry = new ProviderRegistry();
  for (const provider of config.providers) registry.register(provider);
  if (options.mock) registry.register({ id: "mock", endpoint: "mock" });

  const providerId =
    options.mock ? "mock" : config.provider ?? config.providers[0]?.id ?? "openai";
  const model = (options.model ?? (options.mock ? "echo" : config.model)).trim();
  // --model 兼容旧写法 provider/model：带前缀时拆开，provider 以 CLI 为准
  const parsed = model.includes("/") ? parseModelRef(model) : undefined;
  return { registry, providerId: parsed?.provider ?? providerId, model: parsed?.model ?? model };
}

/**
 * 授权窗口长度的 env 覆盖，**只给测试用**。
 *
 * 生产路径不读它：60 秒是产品语义，不该被环境变量悄悄改掉。
 * 但 PTY 用例必须验证"到点自动拒绝"，等满一分钟不现实。
 */
function createHooks(
  requestCapability?: (escalation: CapabilityEscalation) => Promise<AuthorizationOutcome>,
): LoopHooks {
  let wroteAnything = false;
  return {
    onText(delta) {
      wroteAnything = true;
      process.stdout.write(delta);
    },
    onToolCall(call) {
      process.stdout.write(`\n\x1b[36m[tool] ${call.name} ${JSON.stringify(call.args)}\x1b[0m\n`);
    },
    onToolResult(_call, result) {
      const color = result.ok ? "32" : "31";
      const preview = result.output.length > 500 ? `${result.output.slice(0, 500)}…` : result.output;
      process.stdout.write(`\x1b[${color}m${preview}\x1b[0m\n`);
    },
    ...(requestCapability !== undefined ? { onRequestCapability: (_call, esc) => requestCapability(esc) } : {}),
    onUsage(usage) {
      if (!wroteAnything) return;
      process.stdout.write(
        `\n\x1b[90m[tokens] in=${usage.input} out=${usage.output}${usage.cached !== undefined ? ` cached=${usage.cached}` : ""}\x1b[0m\n`,
      );
    },
  };
}

/* ------------------------------ 会话持久化 ------------------------------ */

function listSessions(store: SessionStore | undefined): void {
  if (store === undefined) {
    process.stdout.write("未启用持久化（--no-persist），没有已保存的会话。\n");
    return;
  }

  const sessions = store.listSessions(50);
  if (sessions.length === 0) {
    process.stdout.write("还没有任何会话。\n");
    return;
  }

  process.stdout.write("已保存的会话（最近更新在前）：\n");
  for (const session of sessions) {
    const when = new Date(session.updatedAt).toLocaleString();
    const count = store.countMessages(session.id);
    process.stdout.write(`  ${session.id}  ${when}  ${count} 条消息  ${session.model}\n`);
  }
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.version) {
    process.stdout.write(`bugent ${BUGENT_VERSION}\n`);
    return;
  }
  if (options.help) {
    process.stdout.write(HELP);
    return;
  }
  await prepareStandaloneRuntime();

  // 配置只加载一次：loadConfig 在缺失时会生成 ~/.bugent/config.toml，
  // 重复调用会产生"到底建了几次"的困惑
  const loaded = await loadConfig({
    cwd: options.cwd,
  });
  const config = loaded.config;

  const { registry, providerId, model } = buildRegistry(options, config);
  const ref = { provider: providerId, model };
  const loadedSystemPrompt = await loadSystemPrompt({
    cwd: options.cwd,
    ...(config.agent?.systemPromptFile !== undefined
      ? { file: config.agent.systemPromptFile }
      : {}),
  });
  const systemPrompt = loadedSystemPrompt.text;

  /* ----------------------- 持久化（Phase 10） ----------------------- */

  const store = options.noPersist
    ? undefined
    : new SessionStore({ path: defaultDatabasePath() });

  if (options.sessions) {
    listSessions(store);
    store?.close();
    return;
  }

  if (options.acp) {
    const startedMcp = await startConfiguredMcp({ config: config.mcp, cwd: options.cwd });
    if (startedMcp.disabledReason !== undefined) {
      process.stderr.write(`${startedMcp.disabledReason}\n`);
    }
    const startedSkills = await startConfiguredSkills({ config: config.skills, cwd: options.cwd });
    const defaultMode: SandboxMode =
      options.mode ?? (options.noSandbox ? "no-sandbox" : undefined) ?? config.sandbox?.mode ?? "workspace-write";
    const templateRules = createDefaultTools({
      mode: defaultMode,
      backgroundTasks: new BackgroundTaskManager(),
    }).registry.defaultPermissionRules();
    const credentials = createCredentialStore();
    const storedApiKey = await credentials.get(`acp:${providerId}`, providerId);
    try {
      await runAcpServer({
        config,
        registry,
        providerId,
        model,
        systemPrompt,
        cwd: options.cwd,
        store,
        defaultMode,
        allowAllPermissions: options.yes,
        templateRules,
        ...(startedMcp.manager !== undefined ? { mcpManager: startedMcp.manager } : {}),
        skillManager: startedSkills.manager,
        ...(storedApiKey !== undefined ? { apiKey: storedApiKey } : {}),
        ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
      });
    } finally {
      await startedMcp.manager?.close();
      store?.close();
    }
    return;
  }

  const sessionId = options.resume ?? newSessionId();
  if (options.resume !== undefined && store !== undefined && !store.hasSession(sessionId)) {
    const known = store.listSessions(10);
    store.close();
    throw new Error(
      `找不到会话 "${sessionId}"。最近会话：\n${
        known.map((s) => `  ${s.id}  ${new Date(s.updatedAt).toLocaleString()}`).join("\n") || "  (无)"
      }`,
    );
  }

  // 恢复已有 session 时，provider/model/providerConfig 以 session 记录为准。
  const storedSession = store?.getSession(sessionId);
  const effectiveProviderId = storedSession?.providerId ?? ref.provider;
  const effectiveModel = storedSession?.model ?? ref.model;
  const effectiveProviderConfig = storedSession?.providerConfig;
  const configuredMcpServerIds = config.mcp?.servers?.map((server) => server.id) ?? [];
  const initialMcpServerIds =
    storedSession !== undefined && store !== undefined
      ? store.enabledMcpServerIds(sessionId, configuredMcpServerIds)
      : configuredMcpServerIds;
  const credentials = createCredentialStore();
  const storedApiKey = await credentials.get(sessionId, effectiveProviderId);
  const client = registry.resolve(
    { provider: effectiveProviderId, model: effectiveModel },
    {
      ...(effectiveProviderConfig ?? {}),
      ...(storedApiKey !== undefined ? { apiKey: storedApiKey } : {}),
    },
  );
  // review_model 写纯 model 名（旧 provider/model 写法兼容）；provider 跟随主 provider
  const reviewRef = config.goals?.reviewModel
    ? {
        provider: effectiveProviderId,
        model: config.goals.reviewModel.includes("/")
          ? parseModelRef(config.goals.reviewModel).model
          : config.goals.reviewModel,
      }
    : undefined;
  const reviewClient =
    reviewRef === undefined
      ? client
      : registry.resolve(
          reviewRef,
          {
            ...(effectiveProviderConfig ?? {}),
            ...(storedApiKey !== undefined ? { apiKey: storedApiKey } : {}),
          },
        );
  const reviewModel = reviewRef?.model ?? effectiveModel;

  let activeSession: AgentSession | undefined;
  let mcpManagerRef: McpManager | undefined;
  let lastMcpManifest: string | undefined;
  let lastSkillsManifest: string | undefined;
  let activeMcpServerIds: readonly string[] = initialMcpServerIds;
  let mcpChangePending = false;
  const flushMcpChanges = (): void => {
    const manager = mcpManagerRef;
    const session = activeSession;
    if (!mcpChangePending || manager === undefined || session === undefined) return;
    const current = manager.manifest(activeMcpServerIds);
    const previous = lastMcpManifest ?? current;
    const delta = manager.deltaFrom(previous, activeMcpServerIds);
    if (delta !== undefined && current !== previous) {
      session.enqueueInjection(delta, "mcp");
    }
    lastMcpManifest = current;
    mcpChangePending = false;
  };

  const startedMcp = await startConfiguredMcp({
    config: config.mcp,
    cwd: options.cwd,
    onToolsChanged: () => {
      mcpChangePending = true;
      flushMcpChanges();
    },
  });
  mcpManagerRef = startedMcp.manager;
  const initialMcpManifest =
    startedMcp.manager?.manifest(initialMcpServerIds) ?? startedMcp.manifest;
  lastMcpManifest = startedMcp.manager?.manifest(initialMcpServerIds);
  if (startedMcp.disabledReason !== undefined) {
    process.stderr.write(`${startedMcp.disabledReason}\n`);
  }

  const startedSkills = await startConfiguredSkills({
    config: config.skills,
    cwd: options.cwd,
  });
  lastSkillsManifest = startedSkills.manifest;

  const session = openSession({
    store,
    sessionId,
    client,
    model: effectiveModel,
    providerId: effectiveProviderId,
    systemPrompt,
    ...(initialMcpManifest !== undefined ? { mcpManifest: initialMcpManifest } : {}),
    skillsManifest: startedSkills.manifest,
    cwd: options.cwd,
  });
  activeSession = session;
  if (startedMcp.manager !== undefined) {
    syncMcpManifest(session, startedMcp.manager, initialMcpManifest, initialMcpServerIds);
    lastMcpManifest = startedMcp.manager.manifest(initialMcpServerIds);
    flushMcpChanges();
  }
  syncSkillManifest(session, startedSkills.manager, startedSkills.manifest);

  // 档位：CLI > 配置 > 默认 workspace-write
  const mode: SandboxMode =
    options.mode ?? (options.noSandbox ? "no-sandbox" : undefined) ?? config.sandbox?.mode ?? "workspace-write";

  // 联网：CLI > 配置 > 默认 false。
  //
  // 默认的"断网"不是禁止联网，而是**联网授权的触发机制**：命令先在断网沙箱里
  // 真跑一次，失败后再拿真实报错问用户（见 src/tools/bash.ts 的 networkBlocked）。
  // 这个开关只用于"我就是要全程联网"的场景。
  const allowNetwork = options.allowNetwork || config.sandbox?.allowNetwork === true;
  const agentTransport = createInProcessTransport({
    executor: createSubagentExecutor({
      client,
      model: effectiveModel,
    }),
  });
  const mainAgentId = `main_${session.id}`;
  const mainAgentAuthority: AgentAuthority =
    mode === "read-only" ? "read-only" : mode === "workspace-write" ? "workspace-write" : "full";
  const mainAgentCapabilities: readonly AgentCapability[] = [
    "fs.read",
    "fs.write",
    "process.exec",
    "agent.spawn",
  ];

  const goalController =
    store === undefined
      ? undefined
      : new GoalController({
          repository: new GoalRepository(store.db),
          session,
          store,
          cwd: options.cwd,
          handoffRoot: defaultHandoffRoot(),
          ...(config.goals?.reviewPolicy !== undefined
            ? { defaultReviewPolicy: config.goals.reviewPolicy }
            : {}),
          ...(config.goals?.maxGoalTokenBudget !== undefined
            ? { maxTokenBudget: config.goals.maxGoalTokenBudget }
            : {}),
          ...(config.goals?.contextRefresh !== undefined
            ? { contextRefresh: config.goals.contextRefresh }
            : {}),
          reviewRunner: createReadOnlyReviewRunner({
            client: reviewClient,
            model: reviewModel,
            cwd: options.cwd,
          }),
        });
  goalController?.ensureContext();

  let audit: AuditTrail | undefined;
  const backgroundTasks = new BackgroundTaskManager({
    onComplete: (_task, notification) => {
      activeSession?.enqueueInjection(notification, "task");
    },
  });
  const tools = createDefaultTools({
    mode,
    ...(config.sandbox?.writablePaths !== undefined
      ? { writablePaths: config.sandbox.writablePaths }
      : {}),
    ...(allowNetwork ? { allowNetwork: true } : {}),
    ...(config.sandbox?.passEnv !== undefined ? { passEnv: config.sandbox.passEnv } : {}),
    ...(goalController !== undefined ? { goalController } : {}),
    backgroundTasks,
    agentTools: {
      transport: agentTransport,
      parent: {
        agentId: mainAgentId,
        rootId: mainAgentId,
        sessionId: session.id,
        authority: mainAgentAuthority,
        capabilities: mainAgentCapabilities,
      },
      cwd: options.cwd,
      notifications: session,
      onSubagentUsage: (event) => {
        goalController?.recordSubagentUsage(event);
      },
      onIntegration: async (record) => {
        audit?.agentIntegration(record);
        goalController?.recordAgentIntegration(record);
      },
    },
  });
  if (goalController !== undefined) {
    for (const tool of createGoalTools(goalController)) tools.registry.register(tool);
  }
  const initialMcpTools =
    startedMcp.manager?.attach(tools.registry, initialMcpServerIds) ?? [];
  const initialSkillTools = startedSkills.manager.attach(tools.registry);

  // 权限：--yes 全放行；否则用户规则优先，工具自报的默认规则兜底。
  // no-sandbox 档的契约是"默认批准一切、不再拦截"：工具自报的 ask 是保守默认，
  // 用户既然显式选了该档，就把工具默认 ask 升级为 allow（用户**显式**写的
  // ask 规则不动 —— 那是用户自己的要求，不是工具的保守默认）。
  const toolDefaultRules = tools.registry.defaultPermissionRules();
  const policy = new PermissionPolicy(
    options.yes
      ? ALLOW_ALL_POLICY
      : composePolicy(
          config.permissions,
          mode === "no-sandbox"
            ? toolDefaultRules.map((rule) =>
                rule.decision === "ask" ? { ...rule, decision: "allow" } : rule,
              )
            : toolDefaultRules,
        ),
  );

  // 审计流水：工具调用、权限决策、每轮起止，全部落盘可回放
  // 用 activeSession 而非固定 session —— 用户 /new 换会话后审计要跟着切
  audit =
    store === undefined
      ? undefined
      : new AuditTrail({
          store,
          sessionId: () => activeSession!.id,
          turn: () => activeSession!.turn,
        });

  // 能力授权（联网）的交互入口在两条路径下不同：TUI 用弹窗，CLI 用 stdin。
  // 用一个可变引用让 hooks 在分支确定后再拿到真正的实现。
  let capabilityHandler: ((escalation: CapabilityEscalation) => Promise<AuthorizationOutcome>) | undefined;
  // ask_user 是纯交互式功能：TUI 里用多页表单实现，
  // 非 TUI 路径不提供 —— 工具会据此明确告知模型"没有界面，请自行判断"
  let askUserHandler:
    | ((questions: readonly AskUserQuestion[]) => Promise<AskUserAnswer[] | undefined>)
    | undefined;
  const hooks = combineHooks(
    {
      // BUG-023：能力授权（带网重跑 / 越界 bind）绕过 gate.check，必须单独
      // 进审计。放在最前——combineHooks 的交互钩子只取第一个提供它的分组。
      onRequestCapability: async (_call, escalation) => {
        const outcome = await (capabilityHandler === undefined
          ? // 没有交互入口 = 没人能批准。这是"拒绝"，不是"超时"。
            Promise.resolve<AuthorizationOutcome>("denied")
          : capabilityHandler(escalation));
        audit?.capability({
          capability: escalation.capability,
          reason: escalation.reason,
          outcome,
        });
        return outcome;
      },
    },
    createHooks((escalation) =>
      capabilityHandler === undefined
        ? Promise.resolve<AuthorizationOutcome>("denied")
        : capabilityHandler(escalation),
    ),
    {
      onAskUser: async (_call, questions) =>
        askUserHandler === undefined ? undefined : askUserHandler(questions),
    },
    audit?.hooks(),
  );
  const signal = new AbortController().signal;
  const baseOptions = {
    tools: tools.registry,
    hooks,
    cwd: options.cwd,
    signal,
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
  };

  const run = async (input: string): Promise<TurnResult> => {
    audit?.turnStart();
    try {
      const result = await runUserTurn(session, input, baseOptions);
      audit?.turnEnd({ steps: result.steps, reason: result.reason });
      return result;
    } catch (error) {
      audit?.error(error instanceof Error ? error.message : String(error));
      throw error;
    }
  };

  const onDecision =
    audit === undefined ? undefined : (decision: GateDecision) => audit.permission(decision);

  /**
   * 授权硬件提醒。默认关闭；`[alert] enabled = true` 才构造。
   * TUI 与 CLI 两条路径共用一个实例 —— 它们互斥，不会同时响。
   */
  const authorizationAlert = createAuthorizationAlert(config.alert);

  try {
    // 交互式：优先 TUI（需要 TTY），否则退回纯文本 REPL
    if (options.prompt === undefined && !options.plain && process.stdout.isTTY) {
      // 授权窗口长度：生产恒为 60 秒（模块默认值）。env 覆盖只为测试 ——
      // PTY 用例要验证"到点自动拒绝"，不能真等一分钟。
      const authorizationTimeoutMs = authorizationTimeoutFromEnv();
      const app = new TuiApp({
        session,
        tools: tools.registry,
        cwd: options.cwd,
        providerId: effectiveProviderId,
        providers: registry.list().map((provider) => provider.id),
        // registry 里的 provider 配置也要给 TUI：session 里没存过配置的 provider
        // （首次启动就是这种）在 TUI 眼里同样是"知道 endpoint / baseUrl"的，
        // 上下文窗口探测要用 baseUrl。顺序上 session 级配置覆盖 registry。
        providerConfigs: [
          ...registry.list().map(({ apiKey: _apiKey, ...config }) => config),
          ...(store?.listProviderConfigs(sessionId) ?? []),
        ],
        ...(effectiveProviderConfig !== undefined ? { providerConfig: effectiveProviderConfig } : {}),
        ...(storedApiKey !== undefined ? { apiKey: storedApiKey } : {}),
        loadApiKey: (sessionId: string, providerId: string) => credentials.get(sessionId, providerId),
        saveApiKey: (sessionId: string, providerId: string, secret: string) =>
          credentials.set(sessionId, providerId, secret),
        deleteApiKey: (sessionId: string, providerId: string) =>
          credentials.delete(sessionId, providerId),
        mode: tools.mode,
        ...(authorizationTimeoutMs !== undefined ? { authorizationTimeoutMs } : {}),
        ...(authorizationAlert !== undefined ? { alert: authorizationAlert } : {}),
        ...(goalController !== undefined ? { goalController } : {}),
        goalAutoContinue:
          (config.goals?.enabled ?? true) && (config.goals?.autoContinue ?? false),
        ...(config.goals?.maxConsecutiveTurns !== undefined
          ? { maxGoalContinuationTurns: config.goals.maxConsecutiveTurns }
          : {}),
        ...(startedMcp.manager !== undefined
          ? { mcp: startedMcp.manager.status(initialMcpServerIds) }
          : startedMcp.disabledReason !== undefined
            ? { mcp: { servers: [], disabledReason: startedMcp.disabledReason } }
            : {}),
        skillStatus: startedSkills.manager.status(),
        reloadSkills: async () => {
          await startedSkills.manager.reload();
          const current = startedSkills.manager.manifest();
          const previous = lastSkillsManifest ?? current;
          const delta = startedSkills.manager.deltaFrom(previous);
          if (delta !== undefined && activeSession !== undefined) {
            activeSession.enqueueInjection(delta, "skill");
          }
          lastSkillsManifest = current;
          return startedSkills.manager.status();
        },
        ...(configuredMcpServerIds.length > 0
          ? {
              mcpServers: configuredMcpServerIds.map((id) => ({
                id,
                enabled: initialMcpServerIds.includes(id),
              })),
            }
          : {}),
        ...(startedMcp.manager !== undefined
          ? { reloadMcp: (id: string) => startedMcp.manager!.reload(id).then(() => undefined) }
          : {}),
        banner: [
          `**bugent** 已就绪 · \`${client.id}\``,
          "",
          `会话：\`${sessionId}\`${store === undefined ? "（未持久化）" : ""}`,
          `档位：**${tools.mode}** · ${tools.sandbox.note}`,
          ...(startedMcp.manager !== undefined
            ? [`MCP：**${initialMcpTools.length}** 个工具`]
            : startedMcp.disabledReason !== undefined
              ? [`MCP：${startedMcp.disabledReason}`]
              : []),
          `Skills：**${initialSkillTools.length}** 个可按需加载`,
          `权限：${
            options.yes
              ? "**已跳过所有确认（--yes）**"
              : `${policy.ruleCount} 条规则${policy.ruleCount === 0 ? "（放行交给档位判断）" : ""}`
          }`,
          "",
          "输入消息开始对话；输入 / 查看命令；`/context` 查看当前 session 配置；Enter 发送，Ctrl+J / Alt+Enter 换行；运行中按 `ESC` 中断。",
          "右键消息可撤回 / 分叉 / 重试（原分支会保留）。",
        ].join("\n"),
        ...(audit !== undefined ? { audit } : {}),
        ...(store === undefined
          ? {}
          : {
              branchService: new BranchService(store),
              saveProviderConfig: (sessionId: string, config: PersistedProviderConfig) =>
                store.setProviderConfig(sessionId, config),
              deleteProviderConfig: (sessionId: string, providerId: string) =>
                store.deleteProviderConfig(sessionId, providerId),
              createRuntime: (
                interaction: TuiInteraction,
                request?: RuntimeRequest,
              ): SessionRuntime => {
                const targetSessionId = request?.sessionId ?? newSessionId();
                const existing = store.getSession(targetSessionId);
                const runtimeMode = request?.mode ?? existing?.sandboxMode ?? mode;
                const fallbackProviderId = request?.sessionId === undefined ? ref.provider : effectiveProviderId;
                const fallbackModel = request?.sessionId === undefined ? ref.model : effectiveModel;
                const fallbackProviderConfig =
                  request?.sessionId === undefined ? undefined : effectiveProviderConfig;
                const providerId = request?.providerId ?? existing?.providerId ?? fallbackProviderId;
                const model = request?.model ?? existing?.model ?? fallbackModel;
                const providerConfig =
                  request?.providerConfig ?? existing?.providerConfig ?? fallbackProviderConfig;
                const configuredMcpIds = new Set(configuredMcpServerIds);
                const requestedMcpIds =
                  request?.mcpServerIds === undefined
                    ? undefined
                    : request.mcpServerIds.filter((id) => configuredMcpIds.has(id));
                const targetMcpServerIds =
                  requestedMcpIds ??
                  (existing !== undefined
                    ? store.enabledMcpServerIds(targetSessionId, configuredMcpServerIds)
                    : configuredMcpServerIds);
                if (requestedMcpIds !== undefined) {
                  const selected = new Set(requestedMcpIds);
                  for (const id of configuredMcpServerIds) {
                    store.setMcpServerEnabled(targetSessionId, id, selected.has(id));
                  }
                }
                const client = registry.resolve(
                  { provider: providerId, model },
                  {
                    ...(providerConfig ?? {}),
                    ...(request?.apiKey !== undefined ? { apiKey: request.apiKey } : {}),
                  },
                );
                // review_model 写纯 model 名（旧 provider/model 写法兼容）；provider 跟随主 provider
                const runtimeReviewRef =
                  config.goals?.reviewModel === undefined
                    ? undefined
                    : {
                        provider: providerId,
                        model: config.goals.reviewModel.includes("/")
                          ? parseModelRef(config.goals.reviewModel).model
                          : config.goals.reviewModel,
                      };
                const runtimeReviewClient =
                  runtimeReviewRef === undefined
                    ? client
                    : registry.resolve(
                        runtimeReviewRef,
                        {
                          ...(providerConfig ?? {}),
                          ...(request?.apiKey !== undefined ? { apiKey: request.apiKey } : {}),
                        },
                      );
                const runtime = createSessionRuntime({
                  sessionId: targetSessionId,
                  ...(request?.branchId !== undefined ? { branchId: request.branchId } : {}),
                  client,
                  model,
                  providerId,
                  ...(providerConfig !== undefined ? { providerConfig } : {}),
                  systemPrompt,
                  ...(startedMcp.manager !== undefined
                    ? { mcpManager: startedMcp.manager }
                    : {}),
                  mcpServerIds: targetMcpServerIds,
                  skillManager: startedSkills.manager,
                  cwd: options.cwd,
                  store,
                  ...(config.goals?.reviewPolicy !== undefined
                    ? { goalDefaultReviewPolicy: config.goals.reviewPolicy }
                    : {}),
                  ...(config.goals?.maxGoalTokenBudget !== undefined
                    ? { maxGoalTokenBudget: config.goals.maxGoalTokenBudget }
                    : {}),
                  ...(config.goals?.contextRefresh !== undefined
                    ? { goalContextRefresh: config.goals.contextRefresh }
                    : {}),
                  goalReviewClient: runtimeReviewClient,
                  goalReviewModel: runtimeReviewRef?.model ?? model,
                  mode: runtimeMode,
                  ...(config.sandbox?.writablePaths !== undefined
                    ? { writablePaths: config.sandbox.writablePaths }
                    : {}),
                  ...(allowNetwork ? { allowNetwork: true } : {}),
                  ...(config.sandbox?.passEnv !== undefined
                    ? { passEnv: config.sandbox.passEnv }
                    : {}),
                  policy,
                  interaction,
                });
                activeSession = runtime.session;
                activeMcpServerIds = targetMcpServerIds;
                lastMcpManifest = startedMcp.manager?.manifest(targetMcpServerIds);
                flushMcpChanges();
                return runtime;
              },
            }),
      });

      // TUI 自己就是交互入口：权限确认、能力授权、升档询问都走它的对话框
      tools.registry.setGate(
        new PermissionGate({
          policy,
          mode: tools.mode,
          prompter: { ask: (request) => app.askPermission(request) },
          ...(onDecision !== undefined ? { onDecision } : {}),
          onEscalate: (request, needed) => app.confirmModeChange(request, needed),
        }),
      );
      capabilityHandler = (escalation) => app.requestCapability(escalation);
      askUserHandler = (questions) => app.askUser(questions);
      await app.run();
      return;
    }

    // 非 TUI 路径：权限确认与能力授权都走 stdin
    const prompter = new StdinPrompter(
      authorizationAlert !== undefined ? { alert: authorizationAlert } : {},
    );
    capabilityHandler = (escalation) => prompter.confirmCapability(escalation);
    tools.registry.setGate(
      new PermissionGate({
        policy,
        mode: tools.mode,
        prompter,
        ...(onDecision !== undefined ? { onDecision } : {}),
      }),
    );

    try {
      if (options.prompt !== undefined) {
        const result = await run(options.prompt);
        if (result.text.length > 0) process.stdout.write("\n");
        return;
      }

      const rl = createInterface({ input: process.stdin, output: process.stdout });
      process.stdout.write(
        `bugent · ${client.id} · 会话 ${sessionId} · ${tools.sandbox.note} · /exit 退出\n`,
      );
      try {
        for (;;) {
          const line = (await rl.question("\x1b[1m> \x1b[0m")).trim();
          if (line.length === 0) continue;
          if (line === "/exit" || line === "/quit") break;
          await run(line);
          process.stdout.write("\n");
        }
      } finally {
        rl.close();
      }
    } finally {
      prompter.close();
    }
  } finally {
    await backgroundTasks.dispose();
    await agentTransport.dispose();
    await startedMcp.manager?.close();
    store?.close();
  }
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    process.stderr.write(`\x1b[31m${error instanceof Error ? error.message : String(error)}\x1b[0m\n`);
    process.exit(1);
  });
}

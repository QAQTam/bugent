import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentContext } from "@agentclientprotocol/sdk";
import { createAcpTerminalRunner } from "../src/acp/host.ts";
import { toChatMessage, makeMessage, textPart } from "../src/core/message.ts";
import { createBashTool, createProcessRunner } from "../src/tools/bash.ts";
import {
  BackgroundTaskManager,
  createManageTaskTool,
  type BackgroundTaskSnapshot,
} from "../src/tools/background-tasks.ts";
import type { ToolCtx } from "../src/tools/types.ts";

const tempDirs: string[] = [];
const managers: BackgroundTaskManager[] = [];

afterEach(async () => {
  for (const manager of managers) {
    await manager.dispose();
  }
  managers.length = 0;
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempDirs.length = 0;
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bugent-bg-task-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * 跨平台直接跑 `bun -e <script>` 的本地 runner，避免 Windows PowerShell / POSIX sh
 * 语法差异干扰生命周期语义测试。
 */
function makeBunEvalRunner() {
  return createProcessRunner((options) => [process.execPath, "-e", options.command], {
    filterEnv: false,
  });
}

function makeCtx(cwd: string, callId = "call_1"): ToolCtx {
  return {
    cwd,
    signal: new AbortController().signal,
    callId,
    sessionId: "sess-bg-test",
  };
}

describe("BackgroundTaskManager + exec + manage_task（本地子进程）", () => {
  test("waitMs 内完成的命令按同步路径返回，不残留后台任务", async () => {
    const cwd = makeTempDir();
    const completed: string[] = [];
    const manager = new BackgroundTaskManager({
      onComplete: (_task, notification) => completed.push(notification),
    });
    managers.push(manager);

    const exec = createBashTool(makeBunEvalRunner(), { backgroundTasks: manager });
    const out = await exec.run(
      { command: 'console.log("fast-done")', waitMs: 5_000 },
      makeCtx(cwd, "fast_1"),
    );

    expect(out).toContain("fast-done");
    expect(out).toContain("[exit code: 0]");
    expect(manager.list()).toEqual([]);
    expect(completed).toEqual([]);
  });

  test("后台进程支持 list / status / send_input，自然退出后自动回调通知", async () => {
    const cwd = makeTempDir();
    const notifications: Array<{ task: BackgroundTaskSnapshot; text: string }> = [];
    let notifyResolve: (() => void) | undefined;
    const notified = new Promise<void>((resolve) => {
      notifyResolve = resolve;
    });

    const manager = new BackgroundTaskManager({
      onComplete: (task, text) => {
        notifications.push({ task, text });
        notifyResolve?.();
      },
    });
    managers.push(manager);

    const exec = createBashTool(makeBunEvalRunner(), { backgroundTasks: manager });
    const manage = createManageTaskTool(manager);

    // 启动一个先打印 READY、再等待 stdin 一行内容后回显并退出的进程
    const script = [
      'console.log("READY");',
      'const reader = Bun.stdin.stream().getReader();',
      'const { value } = await reader.read();',
      'const text = new TextDecoder().decode(value).trim();',
      'console.log("ECHO:" + text);',
      'process.exit(0);',
    ].join(" ");

    const startOut = await exec.run(
      { command: script, background: true },
      makeCtx(cwd, "bg_io_1"),
    );
    expect(startOut).toContain("Started background task bg_1");

    const listOut = await manage.run({ action: "list" }, makeCtx(cwd, "m1"));
    expect(listOut).toContain("bg_1 [running]");

    // 等子进程吐出 READY
    let statusOut = "";
    for (let i = 0; i < 40; i += 1) {
      statusOut = await manage.run({ action: "status", taskId: "bg_1" }, makeCtx(cwd, "m2"));
      if (statusOut.includes("READY")) break;
      await Bun.sleep(50);
    }
    expect(statusOut).toContain("READY");

    // 往 stdin 发输入，触发进程回显并正常退出
    const sendOut = await manage.run(
      { action: "send_input", taskId: "bg_1", input: "hello-bugent\n" },
      makeCtx(cwd, "m3"),
    );
    expect(sendOut).toContain("Sent");

    await Promise.race([notified, Bun.sleep(5_000)]);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.task.status).toBe("exited");
    expect(notifications[0]!.task.exitStatus).toEqual({ exitCode: 0, signal: null });
    expect(notifications[0]!.text).toContain("ECHO:hello-bugent");
  });

  test("isDaemon 长驻任务可通过 manage_task(kill) 终止，且不触发多余完成通知", async () => {
    const cwd = makeTempDir();
    const notifications: string[] = [];
    const manager = new BackgroundTaskManager({
      onComplete: (_task, text) => notifications.push(text),
    });
    managers.push(manager);

    const exec = createBashTool(makeBunEvalRunner(), { backgroundTasks: manager });
    const manage = createManageTaskTool(manager);

    const startOut = await exec.run(
      {
        command: 'console.log("SERVING"); await Bun.sleep(60000);',
        background: true,
        isDaemon: true,
      },
      makeCtx(cwd, "daemon_1"),
    );
    expect(startOut).toContain("bg_1");
    expect(startOut).toContain("daemon");

    const killOut = await manage.run({ action: "kill", taskId: "bg_1" }, makeCtx(cwd, "m_kill"));
    expect(killOut).toContain("Terminated bg_1");
    expect(killOut).toContain("killed");

    await Bun.sleep(100);
    expect(notifications).toEqual([]);
  });
});

describe("ACP / Zed 宿主终端（terminal/*）后台生命周期", () => {
  test("转后台时不提前 kill/release，status 实时读 terminal/output，退出后自动 release 并通知", async () => {
    const cwd = makeTempDir();
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const createdTerminals: Array<{ terminalId: string; callId: string | undefined }> = [];
    let currentOutput = "booting dev server...\n";
    let resolveExit: ((res: { exitCode: number | null; signal: string | null }) => void) | undefined;

    const fakeClient = {
      async request(method: string, params: Record<string, unknown>) {
        requests.push({ method, params });
        if (method === "terminal/create") {
          return { terminalId: "zed_term_1" };
        }
        if (method === "terminal/wait_for_exit") {
          return new Promise((resolve) => {
            resolveExit = resolve as typeof resolveExit;
          });
        }
        if (method === "terminal/output") {
          return { output: currentOutput, truncated: false };
        }
        if (method === "terminal/kill" || method === "terminal/release") {
          return {};
        }
        throw new Error(`unexpected method ${method}`);
      },
    } as unknown as AgentContext;

    const acpRunner = createAcpTerminalRunner({
      getClient: () => fakeClient,
      getCapabilities: () => ({ terminal: true }),
      getSessionId: () => "acp_s1",
      fallback: makeBunEvalRunner(),
      onTerminalCreated: (terminalId, callId) => {
        createdTerminals.push({ terminalId, callId });
      },
    });

    const notifications: Array<{ task: BackgroundTaskSnapshot; text: string }> = [];
    let notifyResolve: (() => void) | undefined;
    const notified = new Promise<void>((resolve) => {
      notifyResolve = resolve;
    });

    const manager = new BackgroundTaskManager({
      onComplete: (task, text) => {
        notifications.push({ task, text });
        notifyResolve?.();
      },
    });
    managers.push(manager);

    const exec = createBashTool(acpRunner, { backgroundTasks: manager });
    const manage = createManageTaskTool(manager);

    const startOut = await exec.run(
      { command: "bun run dev", background: true, isDaemon: true },
      makeCtx(cwd, "call_acp_bg"),
    );

    expect(startOut).toContain("Started background task bg_1");
    expect(startOut).toContain("terminal=zed_term_1");
    expect(createdTerminals).toEqual([{ terminalId: "zed_term_1", callId: "call_acp_bg" }]);
    // 关键不变量：转后台后 Zed 终端保持存活，不能立刻 kill 或 release
    expect(requests.some((r) => r.method === "terminal/kill")).toBe(false);
    expect(requests.some((r) => r.method === "terminal/release")).toBe(false);

    // 模拟 Zed 终端不断产出新日志，manage_task(status) 应实时拉取
    currentOutput += "listening on http://localhost:3000\n";
    const statusOut = await manage.run({ action: "status", taskId: "bg_1" }, makeCtx(cwd, "m_st"));
    expect(statusOut).toContain("listening on http://localhost:3000");
    expect(statusOut).toContain("terminal=zed_term_1");

    // ACP terminal/* 协议无写 stdin 方法时应优雅返回说明
    const stdinOut = await manage.run(
      { action: "send_input", taskId: "bg_1", input: "q\n" },
      makeCtx(cwd, "m_in"),
    );
    expect(stdinOut).toContain("does not support programmatic stdin");

    // 模拟进程在 Zed 终端中自然退出
    currentOutput += "build complete\n";
    resolveExit!({ exitCode: 0, signal: null });
    await Promise.race([notified, Bun.sleep(2_000)]);

    expect(notifications).toHaveLength(1);
    expect(notifications[0]!.task.status).toBe("exited");
    expect(notifications[0]!.task.terminalId).toBe("zed_term_1");
    expect(notifications[0]!.task.exitStatus).toEqual({ exitCode: 0, signal: null });
    expect(notifications[0]!.text).toContain("terminalId: zed_term_1");
    expect(notifications[0]!.text).toContain("build complete");
    // 退出并读完输出后才调用 terminal/release
    expect(requests.some((r) => r.method === "terminal/release")).toBe(true);
  });

  test("manage_task(kill) 会对 ACP 宿主终端调用 terminal/kill 与 terminal/release", async () => {
    const cwd = makeTempDir();
    const methods: string[] = [];
    let resolveExit: ((res: { exitCode: number | null; signal: string | null }) => void) | undefined;

    const fakeClient = {
      async request(method: string) {
        methods.push(method);
        if (method === "terminal/create") return { terminalId: "zed_term_kill" };
        if (method === "terminal/wait_for_exit") {
          return new Promise((resolve) => {
            resolveExit = resolve as typeof resolveExit;
          });
        }
        if (method === "terminal/kill") {
          resolveExit?.({ exitCode: null, signal: "SIGKILL" });
          return {};
        }
        if (method === "terminal/output") return { output: "", truncated: false };
        return {};
      },
    } as unknown as AgentContext;

    const acpRunner = createAcpTerminalRunner({
      getClient: () => fakeClient,
      getCapabilities: () => ({ terminal: true }),
      getSessionId: () => "acp_s2",
      fallback: makeBunEvalRunner(),
    });

    const manager = new BackgroundTaskManager();
    managers.push(manager);
    const exec = createBashTool(acpRunner, { backgroundTasks: manager });
    const manage = createManageTaskTool(manager);

    await exec.run({ command: "sleep 60", background: true }, makeCtx(cwd, "call_kill"));
    const out = await manage.run({ action: "kill", taskId: "bg_1" }, makeCtx(cwd, "m_kill"));
    expect(out).toContain("Terminated bg_1");
    expect(methods).toContain("terminal/kill");
    expect(methods).toContain("terminal/release");
  });
});

describe("task 注入消息角色映射", () => {
  test("injectionSource: 'task' 映射为 developer 扩展角色", () => {
    const msg = makeMessage({
      msgid: 5,
      role: "user",
      origin: "inject",
      injectionSource: "task",
      parts: [textPart("[background task bg_1 exited]")],
      createdAt: 0,
    });
    expect(toChatMessage(msg).role).toBe("developer");
  });
});

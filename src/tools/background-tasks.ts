/**
 * 后台 exec 任务生命周期管理（本地子进程与 ACP 宿主终端同构）。
 *
 * 职责：
 *   1. 接管超出前台等待窗口（或显式 `background: true`）的 `ManagedShellProcess`；
 *   2. 统一提供 `list` / `status` / `send_input` / `kill` 与退出清理（`dispose`）；
 *   3. 后台任务自然结束或异常退出时，汇总退出码、耗时、峰值内存、尾部输出与
 *      完整日志路径，回调注入层通知 LLM（无需轮询）。
 */

import type { JSONSchema } from "../provider/types.ts";
import type { ManagedShellProcess, ShellResult } from "./bash.ts";
import type { OutputSpool } from "./spill.ts";
import type { Tool } from "./types.ts";

export const MANAGE_TASK_TOOL_NAME = "manage_task";

export type BackgroundTaskStatus = "running" | "exited" | "killed" | "timed_out" | "failed";

export interface BackgroundTaskExitStatus {
  readonly exitCode?: number | null;
  readonly signal?: string | null;
}

export interface BackgroundTaskSnapshot {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: BackgroundTaskStatus;
  readonly isDaemon: boolean;
  readonly pid?: number;
  readonly terminalId?: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly durationMs: number;
  readonly exitStatus?: BackgroundTaskExitStatus;
  readonly maxRssBytes?: number;
  readonly logPath?: string;
}

export interface BackgroundTaskStatusResult {
  readonly task: BackgroundTaskSnapshot;
  readonly output: string;
  readonly truncated: boolean;
}

export interface AdoptBackgroundTaskInput {
  readonly command: string;
  readonly cwd: string;
  readonly isDaemon: boolean;
  readonly handle: ManagedShellProcess;
  readonly abortController: AbortController;
  readonly spool?: OutputSpool;
  readonly startedAt?: number;
}

export interface BackgroundTaskManagerOptions {
  /**
   * 后台任务自然结束/超时/异常退出时回调（显式 `kill` 或会话 `dispose` 不触发重复通知）。
   */
  onComplete?: (task: BackgroundTaskSnapshot, notification: string) => void;
  /** 保留的已完成任务记录上限，避免长会话无限增长。默认 32。 */
  maxHistory?: number;
}

interface TaskEntry {
  readonly id: string;
  readonly command: string;
  readonly cwd: string;
  readonly isDaemon: boolean;
  readonly handle: ManagedShellProcess;
  readonly abortController: AbortController;
  spool: OutputSpool | undefined;
  readonly startedAt: number;
  status: BackgroundTaskStatus;
  endedAt?: number;
  durationMs?: number;
  exitStatus?: BackgroundTaskExitStatus;
  maxRssBytes?: number;
  logPath?: string;
  finalOutput: string;
  finalTruncated: boolean;
  killRequested: boolean;
  settled: boolean;
}

const DEFAULT_MAX_HISTORY = 32;
const TAIL_PREVIEW_CHARS = 2_000;
const STATUS_OUTPUT_CHARS = 4_000;

function tailText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: text.slice(-maxChars), truncated: true };
}

function combineOutput(result: ShellResult): string {
  const parts: string[] = [];
  if (result.stdout.length > 0) parts.push(result.stdout);
  if (result.stderr.length > 0) parts.push(`--- stderr ---\n${result.stderr}`);
  return parts.join("\n").trimEnd();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  return `${(ms / 1_000).toFixed(1)}s`;
}

function normalizeSignal(signal: string | number | null | undefined): string | null {
  if (signal === undefined || signal === null) return null;
  return String(signal);
}

function formatCompletionNotification(
  task: BackgroundTaskSnapshot,
  outputTail: string,
  truncated: boolean,
): string {
  const exitCode = task.exitStatus?.exitCode;
  const signal = task.exitStatus?.signal;
  const lines: string[] = [
    `[background task ${task.id} ${task.status}]`,
    `command: ${task.command}`,
    `exit_code: ${exitCode === undefined || exitCode === null ? "none" : String(exitCode)}` +
      (signal != null ? ` (signal: ${signal})` : "") +
      ` · duration: ${formatDuration(task.durationMs)}` +
      (task.maxRssBytes !== undefined ? ` · max_rss: ${formatBytes(task.maxRssBytes)}` : ""),
  ];
  if (task.terminalId !== undefined) {
    lines.push(`terminalId: ${task.terminalId}`);
  }
  if (task.logPath !== undefined) {
    lines.push(`full_log: ${task.logPath}`);
  }
  if (outputTail.length > 0) {
    lines.push(truncated ? "--- output tail ---" : "--- output ---");
    lines.push(outputTail);
  }
  return lines.join("\n");
}

function snapshotOf(entry: TaskEntry): BackgroundTaskSnapshot {
  const durationMs = entry.durationMs ?? Math.max(0, (entry.endedAt ?? Date.now()) - entry.startedAt);
  return {
    id: entry.id,
    command: entry.command,
    cwd: entry.cwd,
    status: entry.status,
    isDaemon: entry.isDaemon,
    ...(entry.handle.pid !== undefined ? { pid: entry.handle.pid } : {}),
    ...(entry.handle.terminalId !== undefined ? { terminalId: entry.handle.terminalId } : {}),
    startedAt: entry.startedAt,
    ...(entry.endedAt !== undefined ? { endedAt: entry.endedAt } : {}),
    durationMs,
    ...(entry.exitStatus !== undefined ? { exitStatus: entry.exitStatus } : {}),
    ...(entry.maxRssBytes !== undefined ? { maxRssBytes: entry.maxRssBytes } : {}),
    ...(entry.logPath !== undefined ? { logPath: entry.logPath } : {}),
  };
}

export class BackgroundTaskManager {
  #tasks = new Map<string, TaskEntry>();
  #seq = 0;
  #disposed = false;
  #onComplete: BackgroundTaskManagerOptions["onComplete"];
  #maxHistory: number;

  constructor(options: BackgroundTaskManagerOptions = {}) {
    this.#onComplete = options.onComplete;
    this.#maxHistory = options.maxHistory ?? DEFAULT_MAX_HISTORY;
  }

  /** 挂接或更新完成回调（例如 CLI 路径在构造 tools 后再绑定 activeSession）。 */
  setOnComplete(handler: BackgroundTaskManagerOptions["onComplete"]): void {
    this.#onComplete = handler;
  }

  /** 将仍在运行的受控进程纳入后台生命周期管理。 */
  adopt(input: AdoptBackgroundTaskInput): BackgroundTaskSnapshot {
    if (this.#disposed) {
      input.abortController.abort();
      void input.handle.kill("SIGKILL");
      void input.handle.release?.();
      void input.spool?.discard();
      throw new Error("background task manager has been disposed");
    }

    this.#seq += 1;
    const id = `bg_${this.#seq}`;
    const entry: TaskEntry = {
      id,
      command: input.command,
      cwd: input.cwd,
      isDaemon: input.isDaemon,
      handle: input.handle,
      abortController: input.abortController,
      spool: input.spool,
      startedAt: input.startedAt ?? Date.now(),
      status: "running",
      finalOutput: "",
      finalTruncated: false,
      killRequested: false,
      settled: false,
    };
    this.#tasks.set(id, entry);

    void this.#watch(entry);
    return snapshotOf(entry);
  }

  async #watch(entry: TaskEntry): Promise<void> {
    try {
      const result = await entry.handle.done;
      entry.endedAt = Date.now();
      entry.durationMs = result.durationMs;
      entry.exitStatus = {
        exitCode: result.exitCode,
        signal: normalizeSignal(result.signalCode),
      };
      if (result.resourceUsage !== undefined) {
        entry.maxRssBytes = result.resourceUsage.maxRSS;
      }
      entry.status = entry.killRequested
        ? "killed"
        : result.timedOut
          ? "timed_out"
          : result.aborted
            ? "killed"
            : "exited";

      const combined = combineOutput(result);
      const tail = tailText(combined, TAIL_PREVIEW_CHARS);
      entry.finalOutput = tail.text;
      entry.finalTruncated = result.truncated || tail.truncated;

      await this.#finalizeSpool(entry);
      await Promise.resolve(entry.handle.release?.()).catch(() => undefined);
      entry.settled = true;
      this.#pruneHistory();

      if (!this.#disposed && !entry.killRequested) {
        const snap = snapshotOf(entry);
        const notification = formatCompletionNotification(snap, entry.finalOutput, entry.finalTruncated);
        this.#onComplete?.(snap, notification);
      }
    } catch (error) {
      entry.endedAt = Date.now();
      entry.durationMs = Math.max(0, entry.endedAt - entry.startedAt);
      entry.status = entry.killRequested ? "killed" : "failed";
      entry.finalOutput = error instanceof Error ? error.message : String(error);
      await this.#discardSpool(entry);
      await Promise.resolve(entry.handle.release?.()).catch(() => undefined);
      entry.settled = true;
      this.#pruneHistory();

      if (!this.#disposed && !entry.killRequested) {
        const snap = snapshotOf(entry);
        const notification = formatCompletionNotification(snap, entry.finalOutput, false);
        this.#onComplete?.(snap, notification);
      }
    }
  }

  async #finalizeSpool(entry: TaskEntry): Promise<void> {
    const spool = entry.spool;
    if (spool === undefined) return;
    entry.spool = undefined;
    try {
      const promoted = await spool.promote();
      if (promoted.bytes > 0) {
        entry.logPath = promoted.path;
      }
    } catch {
      await spool.discard().catch(() => undefined);
    }
  }

  async #discardSpool(entry: TaskEntry): Promise<void> {
    const spool = entry.spool;
    if (spool === undefined) return;
    entry.spool = undefined;
    await spool.discard().catch(() => undefined);
  }

  #pruneHistory(): void {
    const finished: TaskEntry[] = [];
    for (const entry of this.#tasks.values()) {
      if (entry.status !== "running") finished.push(entry);
    }
    if (finished.length <= this.#maxHistory) return;
    finished.sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    const removeCount = finished.length - this.#maxHistory;
    for (let i = 0; i < removeCount; i += 1) {
      this.#tasks.delete(finished[i]!.id);
    }
  }

  list(): BackgroundTaskSnapshot[] {
    const running: BackgroundTaskSnapshot[] = [];
    const done: BackgroundTaskSnapshot[] = [];
    for (const entry of this.#tasks.values()) {
      const snap = snapshotOf(entry);
      if (snap.status === "running") running.push(snap);
      else done.push(snap);
    }
    return [...running, ...done];
  }

  get(taskId: string): BackgroundTaskSnapshot | undefined {
    const entry = this.#tasks.get(taskId);
    return entry !== undefined ? snapshotOf(entry) : undefined;
  }

  async status(taskId: string): Promise<BackgroundTaskStatusResult> {
    const entry = this.#tasks.get(taskId);
    if (entry === undefined) {
      throw new Error(`manage_task: unknown taskId "${taskId}"`);
    }
    if (entry.status === "running") {
      const live = await entry.handle.readOutput();
      const tail = tailText(live.output, STATUS_OUTPUT_CHARS);
      return {
        task: snapshotOf(entry),
        output: tail.text,
        truncated: live.truncated || tail.truncated,
      };
    }
    return {
      task: snapshotOf(entry),
      output: entry.finalOutput,
      truncated: entry.finalTruncated,
    };
  }

  sendInput(taskId: string, input: string): { ok: true } | { ok: false; reason: string } {
    const entry = this.#tasks.get(taskId);
    if (entry === undefined) {
      throw new Error(`manage_task: unknown taskId "${taskId}"`);
    }
    if (entry.status !== "running") {
      return { ok: false, reason: `task ${taskId} is not running (status=${entry.status})` };
    }
    if (entry.handle.writeStdin === undefined) {
      return { ok: false, reason: `task ${taskId} does not support stdin input` };
    }
    return entry.handle.writeStdin(input);
  }

  async kill(taskId: string): Promise<BackgroundTaskSnapshot> {
    const entry = this.#tasks.get(taskId);
    if (entry === undefined) {
      throw new Error(`manage_task: unknown taskId "${taskId}"`);
    }
    if (entry.status !== "running") {
      return snapshotOf(entry);
    }

    entry.killRequested = true;
    entry.abortController.abort();
    await Promise.resolve(entry.handle.kill("SIGKILL")).catch(() => undefined);
    await Promise.race([
      entry.handle.done.catch(() => undefined),
      Bun.sleep(300),
    ]);
    await Promise.resolve(entry.handle.release?.()).catch(() => undefined);
    if (entry.status === "running") {
      entry.status = "killed";
      entry.endedAt = Date.now();
      entry.durationMs = Math.max(0, entry.endedAt - entry.startedAt);
    }
    return snapshotOf(entry);
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const running: Promise<unknown>[] = [];
    for (const entry of this.#tasks.values()) {
      if (entry.status !== "running") continue;
      entry.killRequested = true;
      entry.abortController.abort();
      running.push(
        Promise.resolve(entry.handle.kill("SIGKILL"))
          .catch(() => undefined)
          .then(() => Promise.resolve(entry.handle.release?.()).catch(() => undefined))
          .then(() => this.#discardSpool(entry)),
      );
    }
    await Promise.all(running);
  }
}

/* ------------------------------------------------------------------ */
/* manage_task 工具                                                    */
/* ------------------------------------------------------------------ */

export interface ManageTaskInput {
  action?: unknown;
  taskId?: unknown;
  input?: unknown;
}

export const MANAGE_TASK_PARAMETERS: JSONSchema = {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["list", "status", "send_input", "kill"],
      description:
        "'list' lists background tasks; 'status' reads live/final output; 'send_input' writes to stdin; 'kill' stops a running task.",
    },
    taskId: {
      type: "string",
      description: "Task id (e.g. 'bg_1'). Required for 'status', 'send_input', and 'kill'.",
    },
    input: {
      type: "string",
      description: "Text to write to the task's stdin (include '\\n' if a newline is needed). Required for 'send_input'.",
    },
  },
  required: ["action"],
};

function formatTaskLine(task: BackgroundTaskSnapshot): string {
  const parts = [
    `${task.id} [${task.status}${task.isDaemon ? ", daemon" : ""}]`,
    `duration=${formatDuration(task.durationMs)}`,
  ];
  if (task.exitStatus?.exitCode !== undefined && task.exitStatus.exitCode !== null) {
    parts.push(`exit=${task.exitStatus.exitCode}`);
  }
  if (task.exitStatus?.signal !== undefined && task.exitStatus.signal !== null) {
    parts.push(`signal=${task.exitStatus.signal}`);
  }
  if (task.pid !== undefined) parts.push(`pid=${task.pid}`);
  if (task.terminalId !== undefined) parts.push(`terminal=${task.terminalId}`);
  if (task.logPath !== undefined) parts.push(`log=${task.logPath}`);
  return `${parts.join(" · ")}\n  ${task.command}`;
}

export function createManageTaskTool(manager: BackgroundTaskManager): Tool<ManageTaskInput, string> {
  return {
    name: MANAGE_TASK_TOOL_NAME,
    description:
      "Inspect, send stdin input to, or terminate background exec tasks started in this session.",
    parameters: MANAGE_TASK_PARAMETERS,
    defaultPermission: "allow",

    describe(input: unknown): { resource: string; summary: string } {
      const rec = (input ?? {}) as ManageTaskInput;
      const action = typeof rec.action === "string" ? rec.action : "list";
      const taskId = typeof rec.taskId === "string" ? rec.taskId : "";
      const resource = taskId.length > 0 ? `${action}:${taskId}` : action;
      switch (action) {
        case "list":
          return { resource, summary: "列出后台任务" };
        case "status":
          return { resource, summary: `查看后台任务 ${taskId}` };
        case "send_input":
          return { resource, summary: `向后台任务 ${taskId} 发送输入` };
        case "kill":
          return { resource, summary: `终止后台任务 ${taskId}` };
        default:
          return { resource, summary: `管理后台任务 (${action})` };
      }
    },

    async run(input: ManageTaskInput): Promise<string> {
      const action = input.action;
      if (action !== "list" && action !== "status" && action !== "send_input" && action !== "kill") {
        throw new Error("manage_task: `action` must be one of 'list', 'status', 'send_input', 'kill'");
      }

      if (action === "list") {
        const tasks = manager.list();
        if (tasks.length === 0) return "(no background tasks)";
        return tasks.map(formatTaskLine).join("\n");
      }

      const taskId = input.taskId;
      if (typeof taskId !== "string" || taskId.trim().length === 0) {
        throw new Error(`manage_task: 'taskId' is required for action '${action}'`);
      }

      if (action === "status") {
        const res = await manager.status(taskId);
        const header = formatTaskLine(res.task);
        if (res.output.length === 0) {
          return `${header}\n(no output yet)`;
        }
        return `${header}\n${res.truncated ? "--- output tail ---" : "--- output ---"}\n${res.output}`;
      }

      if (action === "send_input") {
        if (typeof input.input !== "string") {
          throw new Error("manage_task: 'input' must be a string for action 'send_input'");
        }
        const res = manager.sendInput(taskId, input.input);
        if (!res.ok) {
          return `Failed to send input to ${taskId}: ${res.reason}`;
        }
        return `Sent ${input.input.length} chars to ${taskId}.`;
      }

      const killed = await manager.kill(taskId);
      return `Terminated ${killed.id} (status=${killed.status}).`;
    },
  };
}

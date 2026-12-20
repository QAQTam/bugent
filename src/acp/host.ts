/**
 * ACP v1 host capability adapters:
 *   1. `fs/read_text_file` & `fs/write_text_file` -> `TextFileIO` (with local fallback)
 *   2. `terminal/*` -> `ShellRunner` (with local fallback + terminalId callback for native UI card)
 *   3. `elicitation/create` (form mode) -> `ask_user` interactive form
 */

import type {
  AgentContext,
  ClientCapabilities,
  CreateElicitationResponse,
  CreateTerminalResponse,
  ElicitationPropertySchema,
  ReadTextFileResponse,
  TerminalOutputResponse,
  WaitForTerminalExitResponse,
} from "@agentclientprotocol/sdk";
import { optionLabel, type AskUserAnswer, type AskUserQuestion } from "../core/ask-user.ts";
import {
  buildShellArgv,
  resolveShell,
  type ShellResult,
  type ShellRunOptions,
  type ShellRunner,
} from "../tools/bash.ts";
import type { TextFileIO } from "../tools/files.ts";

export interface AcpHostContext {
  getClient(): AgentContext | undefined;
  getCapabilities(): ClientCapabilities | undefined;
  getSessionId(): string;
}

export function createAcpFileIO(host: AcpHostContext): TextFileIO {
  return {
    async readWindow(path: string, line: number, limit: number): Promise<string | undefined> {
      const client = host.getClient();
      if (client === undefined || host.getCapabilities()?.fs?.readTextFile !== true) {
        return undefined;
      }
      try {
        const res = await client.request<ReadTextFileResponse>("fs/read_text_file", {
          sessionId: host.getSessionId(),
          path,
          line,
          limit,
        });
        return typeof res.content === "string" ? res.content : undefined;
      } catch {
        return undefined;
      }
    },

    async readText(path: string): Promise<string | undefined> {
      const client = host.getClient();
      if (client === undefined || host.getCapabilities()?.fs?.readTextFile !== true) {
        return undefined;
      }
      try {
        const res = await client.request<ReadTextFileResponse>("fs/read_text_file", {
          sessionId: host.getSessionId(),
          path,
        });
        return typeof res.content === "string" ? res.content : undefined;
      } catch {
        return undefined;
      }
    },

    async writeText(path: string, content: string): Promise<boolean> {
      const client = host.getClient();
      if (client === undefined || host.getCapabilities()?.fs?.writeTextFile !== true) {
        return false;
      }
      try {
        await client.request("fs/write_text_file", {
          sessionId: host.getSessionId(),
          path,
          content,
        });
        return true;
      } catch {
        return false;
      }
    },
  };
}

export interface AcpTerminalRunnerOptions extends AcpHostContext {
  fallback: ShellRunner;
  onTerminalCreated?(terminalId: string): void;
}

function toEnvArray(env: Record<string, string | undefined> | undefined): { name: string; value: string }[] {
  if (env === undefined) return [];
  const entries: { name: string; value: string }[] = [];
  const keys = Object.keys(env);
  for (let i = 0; i < keys.length; i += 1) {
    const name = keys[i]!;
    const value = env[name];
    if (typeof value === "string") entries.push({ name, value });
  }
  return entries;
}

export function createAcpTerminalRunner(options: AcpTerminalRunnerOptions): ShellRunner {
  return {
    async run(runOptions: ShellRunOptions): Promise<ShellResult> {
      const client = options.getClient();
      if (client === undefined || options.getCapabilities()?.terminal !== true) {
        return options.fallback.run(runOptions);
      }

      const sessionId = options.getSessionId();
      const argv = buildShellArgv(runOptions.shell ?? resolveShell(), runOptions.command);
      const env = toEnvArray(runOptions.env);
      const startedAt = Date.now();

      let terminalId: string;
      try {
        const created = await client.request<CreateTerminalResponse>("terminal/create", {
          sessionId,
          command: argv[0]!,
          args: argv.slice(1),
          cwd: runOptions.cwd,
          ...(env.length > 0 ? { env } : {}),
          outputByteLimit: runOptions.maxOutputBytes,
        });
        terminalId = created.terminalId;
      } catch {
        return options.fallback.run(runOptions);
      }

      options.onTerminalCreated?.(terminalId);

      let timedOut = false;
      let aborted = false;
      let exitCode: number | null = null;
      let signalCode: string | null = null;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const killBestEffort = (): void => {
        void client
          .request("terminal/kill", { sessionId, terminalId })
          .catch(() => undefined);
      };

      let abortResolve: (() => void) | undefined;
      const onAbort = (): void => {
        aborted = true;
        killBestEffort();
        abortResolve?.();
      };

      try {
        if (runOptions.signal.aborted) {
          aborted = true;
          killBestEffort();
        } else {
          runOptions.signal.addEventListener("abort", onAbort, { once: true });
          const waitPromise = client
            .request<WaitForTerminalExitResponse>("terminal/wait_for_exit", {
              sessionId,
              terminalId,
            })
            .then((res) => ({ kind: "exited" as const, res }));

          const timeoutPromise = new Promise<{ kind: "timeout" }>((resolve) => {
            timer = setTimeout(() => {
              timedOut = true;
              killBestEffort();
              resolve({ kind: "timeout" });
            }, runOptions.timeoutMs);
          });

          const abortPromise = new Promise<{ kind: "abort" }>((resolve) => {
            if (runOptions.signal.aborted) {
              resolve({ kind: "abort" });
              return;
            }
            abortResolve = () => resolve({ kind: "abort" });
          });

          const outcome = await Promise.race([waitPromise, timeoutPromise, abortPromise]);
          if (outcome.kind === "exited") {
            exitCode = outcome.res.exitCode ?? null;
            signalCode = outcome.res.signal ?? null;
          } else {
            // Give the killed process a brief chance to settle exitStatus before reading output.
            await Promise.race([
              waitPromise.then((settled) => {
                exitCode = settled.res.exitCode ?? null;
                signalCode = settled.res.signal ?? null;
              }),
              new Promise<void>((resolve) => setTimeout(resolve, 250)),
            ]).catch(() => undefined);
          }
        }

        const outputRes = await client
          .request<TerminalOutputResponse>("terminal/output", { sessionId, terminalId })
          .catch(() => undefined);
        const output = outputRes?.output ?? "";
        if (exitCode === null && outputRes?.exitStatus?.exitCode != null) {
          exitCode = outputRes.exitStatus.exitCode;
        }
        if (signalCode === null && outputRes?.exitStatus?.signal != null) {
          signalCode = outputRes.exitStatus.signal;
        }
        if (output.length > 0) {
          runOptions.onProgress?.(output, "stdout");
        }

        return {
          stdout: output,
          stderr: "",
          exitCode,
          timedOut,
          aborted,
          truncated: outputRes?.truncated ?? false,
          durationMs: Date.now() - startedAt,
          signalCode,
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        runOptions.signal.removeEventListener("abort", onAbort);
        await client
          .request("terminal/release", { sessionId, terminalId })
          .catch(() => undefined);
      }
    },
  };
}

export async function askUserViaElicitation(options: {
  client: AgentContext;
  sessionId: string;
  toolCallId?: string;
  questions: readonly AskUserQuestion[];
}): Promise<AskUserAnswer[] | undefined> {
  const properties: Record<string, ElicitationPropertySchema> = {};
  const required: string[] = [];

  for (let i = 0; i < options.questions.length; i += 1) {
    const q = options.questions[i]!;
    const key = `q${i}`;
    if (q.options.length === 0) {
      properties[key] = {
        type: "string",
        title: q.question,
      };
      required.push(key);
    } else if (q.multiple === true) {
      properties[key] = {
        type: "array",
        title: q.question,
        items: {
          anyOf: q.options.map((opt, idx) => ({
            const: String(idx),
            title: `${optionLabel(idx)}. ${opt}`,
          })),
        },
      };
      properties[`${key}_custom`] = {
        type: "string",
        title: `${q.question} (other / custom)`,
      };
    } else {
      properties[key] = {
        type: "string",
        title: q.question,
        oneOf: q.options.map((opt, idx) => ({
          const: String(idx),
          title: `${optionLabel(idx)}. ${opt}`,
        })),
      };
      properties[`${key}_custom`] = {
        type: "string",
        title: `${q.question} (other / custom)`,
      };
    }
  }

  const message =
    options.questions.length === 1
      ? options.questions[0]!.question
      : `Please answer ${options.questions.length} question(s).`;

  try {
    const response = await options.client.request<CreateElicitationResponse>("elicitation/create", {
      sessionId: options.sessionId,
      ...(options.toolCallId !== undefined ? { toolCallId: options.toolCallId } : {}),
      mode: "form",
      message,
      requestedSchema: {
        type: "object",
        title: "Agent Question",
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
    });
    if (response.action !== "accept") return undefined;
    const content =
      response.content !== null && typeof response.content === "object" ? response.content : {};

    const answers: AskUserAnswer[] = [];
    for (let i = 0; i < options.questions.length; i += 1) {
      const q = options.questions[i]!;
      const key = `q${i}`;
      const rawValue = (content as Record<string, unknown>)[key];
      const rawCustom = (content as Record<string, unknown>)[`${key}_custom`];
      const custom =
        typeof rawCustom === "string" && rawCustom.trim().length > 0 ? rawCustom.trim() : undefined;

      if (q.options.length === 0) {
        const text = typeof rawValue === "string" && rawValue.trim().length > 0 ? rawValue.trim() : undefined;
        answers.push({
          question: q.question,
          selected: [],
          ...(text !== undefined ? { custom: text } : {}),
        });
      } else if (q.multiple === true) {
        const selected: number[] = [];
        if (Array.isArray(rawValue)) {
          for (let j = 0; j < rawValue.length; j += 1) {
            const idx = Number(rawValue[j]);
            if (Number.isInteger(idx) && idx >= 0 && idx < q.options.length) {
              selected.push(idx);
            }
          }
        }
        answers.push({
          question: q.question,
          selected,
          ...(custom !== undefined ? { custom } : {}),
        });
      } else {
        const selected: number[] = [];
        if (typeof rawValue === "string" && rawValue.length > 0) {
          const idx = Number(rawValue);
          if (Number.isInteger(idx) && idx >= 0 && idx < q.options.length) {
            selected.push(idx);
          }
        }
        answers.push({
          question: q.question,
          selected,
          ...(custom !== undefined ? { custom } : {}),
        });
      }
    }
    return answers;
  } catch {
    return undefined;
  }
}

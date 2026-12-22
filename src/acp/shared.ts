/**
 * Shared helpers for bugent's ACP v1 and v2 adapters.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import type { WorkspaceFileEdit } from "../core/workspace.ts";
import { parsePatch } from "../patch/parser.ts";
import type { SandboxMode } from "../permission/mode.ts";
import type { PermissionRequest, PermissionRule } from "../permission/policy.ts";
import { tryParseTodos } from "../tools/todo.ts";

export type SharedToolKind =
  | "read"
  | "edit"
  | "delete"
  | "move"
  | "search"
  | "execute"
  | "think"
  | "fetch"
  | "switch_mode"
  | "other";

export interface PromptBlockLike {
  type: string;
  text?: unknown;
  uri?: unknown;
  name?: unknown;
  title?: unknown;
  resource?: unknown;
}

export interface ToolLocationLike {
  path: string;
  line?: number | null;
}

export interface DiffContentLike {
  type: "diff";
  path: string;
  oldText?: string | null;
  newText: string;
}

export interface PlanEntryLike {
  content: string;
  priority: "high" | "medium" | "low";
  status: "pending" | "in_progress" | "completed";
}

export interface FileEditSnapshot {
  path: string;
  /** `null` when the file did not exist before the edit; `undefined` when skipped (too large / binary / unreadable). */
  text: string | null | undefined;
}

export const MODE_OPTIONS: readonly { value: SandboxMode; name: string; description: string }[] = [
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

const MAX_DIFF_SNAPSHOT_BYTES = 256 * 1024;
const MAX_AUTO_TITLE_CHARS = 60;
const MAX_SET_TITLE_CHARS = 120;

function extractPatchText(args: unknown): string | undefined {
  if (typeof args === "string" && args.trim().length > 0) return args;
  const record = asRecord(args);
  if (typeof record?.patch === "string" && record.patch.trim().length > 0) return record.patch;
  return undefined;
}

function patchPathsFor(args: unknown): string[] {
  const text = extractPatchText(args);
  if (text === undefined) return [];
  try {
    const parsed = parsePatch(text, "lenient");
    const paths: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < parsed.hunks.length; i += 1) {
      const hunk = parsed.hunks[i]!;
      const target = hunk.type === "update" && hunk.movePath !== undefined ? hunk.movePath : hunk.path;
      if (!seen.has(target)) {
        seen.add(target);
        paths.push(target);
      }
    }
    return paths;
  } catch {
    return [];
  }
}

export function toolKindFor(name: string, args?: unknown): SharedToolKind {
  switch (name) {
    case "read_file":
      return "read";
    case "write_file":
    case "edit_file":
      return "edit";
    case "apply_patch": {
      const text = extractPatchText(args);
      if (text !== undefined) {
        try {
          const parsed = parsePatch(text, "lenient");
          if (parsed.hunks.length > 0 && parsed.hunks.every((h) => h.type === "delete")) {
            return "delete";
          }
        } catch {
          // ignore partial patch
        }
      }
      return "edit";
    }
    case "exec":
    case "bash":
    case "manage_task":
      return "execute";
    case "todo_write":
      return "think";
    default:
      return "other";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return undefined;
}

function formatDisplayPath(cwd: string, rawPath: string): string {
  const abs = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
  const rel = relative(cwd, abs);
  if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel.replaceAll("\\", "/");
  }
  return rawPath.replaceAll("\\", "/");
}

function resolveAbsPath(cwd: string, rawPath: string): string {
  return isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return undefined;
}

function truncateSingleLine(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function toolTitleFor(name: string, args: unknown, cwd: string): string {
  const record = asRecord(args);
  switch (name) {
    case "read_file": {
      const path = typeof record?.path === "string" ? record.path : undefined;
      if (path === undefined) return "Read file";
      const display = formatDisplayPath(cwd, path);
      const offset = positiveInt(record?.offset);
      return offset !== undefined ? `Read ${display}:${offset}` : `Read ${display}`;
    }
    case "write_file": {
      const path = typeof record?.path === "string" ? record.path : undefined;
      return path !== undefined ? `Write ${formatDisplayPath(cwd, path)}` : "Write file";
    }
    case "edit_file": {
      const path = typeof record?.path === "string" ? record.path : undefined;
      return path !== undefined ? `Edit ${formatDisplayPath(cwd, path)}` : "Edit file";
    }
    case "exec":
    case "bash": {
      const command = typeof record?.command === "string" ? record.command : undefined;
      return command !== undefined && command.trim().length > 0
        ? `Run ${truncateSingleLine(command, 80)}`
        : "Run command";
    }
    case "manage_task": {
      const action = typeof record?.action === "string" ? record.action : "list";
      const taskId = typeof record?.taskId === "string" ? record.taskId : undefined;
      if (action === "list") return "List background tasks";
      if (action === "status") return taskId ? `Task status ${taskId}` : "Task status";
      if (action === "send_input") return taskId ? `Send input to ${taskId}` : "Send task input";
      if (action === "kill") return taskId ? `Kill task ${taskId}` : "Kill task";
      return "Manage background task";
    }
    case "apply_patch": {
      const paths = patchPathsFor(args);
      if (paths.length === 0) return "Apply patch";
      if (paths.length <= 2) {
        return `Patch ${paths.map((p) => formatDisplayPath(cwd, p)).join(", ")}`;
      }
      return `Patch ${formatDisplayPath(cwd, paths[0]!)} (+${paths.length - 1} files)`;
    }
    case "todo_write": {
      const summary = typeof record?.summary === "string" ? record.summary : undefined;
      return summary !== undefined && summary.trim().length > 0
        ? `Plan: ${truncateSingleLine(summary, 60)}`
        : "Update plan";
    }
    case "ask_user":
      return "Ask user";
    default:
      return name;
  }
}

export function toolLocationsFor(
  name: string,
  args: unknown,
  cwd: string,
): ToolLocationLike[] | undefined {
  if (name === "apply_patch") {
    const paths = patchPathsFor(args);
    if (paths.length === 0) return undefined;
    return paths.map((p) => ({ path: resolveAbsPath(cwd, p) }));
  }
  if (name !== "read_file" && name !== "write_file" && name !== "edit_file") {
    return undefined;
  }
  const record = asRecord(args);
  const rawPath = typeof record?.path === "string" ? record.path.trim() : "";
  if (rawPath.length === 0) return undefined;
  const path = resolveAbsPath(cwd, rawPath);
  const line = name === "read_file" ? positiveInt(record?.offset) : undefined;
  return [line !== undefined ? { path, line } : { path }];
}

export function firstChangedLine(before: string, after: string): number {
  const beforeLines = before.replaceAll("\r\n", "\n").split("\n");
  const afterLines = after.replaceAll("\r\n", "\n").split("\n");
  const limit = Math.min(beforeLines.length, afterLines.length);
  for (let i = 0; i < limit; i += 1) {
    if (beforeLines[i] !== afterLines[i]) return i + 1;
  }
  if (beforeLines.length !== afterLines.length) return Math.min(beforeLines.length, afterLines.length) + 1;
  return 1;
}

export interface EditsPresentation {
  diffs: DiffContentLike[];
  locations: ToolLocationLike[];
}

export function buildEditsPresentation(
  edits: readonly WorkspaceFileEdit[],
  cwd: string,
): EditsPresentation {
  const diffs: DiffContentLike[] = [];
  const locations: ToolLocationLike[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!;
    const path = resolveAbsPath(cwd, edit.path);
    const line = edit.beforeExists ? firstChangedLine(edit.before, edit.after) : 1;
    locations.push({ path, line });
    const beforeBytes = Buffer.byteLength(edit.before, "utf8");
    const afterBytes = Buffer.byteLength(edit.after, "utf8");
    if (beforeBytes <= MAX_DIFF_SNAPSHOT_BYTES && afterBytes <= MAX_DIFF_SNAPSHOT_BYTES) {
      diffs.push({
        type: "diff",
        path,
        oldText: edit.beforeExists ? edit.before : null,
        newText: edit.after,
      });
    }
  }
  return { diffs, locations };
}

function readTextSnapshot(absPath: string): string | null | undefined {
  try {
    const info = statSync(absPath);
    if (!info.isFile() || info.size > MAX_DIFF_SNAPSHOT_BYTES) return undefined;
    return readFileSync(absPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    return undefined;
  }
}

export function snapshotFileBeforeEdit(
  name: string,
  args: unknown,
  cwd: string,
): FileEditSnapshot | undefined {
  if (name !== "write_file" && name !== "edit_file") return undefined;
  const record = asRecord(args);
  const rawPath = typeof record?.path === "string" ? record.path.trim() : "";
  if (rawPath.length === 0) return undefined;
  const path = resolveAbsPath(cwd, rawPath);
  return { path, text: readTextSnapshot(path) };
}

export function buildToolDiffContent(
  name: string,
  args: unknown,
  cwd: string,
  snapshot: FileEditSnapshot | undefined,
): DiffContentLike | undefined {
  if (name !== "write_file" && name !== "edit_file") return undefined;
  const record = asRecord(args);
  const rawPath = typeof record?.path === "string" ? record.path.trim() : "";
  if (rawPath.length === 0) return undefined;
  const path = snapshot?.path ?? resolveAbsPath(cwd, rawPath);

  if (name === "write_file") {
    const content = typeof record?.content === "string" ? record.content : undefined;
    if (content === undefined) return undefined;
    return {
      type: "diff",
      path,
      oldText: snapshot?.text === undefined ? null : snapshot.text,
      newText: content,
    };
  }

  // edit_file: prefer full before/after file diff when snapshot succeeded.
  if (snapshot !== undefined && typeof snapshot.text === "string") {
    const after = readTextSnapshot(path);
    if (typeof after === "string" && after !== snapshot.text) {
      return {
        type: "diff",
        path,
        oldText: snapshot.text,
        newText: after,
      };
    }
  }

  // Fallback: snippet diff directly from edit_file arguments.
  const oldString = typeof record?.old_string === "string" ? record.old_string : undefined;
  const newString = typeof record?.new_string === "string" ? record.new_string : undefined;
  if (oldString === undefined || newString === undefined) return undefined;
  return {
    type: "diff",
    path,
    oldText: oldString,
    newText: newString,
  };
}

export function buildPlanEntries(args: unknown): PlanEntryLike[] | undefined {
  const record = asRecord(args);
  const todos = tryParseTodos(record?.todos);
  if (todos === undefined) return undefined;
  const entries: PlanEntryLike[] = [];
  for (let i = 0; i < todos.length; i += 1) {
    const todo = todos[i]!;
    entries.push({
      content: todo.status === "in_progress" && todo.activeForm ? todo.activeForm : todo.content,
      priority: "medium",
      status: todo.status,
    });
  }
  return entries;
}

export function extractPromptText(blocks: readonly PromptBlockLike[]): string {
  const parts: string[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "resource_link" && typeof block.uri === "string") {
      const label =
        typeof block.title === "string" && block.title.trim().length > 0
          ? block.title.trim()
          : typeof block.name === "string" && block.name.trim().length > 0
            ? block.name.trim()
            : undefined;
      parts.push(label !== undefined ? `[${label}](${block.uri})` : block.uri);
    } else if (
      block.type === "resource" &&
      typeof block.resource === "object" &&
      block.resource !== null
    ) {
      const resource = block.resource as { text?: unknown; uri?: unknown };
      const uri = typeof resource.uri === "string" ? resource.uri : undefined;
      if (typeof resource.text === "string") {
        parts.push(uri !== undefined ? `Resource: ${uri}\n${resource.text}` : resource.text);
      } else if (uri !== undefined) {
        parts.push(uri);
      }
    }
  }
  return parts.join("\n").trim();
}

export function literalPermissionRule(request: PermissionRequest): PermissionRule {
  return {
    tool: request.tool,
    ...(request.resource !== undefined ? { resource: request.resource } : {}),
    decision: "allow",
  };
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

export function normalizeSessionTitle(raw: string, maxChars = MAX_SET_TITLE_CHARS): string {
  return truncateSingleLine(raw, maxChars);
}

export function deriveSessionTitle(prompt: string, maxChars = MAX_AUTO_TITLE_CHARS): string | undefined {
  const lines = prompt.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("/")) continue;
    return truncateSingleLine(trimmed, maxChars);
  }
  return undefined;
}

export function parseModelSelection(
  raw: string,
  defaultProviderId: string,
  knownProviderIds: readonly string[],
): { providerId: string; model: string } {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const candidateProvider = trimmed.slice(0, slash);
    if (knownProviderIds.includes(candidateProvider)) {
      return {
        providerId: candidateProvider,
        model: trimmed.slice(slash + 1),
      };
    }
  }
  return { providerId: defaultProviderId, model: trimmed };
}

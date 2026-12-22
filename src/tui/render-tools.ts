/**
 * 内置工具的折叠渲染。
 *
 * 设计目标：**工具输出可能极长，屏幕只给固定的几行**。
 *
 *   bash        最多 5 行：头 2 + 「已忽略 N 行」+ 尾 2
 *   read_file   头 3 + 「已忽略 N 行」+ 尾 3
 *   write/edit  同上，但内容是 diff（+/- 着色）
 *
 * 运行中的 bash 另走一条路：显示最新 6 行进度（对应
 * Transcript.TOOL_PROGRESS_LINES），让用户看到"现在跑到哪了"。
 */

import { BOLD, bg, DIM, RESET, fg, renderPlain, wrapToLines } from "./markdown/markdown.ts";
import { truncateAnsi, visibleWidth } from "./core/ansi.ts";
import { COLOR } from "./core/theme.ts";
import { toolDisplayName, type ToolItem } from "./renderers.ts";
import type { BashPresentation, ToolOutputSegment } from "../core/presentation.ts";
import { parseDiffLine, parseDiffStat, type DiffBodyLine, type DiffStat } from "../tools/diff.ts";
import { jsonStringField } from "../core/partial-json.ts";
import { parsePatch } from "../patch/parser.ts";
import { patchProgress } from "../patch/streaming-progress.ts";
import { highlightCode } from "./markdown/highlight.ts";

/** 折叠规格：头几行 + 尾几行。 */
export const FOLD_SPEC = {
  bash: { head: 2, tail: 2 },
  file: { head: 3, tail: 3 },
} as const;

/** diff 默认展示的最大行数（超出走"点击展开"）。 */
export const DIFF_DISPLAY_LINES = 14;

/**
 * 低于这个宽度就不画行号列。
 *
 * 行号列本身占「两列数字 + 缩进」约 10 列，窄终端上把它画出来等于把正文挤成
 * 一条缝。文本里始终带着行号（`--resume`、模型侧都一致），这里只是决定**要不要
 * 画**——取舍放在渲染层，是"行号进文本"这个方案白送的能力。
 */
export const DIFF_GUTTER_MIN_WIDTH = 46;

function argsSummary(item: ToolItem): string {
  const args = item.args as Record<string, unknown> | null;
  if (args === null || typeof args !== "object") return "";

  const command = args.command;
  if (typeof command === "string") return command;

  const path = args.path;
  if (typeof path === "string") return path;

  const patch = args.patch;
  if (typeof patch === "string") {
    const operations = patch.match(/^\*\*\* (?:Add|Delete|Update) File: /gm)?.length ?? 0;
    // 还没解析出文件头时不给摘要 —— 显示名已经是 `Patch`，再来一句 "patch"
    // 就是 "Patch patch"。空摘要时头部只有名字，反而干净。
    return operations > 0 ? `${operations} 个文件` : "";
  }

  // ask_user：显示题数比显示一整坨 JSON 有意义得多
  const questions = args.questions;
  if (Array.isArray(questions)) return `${questions.length} 题`;

  // 参数还在流式到达（半截 JSON 解析不出来）：**不要把 JSON 甩给用户看**。
  // 退一步从原文里抠出已知的字符串字段；抠不到就什么都不显示 —— 卡片头显示
  // `{"_raw":"{\"path\":\"src/foo…` 既难读，又每来一个 delta 就把整段原文
  // 序列化 + 折行一次（O(n²)）。
  const raw = args._raw;
  if (typeof raw === "string") {
    return jsonStringField(raw, "path") ?? jsonStringField(raw, "command") ?? "";
  }

  try {
    return JSON.stringify(args);
  } catch {
    return "";
  }
}

/**
 * 把 `prefix + body` 折成多行，续行按 prefix 的可见宽度做**悬挂缩进**。
 *
 * 折行而不是截断：路径和命令被砍掉一半就认不出是哪个文件、哪条命令了，而卡片
 * 本来就能变高 —— 截断省下的那几行不值得拿"看不全"去换。
 *
 * `prefix` 可以带 ANSI（缩进宽度用 visibleWidth 算）。
 */
function wrapHanging(prefix: string, body: string, width: number): string[] {
  if (body.length === 0) return [prefix.trimEnd()];
  const indent = visibleWidth(prefix);
  const bodyWidth = Math.max(1, width - indent);
  const pad = " ".repeat(indent);
  return wrapToLines(body, bodyWidth).map((line, index) =>
    // 极窄终端上缩进本身就超过行宽（prefix 比 width 还宽），只能砍 ——
    // 宁可把名字截掉，也不返回超宽字符串让屏幕层去兜底。
    truncateAnsi(index === 0 ? prefix + line : pad + line, width),
  );
}

/**
 * 徽标与内容之间的固定间隔。
 *
 * 徽标（`+12 -3`）是"这个卡片改了多少"的补充说明，必须**贴着它说明的那行内容**。
 * 早先把它右对齐到行尾，长路径下确实不会被截断了，但 80 列终端里内容在左、徽标
 * 在最右，两者看起来是两件事 —— 扫一眼根本连不起来。
 */
const BADGE_GAP = 2;

/**
 * 把徽标紧跟在**最后一行内容之后**。
 *
 * 宽度不变量仍然成立：调用方（`wrapWithBadge`）折行时已经预留了
 * `徽标宽 + 间隔`，所以最后一行必然留得下。留不下（极窄终端 / 徽标比行还宽）
 * 才退回"单独起一行、右对齐" —— 宁可多占一行，也不能让徽标被屏幕层截掉。
 */
function withBadge(lines: string[], badge: string, width: number): string[] {
  const badgeWidth = visibleWidth(badge);
  if (badge.length === 0 || badgeWidth === 0) return lines;
  if (badgeWidth >= width) return [...lines, truncateAnsi(badge, width)];

  const out = [...lines];
  const last = out[out.length - 1] ?? "";
  const gap = width - visibleWidth(last) - badgeWidth;
  if (gap >= BADGE_GAP) {
    out[out.length - 1] = `${last}${" ".repeat(BADGE_GAP)}${badge}`;
    return out;
  }
  out.push(`${" ".repeat(Math.max(0, width - badgeWidth))}${badge}`);
  return out;
}

/**
 * 折行摘要 + 紧跟徽标。
 *
 * 顺序要紧：**先扣掉徽标的宽度再折行**，否则最后一行会被正文占满，徽标只能
 * 另起一行（或者被截断）。扣宽度这一下就是"徽标紧贴内容"与"徽标不超宽"能同时
 * 成立的原因。
 */
function wrapWithBadge(prefix: string, body: string, badge: string, width: number): string[] {
  const badgeWidth = badge.length === 0 ? 0 : visibleWidth(badge);
  const budget = badgeWidth === 0 ? width : Math.max(1, width - badgeWidth - BADGE_GAP);
  const lines = body.length > 0 ? wrapHanging(prefix, body, budget) : [prefix.trimEnd()];
  return withBadge(lines, badge, width);
}

/** 头部可选覆盖项。 */
interface HeaderOptions {
  /** 行首标记，默认 `⏺`。 */
  marker?: string;
  /** 标记颜色。 */
  color?: string;
  /** 右跟随的徽标（如 `+12 -3` / `1-500`）。 */
  badge?: string;
  /**
   * 覆盖摘要文本。
   *
   * 默认摘要来自入参（`args.path` 原样）；read_file 这类工具的**结果**里有
   * 规范化后的展示路径（工作区内=相对路径、区外=绝对路径），比入参更准也更好认。
   */
  summary?: string;
}

/**
 * 头部：`⏺ 显示名 摘要 徽标`，返回**若干行**。
 *
 * 显示名走 `toolDisplayName()`：卡片头是给人看的，不该出现 `write_file` 这种
 * 协议标识。摘要折行（悬挂缩进对齐到摘要起点），徽标紧跟最后一行。
 */
function header(item: ToolItem, width: number, options: HeaderOptions = {}): string[] {
  const marker = options.marker ?? "⏺";
  const color = options.color ?? COLOR.tool;
  const badge = options.badge ?? "";
  const summary = options.summary ?? argsSummary(item);
  const prefix = `${fg(color)}${marker}${RESET} ${BOLD}${toolDisplayName(item.name)}${RESET} `;
  return wrapWithBadge(
    prefix,
    summary.length > 0 ? `${DIM}${summary}${RESET}` : "",
    badge,
    width,
  );
}

/**
 * bash 头部：单独走语法高亮（命令不是普通字符串，而是 shell 代码），命令折行。
 *
 * 命令被截断比路径被截断更糟 —— 后半段往往才是关键参数（重定向、管道、
 * 要删的那个目录），看不见就等于让用户批准了一条自己没读全的命令。
 */
function bashHeader(item: ToolItem, width: number): string[] {
  const command = argsSummary(item).replace(/\s+/g, " ").trim();
  const prefix = `${fg(COLOR.tool)}⏺${RESET} ${BOLD}${toolDisplayName(item.name)}${RESET}`;
  if (command.length === 0) return [prefix];
  return wrapHanging(`${prefix} `, highlightCode(command, "bash"), width);
}

export type BashLineTone = "normal" | "error" | "warn" | "success" | "path" | "url" | "meta";

const ERROR_PATTERN =
  /\b(error|failed|failure|fatal|panic|exception|traceback|assertionerror)\b|失败|错误|异常|致命/i;
const WARN_PATTERN = /\b(warn(?:ing)?|deprecated|deprecation)\b|警告|弃用/i;
const SUCCESS_PATTERN = /\b(pass(?:ed)?|success(?:ful)?|ok|done|completed)\b|成功|通过|完成/i;
const URL_PATTERN = /https?:\/\/[^\s]+/i;
const PATH_PATTERN =
  /(?:^|\s)(?:\.{0,2}\/|\/|[A-Za-z]:\\|[A-Za-z0-9_.-]+\/)[^\s:]+(?::\d+)?(?::\d+)?/;

/**
 * 输出行的语义分类。
 *
 * 这是轻量、确定性的启发式，不是 AST：bash 输出本身没有语法保证，
 * 但 error / warning / success / path 这类信息足够稳定，能显著改善可读性。
 */
export function classifyBashLine(line: string, stream: "stdout" | "stderr" = "stdout"): BashLineTone {
  if (line.length === 0) return "normal";
  if (WARN_PATTERN.test(line)) return "warn";
  if (ERROR_PATTERN.test(line)) return "error";
  if (SUCCESS_PATTERN.test(line)) return "success";
  if (URL_PATTERN.test(line)) return "url";
  if (PATH_PATTERN.test(line)) return "path";
  return stream === "stderr" ? "error" : "normal";
}

function toneColor(tone: BashLineTone): string {
  switch (tone) {
    case "error":
      return COLOR.bashStderr;
    case "warn":
      return COLOR.bashWarn;
    case "success":
      return COLOR.bashSuccess;
    case "path":
      return COLOR.bashPath;
    case "url":
      return COLOR.bashUrl;
    case "meta":
      return COLOR.bashMeta;
    case "normal":
    default:
      return COLOR.bashStdout;
  }
}

function renderBashLine(line: string, stream: "stdout" | "stderr"): string {
  const tone = classifyBashLine(line, stream);
  return `${fg(toneColor(tone))}  ${line}${RESET}`;
}

/**
 * 从旧格式输出恢复展示信息。
 *
 * 当前运行会带 ToolPresentation；恢复历史 session 时没有这份元数据，
 * 但 bash 的 `--- stderr ---` 与 `[exit code: ...]` 是稳定格式，可以降级恢复。
 */
export function parseBashPresentation(output: string): BashPresentation {
  const segments: ToolOutputSegment[] = [];
  let stream: "stdout" | "stderr" = "stdout";
  let buffer: string[] = [];
  let exitCode: number | null = null;
  let timedOut = false;
  let aborted = false;
  let truncated = false;

  const flush = (): void => {
    if (buffer.length === 0) return;
    segments.push({ kind: stream, text: buffer.join("\n") });
    buffer = [];
  };

  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "--- stderr ---") {
      flush();
      stream = "stderr";
      continue;
    }

    const exit = /^\[exit code:\s*(.+?)\]$/.exec(trimmed);
    if (exit !== null) {
      flush();
      const raw = exit[1] ?? "";
      exitCode = /^-?\d+$/.test(raw) ? Number.parseInt(raw, 10) : null;
      continue;
    }

    if (trimmed.startsWith("[超时]")) {
      flush();
      timedOut = true;
      segments.push({ kind: "meta", text: line });
      continue;
    }
    if (trimmed.startsWith("[中断]")) {
      flush();
      aborted = true;
      segments.push({ kind: "meta", text: line });
      continue;
    }
    if (trimmed.startsWith("[输出超过")) {
      flush();
      truncated = true;
      segments.push({ kind: "meta", text: line });
      continue;
    }

    buffer.push(line);
  }
  flush();

  return {
    kind: "bash",
    command: "",
    segments,
    exitCode,
    timedOut,
    aborted,
    truncated,
  };
}

/**
 * 从**开头**截断，而不是头尾都留。
 *
 * diff 专用：头尾折叠会把改动（通常在中段）藏起来，只剩一堆没变的上下文 ——
 * 而且 `compactDiff` 已经裁过远处上下文了，这里再折一层纯属帮倒忙。
 * 所以只保留开头若干行，剩下的交给"点击展开"。
 */
function foldTail(lines: readonly string[], max: number, color: string, expanded = false): string[] {
  if (expanded || lines.length <= max) return [...lines];

  const shown = lines.slice(0, max - 1);
  const note = `${DIM}${fg(color)}  … 还有 ${lines.length - shown.length} 行（点击展开）${RESET}`;
  return [...shown, note];
}

/** `+12 -3` 徽标，带颜色。增删为 0 的部分不显示。 */
export function formatStatBadge(stat: DiffStat): string {
  const parts: string[] = [];
  if (stat.added > 0) parts.push(`${fg(COLOR.diffAdd)}+${stat.added}${RESET}`);
  if (stat.removed > 0) parts.push(`${fg(COLOR.diffRemove)}-${stat.removed}${RESET}`);
  return parts.join(" ");
}

/** 折叠成「头 N 行 + 已忽略 M 行 + 尾 K 行」。展开状态下原样返回。 */
export function foldLines(
  lines: readonly string[],
  head: number,
  tail: number,
  color: string,
  expanded = false,
): string[] {
  if (expanded) return [...lines];
  if (lines.length <= head + tail + 1) return [...lines];

  const omitted = lines.length - head - tail;
  const note = `${DIM}${fg(color)}  … 已忽略 ${omitted} 行 …（点击展开）${RESET}`;
  return [...lines.slice(0, head), note, ...lines.slice(lines.length - tail)];
}

function bodyLines(text: string, width: number, color: string): string[] {
  return renderPlain(text, Math.max(1, width - 2)).map(
    (line) => `${DIM}${fg(color)}  ${line}${RESET}`,
  );
}

/* ------------------------------------------------------------------ */
/* bash                                                                */
/* ------------------------------------------------------------------ */

export function renderBashTool(item: ToolItem, width: number): string[] {
  const head = bashHeader(item, width);

  // 运行中：显示最新几行进度，按当前 stream 做基础语义着色。
  if (!item.done) {
    const progress = item.progress.length > 0 ? item.progress : "…";
    const stream = item.progressStream ?? "stdout";
    const lines = renderPlain(progress, Math.max(1, width - 2));
    return [...head, ...lines.map((line) => renderBashLine(line, stream))];
  }

  const presentation =
    item.presentation?.kind === "bash" ? item.presentation : parseBashPresentation(item.output);

  // 非 bash 工具异常（权限拒绝、参数错误）没有结构化段，保持原来的错误外观。
  if (!item.ok && item.presentation === undefined) {
    const body = bodyLines(item.output, width, COLOR.error);
    return [...head, ...foldLines(body, FOLD_SPEC.bash.head, FOLD_SPEC.bash.tail, COLOR.error, item.expanded)];
  }

  const lines: string[] = [];
  for (const segment of presentation.segments) {
    const segmentLines = renderPlain(segment.text, Math.max(1, width - 2));
    for (const line of segmentLines) {
      if (segment.kind === "meta") {
        lines.push(`${DIM}${fg(COLOR.bashMeta)}  ${line}${RESET}`);
      } else {
        lines.push(renderBashLine(line, segment.kind));
      }
    }
  }

  const exitCode = presentation.exitCode;
  const exitTone: BashLineTone =
    exitCode === 0 ? "success" : exitCode === null ? "warn" : "error";
  const exitLabel = exitCode === null ? "unknown" : String(exitCode);
  lines.push(`${fg(toneColor(exitTone))}  [exit code: ${exitLabel}]${RESET}`);

  return [
    ...head,
    ...foldLines(lines, FOLD_SPEC.bash.head, FOLD_SPEC.bash.tail, COLOR.tool, item.expanded),
  ];
}

/* ------------------------------------------------------------------ */
/* 文件工具                                                            */
/* ------------------------------------------------------------------ */

/**
 * 从 read_file 的输出头反解"读了哪个文件、哪一段"。
 *
 * 输出头是工具自己写的稳定格式：
 *   `# src/a.ts (500 lines, showing 1-500）`   ← 还有更多行
 *   `# src/a.ts (12 lines）`                    ← 一次读完
 *   `# src/a.ts (showing 1-500, not yet at end of file)` ← 撞到扫描上限
 *   `# src/a.ts (empty file)`                  ← 空文件
 *
 * 反解它和 `parseDiffStat` 反解 diff 是同一套取舍：不需要新字段，也不会和模型
 * 看到的内容不一致；`--resume` 重建的卡片同样只有这份文本可用。
 *
 * `path` 用的是输出里的展示路径（`relativeTo` 过：工作区内=相对路径，区外=
 * 绝对路径），比入参原样更准 —— 模型可能写 `./a.ts` 或绝对路径。
 */
export function parseReadHeader(output: string): { path?: string; range?: string } {
  const first = output.split("\n", 1)[0] ?? "";
  if (!first.startsWith("# ")) return {};

  // `# <path> (…）`：路径是 `# ` 与最后一个 ` (` 之间的部分
  const paren = first.lastIndexOf(" (");
  const path = paren > 2 ? first.slice(2, paren) : undefined;
  const window = /showing (\d+)-(\d+)/.exec(first);
  if (window !== null) {
    return { ...(path !== undefined ? { path } : {}), range: `${window[1]}-${window[2]}` };
  }
  const total = /\((\d+) lines/.exec(first);
  if (total !== null) {
    return { ...(path !== undefined ? { path } : {}), range: `1-${total[1]}` };
  }
  return path !== undefined ? { path } : {};
}

export function renderReadFileTool(item: ToolItem, width: number): string[] {
  // 优先用工具**自报**的展示信息（路径与窗口都是它自己算的、最准）；
  // `--resume` 重建的卡片没有这份元数据，才回退到从输出头反解。
  const meta =
    item.presentation?.kind === "file"
      ? item.presentation
      : item.done && item.ok
        ? parseReadHeader(item.output)
        : {};
  const head = header(item, width, {
    ...(meta.range !== undefined ? { badge: meta.range } : {}),
    ...(meta.path !== undefined ? { summary: meta.path } : {}),
  });
  if (!item.done) return [...head, `${DIM}  读取中…${RESET}`];

  const color = item.ok ? COLOR.toolOk : COLOR.error;
  const body = bodyLines(item.output, width, color);
  return [...head, ...foldLines(body, FOLD_SPEC.file.head, FOLD_SPEC.file.tail, color, item.expanded)];
}

/** 单行超过此字符数或词级编辑距离超过上限时不做行内高亮，避免超长压缩行耗时/花屏。 */
const INTRALINE_MAX_CHARS = 500;
const INTRALINE_MAX_EDIT_LENGTH = 80;

interface ParsedDiffRow {
  raw: string;
  parsed: DiffBodyLine | undefined;
  prefix: string;
  text: string;
}

/**
 * 计算一对旧/新行的词级高亮片段。
 *
 * 如果两行几乎没有公共非空词（整行重写），或编辑距离超限，返回 `undefined`，
 * 由调用方退回整行普通前景色，避免整行铺满高亮底色反成噪声。
 */
function renderIntralinePair(
  oldText: string,
  newText: string,
): { removed: string; added: string } | undefined {
  if (
    oldText.length === 0 ||
    newText.length === 0 ||
    oldText.length > INTRALINE_MAX_CHARS ||
    newText.length > INTRALINE_MAX_CHARS
  ) {
    return undefined;
  }

  const changes = Bun.diff.words(oldText, newText, {
    maxEditLength: INTRALINE_MAX_EDIT_LENGTH,
  });
  if (changes === undefined) return undefined;

  let hasKeptWord = false;
  let hasChanged = false;
  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i]!;
    if (part.added || part.removed) {
      hasChanged = true;
    } else if (part.value.trim().length > 0) {
      hasKeptWord = true;
    }
  }
  if (!hasKeptWord || !hasChanged) return undefined;

  const removeFg = fg(COLOR.diffRemove);
  const removeBg = bg(COLOR.diffRemoveBg);
  const addFg = fg(COLOR.diffAdd);
  const addBg = bg(COLOR.diffAddBg);

  let removed = "";
  let added = "";
  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i]!;
    if (part.removed) {
      removed += `${removeBg}${removeFg}${part.value}${RESET}`;
    } else if (part.added) {
      added += `${addBg}${addFg}${part.value}${RESET}`;
    } else {
      removed += `${removeFg}${part.value}${RESET}`;
      added += `${addFg}${part.value}${RESET}`;
    }
  }
  return { removed, added };
}

function buildIntralineMap(rows: readonly ParsedDiffRow[]): Map<number, string> {
  const highlights = new Map<number, string>();
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.prefix !== "-") {
      i += 1;
      continue;
    }
    const minusStart = i;
    while (i < rows.length && rows[i]!.prefix === "-") i += 1;
    const minusCount = i - minusStart;

    const plusStart = i;
    while (i < rows.length && rows[i]!.prefix === "+") i += 1;
    const plusCount = i - plusStart;

    // 仅在相邻 `-` 块与 `+` 块行数相等时一一配对做词级 diff，避免跨行错配
    if (plusCount === minusCount && minusCount > 0) {
      for (let k = 0; k < minusCount; k += 1) {
        const pair = renderIntralinePair(rows[minusStart + k]!.text, rows[plusStart + k]!.text);
        if (pair !== undefined) {
          highlights.set(minusStart + k, pair.removed);
          highlights.set(plusStart + k, pair.added);
        }
      }
    }
  }
  return highlights;
}

/** write_file / edit_file：按 diff 语义着色，头部紧跟 +N -M。 */
export function renderDiffTool(item: ToolItem, width: number): string[] {
  const progress = item.done ? undefined : item.fileProgress;
  const file = item.presentation?.kind === "file" ? item.presentation : undefined;

  // 徽标来源优先级：流式进度（跑之前）> 工具自报（刚跑完）> 反解输出（--resume）。
  // 三者口径一致（`diffStat` 与流式统计都按 `split("\n").length` 数），所以数字
  // 是接着涨的，不会跳。
  const stat =
    progress !== undefined
      ? { added: progress.added, removed: progress.removed }
      : file !== undefined && (file.added !== undefined || file.removed !== undefined)
        ? { added: file.added ?? 0, removed: file.removed ?? 0 }
        : item.done && item.ok
          ? parseDiffStat(item.output)
          : undefined;

  // 路径同理：自报的是 `relativeTo` 过的规范路径，比入参原样准
  const displayPath = progress?.path ?? file?.path;
  const head = header(item, width, {
    ...(stat !== undefined ? { badge: formatStatBadge(stat) } : {}),
    ...(displayPath !== undefined ? { summary: displayPath } : {}),
  });

  if (!item.done) return [...head, `${DIM}  写入中…${RESET}`];

  const [summary, ...rest] = item.output.split("\n");
  const lines: string[] = [`${DIM}${summary ?? ""}${RESET}`];

  // 行号列要占掉「两列数字 + 缩进」约 10 列。窄终端上宁可不显示行号，
  // 也不能把正文挤到只剩几个字 —— 文本里带着行号，渲染时按宽度取舍即可。
  const showGutter = width >= DIFF_GUTTER_MIN_WIDTH;

  const rows: ParsedDiffRow[] = rest.map((line) => {
    const parsed = parseDiffLine(line);
    const prefix = parsed?.kind ?? line[0] ?? " ";
    let text = parsed?.text ?? line.slice(1);
    // 省略标记行在文本里带着一列**空行号**（占位对齐用）。不画行号时那几列要一起
    // 丢掉，否则窄屏上它会比别的行多缩进一截。
    if (!showGutter) text = text.replace(/^ +(?=⋯)/, "");
    return { raw: line, parsed, prefix, text };
  });

  const intraline = buildIntralineMap(rows);

  const colored = rows.map((row, index) => {
    const { raw: line, parsed, prefix, text } = row;
    // 行号列原样复用文本里已经对齐好的那两列（自己再算一遍就会和文本不一致）
    const gutter =
      showGutter && parsed?.gutter !== undefined ? `${DIM}  ${parsed.gutter}${RESET}` : "";

    // hunk 头（`@@ -3,7 +3,8 @@`）：自带语义，不参与 +/- 着色，也不带行号列
    if (parsed === undefined && line.startsWith("@@")) {
      return `${fg(COLOR.tool)}  ${line}${RESET}`;
    }

    // 标记列（`  +` / `  -` 共 3 格）铺底色，做成一条能一眼扫到的色带；
    // 正文默认用降过饱和的前景色，成对改动行中发生变化的词额外铺底色突出。
    if (prefix === "+") {
      const body = intraline.get(index) ?? `${fg(COLOR.diffAdd)}${text}${RESET}`;
      return `${gutter}${bg(COLOR.diffAddBg)}${fg(COLOR.diffAdd)}  +${RESET}${body}`;
    }
    if (prefix === "-") {
      const body = intraline.get(index) ?? `${fg(COLOR.diffRemove)}${text}${RESET}`;
      return `${gutter}${bg(COLOR.diffRemoveBg)}${fg(COLOR.diffRemove)}  -${RESET}${body}`;
    }
    return `${gutter}${DIM}  ${parsed === undefined ? line : `${prefix}${text}`}${RESET}`;
  });

  return [
    ...head,
    ...lines,
    ...foldTail(colored, DIFF_DISPLAY_LINES, COLOR.tool, item.expanded),
  ];
}

function patchKindMarker(kind: "add" | "delete" | "update" | "move"): string {
  switch (kind) {
    case "add":
      return "A";
    case "delete":
      return "D";
    case "move":
      return "R";
    case "update":
    default:
      return "M";
  }
}

function patchKindColor(kind: "add" | "delete" | "update" | "move"): string {
  if (kind === "add") return COLOR.diffAdd;
  if (kind === "delete") return COLOR.diffRemove;
  return COLOR.tool;
}

/** apply_patch：参数流式阶段即显示文件与 +N -M，执行后显示操作清单。 */
/**
 * 从工具入参反解 patch 的行级统计。
 *
 * 为什么不能靠 `parseDiffStat(item.output)`：apply_patch 的**输出**是
 * `A path` / `M path` / `D path` 的操作清单，而 parseDiffStat 认的是 `+行` /
 * `-行` 的 diff 格式 —— 两者对不上，于是完成态永远算不出徽标。
 *
 * 而 `--resume` 之后卡片是从持久化消息重建的，`patchProgress`（流式期间的
 * 统计）不落库。入参是持久化的，只有从它反解才能同时覆盖"刚跑完"和"恢复会话"。
 * 统计口径复用流式那套 `patchProgress`，两边不会漂。
 */
function patchStatFromArgs(args: unknown): DiffStat | undefined {
  const patchText =
    typeof args === "string" ? args : (args as { patch?: unknown } | null | undefined)?.patch;
  if (typeof patchText !== "string" || patchText.length === 0) return undefined;

  try {
    const { added, removed } = patchProgress(parsePatch(patchText).hunks, true);
    return added === 0 && removed === 0 ? undefined : { added, removed };
  } catch {
    // 参数不完整或不是合法 patch：宁可不出徽标，也不要让渲染抛错打挂整帧。
    return undefined;
  }
}

export function renderApplyPatchTool(item: ToolItem, width: number): string[] {
  const progress = item.patchProgress;
  const stat =
    progress === undefined
      ? item.done && item.ok
        ? patchStatFromArgs(item.args)
        : undefined
      : { added: progress.added, removed: progress.removed };
  const head = header(item, width, {
    ...(stat !== undefined ? { badge: formatStatBadge(stat) } : {}),
  });

  if (!item.done) {
    const lines = [...head];
    if (progress === undefined || progress.files.length === 0) {
      lines.push(`${DIM}  构建补丁…${RESET}`);
      return lines;
    }
    for (const file of progress.files.slice(0, 4)) {
      const marker = patchKindMarker(file.kind);
      const rawPath =
        file.kind === "move" && file.destination !== undefined
          ? `${file.path} → ${file.destination}`
          : file.path;
      const badge = file.added > 0 || file.removed > 0 ? formatStatBadge(file) : "";
      // 路径折行（续行对齐到路径起点），徽标紧跟路径 —— 长路径不再把徽标顶出
      // 行外，也不再把它甩到屏幕最右侧。
      lines.push(
        ...wrapWithBadge(
          `${fg(patchKindColor(file.kind))}  ${marker} `,
          `${rawPath}${RESET}`,
          badge,
          width,
        ),
      );
    }
    if (progress.files.length > 4) {
      lines.push(`${DIM}  … 还有 ${progress.files.length - 4} 个文件${RESET}`);
    }
    return lines;
  }

  if (!item.ok) {
    const body = item.output.split("\n");
    return [...head, ...foldLines(body, FOLD_SPEC.file.head, FOLD_SPEC.file.tail, COLOR.error, item.expanded)];
  }

  const [summary, ...operations] = item.output.split("\n");
  const colored = operations
    .filter((line) => line.length > 0)
    .map((line) => {
      const marker = line[0] ?? "?";
      const color = marker === "A" ? COLOR.diffAdd : marker === "D" ? COLOR.diffRemove : COLOR.tool;
      // 操作清单同样折行：路径折在缩进之后，读起来仍然是一条一条对齐的
      return wrapHanging(`${fg(color)}  `, line, width).map((entry) => `${entry}${RESET}`);
    });
  return [
    ...head,
    ...wrapHanging(`${DIM}`, summary ?? "", width).map((line) => `${line}${RESET}`),
    ...foldTail(colored.flat(), DIFF_DISPLAY_LINES, COLOR.tool, item.expanded),
  ];
}

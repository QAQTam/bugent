import type { UiBlock } from "../state/store";

const STATUS_BADGE = {
  running: { label: "运行中", className: "bg-brand-soft text-brand dark:bg-brand/15 dark:text-brand-accent animate-pulse" },
  done: { label: "完成", className: "bg-green-100 text-green-500 dark:bg-green-500/15 dark:text-green-400" },
  error: { label: "失败", className: "bg-red-400/10 text-red-600 dark:text-red-400" },
} as const;

export function ToolBlockView({ block }: { block: Extract<UiBlock, { kind: "tool" }> }) {
  const badge = STATUS_BADGE[block.status];
  const presentation = block.presentation;

  return (
    <div className="overflow-hidden rounded-xl border border-border-l1 bg-bg-layer-2 text-sm">
      <div className="flex items-center gap-2 px-3.5 py-2.5">
        <span className="font-mono text-[13px] font-medium text-label-primary">{block.name || "tool"}</span>
        <span className={`rounded-md px-1.5 py-0.5 text-xs ${badge.className}`}>{badge.label}</span>
        {presentation?.kind === "bash" && presentation.exitCode !== null && (
          <span className={`font-mono text-xs ${presentation.exitCode === 0 ? "text-label-tertiary" : "text-red-600"}`}>
            exit {presentation.exitCode}
          </span>
        )}
        {presentation?.kind === "file" && <span className="truncate font-mono text-xs text-label-tertiary">{presentation.path}</span>}
        {presentation?.kind === "file" && presentation.added !== undefined && (
          <span className="font-mono text-xs">
            <span className="text-green-500">+{presentation.added}</span>{" "}
            <span className="text-red-600">-{presentation.removed ?? 0}</span>
          </span>
        )}
        {presentation?.kind === "file" && presentation.range !== undefined && (
          <span className="text-xs text-label-tertiary">行 {presentation.range}</span>
        )}
      </div>

      {block.argsText.length > 0 && (
        <details className="border-t border-border-l1 px-3.5 py-1.5">
          <summary className="cursor-pointer select-none text-xs text-label-tertiary">参数</summary>
          <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-all font-mono text-xs text-label-secondary">
            {block.argsText}
          </pre>
        </details>
      )}

      {presentation?.kind === "bash" && presentation.segments.length > 0 && (
        <div className="border-t border-border-l1 px-3.5 py-2.5 font-mono text-xs">
          {presentation.segments.map((segment, index) => (
            <pre
              key={index}
              className={`overflow-x-auto whitespace-pre-wrap break-all ${
                segment.kind === "stderr" ? "text-red-600 dark:text-red-400" : segment.kind === "meta" ? "text-label-dimmed" : "text-label-secondary"
              }`}
            >
              {segment.text}
            </pre>
          ))}
        </div>
      )}

      {presentation === undefined && (block.output ?? block.progress) !== undefined && (
        <pre className="max-h-60 overflow-auto border-t border-border-l1 px-3.5 py-2.5 font-mono text-xs whitespace-pre-wrap break-all text-label-secondary">
          {block.output ?? block.progress}
        </pre>
      )}
    </div>
  );
}

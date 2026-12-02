import { useUiStore } from "../state/store";
import { CONN_BADGE, type Theme } from "../App";
import type { SessionView } from "../state/store";

function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 28 28" fill="none" aria-hidden>
      <rect width="28" height="28" rx="8" fill="var(--color-brand)" />
      <path
        d="M8.5 9.5h11M8.5 14h11M8.5 18.5h6.5"
        stroke="var(--color-label-inverted)"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

/** 最近消息预览（会话条目副标题）。 */
function previewOf(session: SessionView | undefined): string {
  if (session === undefined) return "…";
  const last = [...session.blocks].reverse().find((b) => b.kind === "message" || b.kind === "text");
  if (last === undefined) return "新会话";
  const text =
    last.kind === "message"
      ? last.message.parts
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("")
      : last.text;
  const trimmed = text.trim();
  return trimmed.length > 0 ? (trimmed.length > 42 ? `${trimmed.slice(0, 42)}…` : trimmed) : "…";
}

function SessionItem({ id, session }: { id: string; session: SessionView | undefined }) {
  const turnActive = session?.turnActive === true;
  return (
    <div className="group relative flex cursor-pointer flex-col gap-0.5 rounded-xl px-3 py-2.5 transition-colors duration-200 hover:bg-sidebar-hover">
      <div className="flex items-center gap-2">
        {turnActive && <span className="size-1.5 shrink-0 rounded-full bg-brand dot-breathe" />}
        <span className="truncate text-sm font-medium text-label-primary">
          {session?.info?.title !== undefined && session.info.title.length > 0 ? session.info.title : "会话"}
        </span>
      </div>
      <span className="truncate text-xs text-label-tertiary">{previewOf(session)}</span>
    </div>
  );
}

/**
 * 左侧栏（DeepSeek 风格）：logo + 新会话按钮 + 会话列表 + 底部连接状态。
 * MVP 单会话：列表渲染已有 session；后续 session.list 多会话接入时结构不变。
 */
export function Sider({ theme, onToggleTheme }: { theme: Theme; onToggleTheme: () => void }) {
  const conn = useUiStore((s) => s.conn);
  const sessions = useUiStore((s) => s.sessions);
  const activeId = useUiStore((s) => s.activeId);
  const ids = Object.keys(sessions);
  const badge = CONN_BADGE[conn] ?? CONN_BADGE.idle!;

  return (
    <aside className="flex h-full w-260 shrink-0 flex-col border-r border-border-l1 bg-sidebar">
      {/* 顶部 logo */}
      <div className="flex h-14 items-center gap-2.5 px-5 pt-2">
        <LogoMark size={26} />
        <span className="text-[17px] font-semibold text-brand">bugent</span>
        <button
          type="button"
          onClick={onToggleTheme}
          title={theme === "dark" ? "切换到亮色" : "切换到暗色"}
          className="ml-auto flex size-7 items-center justify-center rounded-full text-label-tertiary transition-colors duration-200 hover:bg-sidebar-hover hover:text-label-primary"
        >
          {theme === "dark" ? (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
              <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
              <path
                d="M8 1v1.8M8 13.2V15M1 8h1.8M13.2 8H15M3 3l1.3 1.3M11.7 11.7L13 13M13 3l-1.3 1.3M4.3 11.7L3 13"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
          ) : (
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" aria-hidden>
              <path d="M13.5 9.5A6 6 0 0 1 6.5 2.5a6 6 0 1 0 7 7Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
            </svg>
          )}
        </button>
      </div>

      {/* 会话列表 */}
      <div className="mt-4 min-h-0 flex-1 overflow-y-auto px-3">
        {ids.length === 0 ? (
          <p className="px-3 py-2 text-xs text-label-dimmed">尚无会话</p>
        ) : (
          <div className="flex flex-col gap-0.5">
            {ids.map((id) => (
              <SessionItem key={id} id={id} session={sessions[id]} />
            ))}
          </div>
        )}
      </div>

      {/* 底部状态 */}
      <div className="flex items-center gap-2 px-5 py-3.5 text-xs text-label-tertiary">
        <span className={`size-2 rounded-full ${badge.dot}`} />
        {badge.text}
        <span className="ml-auto font-mono text-[11px] text-label-dimmed">v2</span>
      </div>
    </aside>
  );
}

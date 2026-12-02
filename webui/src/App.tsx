import { useEffect, useState } from "react";
import { useUiStore } from "./state/store";
import { actions, connectBridge } from "./bridge";
import { PermissionCard } from "./components/PermissionCard";
import { Transcript } from "./components/Transcript";
import { Sider } from "./components/Sider";

const TOKEN_KEY = "bugent.webui.token";
const THEME_KEY = "bugent.webui.theme";

export type Theme = "light" | "dark";

/** 主题应用 + 持久化；默认跟随系统。 */
export function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === "light" || saved === "dark") return saved;
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem(THEME_KEY, theme);
  }, [theme]);
  return [theme, () => setTheme((t) => (t === "dark" ? "light" : "dark"))];
}

/** 连接状态徽标（头部 + 侧栏共用）。 */
export const CONN_BADGE: Record<string, { text: string; dot: string; label: string }> = {
  idle: { text: "未连接", dot: "bg-label-dimmed", label: "text-label-tertiary" },
  connecting: { text: "连接中", dot: "bg-amber-500 animate-pulse", label: "text-amber-500" },
  reconnecting: { text: "重连中", dot: "bg-amber-500 animate-pulse", label: "text-amber-500" },
  live: { text: "已连接", dot: "bg-green-500", label: "text-label-tertiary" },
  offline: { text: "离线", dot: "bg-red-600", label: "text-red-600" },
};

function TokenGate({ onConnect }: { onConnect: (token: string) => void }) {
  const [value, setValue] = useState("");
  return (
    <div className="flex h-full items-center justify-center bg-bg-base">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (value.trim().length === 0) return;
          onConnect(value.trim());
        }}
        className="w-90 rounded-3xl border border-border-l2 bg-bg-layer-2 p-8 shadow-[0_8px_24px_rgba(0,0,0,0.08)]"
      >
        <div className="flex items-center gap-2.5">
          <LogoMark />
          <h1 className="text-xl font-semibold text-label-primary">bugent</h1>
        </div>
        <p className="mt-3 text-sm leading-6 text-label-secondary">
          token 在 bridge 启动时的 stdout 或{" "}
          <code className="rounded bg-md-inline-code px-1 py-0.5 font-mono text-xs">
            ~/.bugent/webui/&lt;port&gt;.token
          </code>
        </p>
        <input
          type="password"
          value={value}
          onChange={(event) => setValue(event.target.value)}
          placeholder="bridge token"
          autoFocus
          className="mt-5 h-11 w-full rounded-full border border-border-l2 bg-bg-base px-4 text-sm text-label-primary outline-none transition-colors duration-200 placeholder:text-label-dimmed focus:border-brand"
        />
        <button
          type="submit"
          className="mt-4 h-11 w-full rounded-full bg-brand text-sm font-medium text-label-inverted transition-colors duration-200 hover:bg-brand-hover"
        >
          连接
        </button>
      </form>
    </div>
  );
}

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

function ThemeToggle({ theme, onToggle }: { theme: Theme; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      title={theme === "dark" ? "切换到亮色" : "切换到暗色"}
      className="flex size-8 items-center justify-center rounded-full text-label-tertiary transition-colors duration-200 hover:bg-interactive-hover hover:text-label-primary"
    >
      {theme === "dark" ? (
        // 太阳
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
          <circle cx="8" cy="8" r="3.2" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M8 1v1.8M8 13.2V15M1 8h1.8M13.2 8H15M3 3l1.3 1.3M11.7 11.7L13 13M13 3l-1.3 1.3M4.3 11.7L3 13"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
          />
        </svg>
      ) : (
        // 月亮
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
          <path
            d="M13.5 9.5A6 6 0 0 1 6.5 2.5a6 6 0 1 0 7 7Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      )}
    </button>
  );
}

export default function App() {
  const conn = useUiStore((s) => s.conn);
  const connNote = useUiStore((s) => s.connNote);
  const activeId = useUiStore((s) => s.activeId);
  const session = useUiStore((s) => (s.activeId === undefined ? undefined : s.sessions[s.activeId]));
  const [draft, setDraft] = useState("");
  const [token, setToken] = useState<string | null>(() => localStorage.getItem(TOKEN_KEY));
  const [theme, toggleTheme] = useTheme();

  if (token === null) {
    return (
      <TokenGate
        onConnect={(value) => {
          localStorage.setItem(TOKEN_KEY, value);
          setToken(value);
          connectBridge(value);
        }}
      />
    );
  }

  const badge = CONN_BADGE[conn] ?? CONN_BADGE.idle!;
  const goal = session?.goal ?? null;
  const goalPct = goal !== null && goal.tokenBudget > 0 ? Math.min(100, Math.round((goal.tokensUsed / goal.tokenBudget) * 100)) : 0;

  return (
    <div className="flex h-full overflow-hidden bg-bg-base">
      <Sider theme={theme} onToggleTheme={toggleTheme} />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* 会话头部：标题 + 状态 + goal 预算 */}
        <header className="flex h-[52px] shrink-0 items-center gap-3 px-5">
          <span className="flex items-center gap-1.5 text-xs text-label-tertiary">
            <span className={`size-2 rounded-full ${badge.dot}`} />
            {badge.text}
          </span>
          {connNote !== undefined && <span className="text-xs text-red-600">{connNote}</span>}
          {session?.mode !== undefined && (
            <span className="rounded-md bg-interactive-hover px-2 py-0.5 font-mono text-xs text-label-secondary">
              {session.mode}
            </span>
          )}
          {goal !== null && (
            <span className="flex items-center gap-2 text-xs text-label-tertiary">
              goal · {goal.status}
              <span className="relative h-1.5 w-24 overflow-hidden rounded-full bg-bg-skeleton">
                <span
                  className="absolute inset-y-0 left-0 rounded-full bg-brand transition-[width] duration-300"
                  style={{ width: `${goalPct}%` }}
                />
              </span>
              {Math.round(goal.tokensUsed / 1000)}K / {Math.round(goal.tokenBudget / 1000)}K
            </span>
          )}
          <div className="ml-auto flex items-center gap-2">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            <button
              type="button"
              onClick={() => {
                localStorage.removeItem(TOKEN_KEY);
                setToken(null);
                location.reload();
              }}
              className="rounded-full px-2.5 py-1 text-xs text-label-tertiary transition-colors duration-200 hover:bg-interactive-hover hover:text-label-primary"
            >
              换 token
            </button>
          </div>
        </header>

        {activeId === undefined || session === undefined ? (
          <div className="flex flex-1 items-center justify-center text-sm text-label-tertiary">
            {conn === "live" ? "正在进入会话…" : "等待连接…"}
          </div>
        ) : (
          <>
            <Transcript blocks={session.blocks} turnActive={session.turnActive} todos={session.todos} />
            {session.pending.length > 0 && (
              <div className="mx-auto w-full max-w-3xl px-4 pb-2">
                <div className="flex flex-col gap-2">
                  {session.pending.map((pending) => (
                    <PermissionCard key={pending.requestId} pending={pending} />
                  ))}
                </div>
              </div>
            )}
            <footer className="shrink-0">
              <div className="mx-auto w-full max-w-3xl px-4 pb-4 pt-1">
                <div className="flex items-end gap-2 rounded-3xl border border-border-l2 bg-bg-layer-2 p-2 shadow-[0_2px_8px_rgba(0,0,0,0.04)] focus-within:border-brand">
                  <textarea
                    value={draft}
                    onChange={(event) => setDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        if (draft.trim().length === 0 || session.turnActive) return;
                        actions.send(draft);
                        setDraft("");
                      }
                    }}
                    rows={Math.min(4, Math.max(1, draft.split("\n").length))}
                    placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
                    className="max-h-40 flex-1 resize-none bg-transparent px-3 py-2 text-[15px] leading-7 text-label-primary outline-none placeholder:text-label-dimmed"
                  />
                  {session.turnActive ? (
                    <button
                      type="button"
                      onClick={() => actions.cancel()}
                      title="停止"
                      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-label-primary text-label-inverted transition-transform duration-200 hover:scale-105"
                    >
                      <svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden>
                        <rect x="2" y="2" width="10" height="10" rx="2" />
                      </svg>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        if (draft.trim().length === 0) return;
                        actions.send(draft);
                        setDraft("");
                      }}
                      title="发送"
                      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-brand text-label-inverted transition-all duration-200 hover:bg-brand-hover disabled:opacity-40"
                      disabled={draft.trim().length === 0}
                    >
                      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
                        <path
                          d="M8 13V3M8 3 3.5 7.5M8 3l4.5 4.5"
                          stroke="currentColor"
                          strokeWidth="1.8"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  )}
                </div>
                <p className="mt-1.5 select-none text-center text-[11px] leading-4 text-label-dimmed">
                  内容由 AI 生成，请仔细甄别
                </p>
              </div>
            </footer>
          </>
        )}
      </div>
    </div>
  );
}

import { useEffect, useRef } from "react";
import { Streamdown } from "streamdown";
import type { StoredMessage, TodoItem } from "@protocol";
import type { UiBlock } from "../state/store";
import { ToolBlockView } from "./ToolBlockView";

function MessageText({ text }: { text: string }) {
  return (
    <div className="markdown-body text-[15px] leading-7 text-label-primary">
      <Streamdown>{text}</Streamdown>
    </div>
  );
}

function messageText(message: StoredMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
}

function MessageBlockView({ message }: { message: StoredMessage }) {
  const text = messageText(message);
  if (message.origin === "inject") {
    return (
      <div className="rounded-xl border border-border-l1 bg-bg-skeleton px-3.5 py-2.5 text-xs text-label-tertiary">
        <details>
          <summary className="cursor-pointer select-none">系统注入（{message.injectionSource ?? "system"}）</summary>
          <pre className="mt-1.5 overflow-x-auto whitespace-pre-wrap break-all font-mono">{text}</pre>
        </details>
      </div>
    );
  }
  if (message.origin === "user") {
    // DeepSeek 风格用户气泡：右对齐、品牌色浅底、22px 圆角
    return (
      <div className="flex flex-col items-end">
        <div className="max-w-[85%] rounded-[22px] bg-bubble px-4 py-2.5">
          <p className="whitespace-pre-wrap break-words text-[15px] leading-7 text-label-primary">{text}</p>
        </div>
      </div>
    );
  }
  // assistant / system / tool 落库消息都按正文渲染
  return (
    <div className="max-w-full">
      <MessageText text={text} />
    </div>
  );
}

function ReasoningBlockView({ text, active }: { text: string; active: boolean }) {
  return (
    <div className="border-l-2 border-border-l2 pl-3 text-sm">
      <details>
        <summary className="cursor-pointer select-none text-xs text-label-tertiary">
          {active ? (
            <span className="flex items-center gap-1.5">
              <span className="size-1.5 rounded-full bg-brand dot-breathe" />
              思考中…
            </span>
          ) : (
            "思考过程（不落库，刷新即失）"
          )}
        </summary>
        <p className="mt-1.5 whitespace-pre-wrap text-[13px] leading-6 text-label-secondary">{text}</p>
      </details>
    </div>
  );
}

function TodoList({ todos }: { todos: readonly TodoItem[] }) {
  if (todos.length === 0) return null;
  const icons = {
    pending: (
      <span className="mt-0.5 size-3.5 shrink-0 rounded-full border border-label-dimmed" />
    ),
    in_progress: (
      <span className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center rounded-full border border-brand">
        <span className="size-1.5 rounded-full bg-brand" />
      </span>
    ),
    completed: (
      <svg className="mt-0.5 size-3.5 shrink-0 text-green-500" viewBox="0 0 14 14" fill="none" aria-hidden>
        <circle cx="7" cy="7" r="6" stroke="currentColor" strokeWidth="1.2" />
        <path d="m4.5 7 1.8 1.8 3.2-3.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    ),
  } as const;
  return (
    <div className="rounded-xl border border-border-l1 bg-bg-layer-2 px-3.5 py-3">
      <p className="mb-2 text-xs font-medium text-label-secondary">任务清单</p>
      <ul className="flex flex-col gap-1.5">
        {todos.map((todo) => (
          <li key={todo.id} className="flex items-start gap-2.5 text-sm">
            {icons[todo.status]}
            <span className={todo.status === "completed" ? "text-label-tertiary line-through" : todo.status === "in_progress" ? "font-medium text-label-primary" : "text-label-secondary"}>
              {todo.content}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function Transcript({
  blocks,
  turnActive,
  todos,
}: {
  blocks: UiBlock[];
  turnActive: boolean;
  todos: readonly TodoItem[];
}) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [blocks.length, turnActive]);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-5 px-4 py-6">
        {blocks.map((block) => {
          switch (block.kind) {
            case "message":
              return <MessageBlockView key={block.id} message={block.message} />;
            case "text":
              return <MessageText key={block.id} text={block.text} />;
            case "reasoning":
              return <ReasoningBlockView key={block.id} text={block.text} active={turnActive} />;
            case "tool":
              return <ToolBlockView key={block.id} block={block} />;
            case "error":
              return (
                <div
                  key={block.id}
                  className="rounded-xl border border-red-400/30 bg-red-400/10 px-3.5 py-2.5 text-sm text-red-600"
                >
                  {block.message}
                </div>
              );
            default:
              return null;
          }
        })}
        <TodoList todos={todos} />
        {turnActive && (
          <div className="flex items-center gap-1.5 pl-0.5">
            <span className="size-1.5 rounded-full bg-brand dot-breathe [animation-delay:0ms]" />
            <span className="size-1.5 rounded-full bg-brand dot-breathe [animation-delay:200ms]" />
            <span className="size-1.5 rounded-full bg-brand dot-breathe [animation-delay:400ms]" />
          </div>
        )}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}

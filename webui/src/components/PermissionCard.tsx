import { useState } from "react";
import type { PendingView } from "../state/store";
import { actions } from "../bridge";
import type { AskUserAnswer } from "@protocol";

/** 选项下标 → 显示标签（A/B/C/D…）；与 core/ask-user.ts 的 optionLabel 同口径。 */
function optionLabel(index: number): string {
  return String.fromCharCode(65 + index);
}

const KIND_TITLE: Record<PendingView["kind"], string> = {
  permission: "权限确认",
  capability: "越界能力授权",
  ask_user: "需要你回答",
  extension_role: "协议角色回退",
};

/** 待决交互卡（A5/A6）：权限 / 越界能力 / ask_user / 协议角色回退。 */
export function PermissionCard({ pending }: { pending: PendingView }) {
  const questions = pending.questions;
  if (pending.kind === "ask_user" && questions !== undefined) {
    return <AskUserForm requestId={pending.requestId} questions={questions} />;
  }

  const isAlwaysAllowed = pending.kind === "permission";
  return (
    <div className="rounded-2xl border border-amber-400/40 bg-amber-100/60 p-4 shadow-[0_2px_8px_rgba(0,0,0,0.04)] dark:bg-amber-500/10">
      <div className="flex items-center gap-2">
        <span className="flex size-5 items-center justify-center rounded-full bg-amber-400/20 text-amber-500">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path
              d="M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9ZM6 3.5v3M6 8.4v.1"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </svg>
        </span>
        <p className="text-sm font-medium text-label-primary">{KIND_TITLE[pending.kind]}</p>
      </div>
      <p className="mt-2 break-all rounded-lg bg-bg-base/60 px-3 py-2 font-mono text-[13px] leading-6 text-label-secondary dark:bg-bg-base/40">
        {pending.summary}
      </p>
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => actions.resolvePermission(pending.requestId, "approved")}
          className="h-8 rounded-full bg-green-500 px-4 text-sm font-medium text-white transition-colors duration-200 hover:bg-green-400"
        >
          批准
        </button>
        {isAlwaysAllowed && (
          <button
            type="button"
            onClick={() => actions.alwaysAllow(pending.requestId)}
            className="h-8 rounded-full border border-green-500/60 px-4 text-sm text-green-500 transition-colors duration-200 hover:bg-green-500/10"
          >
            总是允许
          </button>
        )}
        <button
          type="button"
          onClick={() => actions.resolvePermission(pending.requestId, "denied")}
          className="h-8 rounded-full bg-interactive-hover px-4 text-sm text-label-secondary transition-colors duration-200 hover:bg-interactive-active"
        >
          拒绝
        </button>
      </div>
    </div>
  );
}

function AskUserForm({
  requestId,
  questions,
}: {
  requestId: string;
  questions: NonNullable<PendingView["questions"]>;
}) {
  const [selected, setSelected] = useState<Record<number, number[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});

  const toggle = (questionIndex: number, optionIndex: number, multiple: boolean): void => {
    setSelected((prev) => {
      const current = prev[questionIndex] ?? [];
      if (multiple) {
        const next = current.includes(optionIndex) ? current.filter((i) => i !== optionIndex) : [...current, optionIndex];
        return { ...prev, [questionIndex]: next };
      }
      return { ...prev, [questionIndex]: current[0] === optionIndex ? [] : [optionIndex] };
    });
  };

  const submit = (): void => {
    const answers: AskUserAnswer[] = questions.map((question, index) => ({
      question: question.question,
      selected: selected[index] ?? [],
      ...(custom[index] !== undefined && custom[index]!.length > 0 ? { custom: custom[index] } : {}),
    }));
    actions.answerAskUser(requestId, answers);
  };

  return (
    <div className="rounded-2xl border border-violet-400/40 bg-violet-500/5 p-4 shadow-[0_2px_8px_rgba(0,0,0,0.04)]">
      <div className="flex items-center gap-2">
        <span className="flex size-5 items-center justify-center rounded-full bg-violet-500/15 text-violet-500">
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden>
            <path
              d="M3.5 4a2.5 2.5 0 1 1 3.6 2.25c-.6.3-1.1.7-1.1 1.4v.35M6 9.9v.1"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinecap="round"
            />
          </svg>
        </span>
        <p className="text-sm font-medium text-label-primary">需要你回答</p>
      </div>
      <div className="mt-3 flex flex-col gap-4">
        {questions.map((question, questionIndex) => (
          <div key={questionIndex}>
            <p className="text-sm leading-6 text-label-primary">{question.question}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {question.options.map((option, optionIndex) => {
                const active = (selected[questionIndex] ?? []).includes(optionIndex);
                return (
                  <button
                    key={optionIndex}
                    type="button"
                    onClick={() => toggle(questionIndex, optionIndex, question.multiple === true)}
                    className={`rounded-full border px-3 py-1.5 text-sm transition-all duration-150 ${
                      active
                        ? "border-violet-500 bg-violet-500 text-white shadow-[0_1px_4px_rgba(139,92,246,0.4)]"
                        : "border-border-l2 text-label-secondary hover:border-violet-400 hover:text-violet-500"
                    }`}
                  >
                    <span className="font-mono text-xs opacity-70">{optionLabel(optionIndex)}.</span> {option}
                  </button>
                );
              })}
            </div>
            <input
              type="text"
              value={custom[questionIndex] ?? ""}
              onChange={(event) => setCustom((prev) => ({ ...prev, [questionIndex]: event.target.value }))}
              placeholder="自定义补充（可留空）"
              className="mt-2.5 h-9 w-full rounded-full border border-border-l2 bg-bg-base px-3.5 text-sm text-label-primary outline-none transition-colors duration-200 placeholder:text-label-dimmed focus:border-violet-500"
            />
          </div>
        ))}
      </div>
      <div className="mt-4 flex gap-2">
        <button
          type="button"
          onClick={submit}
          className="h-8 rounded-full bg-violet-500 px-5 text-sm font-medium text-white transition-colors duration-200 hover:bg-violet-400"
        >
          提交
        </button>
        <button
          type="button"
          onClick={() => actions.abortAskUser(requestId)}
          className="h-8 rounded-full bg-interactive-hover px-5 text-sm text-label-secondary transition-colors duration-200 hover:bg-interactive-active"
        >
          中止
        </button>
      </div>
    </div>
  );
}

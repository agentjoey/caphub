"use client";

import { useState, type FormEvent } from "react";
import { askCardAction, deleteQuestionAction } from "../../app/actions";
import { getDict, type Locale } from "../../lib/i18n";
import type { CardQuestion } from "../../lib/members/questions";

const QUESTION_MAX_CHARS = 1000;

/**
 * AJ-1853 「问这张卡」: the owner asks about this card; the worker answers from the card itself.
 * Newest first. Times arrive pre-formatted from the server (no hydration mismatch); the page's
 * PipelineWatcher refreshes while an answer is pending.
 */
export function CardQuestions({ capabilityId, questions, locale = "zh" }: {
  capabilityId: string;
  questions: Array<CardQuestion & { answeredAtLabel: string | null }>;
  locale?: Locale;
}) {
  const dict = getDict(locale).detail;
  const [question, setQuestion] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function ask(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = question.trim();
    if (pending || text === "") return;
    setPending(true);
    setError(null);
    try {
      const result = await askCardAction(capabilityId, text);
      if (result.ok) setQuestion("");
      else setError(result.message);
    } catch {
      setError(dict.askError);
    } finally {
      setPending(false);
    }
  }

  async function remove(id: string) {
    setError(null);
    try {
      const result = await deleteQuestionAction(id);
      if (!result.ok) setError(result.message);
    } catch {
      setError(dict.askError);
    }
  }

  return (
    <section className="panel card-questions-panel" aria-labelledby="card-questions-title">
      <h2 className="panel-title" id="card-questions-title">{dict.askTitle}</h2>
      <form className="ask-form" onSubmit={ask}>
        <input aria-label={dict.askLabel} placeholder={dict.askPlaceholder} value={question} maxLength={QUESTION_MAX_CHARS}
          disabled={pending} onChange={(event) => setQuestion(event.target.value)} />
        <button className="btn btn--primary" type="submit" disabled={pending || question.trim() === ""}>
          {pending ? dict.askSubmitting : dict.askSubmit}
        </button>
      </form>
      {error && <p className="inline-error" role="alert">{error}</p>}
      {questions.length > 0 && (
        <ul className="card-questions">
          {questions.map((q) => {
            const waiting = q.state === "waiting" || q.state === "pending" || q.state === "running";
            return (
              <li key={q.id}>
                <div className="card-questions__q">{q.question}</div>
                <div className="card-questions__a" aria-live="polite">
                  {waiting ? <><span className="live-dot" aria-hidden="true" />{dict.askPending}</>
                    : q.state === "answered" ? q.answer : dict.askFailedAnswer}
                </div>
                {!waiting && (
                  <div className="card-questions__meta">
                    {q.source === "caption" && <span>{dict.askFromNote}</span>}
                    {q.answeredAtLabel && <span>{q.answeredAtLabel}</span>}
                    <button type="button" aria-label={`${dict.askDelete}：${q.question}`} onClick={() => remove(q.id)}>{dict.askDelete}</button>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

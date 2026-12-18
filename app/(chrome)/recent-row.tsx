"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { RecentCapture } from "../../lib/captures/captures";
import { runStateLabel, verdictLabel, errorLabel } from "../../lib/library/labels";
import { format, getDict, type Locale } from "../../lib/i18n";
import { pipelineStages } from "../../lib/captures/stage";
import { CapturePreview } from "../../components/capability/capture-preview";
import { chooseCandidateAction, rerunAction, stopRunAction } from "../actions";

/** How long a just-finished row keeps its "arrived" highlight (the CSS fade runs a little shorter). */
const ARRIVED_MS = 1600;

function StageList({ item, locale }: { item: RecentCapture; locale: Locale }) {
  const dict = getDict(locale).recentRow;
  const { stages, current } = pipelineStages(item.kind, item.url, item.okSteps);
  const at = stages.indexOf(current);
  return (
    <ol className="stages" aria-label={format(dict.stagesAria, { n: at + 1, total: stages.length, stage: dict.stages[current] })}>
      {stages.map((stage, index) => (
        <li key={stage} data-state={index < at ? "done" : index === at ? "current" : "todo"}>
          {index === at && <span className="live-dot" aria-hidden="true" />}
          {dict.stages[stage]}
        </li>
      ))}
    </ol>
  );
}

/** The candidates of a NEEDS_CHOICE run, read defensively from jsonb. */
function readCandidates(value: unknown): Array<{ name: string; hint: string }> {
  return (Array.isArray(value) ? value : [])
    .map((c) => ({ name: typeof c?.name === "string" ? c.name : "", hint: typeof c?.hint === "string" ? c.hint : "" }))
    .filter((c) => c.name !== "");
}

function fallbackTitle(item: RecentCapture, fallback: string): string {
  if (item.title) return item.title;
  if (item.text) return item.text.slice(0, 40);
  if (item.url) {
    try {
      return new URL(item.url).hostname;
    } catch {
      return item.url.slice(0, 40);
    }
  }
  return fallback;
}

export function RecentRow({ item, relativeTime, locale = "zh" }: { item: RecentCapture; relativeTime: string; locale?: Locale }) {
  const dict = getDict(locale).recentRow;
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [arrived, setArrived] = useState(false);
  const previousState = useRef(item.runState);

  // A row the page watched finish (queued/running → done, via PipelineWatcher's refresh) flashes
  // once; a row that was already done on first render never does.
  useEffect(() => {
    const was = previousState.current;
    previousState.current = item.runState;
    if (item.runState !== "done" || (was !== "queued" && was !== "running")) return;
    setArrived(true);
    const timer = window.setTimeout(() => setArrived(false), ARRIVED_MS);
    return () => window.clearTimeout(timer);
  }, [item.runState]);

  async function act(run: () => Promise<{ ok: boolean; message?: string }>, failed: string) {
    setPending(true);
    setMessage(null);
    try {
      const result = await run();
      if (!result.ok) setMessage(result.message ?? failed);
    } catch {
      setMessage(failed);
    } finally {
      setPending(false);
    }
  }
  const rerun = () => act(() => rerunAction(item.id), dict.rerunFailed);

  // AJ-1853: what the analysis identified, a choice between several subjects, a stop.
  const needsChoice = item.runState === "failed" && item.errorCode === "NEEDS_CHOICE";
  const stopped = item.runState === "failed" && item.errorCode === "CANCELLED";
  const otherFailure = item.runState === "failed" && !needsChoice && !stopped;
  const inFlight = item.runState === "queued" || item.runState === "running";
  const candidates = needsChoice ? readCandidates(item.candidates) : [];
  // Only web screenshots: other sources have no choice / stop flow, and their label is a sentence.
  const webImage = item.source === "web" && item.kind === "image";
  const showIdentified = webImage && !item.title && !!item.identifiedLabel && (inFlight || stopped);
  const canStop = webImage && item.runState === "running" && !!item.identifiedLabel && !!item.runId && !item.okSteps.includes("reason");
  // The title is the row's link (its ::after stretches over the whole row, so the row clicks
  // through); the buttons inside sit above that layer. Replaces a 查看 button on every row
  // (unslop review #8, AJ-1856).
  const href = item.capabilityId && !item.deleted
    ? (item.verdict === "pending" ? `/review#${item.capabilityId}` : `/library/${item.capabilityId}`)
    : null;
  const title = showIdentified ? item.identifiedLabel : fallbackTitle(item, dict.fallbackTitle);

  return (
    <div className="list-row" data-arrived={arrived ? "" : undefined} data-linked={href ? "" : undefined}>
      <CapturePreview capture={{ kind: item.kind, objectKey: item.objectKey, thumbKey: item.thumbKey, text: item.text, url: item.url }} size="thumb" locale={locale} />
      <div>
        {showIdentified && <div className="list-row__kicker">{dict.identified}</div>}
        <div className="list-row__title">{href ? <Link className="list-row__link" href={href}>{title}</Link> : title}</div>
        <div className="list-row__meta">
          {needsChoice ? (
            <span className="badge badge--pending">{dict.choiceBadge}</span>
          ) : stopped ? (
            <span className="badge">{dict.stoppedBadge}</span>
          ) : item.runState && item.runState !== "done" && (
            <span className="badge">
              {item.runState === "queued" && <span className="live-dot" aria-hidden="true" />}
              {runStateLabel(item.runState, locale)}
            </span>
          )}
          {item.runState === "running" && <StageList item={item} locale={locale} />}
          {item.deleted ? (
            <span className="badge badge--discard">{dict.deletedBadge}</span>
          ) : (
            item.verdict && <span className={`badge badge--${item.verdict}`}>{verdictLabel(item.verdict, locale)}</span>
          )}
          <span>{relativeTime}</span>
        </div>
        {otherFailure && (
          <div className="list-row__meta">
            <span>{errorLabel(item.errorCode, locale)}</span>
            <button type="button" className="btn" onClick={rerun} disabled={pending}>{pending ? dict.rerunning : dict.rerun}</button>
          </div>
        )}
        {needsChoice && item.runId && candidates.length > 0 && (
          <div className="list-row__choice">
            <p id={`choose-${item.id}`}>{dict.choosePrompt}</p>
            <ul aria-labelledby={`choose-${item.id}`}>
              {candidates.map((c, index) => (
                <li key={`${index}-${c.name}`}>
                  <button type="button" className="btn" title={c.hint || undefined} disabled={pending}
                    onClick={() => act(() => chooseCandidateAction(item.runId as string, index), dict.actionFailed)}>
                    {c.name}
                  </button>
                </li>
              ))}
              <li>
                <button type="button" className="btn btn--quiet" disabled={pending}
                  onClick={() => act(() => chooseCandidateAction(item.runId as string, "none"), dict.actionFailed)}>
                  {dict.chooseNone}
                </button>
              </li>
            </ul>
          </div>
        )}
        {stopped && (
          <>
            <div className="list-row__meta">
              <button type="button" className="btn" onClick={rerun} disabled={pending}>{pending ? dict.rerunning : dict.rerun}</button>
            </div>
            <p className="list-row__hint">{dict.stoppedHint}</p>
          </>
        )}
        {message && <p className="inline-error" role="alert">{message}</p>}
      </div>
      <div className="list-row__actions">
        {canStop && (
          <button type="button" className="btn" disabled={pending || item.cancelRequested}
            onClick={() => act(() => stopRunAction(item.runId as string), dict.actionFailed)}>
            {item.cancelRequested ? dict.stopRequested : pending ? dict.stopping : dict.stop}
          </button>
        )}
      </div>
    </div>
  );
}

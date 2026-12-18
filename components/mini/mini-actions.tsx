"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { decideAction, editSuggestionAction, rerunAction, softDeleteAction } from "../../app/actions";
import type { CapabilityType } from "../../lib/analysis/card";
import { getDict, type Locale } from "../../lib/i18n";
import { useLockToken } from "../capability/use-lock-token";
import { decisionClass } from "../review/decision-class";
import { SuggestionEditor } from "../review/suggestion-editor";
import { useTelegram } from "./telegram-webapp";

type State = "idle" | "busy" | "stale";
type RerunState = "idle" | "busy";

/**
 * The mobile counterpart of `app/library/[id]/detail-actions.tsx`, for use from both
 * `/mini/library/[id]` (a single card, all writes) and `/mini/review` (one row per pending card,
 * decide/edit/rerun only — no delete).
 *
 * Every action that carries the row's optimistic-lock token (decide, edit, delete) shares one
 * `state` machine and freezes (`stale`) on CONFLICT instead of retrying with the old token —
 * same discipline as DetailActions. `rerun` does not carry that token (its CONFLICT just means
 * "already queued/running"), so it gets its own independent state and never freezes the rest of
 * the card. Every action is an in-page button, so the card works standalone outside Telegram too.
 */
export function MiniActions({
  id,
  captureId,
  updatedAt: initialUpdatedAt,
  verdict: initialVerdict,
  suggestedVerdict,
  type,
  usage,
  tags,
  allowDelete = false,
  locale = "zh"
}: {
  id: string;
  captureId: string;
  updatedAt: string;
  verdict: "keep" | "discard" | "pending";
  /** The analysis's suggestion: the matching decide button carries the amber emphasis. */
  suggestedVerdict?: "keep" | "discard";
  type: CapabilityType;
  usage: "integrate" | "reference";
  tags: string[];
  /** Whether the delete control renders — the review page does not offer it (matches desktop's
   * ReviewCard), only the detail page does. */
  allowDelete?: boolean;
  locale?: Locale;
}) {
  const dict = getDict(locale);
  const router = useRouter();
  const { haptic } = useTelegram();

  const [state, setState] = useState<State>("idle");
  const [updatedAt, setUpdatedAt] = useLockToken(initialUpdatedAt);
  const [verdict, setVerdict] = useState(initialVerdict);
  const [editing, setEditing] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const [rerunState, setRerunState] = useState<RerunState>("idle");
  const [rerunMessage, setRerunMessage] = useState<string | null>(null);

  const locked = state !== "idle";

  async function decide(nextVerdict: "keep" | "discard") {
    if (locked) return;
    setState("busy");
    setMessage(null);
    try {
      const result = await decideAction(id, updatedAt, nextVerdict);
      if (result.ok) {
        setUpdatedAt(result.updatedAt);
        setVerdict(nextVerdict);
        setState("idle");
        haptic("success");
        router.refresh();
        return;
      }
      setMessage(result.message);
      setState(result.reason === "CONFLICT" ? "stale" : "idle");
      haptic("warning");
    } catch {
      setMessage(dict.detailActions.genericError);
      setState("idle");
      haptic("warning");
    }
  }

  async function saveEdit(nextType: CapabilityType, nextUsage: "integrate" | "reference", nextTags: string[]): Promise<string | null> {
    // Same guard as its sibling writes: once the card is busy or `stale`, no action may
    // fire another write with the token this one is about to invalidate (or has already lost).
    if (locked) return null;
    setState("busy");
    setMessage(null);
    try {
      const result = await editSuggestionAction(id, updatedAt, nextType, nextUsage, nextTags);
      if (result.ok) {
        setUpdatedAt(result.updatedAt);
        setEditing(false);
        setState("idle");
        router.refresh();
        return null;
      }
      if (result.reason === "CONFLICT") {
        setMessage(result.message);
        setState("stale");
        return null;
      }
      setState("idle");
      return result.message;
    } catch {
      setState("idle");
      return dict.detailActions.genericError;
    }
  }

  async function rerun() {
    if (rerunState === "busy") return;
    setRerunState("busy");
    setRerunMessage(null);
    try {
      const result = await rerunAction(captureId);
      if (result.ok) {
        setRerunMessage(dict.detailActions.rerunQueued);
        setRerunState("idle");
        router.refresh();
        return;
      }
      // A CONFLICT here means "already queued/running" — not a lock conflict on this row — so it
      // must not freeze the rest of the card's actions (same reasoning as desktop DetailActions).
      setRerunMessage(result.message);
      setRerunState("idle");
    } catch {
      setRerunMessage(dict.detailActions.genericError);
      setRerunState("idle");
    }
  }

  async function confirmDelete() {
    if (locked) return;
    setState("busy");
    setMessage(null);
    try {
      const result = await softDeleteAction(id, updatedAt);
      if (result.ok) {
        router.push("/mini");
        return;
      }
      setMessage(result.message);
      setState(result.reason === "CONFLICT" ? "stale" : "idle");
      setConfirmingDelete(false);
    } catch {
      setMessage(dict.detailActions.genericError);
      setState("idle");
      setConfirmingDelete(false);
    }
  }

  return (
    <div className="mini-actions">
      <div className="mini-actions__buttons">
        {verdict === "pending" && (
          <>
            <button type="button" className={decisionClass("keep", suggestedVerdict)} disabled={locked} onClick={() => decide("keep")}>{dict.detailActions.keep}</button>
            <button type="button" className={decisionClass("discard", suggestedVerdict)} disabled={locked} onClick={() => decide("discard")}>{dict.detailActions.discard}</button>
          </>
        )}
        <button type="button" className="btn" disabled={locked} onClick={() => setEditing((v) => !v)}>{dict.detailActions.editSuggestion}</button>
        <button type="button" className="btn" disabled={rerunState === "busy"} onClick={rerun}>{dict.detailActions.rerun}</button>
        {allowDelete && (
          confirmingDelete ? (
            <>
              <button type="button" className="btn btn--danger" disabled={locked} onClick={confirmDelete}>{dict.detailActions.confirmDelete}</button>
              <button type="button" className="btn" disabled={locked} onClick={() => setConfirmingDelete(false)}>{dict.detailActions.cancel}</button>
            </>
          ) : (
            <button type="button" className="btn btn--danger" disabled={locked} onClick={() => setConfirmingDelete(true)}>{dict.detailActions.delete}</button>
          )
        )}
      </div>
      {editing && (
        <SuggestionEditor
          initialType={type}
          initialUsage={usage}
          initialTags={tags}
          disabled={locked}
          onSave={saveEdit}
          locale={locale}
        />
      )}
      {message && <p className="inline-error">{message}</p>}
      {rerunMessage && <p className="inline-error">{rerunMessage}</p>}
    </div>
  );
}

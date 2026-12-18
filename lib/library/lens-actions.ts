import type { Pool } from "pg";
import { getDict, type Locale } from "../i18n";
import { MAX_CANDIDATES } from "../analysis/card";
import { chooseCandidate, declineChoice, requestCancel } from "../members/choice";
import { OWNER_MEMBER_ID } from "../members/members";
import { createWebQuestion, deleteOwnerQuestion, QUESTION_MAX_CHARS } from "../members/questions";
import { conflict, invalid, isNonEmptyString, type ActionResult } from "./action-result";

// AJ-1853: the owner's web actions for choosing a subject, stopping an analysis and asking about
// a card. Every one is scoped to the owner's own captures, cards and questions.

const done = (): ActionResult => ({ ok: true, updatedAt: new Date().toISOString() });

/** Picks one candidate of a NEEDS_CHOICE run (or "none": the row then shows it stopped). */
export async function chooseForOwner(pool: Pool, input: { runId: string; option: number | "none" }, locale: Locale = "zh"): Promise<ActionResult> {
  const dict = getDict(locale).actions;
  const validOption = input.option === "none" || (Number.isInteger(input.option) && input.option >= 0 && input.option < MAX_CANDIDATES);
  if (!isNonEmptyString(input.runId) || !validOption) return invalid(dict.invalid);
  const result = await chooseCandidate(pool, OWNER_MEMBER_ID, input.runId, input.option);
  if (result.kind === "stale") return conflict(dict.choiceStale);
  if (result.kind === "declined") await declineChoice(pool, OWNER_MEMBER_ID, input.runId);
  return done();
}

/** Stops the owner's analysis at its next check; a run past its reason step is too late. */
export async function stopForOwner(pool: Pool, input: { runId: string }, locale: Locale = "zh"): Promise<ActionResult> {
  const dict = getDict(locale).actions;
  if (!isNonEmptyString(input.runId)) return invalid(dict.invalid);
  const result = await requestCancel(pool, OWNER_MEMBER_ID, input.runId);
  if (result === "not-found") return { ok: false, reason: "NOT_FOUND", message: dict.captureNotFound };
  if (result === "finished") return conflict(dict.stopTooLate);
  return done();
}

/** Asks a question about one of the owner's live cards. */
export async function askForOwner(pool: Pool, input: { capabilityId: string; question: string }, locale: Locale = "zh"): Promise<ActionResult> {
  const dict = getDict(locale).actions;
  const question = typeof input.question === "string" ? input.question.trim() : "";
  if (!isNonEmptyString(input.capabilityId) || question === "" || Array.from(question).length > QUESTION_MAX_CHARS) {
    return invalid(dict.questionInvalid);
  }
  const { rows } = await pool.query(
    `SELECT 1 FROM caphub_v2.capabilities cb JOIN caphub_v2.captures c ON c.id = cb.capture_id
      WHERE cb.id = $1 AND cb.deleted_at IS NULL AND c.member_id = $2`,
    [input.capabilityId, OWNER_MEMBER_ID]
  );
  if (!rows[0]) return { ok: false, reason: "NOT_FOUND", message: dict.cardNotFound };
  await createWebQuestion(pool, { capabilityId: input.capabilityId, question });
  return done();
}

export async function deleteQuestionForOwner(pool: Pool, input: { questionId: string }, locale: Locale = "zh"): Promise<ActionResult> {
  const dict = getDict(locale).actions;
  if (!isNonEmptyString(input.questionId)) return invalid(dict.invalid);
  return (await deleteOwnerQuestion(pool, input.questionId)) ? done() : { ok: false, reason: "NOT_FOUND", message: dict.questionNotFound };
}

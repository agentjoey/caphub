import type { Pool } from "pg";
import { z } from "zod";
import { candidateSchema } from "../analysis/card";
import { findLiveItemForEntity, getMemberItemCard, resolveCaptureEntity } from "../members/items";
import { OWNER_MEMBER_ID } from "../members/members";
import type { InlineKeyboardMarkup } from "./api";
import { dbErrorCode, isEntityParseError, isGlobalAuthFailure, isMessageNotModified, isPermanentClientError, isTransient } from "./notify-errors";
import type { NotifyTickDeps } from "./notify";
import { formatAnswer, formatChoice, formatIdentified, formatPilotCard, PILOT_TEXT } from "./pilot-format";

const BATCH_SIZE = 10;

interface PilotRun {
  runId: string;
  captureId: string;
  memberId: string;
  state: "done" | "failed";
  errorCode: string | null;
  telegramChatId: string;
  /** Null when the "verifying" receipt could not be sent: the result goes out as a new message. */
  telegramMessageId: string | null;
  /** NEEDS_CHOICE runs: the candidates to offer (AJ-1849). */
  candidates?: unknown;
}

/**
 * Finished, unpushed analysis runs of non-owner captures linked to a chat (with or without a
 * receipt message) — one row per capture (its latest such run), oldest first. Nothing here reads
 * the owner's library.
 */
async function selectPilotRuns(pool: Pool): Promise<PilotRun[]> {
  const { rows } = await pool.query<PilotRun>(
    `SELECT * FROM (
       SELECT DISTINCT ON (c.id)
         ar.id AS "runId", c.id AS "captureId", c.member_id AS "memberId", ar.state, ar.error_code AS "errorCode", ar.candidates,
         c.telegram_chat_id AS "telegramChatId", c.telegram_message_id AS "telegramMessageId",
         coalesce(ar.finished_at, ar.created_at) AS "finishedAt"
       FROM caphub_v2.analysis_runs ar
       JOIN caphub_v2.captures c ON c.id = ar.capture_id
       WHERE ar.kind = 'analysis' AND ar.state IN ('done', 'failed') AND ar.notified_at IS NULL
         AND c.member_id <> $1
         AND c.telegram_chat_id IS NOT NULL
       ORDER BY c.id, coalesce(ar.finished_at, ar.created_at) DESC
     ) latest
     ORDER BY "finishedAt"
     LIMIT ${BATCH_SIZE}`,
    [OWNER_MEMBER_ID]
  );
  return rows;
}

/**
 * The member's live item for this capture's current entity (see {@link resolveCaptureEntity}):
 * the capture's own item if live, otherwise the member's live item for the same entity (a
 * submission of something already collected is saved under the earlier capture, and the own row
 * survives a delete).
 */
async function findLiveItemId(pool: Pool, memberId: string, captureId: string): Promise<string | null> {
  const entityId = await resolveCaptureEntity(pool, memberId, captureId);
  return entityId ? findLiveItemForEntity(pool, memberId, entityId, captureId) : null;
}

/** Marks the run — and any older unpushed analysis run of the same capture — as pushed. */
async function markPilotNotified(pool: Pool, run: PilotRun): Promise<void> {
  await pool.query(
    `UPDATE caphub_v2.analysis_runs SET notified_at = now()
      WHERE capture_id = $2 AND kind = 'analysis' AND state IN ('done', 'failed') AND notified_at IS NULL
        AND coalesce(finished_at, created_at) <= (SELECT coalesce(finished_at, created_at) FROM caphub_v2.analysis_runs WHERE id = $1)`,
    [run.runId, run.captureId]
  );
}

const candidatesSchema = z.array(candidateSchema).min(2);

async function buildMessage(pool: Pool, run: PilotRun): Promise<{ text: string; replyMarkup?: InlineKeyboardMarkup }> {
  if (run.state === "failed" && run.errorCode === "NEEDS_CHOICE") {
    const candidates = candidatesSchema.safeParse(run.candidates);
    return candidates.success ? formatChoice(run.runId, candidates.data) : { text: PILOT_TEXT.failed };
  }
  if (run.state === "failed" && run.errorCode === "CANCELLED") return { text: PILOT_TEXT.cancelled };
  if (run.state === "failed") {
    const failedText = run.errorCode === "OBJECT_UNAVAILABLE" ? PILOT_TEXT.objectGone
      : run.errorCode === "NOT_AI_RELATED" ? PILOT_TEXT.notAiRelated : PILOT_TEXT.failed;
    return { text: failedText };
  }
  const itemId = await findLiveItemId(pool, run.memberId, run.captureId);
  const card = itemId ? await getMemberItemCard(pool, run.memberId, itemId) : null;
  return card ? formatPilotCard(card) : { text: PILOT_TEXT.failed };
}

/**
 * Pushes one pilot result to the capture's own chat (never the owner chat): edits the receipt,
 * or sends a new message when there is none or it can't be edited. "notified" on success, "retired" for a
 * permanent chat-local failure (blocked bot, chat gone), "error" for anything worth retrying.
 */
async function attemptDelivery(
  deps: NotifyTickDeps, run: PilotRun, message: { text: string; replyMarkup?: InlineKeyboardMarkup }
): Promise<"notified" | "retired" | "parse-error" | "error"> {
  const chatId = run.telegramChatId;
  if (run.telegramMessageId !== null) {
    try {
      await deps.api.editMessageText({
        chatId, messageId: Number(run.telegramMessageId), text: message.text,
        replyMarkup: message.replyMarkup ?? { inline_keyboard: [] }
      });
      return "notified";
    } catch (error) {
      if (isMessageNotModified(error)) return "notified";
      if (isTransient(error)) {
        deps.log?.({ pilotNotify: "edit-failed-transient", capture: run.captureId });
        return "error";
      }
      if (isEntityParseError(error)) return "parse-error";
      deps.log?.({ pilotNotify: "edit-failed-fallback-send", capture: run.captureId });
    }
  }

  let sent;
  try {
    sent = await deps.api.sendMessage({ chatId, text: message.text, replyMarkup: message.replyMarkup });
  } catch (error) {
    if (isTransient(error) || isGlobalAuthFailure(error)) {
      deps.log?.({ pilotNotify: "send-failed-retryable", capture: run.captureId });
      return "error";
    }
    if (isEntityParseError(error)) return "parse-error";
    if (isPermanentClientError(error)) {
      // Chat-local and permanent (bot blocked, chat gone): retire so it is not re-selected forever.
      deps.log?.({ pilotNotify: "send-failed-permanent-retired", capture: run.captureId, code: error.code });
      return "retired";
    }
    // Neither transient nor a Telegram 4xx we recognise: retire rather than re-select forever.
    deps.log?.({ pilotNotify: "send-failed-retired", capture: run.captureId });
    return "retired";
  }

  if (sent && typeof sent === "object" && typeof sent.message_id === "number") {
    try {
      await deps.pool.query(
        "UPDATE caphub_v2.captures SET telegram_message_id = $2 WHERE id = $1 AND member_id = $3",
        [run.captureId, String(sent.message_id), run.memberId]
      );
    } catch (error) {
      // The message is already out: returning "error" would skip markPilotNotified and re-send it
      // next tick. Losing the id only means this result can't be edited later.
      deps.log?.({ pilotNotify: "record-message-id-failed", capture: run.captureId, code: dbErrorCode(error) });
    }
  }
  return "notified";
}

/**
 * {@link attemptDelivery}, plus a one-shot plain failure text when Telegram rejects the card's
 * markup (our rendering bug): the run is then retired whether or not the fallback got through, so
 * it can never be re-selected every tick and block other members' pushes.
 */
async function deliverPilot(
  deps: NotifyTickDeps, run: PilotRun, message: { text: string; replyMarkup?: InlineKeyboardMarkup }
): Promise<"notified" | "retired" | "error"> {
  const outcome = await attemptDelivery(deps, run, message);
  if (outcome !== "parse-error") return outcome;
  deps.log?.({ pilotNotify: "parse-error-fallback", runId: run.runId, capture: run.captureId });
  const fallback = await attemptDelivery(deps, run, { text: PILOT_TEXT.failed });
  return fallback === "notified" ? "notified" : "retired";
}

interface QuestionPush {
  id: string;
  memberId: string;
  source: "reply" | "caption";
  question: string;
  state: "answered" | "failed";
  answer: string | null;
  chatId: string;
  askMessageId: string | null;
  receiptMessageId: string | null;
  /** caption questions: the capture's card message, which the answer replies to. */
  cardMessageId: string | null;
}

/**
 * Answered (or, for replies, failed) questions not yet pushed, oldest first. A caption answer waits
 * until its capture's card is out, so it always lands under the card.
 */
async function selectQuestions(pool: Pool): Promise<QuestionPush[]> {
  const { rows } = await pool.query<QuestionPush>(
    `SELECT q.id, q.member_id AS "memberId", q.source, q.question, q.state, q.answer, q.chat_id AS "chatId",
            q.ask_message_id AS "askMessageId", q.receipt_message_id AS "receiptMessageId", c.telegram_message_id AS "cardMessageId"
       FROM caphub_v2.member_questions q
       LEFT JOIN caphub_v2.captures c ON c.id = q.capture_id AND c.member_id = q.member_id
      WHERE q.notified_at IS NULL AND q.chat_id IS NOT NULL AND q.member_id <> '${OWNER_MEMBER_ID}'
        AND ((q.source = 'reply' AND q.state IN ('answered','failed'))
          OR (q.source = 'caption' AND q.state = 'answered'
              AND (SELECT ar.notified_at FROM caphub_v2.analysis_runs ar
                    WHERE ar.capture_id = q.capture_id AND ar.kind = 'analysis'
                    ORDER BY ar.created_at DESC LIMIT 1) IS NOT NULL))
      ORDER BY q.answered_at
      LIMIT ${BATCH_SIZE}`
  );
  return rows;
}

/**
 * Pushes one answer: a reply question edits its "checking" receipt (falling back to a new reply
 * to the question), a caption question is a new reply to the card. Returns the message id now
 * showing the answer, "retired" for a permanent chat-local failure, "error" to retry.
 */
async function deliverAnswer(deps: NotifyTickDeps, q: QuestionPush, text: string): Promise<number | "retired" | "error"> {
  if (q.source === "reply" && q.receiptMessageId !== null) {
    try {
      await deps.api.editMessageText({ chatId: q.chatId, messageId: Number(q.receiptMessageId), text });
      return Number(q.receiptMessageId);
    } catch (error) {
      if (isMessageNotModified(error)) return Number(q.receiptMessageId);
      if (isTransient(error)) return "error";
      deps.log?.({ pilotNotify: "answer-edit-failed-fallback-send", question: q.id });
    }
  }
  const replyTo = q.source === "reply" ? q.askMessageId : q.cardMessageId;
  try {
    const sent = await deps.api.sendMessage({ chatId: q.chatId, text, ...(replyTo !== null ? { replyToMessageId: Number(replyTo) } : {}) });
    return typeof sent?.message_id === "number" ? sent.message_id : "retired";
  } catch (error) {
    if (isTransient(error) || isGlobalAuthFailure(error)) return "error";
    deps.log?.({ pilotNotify: "answer-send-failed-retired", question: q.id });
    return "retired";
  }
}

/** Pushes finished answers (AJ-1851/1852). "error" asks the caller to back off. */
async function runQuestionNotify(deps: NotifyTickDeps, signal: AbortSignal): Promise<{ notified: number; sawError: boolean }> {
  const questions = await selectQuestions(deps.pool);
  let notified = 0;
  let sawError = false;
  for (const q of questions) {
    if (signal.aborted) break;
    const text = formatAnswer({ answer: q.state === "answered" ? q.answer : null, question: q.question, source: q.source });
    const outcome = await deliverAnswer(deps, q, text);
    if (outcome === "error") { sawError = true; continue; }
    try {
      await deps.pool.query(
        "UPDATE caphub_v2.member_questions SET notified_at = now(), answer_message_id = $3 WHERE id = $2 AND member_id = $1",
        [q.memberId, q.id, outcome === "retired" ? null : String(outcome)]
      );
      if (outcome !== "retired") notified += 1;
    } catch (error) {
      deps.log?.({ pilotNotify: "answer-mark-failed", question: q.id, code: dbErrorCode(error) });
      sawError = true;
    }
  }
  return { notified, sawError };
}

/** Bound on the "identified" edit (AJ-1850): it is a courtesy and must not hold up the analysis. */
export const IDENTIFIED_EDIT_TIMEOUT_MS = 5_000;

/**
 * AJ-1850: edits a pilot capture's receipt into "认出来是：X" with a stop button, while its
 * analysis goes on. Best effort: never throws, gives up after {@link IDENTIFIED_EDIT_TIMEOUT_MS}.
 */
export async function notifyIdentified(
  deps: Pick<NotifyTickDeps, "pool" | "api" | "log">, event: { captureId: string; runId: string; label: string }
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IDENTIFIED_EDIT_TIMEOUT_MS);
  try {
    const { rows } = await deps.pool.query<{ chatId: string | null; messageId: string | null }>(
      `SELECT telegram_chat_id AS "chatId", telegram_message_id AS "messageId" FROM caphub_v2.captures
        WHERE id = $1 AND member_id <> $2`,
      [event.captureId, OWNER_MEMBER_ID]
    );
    const target = rows[0];
    if (!target?.chatId || !target.messageId) return;
    const { text, replyMarkup } = formatIdentified(event.runId, event.label);
    await deps.api.editMessageText({ chatId: target.chatId, messageId: Number(target.messageId), text, replyMarkup, signal: controller.signal });
  } catch (error) {
    if (!isMessageNotModified(error)) deps.log?.({ pilotNotify: "identified-edit-failed", capture: event.captureId, error: error instanceof Error ? error.message : String(error) });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pushes finished pilot analysis runs (done or failed) to the member's own Telegram chat by
 * editing the "验证中" receipt into the card (or a failure text). Transient failures leave the run
 * unmarked so the next tick retries; "error" asks the caller to back off.
 */
export async function runPilotNotify(deps: NotifyTickDeps, signal: AbortSignal): Promise<"idle" | "notified" | "error"> {
  if (signal.aborted) return "idle";
  const runs = await selectPilotRuns(deps.pool);
  let notified = 0;
  let sawError = false;

  for (const run of runs) {
    if (signal.aborted) break;
    let message;
    try {
      message = await buildMessage(deps.pool, run);
    } catch (error) {
      deps.log?.({ pilotNotify: "build-failed", capture: run.captureId, code: dbErrorCode(error) });
      sawError = true;
      continue;
    }
    const outcome = await deliverPilot(deps, run, message);
    if (outcome === "error") sawError = true;
    if (outcome === "error") continue;
    try {
      await markPilotNotified(deps.pool, run);
      if (outcome === "notified") notified += 1;
    } catch (error) {
      deps.log?.({ pilotNotify: "mark-notified-failed", runId: run.runId, code: dbErrorCode(error) });
      sawError = true;
    }
  }

  if (runs.length > 0) deps.log?.({ pilotNotify: "done", notified, total: runs.length });
  // Answers go after the cards, so a caption answer's card is pushed in the same tick first.
  if (!signal.aborted) {
    const answers = await runQuestionNotify(deps, signal);
    notified += answers.notified;
    if (answers.sawError) sawError = true;
  }
  if (sawError) return "error";
  return notified > 0 ? "notified" : "idle";
}

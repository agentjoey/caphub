import type { Pool } from "pg";
import { findLiveItemForEntity, getMemberItemCard, resolveCaptureEntity } from "../members/items";
import { OWNER_MEMBER_ID } from "../members/members";
import type { InlineKeyboardMarkup } from "./api";
import { dbErrorCode, isEntityParseError, isGlobalAuthFailure, isMessageNotModified, isPermanentClientError, isTransient } from "./notify-errors";
import type { NotifyTickDeps } from "./notify";
import { formatPilotCard, PILOT_TEXT } from "./pilot-format";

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
         ar.id AS "runId", c.id AS "captureId", c.member_id AS "memberId", ar.state, ar.error_code AS "errorCode",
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

async function buildMessage(pool: Pool, run: PilotRun): Promise<{ text: string; replyMarkup?: InlineKeyboardMarkup }> {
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
  if (sawError) return "error";
  return notified > 0 ? "notified" : "idle";
}

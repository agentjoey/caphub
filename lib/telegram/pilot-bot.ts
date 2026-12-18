import type { Pool } from "pg";
import type { Pipeline } from "../config";
import { recordTelegramReceipt, submitCapture } from "../captures/captures";
import type { CaptureInput } from "../captures/dedupe";
import { rejectMatch } from "../entities/reject";
import { chooseCandidate, requestCancel } from "../members/choice";
import { countQuestionsToday, createCaptionQuestion, createReplyQuestion, findReplyTarget, setQuestionReceipt } from "../members/questions";
import { deleteMemberItem, getMemberItem, getMemberItemCard, listMemberItems, searchMemberItems } from "../members/items";
import { findMemberByTelegramId, OWNER_MEMBER_ID, registerPilot, type Member } from "../members/members";
import { countRunsToday, hasActiveRun, isCaptureObjectPurged, queueAnalysisRun, recordReceiptChat, restoreDuplicateItem } from "../members/usage";
import type { ObjectStore } from "../storage/s3";
import type { InlineKeyboardMarkup, TelegramApi } from "./api";
import { downloadTelegramImage } from "./capture";
import type { IntroThrottle } from "./intro-throttle";
import { isMessageNotModified } from "./notify-errors";
import { formatChosen, formatPilotCard, formatPilotList, PILOT_TEXT, REGISTER_BUTTON_TEXT } from "./pilot-format";
import { classifyPilotUpdate, encodePilotCallback, type PilotUpdate } from "./pilot-router";

// Entry for every Telegram update from a non-owner account (Task 6 routes `not-owner` here).
// Each member-scoped call passes the member id resolved from `from.id`; nothing here touches the
// owner's capabilities, commands or buttons.

export interface PilotBotDeps {
  pool: Pool;
  api: Pick<TelegramApi, "sendMessage" | "editMessageText" | "answerCallbackQuery" | "getFile" | "downloadFile">;
  objects: ObjectStore;
  pipeline: Pipeline;
  maxMembers: number;
  dailyLimit: number;
  /** Questions per member per Shanghai day (AJ-1852). */
  dailyQuestions: number;
  /** Caps the stranger intro reply (the register button is never throttled). */
  introThrottle: IntroThrottle;
  log?: (o: Record<string, unknown>) => void;
}

export type PilotOutcome =
  | { kind: "ignored"; reason: string }
  | { kind: "intro" } | { kind: "registered" } | { kind: "full" }
  | { kind: "blocked" }
  | { kind: "limited" }
  | { kind: "submitted"; captureId: string; runId: string }
  | { kind: "restored"; itemId: string }
  | { kind: "still-verifying"; captureId: string }
  | { kind: "listed"; count: number } | { kind: "searched"; count: number }
  | { kind: "deleted" } | { kind: "rejected"; runId: string }
  | { kind: "chosen"; runId: string } | { kind: "declined" } | { kind: "stale" }
  | { kind: "cancelled" } | { kind: "already-done" }
  | { kind: "asked"; questionId: string } | { kind: "questions-limited" }
  | { kind: "not-found" } | { kind: "object-gone" } | { kind: "help" }
  | { kind: "failed"; reason: string };

type Actionable = Exclude<PilotUpdate, { kind: "ignored" }>;
type Submission = Extract<PilotUpdate, { kind: "image" | "url" | "text" }>;
type Command = Extract<PilotUpdate, { kind: "command" }>;
type Callback = Extract<PilotUpdate, { kind: "callback" }>;

const LIST_LIMIT = 10;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function logOf(deps: PilotBotDeps): (o: Record<string, unknown>) => void {
  return deps.log ?? ((o) => console.error(JSON.stringify(o)));
}

/** Sends `text` in reply to the update's message. Never throws; returns the sent message id. */
async function send(
  deps: PilotBotDeps, update: Actionable, text: string, replyMarkup?: InlineKeyboardMarkup
): Promise<number | null> {
  try {
    const sent = await deps.api.sendMessage({
      chatId: update.chatId, text, replyToMessageId: update.messageId, ...(replyMarkup ? { replyMarkup } : {})
    });
    return typeof sent?.message_id === "number" ? sent.message_id : null;
  } catch (error) {
    logOf(deps)({ msg: "pilot reply failed", chatId: update.chatId, error: errorMessage(error) });
    return null;
  }
}

/** Edits the button's message (dropping its keyboard); falls back to a new message. Returns the id now showing `text`. */
async function editOrSend(deps: PilotBotDeps, update: Callback, text: string): Promise<number | null> {
  try {
    await deps.api.editMessageText({ chatId: update.chatId, messageId: update.messageId, text });
    return update.messageId;
  } catch (error) {
    // Already showing `text` (e.g. a second 不是这个 press during the re-run): keep it, send nothing new.
    if (isMessageNotModified(error)) return update.messageId;
    logOf(deps)({ msg: "pilot edit failed", chatId: update.chatId, error: errorMessage(error) });
    return send(deps, update, text);
  }
}

type Answer = (text?: string) => Promise<void>;

/** Answers a button press at most once, optionally with a toast. Never throws; a no-op for messages. */
function answerOnce(deps: PilotBotDeps, update: Actionable): Answer & { answered: () => boolean } {
  let done = update.kind !== "callback";
  const fn = async (text?: string) => {
    if (done || update.kind !== "callback") return;
    done = true;
    try {
      await deps.api.answerCallbackQuery({ callbackQueryId: update.callbackId, ...(text !== undefined ? { text } : {}) });
    } catch (error) {
      logOf(deps)({ msg: "pilot answerCallbackQuery failed", chatId: update.chatId, error: errorMessage(error) });
    }
  };
  return Object.assign(fn, { answered: () => done });
}

async function overLimit(deps: PilotBotDeps, member: Member): Promise<boolean> {
  return (await countRunsToday(deps.pool, member.id)) >= deps.dailyLimit;
}

/**
 * Links the message now showing "verifying" to the capture so the result can edit it later. When
 * none could be shown (`messageId` null), still links the chat so the result is sent as a new
 * message. Never throws.
 */
async function linkReceipt(
  deps: PilotBotDeps, member: Member, captureId: string, chatId: number, messageId: number | null
): Promise<void> {
  try {
    if (messageId === null) await recordReceiptChat(deps.pool, member.id, captureId, chatId);
    else await recordTelegramReceipt(deps.pool, captureId, { chatId, messageId });
  } catch (error) {
    logOf(deps)({ msg: "pilot receipt record failed", captureId, error: errorMessage(error) });
  }
}

/** Sends the "verifying" receipt and links it (or, if the send failed, the chat) to the capture. */
async function sendReceipt(deps: PilotBotDeps, member: Member, update: Submission, captureId: string): Promise<void> {
  const messageId = await send(deps, update, PILOT_TEXT.verifying);
  await linkReceipt(deps, member, captureId, update.chatId, messageId);
}

/**
 * Answers a press on a button we don't act on, silently, so it stops spinning — unless the sender
 * is a blocked member (R11: no api call at all) or the owner row. Never throws.
 */
async function answerStray(
  deps: PilotBotDeps, update: Extract<PilotUpdate, { kind: "ignored"; callbackId: string }>
): Promise<void> {
  let member: Member | null;
  try {
    member = await findMemberByTelegramId(deps.pool, update.from.telegramUserId);
  } catch (error) {
    logOf(deps)({ msg: "pilot stray callback lookup failed", error: errorMessage(error) });
    return;
  }
  if (member && (member.status === "blocked" || member.role === "owner" || member.id === OWNER_MEMBER_ID)) return;
  try {
    await deps.api.answerCallbackQuery({ callbackQueryId: update.callbackId });
  } catch (error) {
    logOf(deps)({ msg: "pilot answerCallbackQuery failed", error: errorMessage(error) });
  }
}

async function handleStranger(deps: PilotBotDeps, update: Actionable, answer: Answer): Promise<PilotOutcome> {
  await answer();
  if (update.kind === "callback" && update.action === "register") {
    const result = await registerPilot(deps.pool, {
      telegramUserId: update.from.telegramUserId, displayName: update.from.displayName, maxMembers: deps.maxMembers
    });
    if (!result.ok && result.reason === "full") {
      await editOrSend(deps, update, PILOT_TEXT.full);
      return { kind: "full" };
    }
    await editOrSend(deps, update, PILOT_TEXT.registered);
    return { kind: "registered" };
  }
  if (!deps.introThrottle.allow(update.from.telegramUserId)) return { kind: "ignored", reason: "intro-throttled" };
  await send(deps, update, PILOT_TEXT.intro, {
    inline_keyboard: [[{ text: REGISTER_BUTTON_TEXT, callback_data: encodePilotCallback("register") }]]
  });
  return { kind: "intro" };
}

/**
 * A submission, then (AJ-1851) its image caption as a possible question — recorded only once the
 * run is queued or the card restored, so it is never judged against the capture's previous run.
 */
async function handleSubmission(deps: PilotBotDeps, member: Member, update: Submission): Promise<PilotOutcome> {
  // R2: checked before downloading anything.
  if (await overLimit(deps, member)) {
    await send(deps, update, PILOT_TEXT.limited);
    return { kind: "limited" };
  }

  let input: CaptureInput;
  if (update.kind === "image") {
    const image = await downloadTelegramImage(deps.api, update.fileId);
    if (!image.ok) {
      await send(deps, update, image.message);
      return { kind: "failed", reason: image.reason };
    }
    input = image.input;
  } else if (update.kind === "url") {
    input = { source: "telegram", kind: "url", url: update.url };
  } else {
    input = { source: "telegram", kind: "text", text: update.text };
  }

  const note = update.kind === "image" ? update.note : null;
  const result = await submitCapture(
    { pool: deps.pool, objects: deps.objects, pipeline: deps.pipeline }, { ...input, memberId: member.id, note }
  );
  const asked = () => (note ? askCaption(deps, member, update, result.captureId, note) : Promise.resolve());
  if (!result.duplicate) {
    await asked();
    await sendReceipt(deps, member, update, result.captureId);
    // Non-duplicate submissions always queue a run.
    return { kind: "submitted", captureId: result.captureId, runId: result.runId as string };
  }

  // R9: a repeat of the member's own capture (captureId is per-member by submitCapture's dedupe).
  // An active run comes first: mid 不是这个 re-run the capture still resolves to the rejected
  // entity, which must not be shown again.
  if (await hasActiveRun(deps.pool, result.captureId)) {
    await asked();
    await send(deps, update, PILOT_TEXT.stillVerifying);
    return { kind: "still-verifying", captureId: result.captureId };
  }
  const item = await restoreDuplicateItem(deps.pool, member.id, result.captureId);
  if (item) {
    const card = (await getMemberItemCard(deps.pool, member.id, item.id))
      ?? { itemId: item.id, title: item.title, type: item.type, summary: null, summaryPoints: null, sourceUrl: null, publicCard: null };
    const { text, replyMarkup } = formatPilotCard(card);
    await send(deps, update, text, replyMarkup);
    await asked();
    return { kind: "restored", itemId: item.id };
  }
  if (await overLimit(deps, member)) {
    await send(deps, update, PILOT_TEXT.limited);
    return { kind: "limited" };
  }
  const queued = await queueAnalysisRun(deps.pool, member.id, result.captureId, deps.pipeline);
  if (!queued) throw new Error(`queueAnalysisRun: capture ${result.captureId} not owned by ${member.id}`);
  await asked();
  await sendReceipt(deps, member, update, result.captureId);
  return { kind: "submitted", captureId: result.captureId, runId: queued.runId };
}

/** Records an image caption as a question to answer later, within the question limit. Never throws. */
async function askCaption(deps: PilotBotDeps, member: Member, update: Submission, captureId: string, note: string): Promise<void> {
  try {
    if ((await countQuestionsToday(deps.pool, member.id)) >= deps.dailyQuestions) return;
    await createCaptionQuestion(deps.pool, { memberId: member.id, captureId, question: note, chatId: update.chatId });
  } catch (error) {
    logOf(deps)({ msg: "pilot caption question failed", captureId, error: errorMessage(error) });
  }
}

type TextMessage = Extract<PilotUpdate, { kind: "text" }>;

/**
 * AJ-1852: a text reply to one of the member's cards (or answers) is a question about that card.
 * Returns null when the replied-to message is not one we know, so the text is handled as a submission.
 */
async function handleReplyQuestion(deps: PilotBotDeps, member: Member, update: TextMessage): Promise<PilotOutcome | null> {
  if (!update.replyTo) return null;
  const target = await findReplyTarget(deps.pool, member.id, update.chatId, update.replyTo);
  if (target.kind === "none") return null;
  if (target.kind === "gone") {
    await send(deps, update, PILOT_TEXT.notFound);
    return { kind: "not-found" };
  }
  if ((await countQuestionsToday(deps.pool, member.id)) >= deps.dailyQuestions) {
    await send(deps, update, PILOT_TEXT.questionsLimited);
    return { kind: "questions-limited" };
  }
  const questionId = await createReplyQuestion(deps.pool, {
    memberId: member.id, itemId: target.itemId, question: update.text, chatId: update.chatId, askMessageId: update.messageId
  });
  const receipt = await send(deps, update, PILOT_TEXT.asking);
  if (receipt !== null) {
    try {
      await setQuestionReceipt(deps.pool, member.id, questionId, receipt);
    } catch (error) {
      // The answer then goes out as a new reply instead of editing the receipt.
      logOf(deps)({ msg: "pilot question receipt record failed", questionId, error: errorMessage(error) });
    }
  }
  return { kind: "asked", questionId };
}

async function handleCommand(deps: PilotBotDeps, member: Member, update: Command): Promise<PilotOutcome> {
  if (update.name === "list") {
    const items = await listMemberItems(deps.pool, member.id, LIST_LIMIT);
    await send(deps, update, items.length > 0 ? formatPilotList(items, "最近的收藏") : PILOT_TEXT.listEmpty);
    return { kind: "listed", count: items.length };
  }
  if (update.name === "search") {
    if (update.arg === "") {
      await send(deps, update, PILOT_TEXT.searchUsage);
      return { kind: "help" };
    }
    const items = await searchMemberItems(deps.pool, member.id, update.arg, LIST_LIMIT);
    await send(deps, update, items.length > 0 ? formatPilotList(items, `搜索「${update.arg}」`) : PILOT_TEXT.searchEmpty);
    return { kind: "searched", count: items.length };
  }
  // start, help and anything else (including owner-only commands such as /add).
  await send(deps, update, PILOT_TEXT.help);
  return { kind: "help" };
}

/** Member button presses: hints are the callback toast; successes edit the card. Answered exactly once. */
async function handleCallback(deps: PilotBotDeps, member: Member, update: Callback, answer: Answer): Promise<PilotOutcome> {
  if (update.action === "register") {
    await answer();
    await editOrSend(deps, update, PILOT_TEXT.registered);
    return { kind: "registered" };
  }
  if (update.action === "choose") return handleChoose(deps, member, update, answer);
  if (update.action === "cancel") return handleCancel(deps, member, update, answer);

  // decodePilotCallback guarantees an item id for delete / reject.
  const itemId = update.itemId as string;

  if (update.action === "delete") {
    if (!(await deleteMemberItem(deps.pool, member.id, itemId))) {
      await answer(PILOT_TEXT.notFound);
      return { kind: "not-found" };
    }
    await answer();
    await editOrSend(deps, update, PILOT_TEXT.deleted);
    return { kind: "deleted" };
  }

  // reject ("不是这个")
  const item = await getMemberItem(deps.pool, member.id, itemId);
  if (!item) {
    await answer(PILOT_TEXT.notFound);
    return { kind: "not-found" };
  }
  // R10: a purged original cannot be re-analysed; no run, not counted.
  if (await isCaptureObjectPurged(deps.pool, member.id, item.captureId)) {
    await answer(PILOT_TEXT.objectGone);
    return { kind: "object-gone" };
  }
  if (await overLimit(deps, member)) {
    await answer(PILOT_TEXT.limited);
    return { kind: "limited" };
  }
  const run = await rejectMatch(deps.pool, member.id, itemId);
  if (!run) {
    await answer(PILOT_TEXT.notFound);
    return { kind: "not-found" };
  }
  await answer();
  const messageId = await editOrSend(deps, update, PILOT_TEXT.verifying);
  await linkReceipt(deps, member, item.captureId, update.chatId, messageId);
  return { kind: "rejected", runId: run.runId };
}

/** AJ-1849: the member picked a candidate (or 都不是) on a choice message. */
async function handleChoose(deps: PilotBotDeps, member: Member, update: Callback, answer: Answer): Promise<PilotOutcome> {
  // decodePilotCallback guarantees a run id and an option for choose.
  const result = await chooseCandidate(deps.pool, member.id, update.runId as string, update.option as number | "none");
  if (result.kind === "stale") {
    await answer(PILOT_TEXT.alreadyHandled);
    return { kind: "stale" };
  }
  await answer();
  if (result.kind === "declined") {
    await editOrSend(deps, update, PILOT_TEXT.declined);
    return { kind: "declined" };
  }
  const messageId = await editOrSend(deps, update, formatChosen(result.choice.name));
  await linkReceipt(deps, member, result.captureId, update.chatId, messageId);
  return { kind: "chosen", runId: result.runId };
}

/** AJ-1850: 不是这个 on the "identified" receipt: stop the analysis at its next check. */
async function handleCancel(deps: PilotBotDeps, member: Member, update: Callback, answer: Answer): Promise<PilotOutcome> {
  const result = await requestCancel(deps.pool, member.id, update.runId as string);
  if (result === "not-found") {
    await answer(PILOT_TEXT.notFound);
    return { kind: "not-found" };
  }
  if (result === "finished") {
    await answer(PILOT_TEXT.alreadyDone);
    return { kind: "already-done" };
  }
  await answer();
  await editOrSend(deps, update, PILOT_TEXT.cancelled);
  return { kind: "cancelled" };
}

/**
 * Handles one update from a non-owner account. Never throws: any unexpected error is logged,
 * answered with {@link PILOT_TEXT.failed} (best effort) and returned as `failed`.
 */
export async function handlePilotUpdate(deps: PilotBotDeps, raw: unknown): Promise<PilotOutcome> {
  const update = classifyPilotUpdate(raw);
  if (update.kind === "ignored") {
    if ("callbackId" in update) await answerStray(deps, update);
    return { kind: "ignored", reason: update.reason };
  }
  const answer = answerOnce(deps, update);

  try {
    const member = await findMemberByTelegramId(deps.pool, update.from.telegramUserId);
    if (!member) return await handleStranger(deps, update, answer);
    // R1: the owner is routed by chat id before reaching here; never act on the owner row.
    if (member.role === "owner" || member.id === OWNER_MEMBER_ID) return { kind: "ignored", reason: "owner" };
    // R11: a blocked member gets no reply at all, not even a callback answer.
    if (member.status === "blocked") return { kind: "blocked" };

    switch (update.kind) {
      case "text":
        return (await handleReplyQuestion(deps, member, update)) ?? await handleSubmission(deps, member, update);
      case "image":
      case "url":
        return await handleSubmission(deps, member, update);
      case "command":
        return await handleCommand(deps, member, update);
      case "callback":
        return await handleCallback(deps, member, update, answer);
    }
  } catch (error) {
    const reason = errorMessage(error);
    logOf(deps)({ msg: "handlePilotUpdate failed", chatId: update.chatId, kind: update.kind, error: reason });
    // An unanswered press gets the failure as its toast; otherwise reply in chat.
    if (update.kind === "callback" && !answer.answered()) await answer(PILOT_TEXT.failed);
    else await send(deps, update, PILOT_TEXT.failed);
    return { kind: "failed", reason };
  }
}

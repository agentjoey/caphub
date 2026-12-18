import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import type { StructuredCall } from "../analysis/structured";
import { withTimeout } from "../analysis/structured";
import { newId } from "../ids";
import { jsonStringifyStripNul, stripNul } from "../text/sanitize";
import { findLiveItemForEntity, resolveCaptureEntity } from "./items";
import { PILOT_TIME_ZONE } from "./usage";

// AJ-1851 / AJ-1852: a pilot member's questions about one of their cards — a reply to the card
// (or to an earlier answer), or the caption they wrote on the image. Answered from that card's
// shared entity only; every statement is scoped by member_id. Nothing here reads the owner's
// library or another member's data.

type Queryable = Pick<Pool | PoolClient, "query">;

export type QuestionSource = "reply" | "caption";
export type QuestionState = "waiting" | "pending" | "running" | "answered" | "skipped" | "failed";

export interface QuestionRow {
  id: string;
  memberId: string;
  captureId: string | null;
  itemId: string | null;
  source: QuestionSource;
  question: string;
}

/** A question row claimed by the worker stays "running" this long before another claim may take it over. */
export const QUESTION_RECLAIM_MINUTES = 5;
/** A caption question still waiting for its capture's card after this long is dropped. */
export const QUESTION_WAIT_HOURS = 24;
export const QUESTION_TIMEOUT_MS = 60_000;
export const QUESTION_MAX_CHARS = 1000;
export const ANSWER_MAX_CHARS = 1500;

/**
 * Questions today (Shanghai calendar day) that count toward the member's question limit: a
 * caption that turned out not to be a question (skipped) does not.
 */
export async function countQuestionsToday(pool: Queryable, memberId: string, now: Date = new Date()): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n FROM caphub_v2.member_questions
      WHERE member_id = $1 AND state <> 'skipped'
        AND created_at >= (date_trunc('day', $2::timestamptz AT TIME ZONE '${PILOT_TIME_ZONE}') AT TIME ZONE '${PILOT_TIME_ZONE}')`,
    [memberId, now]
  );
  return Number(rows[0]?.n ?? 0);
}

function capQuestion(text: string): string {
  const chars = Array.from(stripNul(text).trim());
  return chars.length > QUESTION_MAX_CHARS ? chars.slice(0, QUESTION_MAX_CHARS).join("") : chars.join("");
}

/** A reply to a card: answered as soon as the worker gets to it. */
export async function createReplyQuestion(
  pool: Queryable, input: { memberId: string; itemId: string; question: string; chatId: number; askMessageId: number }
): Promise<string> {
  const id = newId("qst");
  await pool.query(
    `INSERT INTO caphub_v2.member_questions (id, member_id, item_id, source, question, state, chat_id, ask_message_id)
     VALUES ($1, $2, $3, 'reply', $4, 'pending', $5, $6)`,
    [id, input.memberId, input.itemId, capQuestion(input.question), String(input.chatId), String(input.askMessageId)]
  );
  return id;
}

export async function setQuestionReceipt(pool: Queryable, memberId: string, questionId: string, messageId: number): Promise<void> {
  await pool.query(
    "UPDATE caphub_v2.member_questions SET receipt_message_id = $3 WHERE id = $2 AND member_id = $1",
    [memberId, questionId, String(messageId)]
  );
}

/**
 * The caption on an image: waits for the capture's analysis to finish, then is answered if it
 * turns out to be a question. A newer caption on the same capture replaces an unanswered older one.
 */
export async function createCaptionQuestion(
  pool: Queryable, input: { memberId: string; captureId: string; question: string; chatId: number }
): Promise<string> {
  await pool.query(
    `UPDATE caphub_v2.member_questions SET state = 'skipped'
      WHERE member_id = $1 AND capture_id = $2 AND source = 'caption' AND state IN ('waiting','pending')`,
    [input.memberId, input.captureId]
  );
  const id = newId("qst");
  await pool.query(
    `INSERT INTO caphub_v2.member_questions (id, member_id, capture_id, source, question, state, chat_id)
     VALUES ($1, $2, $3, 'caption', $4, 'waiting', $5)`,
    [id, input.memberId, input.captureId, capQuestion(input.question), String(input.chatId)]
  );
  return id;
}

/** Where a reply points: a live item, an item that is gone, or nothing we know (an ordinary message). */
export type ReplyTarget = { kind: "item"; itemId: string } | { kind: "gone" } | { kind: "none" };

/**
 * Resolves the message a member replied to: a card (its buttons carry the item id), one of our
 * answers (member_questions.answer_message_id), or a capture's receipt (captures.telegram_message_id,
 * which a card edits in place).
 */
export async function findReplyTarget(
  pool: Queryable, memberId: string, chatId: number, replyTo: { messageId: number; itemId: string | null }
): Promise<ReplyTarget> {
  const live = async (itemId: string): Promise<ReplyTarget> => {
    const { rows } = await pool.query(
      "SELECT 1 FROM caphub_v2.member_items WHERE id = $2 AND member_id = $1 AND deleted_at IS NULL", [memberId, itemId]);
    return rows[0] ? { kind: "item", itemId } : { kind: "gone" };
  };
  if (replyTo.itemId) return live(replyTo.itemId);

  const { rows: answered } = await pool.query<{ item_id: string | null }>(
    `SELECT item_id FROM caphub_v2.member_questions
      WHERE member_id = $1 AND chat_id = $2 AND answer_message_id = $3
      ORDER BY created_at DESC LIMIT 1`,
    [memberId, String(chatId), String(replyTo.messageId)]
  );
  if (answered[0]) return answered[0].item_id ? live(answered[0].item_id) : { kind: "gone" };

  const { rows: captures } = await pool.query<{ id: string }>(
    `SELECT id FROM caphub_v2.captures
      WHERE member_id = $1 AND telegram_chat_id = $2 AND telegram_message_id = $3
      ORDER BY created_at DESC LIMIT 1`,
    [memberId, String(chatId), String(replyTo.messageId)]
  );
  if (!captures[0]) return { kind: "none" };
  // A receipt that never became a card (still verifying, a choice, stopped, failed) is not a
  // deleted card: the text is handled as an ordinary message.
  const entityId = await resolveCaptureEntity(pool, memberId, captures[0].id);
  if (!entityId) return { kind: "none" };
  const itemId = await findLiveItemForEntity(pool, memberId, entityId, captures[0].id);
  return itemId ? { kind: "item", itemId } : { kind: "gone" };
}

/** The latest analysis run of a caption question's capture, as a SQL expression on alias q. */
const LATEST_RUN = (column: string) => `(SELECT ar.${column} FROM caphub_v2.analysis_runs ar
  WHERE ar.capture_id = q.capture_id AND ar.kind = 'analysis' ORDER BY ar.created_at DESC LIMIT 1)`;

/**
 * Drops caption questions that can no longer be answered (the capture's latest run failed for a
 * reason other than waiting on the member's choice, or they waited too long), then claims the
 * oldest answerable question: a pending one, a waiting one whose capture's latest run is done, or
 * one left running by a worker that died.
 */
export async function claimQuestion(pool: Queryable): Promise<QuestionRow | null> {
  await pool.query(
    `UPDATE caphub_v2.member_questions q SET state = 'skipped'
      WHERE q.state = 'waiting'
        AND (q.created_at < now() - make_interval(hours => ${QUESTION_WAIT_HOURS})
          OR (${LATEST_RUN("state")} = 'failed' AND ${LATEST_RUN("error_code")} IS DISTINCT FROM 'NEEDS_CHOICE'))`
  );
  const { rows } = await pool.query<QuestionRow>(
    `UPDATE caphub_v2.member_questions SET state = 'running', started_at = now()
      WHERE id = (
        SELECT q.id FROM caphub_v2.member_questions q
         WHERE q.state = 'pending'
            OR (q.state = 'running' AND q.started_at < now() - make_interval(mins => ${QUESTION_RECLAIM_MINUTES}))
            OR (q.state = 'waiting' AND ${LATEST_RUN("state")} = 'done')
         ORDER BY q.created_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED)
      RETURNING id, member_id AS "memberId", capture_id AS "captureId", item_id AS "itemId", source, question`
  );
  return rows[0] ?? null;
}

/** The fields of the member's card a question is answered from: the shared entity only. */
interface Profile {
  title: string; type: string; summary: string | null; summary_points: unknown; source_url: string | null;
  source_facts: unknown; public_card: unknown;
}

async function loadProfile(pool: Queryable, memberId: string, itemId: string): Promise<Profile | null> {
  const { rows } = await pool.query<Profile>(
    `SELECT e.title, e.type, e.summary, e.summary_points, e.source_url, e.source_facts, e.card -> 'public_card' AS public_card
       FROM caphub_v2.member_items mi
       JOIN caphub_v2.entities e ON e.id = mi.entity_id
      WHERE mi.member_id = $1 AND mi.id = $2 AND mi.deleted_at IS NULL`,
    [memberId, itemId]
  );
  return rows[0] ?? null;
}

export const answerSchema = z.object({
  is_question: z.boolean(),
  answer: z.string().max(ANSWER_MAX_CHARS)
});

export function questionPrompt(profile: Profile, question: string, source: QuestionSource): string {
  const card = jsonStringifyStripNul({
    title: profile.title, type: profile.type, summary: profile.summary, summary_points: profile.summary_points,
    source_url: profile.source_url, source_facts: profile.source_facts, public_card: profile.public_card
  }).slice(0, 12_000);
  return [
    "你在回答一个普通用户关于某个 AI 工具 / 玩法的问题。下面是这个东西的档案，是你唯一可以依据的材料。",
    `档案（JSON）：\n${card}`,
    source === "caption"
      ? `用户发截图时写了这样一句话：\n${question}\n先判断它是不是在提问（例如「能在手机上用吗」「要钱吗」）。只是在指明想看哪一个、或者只是随手备注（例如「第三个」「看看这个」）时，is_question 为 false，answer 留空字符串。`
      : `用户回复这张卡片问：\n${question}\nis_question 为 true；如果这句话不是问题（例如道谢），简短回应一句即可。`,
    "回答要求：只依据档案回答，不要编造档案里没有的功能、价格、版本或数据；档案里没有答案时直接说档案里没有，并告诉用户可以去哪里确认（例如档案里的来源链接）。用中文、纯文本、不用 Markdown，300 字以内，先给结论。"
  ].join("\n\n");
}

export interface QuestionDeps {
  pool: Queryable;
  call: StructuredCall;
  log?: (o: Record<string, unknown>) => void;
}

async function invokeAnswer(deps: QuestionDeps, prompt: string, signal: AbortSignal) {
  let issues: string[] | undefined;
  let usage = { inputTokens: 0, outputTokens: 0 };
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const t = withTimeout(signal, QUESTION_TIMEOUT_MS);
    try {
      const raw = await deps.call.invoke({ prompt, schemaName: "question_answer", schema: answerSchema, ...(issues ? { correction: { issues } } : {}) }, t.signal);
      usage = { inputTokens: usage.inputTokens + raw.usage.inputTokens, outputTokens: usage.outputTokens + raw.usage.outputTokens };
      const parsed = answerSchema.safeParse(raw.value);
      if (parsed.success) return { value: parsed.data, usage };
      issues = parsed.error.issues.map((i) => `${i.path.join(".") || "$"}: ${i.message}`);
    } finally {
      t.clear();
    }
  }
  throw Object.assign(new Error("INVALID_OUTPUT"), { usage });
}

async function finish(
  pool: Queryable, q: QuestionRow,
  outcome: { state: "answered" | "skipped" | "failed"; itemId: string | null; answer?: string; usage?: { inputTokens: number; outputTokens: number } }
): Promise<void> {
  await pool.query(
    `UPDATE caphub_v2.member_questions
        SET state = $3, item_id = coalesce(item_id, $4), answer = $5, input_tokens = $6, output_tokens = $7, answered_at = now()
      WHERE id = $2 AND member_id = $1 AND state = 'running'`,
    [q.memberId, q.id, outcome.state, outcome.itemId, outcome.answer ?? null, outcome.usage?.inputTokens ?? null, outcome.usage?.outputTokens ?? null]
  );
}

/** Answers one claimed question. Never throws for a model failure: the row ends failed. */
export async function answerQuestion(deps: QuestionDeps, q: QuestionRow, signal: AbortSignal): Promise<"answered" | "skipped" | "failed"> {
  let itemId = q.itemId;
  if (!itemId && q.captureId) {
    const entityId = await resolveCaptureEntity(deps.pool, q.memberId, q.captureId);
    itemId = entityId ? await findLiveItemForEntity(deps.pool, q.memberId, entityId, q.captureId) : null;
  }
  const profile = itemId ? await loadProfile(deps.pool, q.memberId, itemId) : null;
  if (!profile) {
    // A caption on a capture that ended with no card says nothing; a reply to a deleted card fails visibly.
    const state = q.source === "caption" ? "skipped" : "failed";
    await finish(deps.pool, q, { state, itemId });
    return state;
  }
  try {
    const { value, usage } = await invokeAnswer(deps, questionPrompt(profile, q.question, q.source), signal);
    const answer = stripNul(value.answer).trim();
    if (q.source === "caption" && (!value.is_question || answer === "")) {
      await finish(deps.pool, q, { state: "skipped", itemId, usage });
      return "skipped";
    }
    if (answer === "") {
      await finish(deps.pool, q, { state: "failed", itemId, usage });
      return "failed";
    }
    await finish(deps.pool, q, { state: "answered", itemId, answer, usage });
    return "answered";
  } catch (error) {
    if (signal.aborted) throw error;
    deps.log?.({ questionFailed: q.id, error: error instanceof Error ? error.message : String(error) });
    const usage = (error as { usage?: { inputTokens: number; outputTokens: number } }).usage;
    await finish(deps.pool, q, { state: "failed", itemId, usage });
    return "failed";
  }
}

/** One worker tick: claims and answers at most one question. */
export async function runQuestionTick(deps: QuestionDeps, signal: AbortSignal): Promise<"idle" | "processed"> {
  if (signal.aborted) return "idle";
  const q = await claimQuestion(deps.pool);
  if (!q) return "idle";
  const outcome = await answerQuestion(deps, q, signal);
  deps.log?.({ questionTick: outcome, question: q.id, source: q.source });
  return "processed";
}

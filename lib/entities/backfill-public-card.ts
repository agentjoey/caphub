import type { Pool } from "pg";
import { z } from "zod";
import { publicCardSchema } from "../analysis/card";
import { TIMEOUTS } from "../analysis/pipeline";
import { PUBLIC_CARD_INSTRUCTIONS } from "../analysis/prompts";
import { jsonStringifyStripNul } from "../text/sanitize";
import { liveEntitySql } from "./entities";
import { scrubDeep } from "./match";

/** Model output: the nested `public_card` plus the top-level `ai_related`, as in the live reason prompts. */
export const backfillPublicCardSchema = z.object({
  public_card: publicCardSchema,
  ai_related: z.boolean()
});

export type BackfillEntity = {
  id: string;
  title: string;
  type: string;
  summary: string | null;
  summary_points: unknown;
  playbook: unknown;
  prompts: unknown;
  source_url: string | null;
  source_facts: unknown;
};

const MAX_PROMPTS_IN_INPUT = 3;

/** Prompts may be stored as strings or `{ text }` objects; only the text goes to the model. */
function promptTexts(prompts: unknown): string[] {
  if (!Array.isArray(prompts)) return [];
  return prompts
    .map((p) => (typeof p === "string" ? p : p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : ""))
    .filter((t) => t.trim().length > 0)
    .slice(0, MAX_PROMPTS_IN_INPUT);
}

const block = (label: string, value: unknown): string =>
  value === null || value === undefined || value === "" || (Array.isArray(value) && value.length === 0)
    ? ""
    : `${label}：${typeof value === "string" ? value : JSON.stringify(value)}`;

/**
 * Prompt for rewriting the public card of an older shared entity. The input is an existing card
 * summary, not a screenshot; it carries nothing from any owner's library (no triage, score,
 * overlap or personal notes), and the output is written to a record other users can read.
 */
export function publicCardBackfillPrompt(entity: Omit<BackfillEntity, "id">): string {
  const prompts = promptTexts(entity.prompts);
  return [
    "你在为一个 AI 能力收藏库补写说明卡。下面给的是这条能力已有的档案摘要（不是截图），请只依据这些内容改写，没写到的不要凭空编造。",
    [
      block("标题", entity.title),
      block("类型", entity.type),
      block("摘要", entity.summary),
      block("要点", entity.summary_points),
      block("用法 playbook", entity.playbook),
      block("来源链接", entity.source_url),
      block("来源事实", entity.source_facts),
      prompts.length ? `提示词原文（前 ${prompts.length} 条）：\n${prompts.map((p, i) => `${i + 1}. ${p}`).join("\n")}` : ""
    ].filter(Boolean).join("\n"),
    "输出 public_card 必须是嵌套对象，hook、does、verified、good_for、not_for、setup、cautions、usage 都放在 public_card 里，ai_related 放在顶层（这个东西是否和 AI 相关）。档案里没有明确依据的 verified 内容不要写；usage 里 basis 只在档案里确有原文时才填 source，否则填 inferred。",
    PUBLIC_CARD_INSTRUCTIONS,
    "public_card 会原样给其他用户看：只写这个东西本身，不要提到任何人的名字，也不要提到对它的好坏结论、其他档案或卡片编号。"
  ].join("\n\n");
}

export interface BackfillPublicCardCall {
  invoke(input: { prompt: string; schemaName: string; schema: typeof backfillPublicCardSchema }, signal: AbortSignal): Promise<{ value: unknown }>;
}

export const CANDIDATE_SQL = `SELECT e.id, e.title, e.type, e.summary, e.summary_points, e.playbook, e.prompts, e.source_url, e.source_facts
     FROM caphub_v2.entities e
     WHERE NOT (e.card ? 'public_card') AND ${liveEntitySql("e.id")}
     ORDER BY e.updated_at DESC`;

/** Guarded write: only an entity still lacking a public card is touched, so a concurrent fill is never clobbered. */
export function writePublicCard(pool: Pick<Pool, "query">, id: string, card: z.infer<typeof backfillPublicCardSchema>) {
  const value = { ...scrubDeep(card.public_card), ai_related: card.ai_related };
  return pool.query(
    `UPDATE caphub_v2.entities SET card = jsonb_set(card, '{public_card}', $2::jsonb), updated_at = now()
     WHERE id = $1 AND NOT (card ? 'public_card')`,
    [id, jsonStringifyStripNul(value)]
  );
}

export interface BackfillResult { candidates: number; done: number; skipped: number; failed: number; calls: number }

/**
 * Preview (default): counts candidates, calls the model for the first one only and logs its output;
 * writes nothing. Apply: processes every candidate (up to `limit`), one model call each.
 */
export async function runPublicCardBackfill(
  pool: Pick<Pool, "query">, call: BackfillPublicCardCall, opts: { apply: boolean; limit?: number },
  log: (o: Record<string, unknown>) => void
): Promise<BackfillResult> {
  const mode = opts.apply ? "apply" : "preview";
  const { rows } = await pool.query<BackfillEntity>(
    opts.limit ? `${CANDIDATE_SQL} LIMIT $1` : CANDIDATE_SQL,
    opts.limit ? [opts.limit] : []
  );
  log({ mode, candidates: rows.length, limit: opts.limit ?? null });
  const targets = opts.apply ? rows : rows.slice(0, 1);
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let calls = 0;
  for (const row of targets) {
    try {
      calls += 1;
      const raw = await call.invoke(
        { prompt: publicCardBackfillPrompt(row), schemaName: "entity_public_card", schema: backfillPublicCardSchema },
        AbortSignal.timeout(TIMEOUTS.reason)
      );
      const parsed = backfillPublicCardSchema.parse(raw.value);
      if (opts.apply) {
        const res = await writePublicCard(pool, row.id, parsed);
        // The guard matched nothing: someone else filled this card since the SELECT.
        if (res.rowCount === 0) {
          skipped += 1;
          log({ entityId: row.id, skipped: true });
          continue;
        }
      }
      log({ entityId: row.id, title: row.title, applied: opts.apply, ...(opts.apply ? {} : { output: parsed }) });
      done += 1;
    } catch (error) {
      failed += 1;
      log({ entityId: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  log({ mode, candidates: rows.length, done, skipped, failed, modelCalls: calls });
  return { candidates: rows.length, done, skipped, failed, calls };
}

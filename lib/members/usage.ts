import type { Pool, PoolClient } from "pg";
import type { Pipeline } from "../config";
import { newId } from "../ids";
import { resolveCaptureEntity, saveMemberItem, type MatchMethod, type MemberItem } from "./items";

// Pilot members' usage and re-submission helpers. Every statement is scoped to the member
// (`captures.member_id` / `member_items.member_id`); nothing here reads caphub_v2.capabilities.

type Queryable = Pick<Pool | PoolClient, "query">;

export const PILOT_TIME_ZONE = "Asia/Shanghai";

/**
 * Analysis runs created today (Shanghai calendar day) for this member's captures (R2). A choice
 * run (AJ-1849) is the second half of one submission and a run the member stopped after a wrong
 * identification (AJ-1850) is the model's miss, so neither counts.
 */
export async function countRunsToday(pool: Queryable, memberId: string, now: Date = new Date()): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `SELECT count(*) AS n
       FROM caphub_v2.analysis_runs ar
       JOIN caphub_v2.captures c ON c.id = ar.capture_id
      WHERE ar.kind = 'analysis' AND c.member_id = $1
        AND ar.choice IS NULL AND ar.error_code IS DISTINCT FROM 'CANCELLED'
        AND ar.created_at >= (date_trunc('day', $2::timestamptz AT TIME ZONE '${PILOT_TIME_ZONE}') AT TIME ZONE '${PILOT_TIME_ZONE}')`,
    [memberId, now]
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * R9: restores the collection item for the entity this capture last resolved to (see
 * {@link resolveCaptureEntity}), deleted ones included. When the member already collects that
 * entity through another capture, that live item is returned — it is the card to show. The
 * match method is the one last recorded for the entity, preferring this capture's own row.
 */
export async function restoreDuplicateItem(pool: Pool, memberId: string, captureId: string): Promise<MemberItem | null> {
  const entityId = await resolveCaptureEntity(pool, memberId, captureId);
  if (!entityId) return null;
  const { rows } = await pool.query<{ match_method: MatchMethod; match_score: number | null }>(
    `SELECT match_method, match_score FROM caphub_v2.member_items
      WHERE member_id = $1 AND entity_id = $2
      ORDER BY (capture_id = $3) DESC, created_at DESC
      LIMIT 1`,
    [memberId, entityId, captureId]
  );
  const prev = rows[0];
  return saveMemberItem(pool, memberId, {
    entityId, captureId, method: prev?.match_method ?? "exact", score: prev?.match_score ?? null
  });
}

/** Whether the capture has a queued / running analysis run. */
export async function hasActiveRun(pool: Queryable, captureId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT id FROM caphub_v2.analysis_runs
      WHERE capture_id = $1 AND kind = 'analysis' AND state IN ('queued','running') LIMIT 1`,
    [captureId]
  );
  return rows.length > 0;
}

/**
 * R9: queues an analysis run for the member's own capture; null if not theirs. Normally a fresh
 * run; when the member rejected an entity for this capture and no re-run has replaced it yet
 * (unresolved entity_mismatches), it is a forced re-run excluding that entity, so exact/anchor
 * matching cannot bring the rejected entity back.
 */
export async function queueAnalysisRun(
  pool: Pool, memberId: string, captureId: string, pipeline: Pipeline
): Promise<{ runId: string } | null> {
  const { rows: owned } = await pool.query(
    "SELECT 1 FROM caphub_v2.captures WHERE id = $2 AND member_id = $1",
    [memberId, captureId]
  );
  if (!owned[0]) return null;
  const { rows: pending } = await pool.query<{ rejected_entity_id: string }>(
    `SELECT rejected_entity_id FROM caphub_v2.entity_mismatches
      WHERE member_id = $1 AND capture_id = $2 AND resolved_entity_id IS NULL
      ORDER BY at DESC LIMIT 1`,
    [memberId, captureId]
  );
  const rejectEntityId = pending[0]?.rejected_entity_id ?? null;
  const inserted = await pool.query<{ id: string }>(
    `INSERT INTO caphub_v2.analysis_runs (id, capture_id, pipeline, state, kind, force_new, reject_entity_id)
     VALUES ($1, $2, $3, 'queued', 'analysis', $4, $5)
     ON CONFLICT (capture_id, pipeline) WHERE state IN ('queued','running') AND kind = 'analysis' DO NOTHING
     RETURNING id`,
    [newId("run"), captureId, pipeline, rejectEntityId !== null, rejectEntityId]
  );
  if (inserted.rows[0]) return { runId: inserted.rows[0].id };
  // Conflict with an active run: return it.
  const { rows } = await pool.query<{ id: string }>(
    `SELECT ar.id FROM caphub_v2.analysis_runs ar
       JOIN caphub_v2.captures c ON c.id = ar.capture_id
      WHERE c.member_id = $1 AND ar.capture_id = $2 AND ar.kind = 'analysis' AND ar.state IN ('queued','running')
      LIMIT 1`,
    [memberId, captureId]
  );
  return rows[0] ? { runId: rows[0].id } : null;
}

/**
 * Links the member's capture to their chat when the "verifying" receipt could not be sent (or
 * shown), with no message id: the result push then sends a new message instead of editing one.
 */
export async function recordReceiptChat(pool: Queryable, memberId: string, captureId: string, chatId: number): Promise<void> {
  await pool.query(
    "UPDATE caphub_v2.captures SET telegram_chat_id = $3, telegram_message_id = NULL WHERE id = $2 AND member_id = $1",
    [memberId, captureId, String(chatId)]
  );
}

/** R10: whether an image capture's original has been purged by retention. False for non-images. */
export async function isCaptureObjectPurged(pool: Queryable, memberId: string, captureId: string): Promise<boolean> {
  const { rows } = await pool.query<{ purged: boolean }>(
    `SELECT (r.purged_at IS NOT NULL) AS purged
       FROM caphub_v2.captures c
       JOIN caphub_v2.retention r ON r.object_key = c.object_key
      WHERE c.member_id = $1 AND c.id = $2 AND c.kind = 'image'`,
    [memberId, captureId]
  );
  return rows[0]?.purged === true;
}

import type { Pool } from "pg";
import { candidateSchema, type Candidate } from "../analysis/card";
import { newId } from "../ids";

// AJ-1849 / AJ-1850: a pilot member picking one subject of a multi-subject image, and stopping an
// analysis after seeing what it identified. Every statement is scoped by the capture's member.

export type ChooseResult =
  | { kind: "queued"; runId: string; captureId: string; choice: Candidate }
  | { kind: "declined" }
  /** Not this member's, not waiting for a choice, superseded by a newer run, or a bad option. */
  | { kind: "stale" };

/**
 * Queues the analysis of the candidate the member picked from a NEEDS_CHOICE run: a fresh run
 * carrying the choice and the previous run's force_new / reject_entity_id. "none" (都不是) writes
 * nothing. Only the capture's latest analysis run can be answered, and only while no run is active.
 */
export async function chooseCandidate(
  pool: Pool, memberId: string, runId: string, option: number | "none"
): Promise<ChooseResult> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{
      capture_id: string; pipeline: string; candidates: unknown; force_new: boolean; reject_entity_id: string | null;
    }>(
      `SELECT ar.capture_id, ar.pipeline, ar.candidates, ar.force_new, ar.reject_entity_id
         FROM caphub_v2.analysis_runs ar
         JOIN caphub_v2.captures c ON c.id = ar.capture_id
        WHERE ar.id = $1 AND c.member_id = $2 AND ar.kind = 'analysis'
          AND ar.state = 'failed' AND ar.error_code = 'NEEDS_CHOICE'
          AND ar.id = (SELECT id FROM caphub_v2.analysis_runs
                        WHERE capture_id = ar.capture_id AND kind = 'analysis'
                        ORDER BY created_at DESC LIMIT 1)
        FOR UPDATE OF ar`,
      [runId, memberId]
    );
    const run = rows[0];
    if (!run) { await client.query("ROLLBACK"); return { kind: "stale" }; }
    if (option === "none") { await client.query("COMMIT"); return { kind: "declined" }; }
    const candidates = Array.isArray(run.candidates) ? run.candidates : [];
    const picked = candidateSchema.safeParse(candidates[option]);
    if (!picked.success) { await client.query("ROLLBACK"); return { kind: "stale" }; }

    const newRunId = newId("run");
    const inserted = await client.query(
      `INSERT INTO caphub_v2.analysis_runs (id, capture_id, pipeline, state, kind, force_new, reject_entity_id, choice)
       VALUES ($1, $2, $3, 'queued', 'analysis', $4, $5, $6::jsonb)
       ON CONFLICT (capture_id, pipeline) WHERE state IN ('queued','running') AND kind = 'analysis' DO NOTHING
       RETURNING id`,
      [newRunId, run.capture_id, run.pipeline, run.force_new, run.reject_entity_id, JSON.stringify(picked.data)]
    );
    if (!inserted.rows[0]) { await client.query("ROLLBACK"); return { kind: "stale" }; }
    await client.query("COMMIT");
    return { kind: "queued", runId: newRunId, captureId: run.capture_id, choice: picked.data };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Asks the member's queued or running analysis to stop at its next check (before the web search,
 * before the reason step, and in the final write). Once the reason step has succeeded the card
 * is as good as written, so that counts as "finished" too: the member is not told it stopped
 * when a card is about to arrive. "not-found" when the run is not the member's.
 */
export async function requestCancel(pool: Pool, memberId: string, runId: string): Promise<"cancelled" | "finished" | "not-found"> {
  const { rows } = await pool.query(
    `UPDATE caphub_v2.analysis_runs ar SET cancel_requested = true
       FROM caphub_v2.captures c
      WHERE ar.id = $1 AND c.id = ar.capture_id AND c.member_id = $2
        AND ar.kind = 'analysis' AND ar.state IN ('queued','running')
        AND NOT EXISTS (SELECT 1 FROM caphub_v2.analysis_steps s WHERE s.run_id = ar.id AND s.step = 'reason' AND s.ok)
      RETURNING ar.id`,
    [runId, memberId]
  );
  if (rows[0]) return "cancelled";
  const { rows: existing } = await pool.query(
    `SELECT 1 FROM caphub_v2.analysis_runs ar JOIN caphub_v2.captures c ON c.id = ar.capture_id
      WHERE ar.id = $1 AND c.member_id = $2`,
    [runId, memberId]
  );
  return existing[0] ? "finished" : "not-found";
}

/**
 * AJ-1853: 都不是 on the owner's web row. The NEEDS_CHOICE run is marked CANCELLED so the row shows
 * "已停止" with its rerun button instead of asking again. Telegram edits its message instead.
 */
export async function declineChoice(pool: Pool, memberId: string, runId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE caphub_v2.analysis_runs ar SET error_code = 'CANCELLED'
       FROM caphub_v2.captures c
      WHERE ar.id = $1 AND c.id = ar.capture_id AND c.member_id = $2
        AND ar.state = 'failed' AND ar.error_code = 'NEEDS_CHOICE'`,
    [runId, memberId]
  );
  return (rowCount ?? 0) > 0;
}

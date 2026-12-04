import type { Pool } from "pg";
import { newId } from "../ids";

// "不是这个": records a mismatch and queues a forced re-run of the member's capture (Task 5's
// pilot pipeline honours force_new / reject_entity_id). Every statement is scoped by member_id.

const ACTIVE_RUN_SQL = `SELECT id FROM caphub_v2.analysis_runs
 WHERE capture_id = $1 AND kind = 'analysis' AND state IN ('queued','running') LIMIT 1`;

export async function rejectMatch(pool: Pool, memberId: string, itemId: string): Promise<{ runId: string } | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: items } = await client.query<{
      capture_id: string; entity_id: string; match_method: string; match_score: number | null;
    }>(
      `SELECT capture_id, entity_id, match_method, match_score FROM caphub_v2.member_items
        WHERE id = $2 AND member_id = $1 AND deleted_at IS NULL FOR UPDATE`,
      [memberId, itemId]
    );
    const item = items[0];
    if (!item) { await client.query("ROLLBACK"); return null; }

    // An active run (any pipeline) already covers this capture: return it, write no second mismatch.
    const { rows: active } = await client.query<{ id: string }>(ACTIVE_RUN_SQL, [item.capture_id]);
    if (active[0]) { await client.query("COMMIT"); return { runId: active[0].id }; }

    const { rows: latest } = await client.query<{ pipeline: string }>(
      `SELECT pipeline FROM caphub_v2.analysis_runs
        WHERE capture_id = $1 AND kind = 'analysis' ORDER BY created_at DESC LIMIT 1`,
      [item.capture_id]
    );
    const pipeline = latest[0]?.pipeline ?? "mixed";
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO caphub_v2.analysis_runs (id, capture_id, pipeline, state, kind, force_new, reject_entity_id)
       VALUES ($1, $2, $3, 'queued', 'analysis', true, $4)
       ON CONFLICT (capture_id, pipeline) WHERE state IN ('queued','running') AND kind = 'analysis' DO NOTHING
       RETURNING id`,
      [newId("run"), item.capture_id, pipeline, item.entity_id]
    );
    if (!inserted.rows[0]) {
      // Lost a race with another enqueue between the check and the insert.
      const { rows: raced } = await client.query<{ id: string }>(ACTIVE_RUN_SQL, [item.capture_id]);
      await client.query("COMMIT");
      return raced[0] ? { runId: raced[0].id } : null;
    }
    await client.query(
      `INSERT INTO caphub_v2.entity_mismatches (member_id, capture_id, rejected_entity_id, method, score)
       VALUES ($1, $2, $3, $4, $5)`,
      [memberId, item.capture_id, item.entity_id, item.match_method, item.match_score]
    );
    await client.query("COMMIT");
    return { runId: inserted.rows[0].id };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

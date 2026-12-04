import type { Pool } from "pg";

export interface MergeStep {
  step: string;
  rowCount: number;
}

export interface MergeResult {
  keep: string;
  drop: string;
  applied: boolean;
  steps: MergeStep[];
}

/**
 * Merges the duplicate entity `drop` into `keep` in a single transaction (AJ-1647 #5, R5).
 * Everything is executed either way; `apply: false` ends in ROLLBACK so the per-step row
 * counts are a faithful preview, `apply: true` ends in COMMIT. Any error rolls back.
 *
 * Unique constraints that repointing could trip over:
 *   - member_items_member_entity_active (member_id, entity_id) WHERE deleted_at IS NULL:
 *     handled by soft-deleting the drop-side live item of any member who already has a live
 *     item on keep, before repointing;
 *   - verification_events.capture_id: one row per capture, repointing never duplicates it;
 *   - entity_anchors.anchor: the primary key is the anchor itself, so UPDATE entity_id is safe.
 * `entity_mismatches` and `analysis_runs.reject_entity_id` have no FK, so they are repointed
 * explicitly rather than relying on a cascade.
 */
export async function mergeEntities(
  pool: Pick<Pool, "connect">,
  opts: { keep: string; drop: string; apply: boolean }
): Promise<MergeResult> {
  const { keep, drop, apply } = opts;
  if (!keep || !drop) throw new Error("both keep and drop entity ids are required");
  if (keep === drop) throw new Error("keep and drop must be different entities");

  const client = await pool.connect();
  const steps: MergeStep[] = [];
  const run = async (step: string, text: string, values: unknown[]) => {
    const res = await client.query(text, values);
    steps.push({ step, rowCount: res.rowCount ?? 0 });
    return res;
  };
  try {
    await client.query("BEGIN");
    // Lock both rows (in id order, to avoid deadlocks with a concurrent merge) and validate.
    const found = await client.query<{ id: string }>(
      "SELECT id FROM caphub_v2.entities WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE",
      [[keep, drop]]
    );
    const ids = new Set(found.rows.map((r) => r.id));
    if (!ids.has(keep)) throw new Error(`keep entity ${keep} does not exist`);
    if (!ids.has(drop)) throw new Error(`drop entity ${drop} does not exist`);

    await run("anchors",
      "UPDATE caphub_v2.entity_anchors SET entity_id = $1 WHERE entity_id = $2", [keep, drop]);
    await run("member_items_conflicts_soft_deleted",
      `UPDATE caphub_v2.member_items d SET deleted_at = now()
       WHERE d.entity_id = $2 AND d.deleted_at IS NULL
         AND EXISTS (SELECT 1 FROM caphub_v2.member_items k
                     WHERE k.entity_id = $1 AND k.member_id = d.member_id AND k.deleted_at IS NULL)`,
      [keep, drop]);
    await run("member_items_repointed",
      "UPDATE caphub_v2.member_items SET entity_id = $1 WHERE entity_id = $2", [keep, drop]);
    await run("verification_events",
      "UPDATE caphub_v2.verification_events SET entity_id = $1 WHERE entity_id = $2", [keep, drop]);
    await run("capabilities",
      "UPDATE caphub_v2.capabilities SET entity_id = $1 WHERE entity_id = $2", [keep, drop]);
    await run("entity_mismatches_rejected",
      "UPDATE caphub_v2.entity_mismatches SET rejected_entity_id = $1 WHERE rejected_entity_id = $2", [keep, drop]);
    await run("entity_mismatches_resolved",
      "UPDATE caphub_v2.entity_mismatches SET resolved_entity_id = $1 WHERE resolved_entity_id = $2", [keep, drop]);
    await run("analysis_runs_reject_entity",
      "UPDATE caphub_v2.analysis_runs SET reject_entity_id = $1 WHERE reject_entity_id = $2", [keep, drop]);
    await run("public_card_copied",
      `UPDATE caphub_v2.entities k
       SET card = jsonb_set(k.card, '{public_card}', d.card -> 'public_card')
       FROM caphub_v2.entities d
       WHERE k.id = $1 AND d.id = $2 AND NOT (k.card ? 'public_card') AND d.card ? 'public_card'`,
      [keep, drop]);
    await run("entity_deleted",
      "DELETE FROM caphub_v2.entities WHERE id = $1", [drop]);

    await client.query(apply ? "COMMIT" : "ROLLBACK");
    return { keep, drop, applied: apply, steps };
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* connection already unusable */ }
    throw error;
  } finally {
    client.release();
  }
}

export interface FoundEntity {
  id: string;
  title: string;
  created_at: string;
  anchors: string[];
  live_items: number;
  capability_ids: string[];
}

/** Read-only: entities whose title contains `keyword` (case-insensitive, LIKE wildcards escaped). */
export async function findEntities(pool: Pick<Pool, "query">, keyword: string): Promise<FoundEntity[]> {
  const pattern = `%${keyword.replace(/[\\%_]/g, "\\$&")}%`;
  const { rows } = await pool.query<FoundEntity>(
    `SELECT e.id, e.title, e.created_at,
            COALESCE((SELECT array_agg(a.anchor ORDER BY a.anchor) FROM caphub_v2.entity_anchors a WHERE a.entity_id = e.id), '{}') AS anchors,
            (SELECT count(*)::int FROM caphub_v2.member_items m WHERE m.entity_id = e.id AND m.deleted_at IS NULL) AS live_items,
            COALESCE((SELECT array_agg(c.id ORDER BY c.created_at) FROM caphub_v2.capabilities c WHERE c.entity_id = e.id), '{}') AS capability_ids
     FROM caphub_v2.entities e
     WHERE e.title ILIKE $1
     ORDER BY e.created_at`,
    [pattern]
  );
  return rows;
}

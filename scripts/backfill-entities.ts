import type { Pool, PoolClient } from "pg";
import { loadConfig } from "../lib/config";
import { createPool } from "../lib/db/pool";
import { anchorsFromFacts } from "../lib/entities/anchors";
import { createEntity, findEntityByAnchors, groupForBackfill, linkCapabilityToEntity } from "../lib/entities/entities";

type Row = {
  id: string; title: string; type: string; summary: string | null; summary_points: unknown; playbook: unknown;
  prompts: unknown; source_url: string | null; source_facts: { repo_url?: string | null; homepage?: string | null } | null;
  superseded_by: string | null; created_at: Date | string;
  deleted_at: Date | string | null; verdict: string | null;
};

export type BackfillPool = Pick<Pool, "connect" | "query">;

/**
 * One-off: gives every owner card without an entity (deleted and superseded ones included) a
 * shared entity. Cards sharing an anchor or a superseded_by link share one entity; the newest
 * card with deleted_at IS NULL (preferring verdict = 'keep') provides the content, falling back to
 * the newest card overall only when every card is deleted. The embedding comes from that card,
 * else from the newest card in the group that has one. One transaction per group, and only
 * `entity_id IS NULL` cards are read, so reruns are safe.
 */
export async function runBackfill(
  pool: BackfillPool, apply: boolean, log: (o: Record<string, unknown>) => void
): Promise<{ cards: number; groups: number; applied: number }> {
  const { rows } = await pool.query<Row>(
    `SELECT id, title, type, summary, summary_points, playbook, prompts, source_url, source_facts, superseded_by, created_at, deleted_at, verdict
     FROM caphub_v2.capabilities WHERE entity_id IS NULL ORDER BY created_at, id`
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const anchorsOf = (r: Row) => anchorsFromFacts({ sourceFacts: r.source_facts, sourceUrl: r.source_url });
  const groups = groupForBackfill(rows.map((r) => ({ id: r.id, supersededBy: r.superseded_by, anchors: anchorsOf(r) })));
  log({ mode: apply ? "apply" : "dry-run", cards: rows.length, groups: groups.length });

  let applied = 0;
  let singles = 0;
  for (const ids of groups) {
    const members = ids.map((id) => byId.get(id)!);
    const newestOf = (cards: Row[]) => cards.reduce((a, b) => (new Date(b.created_at) >= new Date(a.created_at) ? b : a));
    const live = members.filter((m) => m.deleted_at === null);
    const kept = live.filter((m) => m.verdict === "keep");
    const newest = newestOf(kept.length > 0 ? kept : live.length > 0 ? live : members);
    const anchors = [...new Set(members.flatMap(anchorsOf))];
    if (!apply) {
      if (ids.length > 1) {
        log({ group: ids, titles: members.map((m) => m.title), content: newest.id, anchors });
      } else {
        singles += 1;
      }
      continue;
    }
    const client: PoolClient = await pool.connect();
    try {
      await client.query("BEGIN");
      // Reuse an existing entity when a superseded_by target is already linked, or an anchor is
      // already taken; only otherwise create one. Otherwise ON CONFLICT would leave an anchorless
      // duplicate entity.
      const targets = members.map((m) => m.superseded_by).filter((t): t is string => t !== null);
      let entityId: string | null = null;
      if (targets.length > 0) {
        const { rows: linked } = await client.query<{ entity_id: string }>(
          "SELECT entity_id FROM caphub_v2.capabilities WHERE id = ANY($1) AND entity_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
          [targets]
        );
        entityId = linked[0]?.entity_id ?? null;
      }
      entityId ??= await findEntityByAnchors(client, anchors);
      if (entityId) {
        for (const anchor of anchors) {
          await client.query(
            "INSERT INTO caphub_v2.entity_anchors (anchor, entity_id) VALUES ($1, $2) ON CONFLICT (anchor) DO NOTHING",
            [anchor, entityId]
          );
        }
      } else {
        entityId = await createEntity(client, {
          title: newest.title, type: newest.type, summary: newest.summary, summaryPoints: newest.summary_points,
          playbook: newest.playbook, prompts: newest.prompts, sourceUrl: newest.source_url, sourceFacts: newest.source_facts
        }, anchors, null);
        // Copy the embedding SQL-side instead of round-tripping a 768-d vector through JS: the
        // content card's own, else the newest card in the group that has one.
        await client.query(
          `UPDATE caphub_v2.entities SET embedding = COALESCE(
             (SELECT embedding FROM caphub_v2.capabilities WHERE id = $2),
             (SELECT embedding FROM caphub_v2.capabilities WHERE id = ANY($3) AND embedding IS NOT NULL ORDER BY created_at DESC, id DESC LIMIT 1)
           ) WHERE id = $1`,
          [entityId, newest.id, ids]
        );
      }
      for (const id of ids) await linkCapabilityToEntity(client, id, entityId);
      await client.query("COMMIT");
      applied += 1;
      log({ entityId, cards: ids, newest: newest.id, anchors });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      log({ cards: ids, error: error instanceof Error ? error.message : String(error) });
      process.exitCode = 1;
    } finally {
      client.release();
    }
  }
  if (!apply) log({ singleCardGroups: singles });
  log({ done: true, mode: apply ? "apply" : "dry-run", groups: groups.length });
  return { cards: rows.length, groups: groups.length, applied: apply ? applied : 0 };
}

async function main() {
  const apply = process.argv.slice(2).includes("--apply");
  const config = loadConfig(process.env, "script");
  const pool = createPool(config.databaseUrl);
  const log = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...o })}\n`);
  try {
    await runBackfill(pool, apply, log);
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`backfill-entities failed: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  });
}

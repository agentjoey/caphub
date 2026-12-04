import type { Pool, PoolClient } from "pg";
import { newId } from "../ids";
import { jsonStringifyStripNul, stripNul } from "../text/sanitize";

type Queryable = Pick<Pool | PoolClient, "query">;

export type EntityContent = {
  title: string;
  type: string;
  summary: string | null;
  summaryPoints: unknown;
  playbook: unknown;
  prompts: unknown;
  sourceUrl: string | null;
  sourceFacts: unknown;
  card?: Record<string, unknown>;
};

const json = (v: unknown) => (v === null || v === undefined ? null : jsonStringifyStripNul(v));

/**
 * SQL condition: the entity whose id is `idExpr` is live, i.e. it has a live owner card with
 * verdict 'keep' or 'pending' or a live member item. Discarded / deleted owner cards and deleted
 * member items do not count, so such an entity is never matched and its anchors can be taken over.
 */
export function liveEntitySql(idExpr: string): string {
  return `(
  EXISTS (SELECT 1 FROM caphub_v2.capabilities lc
           WHERE lc.entity_id = ${idExpr} AND lc.deleted_at IS NULL AND lc.verdict IN ('keep', 'pending'))
  OR EXISTS (SELECT 1 FROM caphub_v2.member_items lm WHERE lm.entity_id = ${idExpr} AND lm.deleted_at IS NULL)
)`;
}

/**
 * Points each anchor at `entityId`. A new anchor is inserted; an anchor held by a non-live entity
 * moves over (so it is not lost when that entity is purged); an anchor held by a live entity is
 * left alone.
 */
export async function attachAnchors(db: Queryable, entityId: string, anchors: string[]): Promise<void> {
  for (const anchor of new Set(anchors)) {
    await db.query(
      `INSERT INTO caphub_v2.entity_anchors AS a (anchor, entity_id) VALUES ($1, $2)
       ON CONFLICT (anchor) DO UPDATE SET entity_id = excluded.entity_id
       WHERE NOT ${liveEntitySql("a.entity_id")}`,
      [anchor, entityId]
    );
  }
}

/**
 * Creates a shared entity plus its anchors (via `attachAnchors`). Entities deliberately carry no
 * verdict, review, score, overlap, deep analysis, tags, serial or screenshot key: those stay on
 * the owner's card.
 */
export async function createEntity(
  client: Queryable, content: EntityContent, anchors: string[], embedding: number[] | null
): Promise<string> {
  const id = newId("ent");
  await client.query(
    `INSERT INTO caphub_v2.entities
       (id, title, type, card, summary, summary_points, playbook, prompts, source_url, source_facts, embedding)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10::jsonb, $11::vector)`,
    [
      id, stripNul(content.title), content.type, json(content.card ?? {}),
      content.summary === null ? null : stripNul(content.summary),
      json(content.summaryPoints), json(content.playbook), json(content.prompts),
      content.sourceUrl, json(content.sourceFacts),
      embedding ? `[${embedding.join(",")}]` : null
    ]
  );
  await attachAnchors(client, id, anchors);
  return id;
}

/** First hit in the order of the given anchors; null when none match. */
export async function findEntityByAnchors(pool: Queryable, anchors: string[]): Promise<string | null> {
  if (anchors.length === 0) return null;
  const { rows } = await pool.query<{ anchor: string; entity_id: string }>(
    "SELECT anchor, entity_id FROM caphub_v2.entity_anchors WHERE anchor = ANY($1)",
    [anchors]
  );
  const byAnchor = new Map(rows.map((r) => [r.anchor, r.entity_id]));
  for (const a of anchors) {
    const hit = byAnchor.get(a);
    if (hit) return hit;
  }
  return null;
}

export async function linkCapabilityToEntity(client: Queryable, capabilityId: string, entityId: string): Promise<void> {
  await client.query("UPDATE caphub_v2.capabilities SET entity_id = $2 WHERE id = $1", [capabilityId, entityId]);
}

/**
 * Union-find grouping for the owner-card backfill: cards sharing any anchor, or linked by
 * superseded_by, end up together. Groups are ordered by their first card's input position and
 * ids keep input order inside a group.
 */
export function groupForBackfill(
  rows: Array<{ id: string; supersededBy: string | null; anchors: string[] }>
): string[][] {
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const parent = rows.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  const anchorOwner = new Map<string, number>();
  rows.forEach((r, i) => {
    for (const a of r.anchors) {
      const owner = anchorOwner.get(a);
      if (owner === undefined) anchorOwner.set(a, i);
      else union(owner, i);
    }
    const sup = r.supersededBy === null ? undefined : index.get(r.supersededBy);
    if (sup !== undefined) union(i, sup);
  });
  const groups = new Map<number, string[]>();
  rows.forEach((r, i) => {
    const root = find(i);
    const g = groups.get(root);
    if (g) g.push(r.id); else groups.set(root, [r.id]);
  });
  return [...groups.entries()].sort((a, b) => a[0] - b[0]).map(([, ids]) => ids);
}

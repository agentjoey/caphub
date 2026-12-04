import type { Pool, PoolClient } from "pg";
import { newId } from "../ids";

// Pilot members' personal collection. Isolation rule: every statement here is scoped by
// `member_id = $1`, and nothing reads caphub_v2.capabilities (the owner's library) or object_key.

export interface MemberItem {
  id: string; entityId: string; captureId: string; createdAt: Date;
  title: string; type: string; card: Record<string, unknown>;
}

const SELECT_ITEM = `SELECT mi.id, mi.entity_id AS "entityId", mi.capture_id AS "captureId", mi.created_at AS "createdAt",
       e.title, e.type, e.card
  FROM caphub_v2.member_items mi
  JOIN caphub_v2.entities e ON e.id = mi.entity_id
 WHERE mi.member_id = $1 AND mi.deleted_at IS NULL`;

export type MatchMethod = "exact" | "anchor" | "vector" | "new";

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Saves (or restores) the member's collection item for a capture. Returns null when the capture
 * does not belong to this member. If the member already has another live item for the entity,
 * that one is returned instead of failing on the (member, entity) unique index.
 */
export async function saveMemberItem(
  pool: Queryable, memberId: string,
  input: { entityId: string; captureId: string; method: MatchMethod; score?: number | null }
): Promise<MemberItem | null> {
  const owns = `EXISTS (SELECT 1 FROM caphub_v2.captures WHERE id = $4 AND member_id = $1)`;
  await pool.query(
    `INSERT INTO caphub_v2.member_items (id, member_id, entity_id, capture_id, match_method, match_score)
     SELECT $2, $1, $3, $4, $5, $6
      WHERE ${owns}
        AND NOT EXISTS (SELECT 1 FROM caphub_v2.member_items
                         WHERE member_id = $1 AND entity_id = $3 AND deleted_at IS NULL AND capture_id <> $4)
     ON CONFLICT (capture_id) DO UPDATE
        SET deleted_at = NULL, entity_id = excluded.entity_id,
            match_method = excluded.match_method, match_score = excluded.match_score
      WHERE member_items.member_id = excluded.member_id`,
    [memberId, newId("itm"), input.entityId, input.captureId, input.method, input.score ?? null]
  );
  const { rows } = await pool.query<MemberItem>(
    `${SELECT_ITEM} AND mi.entity_id = $2
        AND EXISTS (SELECT 1 FROM caphub_v2.captures WHERE id = $3 AND member_id = $1) LIMIT 1`,
    [memberId, input.entityId, input.captureId]
  );
  return rows[0] ?? null;
}

export async function listMemberItems(pool: Pool, memberId: string, limit = 10): Promise<MemberItem[]> {
  const { rows } = await pool.query<MemberItem>(`${SELECT_ITEM} ORDER BY mi.created_at DESC LIMIT $2`, [memberId, limit]);
  return rows;
}

export async function searchMemberItems(pool: Pool, memberId: string, q: string, limit = 10): Promise<MemberItem[]> {
  const pattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
  const { rows } = await pool.query<MemberItem>(
    `${SELECT_ITEM} AND (e.title ILIKE $2 OR e.card::text ILIKE $2) ORDER BY mi.created_at DESC LIMIT $3`,
    [memberId, pattern, limit]
  );
  return rows;
}

export async function getMemberItem(pool: Pool, memberId: string, itemId: string): Promise<MemberItem | null> {
  const { rows } = await pool.query<MemberItem>(`${SELECT_ITEM} AND mi.id = $2`, [memberId, itemId]);
  return rows[0] ?? null;
}

/** The entity fields a pilot card shows, for one of the member's live items. */
export interface MemberItemCard {
  itemId: string; title: string; type: string; summary: string | null;
  summaryPoints: Array<{ label: string; text: string }> | null; sourceUrl: string | null;
}

export async function getMemberItemCard(pool: Queryable, memberId: string, itemId: string): Promise<MemberItemCard | null> {
  const { rows } = await pool.query<MemberItemCard>(
    `SELECT mi.id AS "itemId", e.title, e.type, e.summary, e.summary_points AS "summaryPoints", e.source_url AS "sourceUrl"
       FROM caphub_v2.member_items mi
       JOIN caphub_v2.entities e ON e.id = mi.entity_id
      WHERE mi.member_id = $1 AND mi.deleted_at IS NULL AND mi.id = $2`,
    [memberId, itemId]
  );
  return rows[0] ?? null;
}

export async function deleteMemberItem(pool: Pool, memberId: string, itemId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE caphub_v2.member_items SET deleted_at = now() WHERE id = $2 AND member_id = $1 AND deleted_at IS NULL",
    [memberId, itemId]
  );
  return (rowCount ?? 0) > 0;
}

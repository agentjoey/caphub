import type { Pool } from "pg";
import { newId } from "../ids";

// Pilot members' personal collection. Isolation rule: every statement here is scoped by
// `member_id = $1`, and nothing reads caphub_v2.capabilities (the owner's library) or object_key.

export interface MemberItem {
  id: string; entityId: string; captureId: string; createdAt: string;
  title: string; type: string; card: Record<string, unknown>;
}

const SELECT_ITEM = `SELECT mi.id, mi.entity_id AS "entityId", mi.capture_id AS "captureId", mi.created_at AS "createdAt",
       e.title, e.type, e.card
  FROM caphub_v2.member_items mi
  JOIN caphub_v2.entities e ON e.id = mi.entity_id
 WHERE mi.member_id = $1 AND mi.deleted_at IS NULL`;

export async function saveMemberItem(
  pool: Pool, memberId: string, input: { entityId: string; captureId: string }
): Promise<MemberItem> {
  // Atomic "save unless already saved": at most one live item per (member, entity).
  await pool.query(
    `INSERT INTO caphub_v2.member_items (id, member_id, entity_id, capture_id)
     SELECT $2, $1, $3, $4
      WHERE NOT EXISTS (SELECT 1 FROM caphub_v2.member_items
                         WHERE member_id = $1 AND entity_id = $3 AND deleted_at IS NULL)
     ON CONFLICT DO NOTHING`,
    [memberId, newId("itm"), input.entityId, input.captureId]
  );
  const { rows } = await pool.query<MemberItem>(`${SELECT_ITEM} AND mi.entity_id = $2 LIMIT 1`, [memberId, input.entityId]);
  return rows[0];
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

export async function deleteMemberItem(pool: Pool, memberId: string, itemId: string): Promise<boolean> {
  const { rowCount } = await pool.query(
    "UPDATE caphub_v2.member_items SET deleted_at = now() WHERE id = $2 AND member_id = $1 AND deleted_at IS NULL",
    [memberId, itemId]
  );
  return (rowCount ?? 0) > 0;
}

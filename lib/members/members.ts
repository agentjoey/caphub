import type { Pool } from "pg";
import { newId } from "../ids";

export const OWNER_MEMBER_ID = "mem_owner";

export type Member = {
  id: string;
  telegramUserId: string | null;
  displayName: string | null;
  role: "owner" | "pilot";
  status: "active" | "blocked";
  registeredAt: Date;
  consentAt: Date | null;
};

type MemberRow = {
  id: string; telegram_user_id: string | null; display_name: string | null;
  role: "owner" | "pilot"; status: "active" | "blocked"; registered_at: Date; consent_at: Date | null;
};

const COLUMNS = "id, telegram_user_id, display_name, role, status, registered_at, consent_at";

function toMember(r: MemberRow): Member {
  return {
    id: r.id, telegramUserId: r.telegram_user_id, displayName: r.display_name, role: r.role,
    status: r.status, registeredAt: r.registered_at, consentAt: r.consent_at
  };
}

/** The owner row is seeded by migration 017 without a Telegram id; bind it at worker startup. */
export async function ensureOwnerTelegramId(pool: Pool, ownerChatId: string): Promise<void> {
  await pool.query(
    "UPDATE caphub_v2.members SET telegram_user_id = $1 WHERE id = 'mem_owner' AND telegram_user_id IS DISTINCT FROM $1",
    [ownerChatId]
  );
}

export async function findMemberByTelegramId(pool: Pool, telegramUserId: string): Promise<Member | null> {
  const { rows } = await pool.query<MemberRow>(
    `SELECT ${COLUMNS} FROM caphub_v2.members WHERE telegram_user_id = $1`, [telegramUserId]
  );
  return rows[0] ? toMember(rows[0]) : null;
}

export async function findMemberById(pool: Pool, id: string): Promise<Member | null> {
  const { rows } = await pool.query<MemberRow>(
    `SELECT ${COLUMNS} FROM caphub_v2.members WHERE id = $1`, [id]
  );
  return rows[0] ? toMember(rows[0]) : null;
}

export async function registerPilot(
  pool: Pool,
  input: { telegramUserId: string; displayName: string | null; maxMembers: number }
): Promise<{ ok: true; member: Member } | { ok: false; reason: "full" | "exists" }> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Serialise registrations so the cap check and the insert cannot race.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('caphub_v2.members'))");
    const existing = await client.query(
      "SELECT id FROM caphub_v2.members WHERE telegram_user_id = $1", [input.telegramUserId]
    );
    if (existing.rows.length > 0) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "exists" };
    }
    const count = await client.query<{ n: string }>(
      "SELECT count(*) AS n FROM caphub_v2.members WHERE role = 'pilot'"
    );
    if (Number(count.rows[0]?.n ?? 0) >= input.maxMembers) {
      await client.query("ROLLBACK");
      return { ok: false, reason: "full" };
    }
    const inserted = await client.query<MemberRow>(
      `INSERT INTO caphub_v2.members (id, telegram_user_id, display_name, role, status, registered_at, consent_at)
       VALUES ($1, $2, $3, 'pilot', 'active', now(), now())
       RETURNING ${COLUMNS}`,
      [newId("mem"), input.telegramUserId, input.displayName]
    );
    await client.query("COMMIT");
    return { ok: true, member: toMember(inserted.rows[0]) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** The owner can never be blocked; returns whether a pilot row was changed. */
export async function setMemberStatus(pool: Pool, memberId: string, status: "active" | "blocked"): Promise<boolean> {
  if (memberId === OWNER_MEMBER_ID) return false;
  const { rows } = await pool.query(
    "UPDATE caphub_v2.members SET status = $1 WHERE id = $2 RETURNING id", [status, memberId]
  );
  return rows.length > 0;
}

export async function listMembers(pool: Pool): Promise<Array<Member & { capturesLast7d: number }>> {
  const { rows } = await pool.query<MemberRow & { captures_last_7d: string }>(
    `SELECT m.id, m.telegram_user_id, m.display_name, m.role, m.status, m.registered_at, m.consent_at,
            (SELECT count(*) FROM caphub_v2.captures c
              WHERE c.member_id = m.id AND c.created_at > now() - interval '7 days') AS captures_last_7d
       FROM caphub_v2.members m
      ORDER BY m.registered_at`
  );
  return rows.map((r) => ({ ...toMember(r), capturesLast7d: Number(r.captures_last_7d) }));
}

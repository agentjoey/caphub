import type { Pool, PoolClient } from "pg";
import { toVectorLiteral } from "../analysis/embedding";
import { SERIAL_PREFIXES } from "../library/serial";
import { isSpecificAnchor, normalizeAnchorUrl } from "./anchors";
import { liveEntitySql } from "./entities";

type Queryable = Pick<Pool | PoolClient, "query">;

/**
 * Condition on entity alias `e`: the entity is live (see `liveEntitySql`). Orphans and entities
 * backed only by discarded or deleted owner cards must never be matched (pending cards count as live, R4).
 */
export const LIVE_ENTITY_SQL = liveEntitySql("e.id");

/** Entities to skip when matching; an empty list skips nothing. */
export type MatchOptions = { excludeEntityIds?: string[] };

/**
 * Live entity already attached to another capture with the same dedupe_key, across all members:
 * through that capture's undeleted owner card or a live member item. Oldest capture first.
 * `singleSubjectOnly` (the pilot path, AJ-1849) skips captures whose image showed several
 * subjects side by side: the entity attached there is the one *that* member picked, not
 * necessarily the one this member means.
 */
export async function matchExact(
  db: Queryable, input: { dedupeKey: string; captureId: string; singleSubjectOnly?: boolean }
): Promise<string | null> {
  const single = input.singleSubjectOnly ? " AND coalesce(c.subject_count, 1) <= 1" : "";
  const { rows } = await db.query<{ entity_id: string }>(
    `SELECT cand.entity_id
       FROM (
         SELECT k.entity_id, c.created_at
           FROM caphub_v2.captures c
           JOIN caphub_v2.capabilities k ON k.capture_id = c.id AND k.deleted_at IS NULL
          WHERE c.dedupe_key = $1 AND c.id <> $2 AND k.entity_id IS NOT NULL${single}
         UNION ALL
         SELECT m.entity_id, c.created_at
           FROM caphub_v2.captures c
           JOIN caphub_v2.member_items m ON m.capture_id = c.id AND m.deleted_at IS NULL
          WHERE c.dedupe_key = $1 AND c.id <> $2${single}
       ) cand
      WHERE ${liveEntitySql("cand.entity_id")}
      ORDER BY cand.created_at ASC
      LIMIT 1`,
    [input.dedupeKey, input.captureId]
  );
  return rows[0]?.entity_id ?? null;
}

/** First live-entity hit in the order of the given anchors, skipping `excludeEntityIds`. */
export async function matchAnchors(
  db: Queryable, anchors: string[], opts: MatchOptions = {}
): Promise<string | null> {
  if (anchors.length === 0) return null;
  const { rows } = await db.query<{ anchor: string; entity_id: string }>(
    `SELECT a.anchor, a.entity_id
       FROM caphub_v2.entity_anchors a
       JOIN caphub_v2.entities e ON e.id = a.entity_id
      WHERE a.anchor = ANY($1)
        AND a.entity_id <> ALL($2::text[])
        AND ${LIVE_ENTITY_SQL}`,
    [anchors, opts.excludeEntityIds ?? []]
  );
  const byAnchor = new Map(rows.map((r) => [r.anchor, r.entity_id]));
  for (const a of anchors) {
    const hit = byAnchor.get(a);
    if (hit) return hit;
  }
  return null;
}

/**
 * Nearest live entity by cosine similarity, skipping `excludeEntityIds`; null when the best
 * score is below `threshold`.
 */
export async function matchVector(
  db: Queryable, embedding: number[], threshold: number, opts: MatchOptions = {}
): Promise<{ entityId: string; score: number } | null> {
  const { rows } = await db.query<{ id: string; score: number | string }>(
    `SELECT e.id, 1 - (e.embedding <=> $1::vector) AS score
       FROM caphub_v2.entities e
      WHERE e.embedding IS NOT NULL
        AND e.id <> ALL($2::text[])
        AND ${LIVE_ENTITY_SQL}
      ORDER BY e.embedding <=> $1::vector
      LIMIT 1`,
    [toVectorLiteral(embedding), opts.excludeEntityIds ?? []]
  );
  const top = rows[0];
  if (!top) return null;
  const score = Number(top.score);
  if (!Number.isFinite(score) || score < threshold) return null;
  return { entityId: top.id, score };
}

// A URL stops at whitespace, quotes, angle brackets, and CJK / full-width characters (Chinese
// text is often glued to the link with no space).
const STOP = String.raw`\s<>"'\x60\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯`;
const URL_RE = new RegExp(
  String.raw`https?:\/\/[^${STOP}]+|(?<![\w./@-])(?:www\.)?github\.com\/[^${STOP}]+`, "giu"
);
const TRAILING = /[.,;:!?)\]}>*_~]+$/;

/** Anchors for URLs and bare `github.com/owner/repo` fragments in free text, deduped, in order. */
export function anchorsFromText(text: string): string[] {
  const anchors: string[] = [];
  for (const m of text.matchAll(URL_RE)) {
    let raw = m[0].replace(TRAILING, "");
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
    const anchor = normalizeAnchorUrl(raw);
    if (anchor && isSpecificAnchor(anchor, raw) && !anchors.includes(anchor)) anchors.push(anchor);
  }
  return anchors;
}

/** One verification event per capture; re-matching a capture rewrites that row. */
export async function recordVerification(
  db: Queryable, input: { memberId: string; entityId: string; captureId: string }
): Promise<void> {
  await db.query(
    `INSERT INTO caphub_v2.verification_events (member_id, entity_id, capture_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (capture_id) DO UPDATE
       SET entity_id = EXCLUDED.entity_id, member_id = EXCLUDED.member_id, at = now()`,
    [input.memberId, input.entityId, input.captureId]
  );
}

/** Distinct verifying members per week for an entity. */
export async function weeklyVerifiers(
  db: Queryable, entityId: string
): Promise<Array<{ week: string; members: number }>> {
  const { rows } = await db.query<{ week: Date | string; members: number | string }>(
    `SELECT date_trunc('week', at) AS week, count(DISTINCT member_id) AS members
       FROM caphub_v2.verification_events
      WHERE entity_id = $1
      GROUP BY 1
      ORDER BY 1`,
    [entityId]
  );
  return rows.map((r) => ({
    week: r.week instanceof Date ? r.week.toISOString() : String(r.week),
    members: Number(r.members)
  }));
}

// An owner serial (lib/library/serial.ts): a real card-type prefix, "-", 4+ digits, word-bounded.
const SERIAL = String.raw`\b(?:${SERIAL_PREFIXES.join("|")})-\d{4,}\b`;
const BRACKETED_SERIAL_RE = new RegExp(String.raw`\s*[（(]\s*${SERIAL}\s*[)）]`, "g");
const BARE_SERIAL_RE = new RegExp(String.raw`\s*${SERIAL}`, "g");

/**
 * Removes owner serials like `SKL-0157` plus their surrounding brackets and leading spaces, and
 * collapses the doubled spaces that removal leaves behind (text without a serial is untouched).
 * Other code-like tokens (`ISO-8601`, `RFC-2616`, `CVE-2024-1234`) are kept.
 */
export function scrubOwnerRefs(text: string): string {
  const out = text.replace(BRACKETED_SERIAL_RE, "").replace(BARE_SERIAL_RE, "");
  return out === text ? text : out.replace(/[ \t]{2,}/g, " ");
}

/**
 * Applies `scrubOwnerRefs` to every string inside a JSON-like value, including nested ones. For
 * model-written fields only; verbatim prompts from a submission are never scrubbed.
 */
export function scrubDeep<T>(value: T): T {
  if (typeof value === "string") return scrubOwnerRefs(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v)])) as T;
  }
  return value;
}

import type { Pool } from "pg";
import { OWNER_MEMBER_ID } from "../members/members";
import { MAX_PROMPTS, parseStoredPublicCard } from "../analysis/card";
import { anchorsFromFacts } from "./anchors";
import { attachAnchors, createEntity, linkCapabilityToEntity } from "./entities";
import { matchAnchors, matchVector, recordVerification, scrubDeep, scrubOwnerRefs } from "./match";

export type LinkOwnerDb = Pick<Pool, "connect" | "query">;

type CardRow = {
  id: string; title: string; type: string; summary: string | null; summary_points: unknown; playbook: unknown;
  prompts: unknown; source_url: string | null; source_facts: { repo_url?: string | null; homepage?: string | null } | null;
  capture_id: string | null; public_card: unknown; embedding_text: string; updated_at?: Date | string;
};

const CARD_COLUMNS = `id, title, type, summary, summary_points, playbook, prompts, source_url, source_facts, capture_id, public_card`;

// Model-written fields are scrubbed of owner serials; verbatim prompts are kept as submitted.
const scrubbedPublicCard = (c: CardRow) => {
  const parsed = parseStoredPublicCard(c.public_card);
  return parsed === null ? null : scrubDeep(parsed);
};

const scrubbedContent = (c: CardRow) => ({
  title: scrubOwnerRefs(c.title),
  type: c.type,
  summary: c.summary === null ? null : scrubOwnerRefs(c.summary),
  summaryPoints: scrubDeep(c.summary_points),
  playbook: scrubDeep(c.playbook),
  prompts: c.prompts,
  sourceUrl: c.source_url,
  sourceFacts: scrubDeep(c.source_facts),
  card: (() => { const p = scrubbedPublicCard(c); return p === null ? {} : { public_card: p }; })()
});

/** Per-process failure record: a card that keeps failing is skipped until `retryAt` (ms epoch). */
export type LinkFailureMap = Map<string, { failures: number; retryAt: number }>;

const LINK_BACKOFF_BASE_MS = 60_000;
const LINK_BACKOFF_MAX_MS = 6 * 60 * 60_000;

/** 1 minute after the first failure, doubling, capped at 6 hours. */
export const linkBackoffMs = (failures: number): number =>
  Math.min(LINK_BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1), LINK_BACKOFF_MAX_MS);

function parseVector(text: string): number[] {
  return JSON.parse(text) as number[];
}

/**
 * Attaches embedded, live owner cards that have no entity yet: anchor match, then card-to-card
 * vector match at `docThreshold`, else a new entity (shared fields scrubbed of owner serials).
 * One transaction per card, so an entity is never left unreferenced between statements.
 * Returns the number of cards attached.
 */
export async function linkOwnerCards(
  db: LinkOwnerDb,
  opts: { docThreshold: number; limit: number; failures?: LinkFailureMap; now?: () => number },
  log?: (o: Record<string, unknown>) => void
): Promise<number> {
  const now = opts.now ?? Date.now;
  const failures = opts.failures;
  const backedOff: string[] = [];
  for (const [id, f] of failures ?? []) {
    if (f.retryAt > now()) backedOff.push(id);
  }
  const { rows } = await db.query<CardRow>(
    `SELECT ${CARD_COLUMNS}, embedding::text AS embedding_text
       FROM caphub_v2.capabilities
      WHERE entity_id IS NULL AND embedding IS NOT NULL AND deleted_at IS NULL
        AND NOT (id = ANY($2::text[]))
      ORDER BY created_at, id
      LIMIT $1`,
    [opts.limit, backedOff]
  );
  let linked = 0;
  for (const card of rows) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const anchors = anchorsFromFacts({ sourceFacts: card.source_facts, sourceUrl: card.source_url });
      let entityId = await matchAnchors(client, anchors);
      if (!entityId) {
        const hit = await matchVector(client, parseVector(card.embedding_text), opts.docThreshold);
        entityId = hit?.entityId ?? null;
      }
      if (entityId) {
        await attachAnchors(client, entityId, anchors);
      } else {
        entityId = await createEntity(client, scrubbedContent(card), anchors, null);
        await client.query(
          "UPDATE caphub_v2.entities SET embedding = (SELECT embedding FROM caphub_v2.capabilities WHERE id = $2) WHERE id = $1",
          [entityId, card.id]
        );
      }
      await linkCapabilityToEntity(client, card.id, entityId);
      if (card.capture_id) {
        await recordVerification(client, { memberId: OWNER_MEMBER_ID, entityId, captureId: card.capture_id });
      }
      await client.query("COMMIT");
      failures?.delete(card.id);
      linked += 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (failures) {
        const count = (failures.get(card.id)?.failures ?? 0) + 1;
        failures.set(card.id, { failures: count, retryAt: now() + linkBackoffMs(count) });
      }
      log?.({ linkOwner: "failed", capability: card.id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      client.release();
    }
  }
  return linked;
}

/**
 * Card prompts first, then entity prompts the card lacks (by text); capped at MAX_PROMPTS.
 * Stored prompts are `{ text }` objects (owner path) or plain strings (pilot path): either is read,
 * `{ text }` objects are written, keeping any other fields on the kept object.
 */
function mergePrompts(cardPrompts: unknown, entityPrompts: unknown): unknown {
  if (!Array.isArray(cardPrompts) && !Array.isArray(entityPrompts)) return cardPrompts;
  const normalize = (v: unknown): Array<{ text: string } & Record<string, unknown>> => {
    if (!Array.isArray(v)) return [];
    const out: Array<{ text: string } & Record<string, unknown>> = [];
    for (const x of v) {
      if (typeof x === "string") out.push({ text: x });
      else if (x && typeof x === "object" && typeof (x as { text?: unknown }).text === "string") out.push(x as { text: string });
    }
    return out;
  };
  const seen = new Set<string>();
  const merged: Array<{ text: string } & Record<string, unknown>> = [];
  for (const p of [...normalize(cardPrompts), ...normalize(entityPrompts)]) {
    if (seen.has(p.text)) continue;
    seen.add(p.text);
    merged.push(p);
  }
  return merged.slice(0, MAX_PROMPTS);
}

/**
 * Rewrites the entity's shared fields (scrubbed) and embedding from `cardId`, but only when that
 * card is the entity's newest live `verdict = 'keep'` owner card. Returns whether it wrote.
 */
export async function syncEntityFromOwnerCard(
  db: Pick<Pool, "query">, entityId: string, cardId: string
): Promise<boolean> {
  const { rows } = await db.query<CardRow>(
    `SELECT ${CARD_COLUMNS}, updated_at, ''::text AS embedding_text
       FROM caphub_v2.capabilities
      WHERE entity_id = $1 AND deleted_at IS NULL AND verdict = 'keep'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [entityId]
  );
  const newest = rows[0];
  if (!newest || newest.id !== cardId) return false;
  const { rows: entityRows } = await db.query<{ prompts: unknown }>(
    "SELECT prompts FROM caphub_v2.entities WHERE id = $1", [entityId]
  );
  const c = scrubbedContent(newest);
  const publicCard = scrubbedPublicCard(newest);
  await db.query(
    `UPDATE caphub_v2.entities
        SET title = $2, type = $3, summary = $4, summary_points = $5::jsonb, playbook = $6::jsonb,
            prompts = $7::jsonb, source_url = $8,
            source_facts = CASE WHEN facts_refreshed_at IS NOT NULL AND facts_refreshed_at > $12::timestamptz
                                THEN source_facts ELSE $9::jsonb END,
            embedding = (SELECT embedding FROM caphub_v2.capabilities WHERE id = $10),
            card = CASE WHEN $11::jsonb IS NULL THEN card ELSE jsonb_set(card, '{public_card}', $11::jsonb) END,
            updated_at = now()
      WHERE id = $1`,
    [
      entityId, c.title, c.type, c.summary,
      JSON.stringify(c.summaryPoints ?? null), JSON.stringify(c.playbook ?? null), JSON.stringify(mergePrompts(c.prompts, entityRows[0]?.prompts) ?? null),
      c.sourceUrl, JSON.stringify(c.sourceFacts ?? null), cardId,
      publicCard === null ? null : JSON.stringify(publicCard),
      newest.updated_at
    ]
  );
  return true;
}

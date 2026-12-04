import type { Pool } from "pg";
import { OWNER_MEMBER_ID } from "../members/members";
import { anchorsFromFacts } from "./anchors";
import { createEntity, linkCapabilityToEntity } from "./entities";
import { matchAnchors, matchVector, recordVerification, scrubOwnerRefs } from "./match";

export type LinkOwnerDb = Pick<Pool, "connect" | "query">;

type CardRow = {
  id: string; title: string; type: string; summary: string | null; summary_points: unknown; playbook: unknown;
  prompts: unknown; source_url: string | null; source_facts: { repo_url?: string | null; homepage?: string | null } | null;
  capture_id: string | null; embedding_text: string;
};

const CARD_COLUMNS = `id, title, type, summary, summary_points, playbook, prompts, source_url, source_facts, capture_id`;

/** Applies `scrubOwnerRefs` to every string inside a JSON-like value, including nested ones. */
export function scrubDeep<T>(value: T): T {
  if (typeof value === "string") return scrubOwnerRefs(value) as T;
  if (Array.isArray(value)) return value.map((v) => scrubDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrubDeep(v)])) as T;
  }
  return value;
}

const scrubbedContent = (c: CardRow) => ({
  title: scrubOwnerRefs(c.title),
  type: c.type,
  summary: c.summary === null ? null : scrubOwnerRefs(c.summary),
  summaryPoints: scrubDeep(c.summary_points),
  playbook: scrubDeep(c.playbook),
  prompts: scrubDeep(c.prompts),
  sourceUrl: c.source_url,
  sourceFacts: scrubDeep(c.source_facts)
});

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
  db: LinkOwnerDb, opts: { docThreshold: number; limit: number }, log?: (o: Record<string, unknown>) => void
): Promise<number> {
  const { rows } = await db.query<CardRow>(
    `SELECT ${CARD_COLUMNS}, embedding::text AS embedding_text
       FROM caphub_v2.capabilities
      WHERE entity_id IS NULL AND embedding IS NOT NULL AND deleted_at IS NULL
      ORDER BY created_at, id
      LIMIT $1`,
    [opts.limit]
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
        for (const anchor of anchors) {
          await client.query(
            "INSERT INTO caphub_v2.entity_anchors (anchor, entity_id) VALUES ($1, $2) ON CONFLICT (anchor) DO NOTHING",
            [anchor, entityId]
          );
        }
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
      linked += 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      log?.({ linkOwner: "failed", capability: card.id, error: error instanceof Error ? error.message : String(error) });
    } finally {
      client.release();
    }
  }
  return linked;
}

/**
 * Rewrites the entity's shared fields (scrubbed) and embedding from `cardId`, but only when that
 * card is the entity's newest live `verdict = 'keep'` owner card. Returns whether it wrote.
 */
export async function syncEntityFromOwnerCard(
  db: Pick<Pool, "query">, entityId: string, cardId: string
): Promise<boolean> {
  const { rows } = await db.query<CardRow>(
    `SELECT ${CARD_COLUMNS}, ''::text AS embedding_text
       FROM caphub_v2.capabilities
      WHERE entity_id = $1 AND deleted_at IS NULL AND verdict = 'keep'
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [entityId]
  );
  const newest = rows[0];
  if (!newest || newest.id !== cardId) return false;
  const c = scrubbedContent(newest);
  await db.query(
    `UPDATE caphub_v2.entities
        SET title = $2, type = $3, summary = $4, summary_points = $5::jsonb, playbook = $6::jsonb,
            prompts = $7::jsonb, source_url = $8, source_facts = $9::jsonb,
            embedding = (SELECT embedding FROM caphub_v2.capabilities WHERE id = $10), updated_at = now()
      WHERE id = $1`,
    [
      entityId, c.title, c.type, c.summary,
      JSON.stringify(c.summaryPoints ?? null), JSON.stringify(c.playbook ?? null), JSON.stringify(c.prompts ?? null),
      c.sourceUrl, JSON.stringify(c.sourceFacts ?? null), cardId
    ]
  );
  return true;
}

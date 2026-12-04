import type { Pool } from "pg";
import { OWNER_MEMBER_ID } from "../members/members";
import { parseStoredPublicCard } from "../analysis/card";
import { anchorsFromFacts } from "./anchors";
import { attachAnchors, createEntity, linkCapabilityToEntity } from "./entities";
import { matchAnchors, matchVector, recordVerification, scrubDeep, scrubOwnerRefs } from "./match";

export type LinkOwnerDb = Pick<Pool, "connect" | "query">;

type CardRow = {
  id: string; title: string; type: string; summary: string | null; summary_points: unknown; playbook: unknown;
  prompts: unknown; source_url: string | null; source_facts: { repo_url?: string | null; homepage?: string | null } | null;
  capture_id: string | null; public_card: unknown; embedding_text: string;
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
  const publicCard = scrubbedPublicCard(newest);
  await db.query(
    `UPDATE caphub_v2.entities
        SET title = $2, type = $3, summary = $4, summary_points = $5::jsonb, playbook = $6::jsonb,
            prompts = $7::jsonb, source_url = $8, source_facts = $9::jsonb,
            embedding = (SELECT embedding FROM caphub_v2.capabilities WHERE id = $10),
            card = CASE WHEN $11::jsonb IS NULL THEN card ELSE jsonb_set(card, '{public_card}', $11::jsonb) END,
            updated_at = now()
      WHERE id = $1`,
    [
      entityId, c.title, c.type, c.summary,
      JSON.stringify(c.summaryPoints ?? null), JSON.stringify(c.playbook ?? null), JSON.stringify(c.prompts ?? null),
      c.sourceUrl, JSON.stringify(c.sourceFacts ?? null), cardId,
      publicCard === null ? null : JSON.stringify(publicCard)
    ]
  );
  return true;
}

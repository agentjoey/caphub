import type { Pool } from "pg";
import { embeddingText, toVectorLiteral } from "../analysis/embedding";
import { linkOwnerCards, syncEntityFromOwnerCard, type LinkFailureMap } from "../entities/link-owner";
import { runErrorCode } from "./tick";

const BATCH_SIZE = 20;

export interface EmbedCall {
  embed(texts: string[], kind: "document" | "query", signal?: AbortSignal): Promise<number[][]>;
}

export interface EmbedTickDeps {
  pool: Pool;
  embed: EmbedCall;
  /** Card-to-card similarity threshold for attaching owner cards to entities; omitted = skip linking. */
  docThreshold?: number;
  /** Process-lifetime backoff record for owner cards whose linking keeps failing. */
  linkFailures?: LinkFailureMap;
  log?: (o: Record<string, unknown>) => void;
}

interface Candidate {
  id: string;
  entity_id: string | null;
  title: string;
  summary: string;
  summary_points: Array<{ label: string; text: string }>;
  tags: string[];
  updated_at: Date;
  label_zh: string[];
  label_en: string[];
}

/**
 * Picks up to `BATCH_SIZE` capabilities never embedded, or embedded before their last edit
 * (`embedding IS NULL OR embedded_at < updated_at`), embeds them in one batch call, and writes
 * the result back guarded by the `updated_at` read here (via `date_trunc('milliseconds', …)`,
 * matching the pattern in `lib/library/actions.ts`, since node-postgres reads timestamptz back
 * at millisecond precision) — a concurrent edit between the read and the write leaves the row
 * stale again for the next tick, rather than overwriting a newer edit's embedding. `updated_at`
 * itself is never touched.
 */
export async function runEmbedTick(deps: EmbedTickDeps, signal: AbortSignal): Promise<"idle" | "embedded" | "error"> {
  const { rows } = await deps.pool.query<Candidate>(
    `SELECT c.id, c.entity_id, c.title, c.summary, c.summary_points, c.tags, c.updated_at,
       COALESCE(array_agg(s.label_zh) FILTER (WHERE s.slug IS NOT NULL), '{}') AS label_zh,
       COALESCE(array_agg(s.label_en) FILTER (WHERE s.slug IS NOT NULL), '{}') AS label_en
     FROM caphub_v2.capabilities c
     LEFT JOIN caphub_v2.scenarios s ON s.slug = ANY(c.scenarios)
     WHERE c.deleted_at IS NULL AND (c.embedding IS NULL OR c.embedded_at < c.updated_at)
     GROUP BY c.id
     ORDER BY c.updated_at
     LIMIT ${BATCH_SIZE}`
  );
  if (rows.length === 0) {
    await runEntityLinkTick(deps);
    return "idle";
  }

  const texts = rows.map((r) => embeddingText({ title: r.title, summary: r.summary, summaryPoints: r.summary_points, tags: r.tags, scenarioLabels: [...r.label_zh, ...r.label_en] }));
  let vectors: Array<number[] | undefined>;
  try {
    vectors = await deps.embed.embed(texts, "document", signal);
  } catch (error) {
    const code = runErrorCode(error);
    // A non-transient error (a bad request the provider will never accept as a batch — a
    // malformed/oversized text, or some other 4xx that isn't rate-limiting) means the batch
    // itself, not the provider, is at fault: one bad row would otherwise block the whole queue
    // forever, since the same batch keeps getting re-selected. Retry the batch one row at a
    // time instead so a single bad text can't wedge every other row behind it; a row that still
    // fails alone is skipped for this tick (it stays a candidate for the next one).
    if (code !== "INVALID_OUTPUT") {
      deps.log?.({ embed: "failed", code });
      // Linking needs no provider: cards embedded earlier still get attached.
      await runEntityLinkTick(deps);
      return "error";
    }
    deps.log?.({ embed: "batch-failed", code, fallback: "per-row" });
    vectors = await Promise.all(texts.map(async (text, i) => {
      try {
        const [vector] = await deps.embed.embed([text], "document", signal);
        return vector;
      } catch (rowError) {
        deps.log?.({ embed: "row-embed-failed", capability: rows[i].id, code: runErrorCode(rowError) });
        return undefined;
      }
    }));
  }

  let written = 0;
  let skipped = 0;
  let embedFailed = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const vector = vectors[i];
    if (!vector) { skipped += 1; embedFailed = true; continue; }
    try {
      // node-postgres reads timestamptz back as a millisecond-precision JS Date, so comparing
      // it straight against the µs-precision column read here would almost never match and the
      // write would silently no-op forever. date_trunc to milliseconds on both sides instead.
      // embedded_at is set to the row's own (untruncated) updated_at, not the ms-truncated
      // parameter, so embedded_at < updated_at reads false immediately after a successful write.
      const result = await deps.pool.query(
        `UPDATE caphub_v2.capabilities SET embedding = $2::vector, embedded_at = updated_at
         WHERE id = $1 AND date_trunc('milliseconds', updated_at) = $3::timestamptz`,
        [row.id, toVectorLiteral(vector), row.updated_at]
      );
      if (result.rowCount) {
        written += 1;
        if (row.entity_id) {
          try {
            await syncEntityFromOwnerCard(deps.pool, row.entity_id, row.id);
          } catch (syncError) {
            deps.log?.({ embed: "entity-sync-failed", capability: row.id, code: runErrorCode(syncError) });
          }
        }
      } else skipped += 1;
    } catch (error) {
      deps.log?.({ embed: "row-failed", capability: row.id, code: runErrorCode(error) });
      skipped += 1;
    }
  }
  deps.log?.({ embed: "done", written, skipped });
  await runEntityLinkTick(deps);
  if (written > 0) return "embedded";
  if (embedFailed) return "error";
  return "idle";
}

/**
 * Attaches already-embedded owner cards to entities (`linkOwnerCards`). Needs no embed provider,
 * so the worker also calls it while the embed tick is backed off. Failures are only logged.
 */
export async function runEntityLinkTick(deps: Pick<EmbedTickDeps, "pool" | "docThreshold" | "linkFailures" | "log">): Promise<void> {
  if (deps.docThreshold === undefined) return;
  try {
    const linked = await linkOwnerCards(deps.pool, { docThreshold: deps.docThreshold, limit: BATCH_SIZE, failures: deps.linkFailures }, deps.log);
    if (linked > 0) deps.log?.({ entityLink: "done", linked });
  } catch (error) {
    deps.log?.({ entityLink: "failed", error: error instanceof Error ? error.message : String(error) });
  }
}

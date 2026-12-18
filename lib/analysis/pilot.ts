import type { PoolClient } from "pg";
import { anchorsFromFacts } from "../entities/anchors";
import { attachAnchors, createEntity, type EntityContent } from "../entities/entities";
import { anchorsFromText, matchAnchors, matchExact, matchVector, recordVerification, scrubDeep, scrubOwnerRefs } from "../entities/match";
import { saveMemberItem, type MatchMethod, type MemberItem } from "../members/items";
import { withLeaseTransaction, type Lease } from "../queue/runs";
import { jsonStringifyStripNul } from "../text/sanitize";
import type { RunBudget } from "./budget";
import { fetchCanonical, type CanonicalResult } from "./canonical";
import { candidateSchema, finalizeSourceFacts, normalizeCandidates, pilotExtractionSchema, type Candidate, type Extraction, type PilotExtraction, type SourceFacts } from "./card";
import { embeddingText } from "./embedding";
import { mergeSourceFacts } from "./enrich";
import type { Material } from "./material";
import { budgetFor, extractMaterial, loadCapture, loadMaterial, runSearch, TIMEOUTS, type CaptureRow, type PipelineDeps } from "./pipeline";
import { collectPrompts } from "./prompt-locate";
import { pilotReasonPrompt, pilotVisionPrompt, searchQuery } from "./prompts";
import { loadScenarios, pilotCardSchemaFor } from "./scenarios";
import { runStructured, withTimeout } from "./structured";

/** R5: a hit entity's source facts are refreshed when older than this. */
export const FACTS_REFRESH_AFTER_DAYS = 30;
/** R5: the refresh fetch is cut off after this long; it never fails the run. */
export const FACTS_REFRESH_TIMEOUT_MS = 10_000;

export interface PilotDeps extends PipelineDeps {
  /** Query-vs-entity cosine threshold; null disables vector matching (R3). */
  queryThreshold: number | null;
  /** Card-to-card cosine threshold for the post-analysis dedupe (owner path's entityMatchDocThreshold). */
  docThreshold: number;
  /** R5 refresh fetch; defaults to canonical.ts's fetchCanonical. Injected for tests. */
  fetchCanonical?: (url: string, signal: AbortSignal) => Promise<CanonicalResult>;
  /**
   * AJ-1850: told what a first-time analysis identified, before the web search. Best effort: it
   * must not throw (a throw is caught and logged) and should bound its own time.
   */
  onIdentified?: (event: { captureId: string; runId: string; label: string }) => Promise<void>;
}

/** Longest label passed to {@link PilotDeps.onIdentified}. */
const IDENTIFIED_LABEL_MAX = 80;

export interface PilotResult { entityId: string; itemId: string; method: MatchMethod }

interface Hit { entityId: string; method: MatchMethod; score: number | null }

const anchorsOf = (texts: Array<string | null | undefined>) => texts.flatMap((t) => (t ? anchorsFromText(t) : []));

/**
 * Matching anchors: capture url and text, then the extraction's source hints. Anchors in the
 * screenshot's visible text count only when it holds exactly one (a list of links, e.g. an
 * awesome-list or a thread, says nothing about which one the capture is about). With a focus
 * (one of several subjects, AJ-1849) only its own hint counts: the source hints and visible
 * text also name the other subjects.
 */
function identifyAnchors(capture: CaptureRow, extraction: Extraction | null, focus: Candidate | null): string[] {
  if (focus) return [...new Set(anchorsOf([capture.url, capture.text, focus.hint]))];
  const visible = anchorsOf([extraction?.visible_text]);
  return [...new Set([
    ...anchorsOf([capture.url, capture.text, ...(extraction?.source_hints ?? [])]),
    ...(visible.length === 1 ? visible : [])
  ])];
}

/**
 * Anchors a new entity registers: the capture url, the extraction's source hints (the focus's
 * own hint instead, when there is one) and the card's own source facts. Never free text or
 * visible text, which can name many unrelated things.
 */
function newEntityAnchors(
  capture: CaptureRow, extraction: Extraction | null, focus: Candidate | null, card: { source_facts: SourceFacts; source_url: string | null }
): string[] {
  const hints = focus ? [focus.hint] : (extraction?.source_hints ?? []);
  return [...new Set([
    ...anchorsOf([capture.url, ...hints]),
    ...anchorsFromFacts({ sourceFacts: card.source_facts, sourceUrl: card.source_url })
  ])];
}

function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * AJ-1850: ends the run with CANCELLED when the member pressed 不是这个 on the "identified" message.
 * Also checked inside the final write transaction (after the lease lock on the run row), so a stop
 * accepted while the reason step ran still keeps the card out of the member's collection.
 */
async function assertNotCancelled(db: Pick<PoolClient, "query">, runId: string): Promise<void> {
  const { rows } = await db.query<{ cancel_requested: boolean }>(
    "SELECT cancel_requested FROM caphub_v2.analysis_runs WHERE id = $1", [runId]);
  if (rows[0]?.cancel_requested === true) throw coded("CANCELLED");
}

/**
 * A choice run (AJ-1849) reuses the capture's latest successful identification instead of
 * paying for another vision call; null when there is none or it no longer parses.
 */
async function loadLatestIdentification(deps: PilotDeps, captureId: string): Promise<PilotExtraction | null> {
  const { rows } = await deps.pool.query<{ output: unknown }>(
    `SELECT s.output FROM caphub_v2.analysis_steps s
       JOIN caphub_v2.analysis_runs r ON r.id = s.run_id
      WHERE r.capture_id = $1 AND s.step = 'vision' AND s.ok
      ORDER BY s.id DESC LIMIT 1`,
    [captureId]
  );
  const parsed = pilotExtractionSchema.safeParse(rows[0]?.output);
  return parsed.success ? parsed.data : null;
}

/** The focus an identification implies: the noted candidate among several, else none. */
function focusOf(extraction: PilotExtraction): { candidates: Candidate[]; focus: Candidate | null; needsChoice: boolean } {
  const candidates = normalizeCandidates(extraction.candidates);
  const { focus } = extraction;
  if (candidates.length < 2) return { candidates, focus: null, needsChoice: false };
  if (focus !== null && focus >= 0 && focus < candidates.length) return { candidates, focus: candidates[focus], needsChoice: false };
  return { candidates, focus: null, needsChoice: true };
}

function labelOf(focus: Candidate | null, extraction: Extraction | null): string {
  const pilot = extraction as Partial<PilotExtraction> | null;
  const label = (focus?.name ?? (pilot?.subject?.trim() || extraction?.what || "")).trim();
  const chars = Array.from(label);
  return chars.length > IDENTIFIED_LABEL_MAX ? `${chars.slice(0, IDENTIFIED_LABEL_MAX).join("")}…` : label;
}

/**
 * Analysis for a pilot member's capture (A1-2, spec section 2): exact match → identification →
 * anchor match → optional vector match → reuse the hit entity; on a miss, search + reason with
 * no owner-library context and create a new shared entity. Never reads the owner's capabilities
 * (beyond match.ts's entity-liveness check) or other members' items, and never sends owner
 * library content to a model.
 */
export async function runPilotPipeline(deps: PilotDeps, lease: Lease, signal: AbortSignal): Promise<PilotResult> {
  const capture = await loadCapture(deps.pool, lease.captureId);
  const run = (await deps.pool.query<{ force_new: boolean; reject_entity_id: string | null; choice: unknown }>(
    "SELECT force_new, reject_entity_id, choice FROM caphub_v2.analysis_runs WHERE id = $1", [lease.runId])).rows[0];
  const forceNew = run?.force_new === true;
  // AJ-1849: the member picked one subject of a multi-subject image.
  const pickedChoice = run?.choice != null ? candidateSchema.safeParse(run.choice) : null;
  const choice: Candidate | null = pickedChoice?.success ? pickedChoice.data : null;
  // A forced re-run skips every entity this member has rejected for this capture, not just the last.
  let excludeEntityIds: string[] = [];
  if (forceNew) {
    const { rows } = await deps.pool.query<{ rejected_entity_id: string }>(
      "SELECT rejected_entity_id FROM caphub_v2.entity_mismatches WHERE capture_id = $1 AND member_id = $2",
      [lease.captureId, capture.member_id]
    );
    excludeEntityIds = [...new Set([
      ...rows.map((r) => r.rejected_entity_id), ...(run?.reject_entity_id ? [run.reject_entity_id] : [])
    ])];
  }

  let hit: Hit | null = null;
  if (!forceNew && !choice) {
    const entityId = await matchExact(deps.pool, { dedupeKey: capture.dedupe_key, captureId: lease.captureId, singleSubjectOnly: true });
    if (entityId) hit = { entityId, method: "exact", score: null };
  }

  // Identification. Only an image gets a model call here (vision); a video is identified by its
  // URL alone, and its Gemini extraction runs only on a miss.
  let material: Material | null = null;
  let budget: RunBudget | null = null;
  let extraction: Extraction | null = null;
  let extracted = false;
  let focus: Candidate | null = choice;
  if (!hit) {
    if (capture.kind === "image") {
      material = await loadMaterial(deps, capture, signal);
      budget = budgetFor(material);
      const reused = choice ? await loadLatestIdentification(deps, lease.captureId) : null;
      if (reused) {
        extraction = reused;
      } else {
        const note = capture.note ?? null;
        ({ material, extraction } = await extractMaterial(deps, lease.runId, material, budget, signal, {
          prompt: (ocrText) => pilotVisionPrompt(ocrText, note), schemaName: "pilot_extraction", schema: pilotExtractionSchema
        }));
      }
      extracted = true;
      if (!choice && extraction) {
        const picked = focusOf(extraction as PilotExtraction);
        if (picked.needsChoice) {
          // AJ-1849: several subjects side by side and no note pointing at one: ask the member
          // before any matching or analysis. The candidates go with the run for the choice buttons.
          await withLeaseTransaction(deps.pool, lease, signal, async (db) => {
            await db.query("UPDATE caphub_v2.analysis_runs SET candidates = $2::jsonb WHERE id = $1",
              [lease.runId, jsonStringifyStripNul(picked.candidates)]);
            await db.query("UPDATE caphub_v2.captures SET subject_count = $2 WHERE id = $1", [lease.captureId, picked.candidates.length]);
          });
          throw coded("NEEDS_CHOICE");
        }
        if (picked.candidates.length >= 2) {
          // A note picked one of several: the image still stays out of other members' exact matches.
          await deps.pool.query("UPDATE caphub_v2.captures SET subject_count = $2 WHERE id = $1", [lease.captureId, picked.candidates.length]);
        }
        focus = picked.focus;
      }
    }
    const entityId = await matchAnchors(deps.pool, identifyAnchors(capture, extraction, focus), { excludeEntityIds });
    if (entityId) hit = { entityId, method: "anchor", score: null };
  }

  if (!hit && !forceNew && deps.queryThreshold !== null) {
    const seed = (focus ? `${focus.name} ${focus.hint}` : (extraction?.what ?? capture.text ?? capture.url ?? "")).trim();
    if (seed) {
      let embedding: number[] | null = null;
      try {
        embedding = await deps.embedQuery(seed, signal);
      } catch (error) {
        console.warn(`pilot: query embedding threw, skipping vector match (${error instanceof Error ? error.message : String(error)})`);
      }
      if (embedding) {
        // A failed lookup is treated as no hit, like the post-analysis check below: the run goes
        // on to the full analysis rather than failing after spending quota.
        let v: { entityId: string; score: number } | null = null;
        try {
          v = await matchVector(deps.pool, embedding, deps.queryThreshold, { excludeEntityIds });
        } catch (error) {
          console.warn(`pilot: pre-analysis vector match failed, treating as no hit (${error instanceof Error ? error.message : String(error)})`);
        }
        if (v) hit = { entityId: v.entityId, method: "vector", score: v.score };
      }
    }
  }

  const attach = async (db: PoolClient, entityId: string, method: MatchMethod, score: number | null): Promise<MemberItem> => {
    const item = await saveMemberItem(db, capture.member_id, { entityId, captureId: lease.captureId, method, score }, { reviveDeleted: !forceNew });
    if (!item) throw Object.assign(new Error("CAPTURE_NOT_FOUND"), { code: "CAPTURE_NOT_FOUND" });
    if (item.captureId !== lease.captureId) {
      // The member already collects this entity through another capture: this capture's own
      // item (if any, e.g. still pointing at a rejected entity) must not linger.
      await db.query(
        "UPDATE caphub_v2.member_items SET deleted_at = now() WHERE capture_id = $1 AND member_id = $2 AND deleted_at IS NULL",
        [lease.captureId, capture.member_id]
      );
    }
    await recordVerification(db, { memberId: capture.member_id, entityId, captureId: lease.captureId });
    if (forceNew) {
      await db.query(
        "UPDATE caphub_v2.entity_mismatches SET resolved_entity_id = $1 WHERE capture_id = $2 AND member_id = $3 AND resolved_entity_id IS NULL",
        [entityId, lease.captureId, capture.member_id]
      );
    }
    return item;
  };

  const attachHit = async (
    found: Hit, adopt?: { publicCard: Record<string, unknown>; anchors: string[] }
  ): Promise<PilotResult> => {
    const item = await withLeaseTransaction(deps.pool, lease, signal, async (db) => {
      // A post-analysis hit already paid for a public card; an older entity without one adopts it.
      // Never overwrites an existing public_card.
      if (adopt) {
        await assertNotCancelled(db, lease.runId);
        await db.query(
          "UPDATE caphub_v2.entities SET card = jsonb_set(card, '{public_card}', $2::jsonb), updated_at = now() WHERE id = $1 AND NOT (card ? 'public_card')",
          [found.entityId, jsonStringifyStripNul(adopt.publicCard)]
        );
        // R9: this capture's anchors join the hit entity (an anchor a live entity holds stays put).
        await attachAnchors(db, found.entityId, adopt.anchors);
      }
      return attach(db, found.entityId, found.method, found.score);
    });
    console.log(JSON.stringify({ runId: lease.runId, step: "match", method: found.method, entityId: found.entityId }));
    // R5, fire-and-forget: the reply never waits for the refresh (it has its own timeout and
    // writes through the pool, not the lease).
    void refreshSourceFacts(deps, lease.runId, found.entityId, signal).catch((error: unknown) => {
      console.warn(JSON.stringify({ runId: lease.runId, entityId: found.entityId, factsRefreshFailed: error instanceof Error ? error.message : String(error) }));
    });
    return { entityId: found.entityId, itemId: item.id, method: found.method };
  };

  if (hit) return attachHit(hit);

  // Miss: full analysis without any owner-library context (R4).
  material ??= await loadMaterial(deps, capture, signal);
  budget ??= budgetFor(material);
  if (!extracted) ({ material, extraction } = await extractMaterial(deps, lease.runId, material, budget, signal));

  // AJ-1850: say what was identified before the slow part, and honour a stop pressed on it.
  const label = labelOf(focus, extraction);
  if (label && deps.onIdentified) {
    try {
      await deps.onIdentified({ captureId: lease.captureId, runId: lease.runId, label });
    } catch (error) {
      console.warn(JSON.stringify({ runId: lease.runId, onIdentifiedFailed: error instanceof Error ? error.message : String(error) }));
    }
  }
  await assertNotCancelled(deps.pool, lease.runId);
  const query = focus ? `${focus.name} ${focus.hint}`.trim().slice(0, 400) : searchQuery(extraction, material);
  const search = await runSearch(deps, lease.runId, query, budget, signal);
  await assertNotCancelled(deps.pool, lease.runId);
  const scenarios = await loadScenarios(deps.pool);
  if (!scenarios.length) throw new Error("no scenarios configured in caphub_v2.scenarios; cannot run reason step");
  const card = await runStructured({
    pool: deps.pool, runId: lease.runId, step: "reason", call: deps.reason,
    prompt: pilotReasonPrompt({ material, extraction, sources: search.sources, scenarios, focus }),
    schemaName: "pilot_card", schema: pilotCardSchemaFor(scenarios.map((s) => s.slug)),
    budget, timeoutMs: TIMEOUTS.reason, signal
  });
  // R5: a capture that has nothing to do with AI is dropped before any embedding or write, so
  // it leaves no entity, item or verification event. The run itself still counts toward the quota.
  if (!card.ai_related) {
    // A forced re-run is the member rejecting an entity: the reply says nothing is saved, so the
    // item that still points at the rejected entity goes too. A plain non-AI run writes nothing.
    if (forceNew) {
      await withLeaseTransaction(deps.pool, lease, signal, async (db) => {
        await db.query(
          "UPDATE caphub_v2.member_items SET deleted_at = now() WHERE capture_id = $1 AND member_id = $2 AND deleted_at IS NULL",
          [lease.captureId, capture.member_id]
        );
      });
    }
    throw Object.assign(new Error("NOT_AI_RELATED"), { code: "NOT_AI_RELATED" });
  }
  const found = collectPrompts({ material, extraction, locators: card.prompt_locators });

  // R6: the public card is stored scrubbed, with ai_related beside its fields.
  const publicCard = { ...scrubDeep(card.public_card), ai_related: true };
  const content: EntityContent = {
    title: scrubOwnerRefs(card.title), type: card.type, summary: scrubOwnerRefs(card.summary),
    summaryPoints: scrubDeep(card.summary_points), playbook: scrubDeep(card.playbook),
    // Verbatim prompts come from the submission itself, never from the model.
    prompts: found.prompts,
    sourceUrl: card.source_url, sourceFacts: scrubDeep(card.source_facts),
    card: { public_card: publicCard, prompt_unresolved: found.unresolved }
  };
  const entityAnchors = newEntityAnchors(capture, extraction, focus, card);
  const chosen = scenarios.filter((s) => card.scenarios.includes(s.slug));
  const text = embeddingText({
    title: content.title, summary: content.summary ?? "", summaryPoints: scrubDeep(card.summary_points), tags: card.tags,
    scenarioLabels: [...chosen.map((s) => s.labelZh), ...chosen.map((s) => s.labelEn)]
  });
  let embedding: number[] | null = null;
  if (deps.embedDocument) {
    try {
      embedding = await deps.embedDocument(text, signal);
    } catch (error) {
      console.warn(`pilot: entity embedding threw, storing the entity without one (${error instanceof Error ? error.message : String(error)})`);
    }
  }

  // The pre-analysis query match rarely catches duplicates, so compare the finished card with
  // live entities before creating one. A miss or an error falls through to creation.
  if (embedding) {
    let v: { entityId: string; score: number } | null = null;
    try {
      v = await matchVector(deps.pool, embedding, deps.docThreshold, { excludeEntityIds });
    } catch (error) {
      console.warn(`pilot: post-analysis match failed, creating a new entity (${error instanceof Error ? error.message : String(error)})`);
    }
    if (v) return attachHit({ entityId: v.entityId, method: "vector", score: v.score }, { publicCard, anchors: entityAnchors });
  }

  // Entity creation and its first reference commit together: the orphan-entity purge would
  // otherwise be free to delete an entity left unreferenced between two transactions.
  const created = await withLeaseTransaction(deps.pool, lease, signal, async (db) => {
    await assertNotCancelled(db, lease.runId);
    const entityId = await createEntity(db, content, entityAnchors, embedding);
    const item = await attach(db, entityId, "new", null);
    return { entityId, item };
  });
  console.log(JSON.stringify({ runId: lease.runId, step: "match", method: "new", entityId: created.entityId }));
  return { entityId: created.entityId, itemId: created.item.id, method: "new" };
}

/**
 * R5: refreshes a hit entity's source facts from its canonical source when they are missing or
 * older than FACTS_REFRESH_AFTER_DAYS. No model call; started after the match has committed and
 * not awaited by the run, cut off after FACTS_REFRESH_TIMEOUT_MS, and any failure is only logged.
 */
async function refreshSourceFacts(deps: PilotDeps, runId: string, entityId: string, signal: AbortSignal): Promise<void> {
  const t = withTimeout(signal, FACTS_REFRESH_TIMEOUT_MS);
  try {
    const row = (await deps.pool.query<{ source_url: string; source_facts: SourceFacts | null }>(
      `SELECT source_url, source_facts FROM caphub_v2.entities
        WHERE id = $1 AND source_url IS NOT NULL
          AND (facts_refreshed_at IS NULL OR facts_refreshed_at < now() - make_interval(days => $2))`,
      [entityId, FACTS_REFRESH_AFTER_DAYS]
    )).rows[0];
    if (!row) return;
    const fetchFn = deps.fetchCanonical ?? ((url: string, s: AbortSignal) => fetchCanonical(url, { fetch, signal: s }));
    // Raced against the timer as well, so a fetch that ignores its signal cannot hold the run.
    const timedOut = new Promise<"timeout">((resolve) => {
      if (t.signal.aborted) resolve("timeout");
      else t.signal.addEventListener("abort", () => resolve("timeout"), { once: true });
    });
    const canonical = await Promise.race([fetchFn(row.source_url, t.signal), timedOut]);
    if (canonical === "timeout" || t.timedOut()) throw new Error("timed out");
    if (!canonical) throw new Error("canonical fetch returned nothing");
    // Only a repo fetch carries facts; a page fetch just marks the facts as checked.
    if (canonical.kind === "repo") {
      const facts = finalizeSourceFacts(mergeSourceFacts(row.source_facts ?? {}, canonical));
      await deps.pool.query(
        "UPDATE caphub_v2.entities SET source_facts = $2::jsonb, facts_refreshed_at = now(), updated_at = now() WHERE id = $1",
        [entityId, jsonStringifyStripNul(facts)]
      );
    } else {
      await deps.pool.query("UPDATE caphub_v2.entities SET facts_refreshed_at = now() WHERE id = $1", [entityId]);
    }
  } catch (error) {
    console.warn(JSON.stringify({ runId, entityId, factsRefreshFailed: error instanceof Error ? error.message : String(error) }));
  } finally {
    t.clear();
  }
}

import type { Pool } from "pg";
import type { z } from "zod";
import type { Config, Pipeline } from "../config";
import { createDeepSeekCall } from "../providers/deepseek";
import { ProviderError } from "../providers/errors";
import { createMiniMaxCall } from "../providers/minimax";
import { createMiniMaxSearch, type SearchCall } from "../providers/minimax-search";
import { createTavilySearch } from "../providers/tavily";
import { assertRunNotAborted, enqueueEnrichRun, withLeaseTransaction, type Lease } from "../queue/runs";
import type { ObjectStore } from "../storage/s3";
import { createGeminiVideoCall } from "../providers/gemini-video";
import { RunBudget } from "./budget";
import { upsertCapability } from "./capabilities";
import { extractionSchema, videoExtractionSchema, VIDEO_CLIP_SEC, type Candidate, type CapabilityType, type Extraction, type PilotExtraction } from "./card";
import {
  assertNotCancelled, coded, focusOf, identificationStep, labelOf, loadOwnerCardChoice, loadRunChoice, recordCandidates, recordIdentified,
  recordSubjectCount, reuseIdentification
} from "./identify";
import { embedMaterialDocument, embedMaterialQuery } from "./material-embedding";
import { fetchYouTubeMeta } from "./material/youtube";
import { prepareMaterial, type Material, type MaterialDeps } from "./material";
import { collectPrompts } from "./prompt-locate";
import { reasonPrompt, searchQuery, videoPrompt, visionPrompt } from "./prompts";
import { cardSchemaFor, loadScenarios } from "./scenarios";
import { findSimilar, similarByEmbedding, type SimilarCandidate } from "./similar";
import { recordStep } from "./steps";
import { runStructured, withTimeout, type StructuredCall } from "./structured";
import { bumpTags, topTags } from "./tags";
import { decideVerdict } from "./verdict";

export const TIMEOUTS = { vision: 60_000, search: 60_000, reason: 120_000, review: 120_000, video: 300_000 } as const;

/**
 * Budget for a video analysis run: the video call itself is far larger than an image/text one,
 * so it gets its own, roomier token cap. 5 calls: video + search + reason, plus one correction
 * retry for BOTH the video step and the reason step -- with 4, a run whose video and reason
 * attempts each needed a retry failed with BUDGET (production, 2026-09-22). The token cap still stops a long video's second full pass
 * (runStructured skips a retry that can't fit).
 */
export const VIDEO_BUDGET = { maxCalls: 5, maxTokens: 600_000 } as const;

export interface PipelineDeps {
  pool: Pool; objects: ObjectStore; vision: StructuredCall; search: SearchCall; reason: StructuredCall;
  /** The Gemini video-understanding call (lib/providers/gemini-video.ts); undefined when no Gemini key is configured -- a video analysis then falls back to metadata-only (see runPipeline). */
  video?: StructuredCall;
  material: MaterialDeps; threshold: number;
  /**
   * A throwaway query embedding for overlap-candidate lookup only (see `loadSimilar` below) --
   * never the capability's own `embedding` column, which the separate embed worker tick owns
   * exclusively. Optional and non-fatal by contract: implementations must resolve to `null`
   * rather than reject/throw (see material-embedding.ts's `embedMaterialQuery`, which
   * `createPipelineDeps` wires up here).
   */
  embedQuery: (text: string, signal: AbortSignal) => Promise<number[] | null>;
  /**
   * A document embedding for a brand-new shared entity (pilot path, lib/analysis/pilot.ts). Same
   * contract as `embedQuery`: resolves to `null` on no key, provider error or timeout.
   */
  embedDocument?: (text: string, signal: AbortSignal) => Promise<number[] | null>;
}

export function createPipelineDeps(config: Config, pool: Pool, objects: ObjectStore, pipeline: Pipeline): PipelineDeps {
  const { minimaxApiKey, deepseekApiKey, tavilyApiKey, geminiApiKey, youtubeApiKey } = config.providers;
  if (!minimaxApiKey) throw new Error("MINIMAX_API_KEY is required to run analysis");
  const minimax = createMiniMaxCall({ apiKey: minimaxApiKey });
  const embedQuery = (text: string, signal: AbortSignal) => embedMaterialQuery(geminiApiKey, text, signal);
  const embedDocument = (text: string, signal: AbortSignal) => embedMaterialDocument(geminiApiKey, text, signal);
  const video = geminiApiKey ? createGeminiVideoCall({ apiKey: geminiApiKey, model: config.geminiVideoModel }) : undefined;
  const material: MaterialDeps = { youtubeApiKey };
  if (pipeline === "mixed") {
    if (!tavilyApiKey) throw new Error("TAVILY_API_KEY is required when pipeline is 'mixed'");
    if (!deepseekApiKey) throw new Error("DEEPSEEK_API_KEY is required when pipeline is 'mixed'");
    return {
      pool, objects, vision: minimax, video,
      search: createTavilySearch({ apiKey: tavilyApiKey }),
      reason: createDeepSeekCall({ apiKey: deepseekApiKey }),
      material, threshold: config.verdictAutoThreshold, embedQuery, embedDocument
    };
  }
  if (pipeline === "minimax_tavily") {
    if (!tavilyApiKey) throw new Error("TAVILY_API_KEY is required when pipeline is 'minimax_tavily'");
    return {
      pool, objects, vision: minimax, video,
      search: createTavilySearch({ apiKey: tavilyApiKey }),
      reason: minimax,
      material, threshold: config.verdictAutoThreshold, embedQuery, embedDocument
    };
  }
  return {
    pool, objects, vision: minimax, video, search: createMiniMaxSearch({ apiKey: minimaxApiKey }), reason: minimax,
    material, threshold: config.verdictAutoThreshold, embedQuery, embedDocument
  };
}

/**
 * The capability's `type`, but only when a human pinned it (`type_by = 'human'`) — via 改建议
 * (see lib/library/actions.ts's editSuggestion). Null for a capture with no capability row yet,
 * or one whose type is still `auto`, in which case a rerun is free to re-derive `type` as usual.
 */
async function loadPinnedSuggestion(pool: Pick<Pool, "query">, captureId: string): Promise<{ type: CapabilityType; usage?: "integrate" | "reference" } | null> {
  const row = (await pool.query<{ type: CapabilityType; usage: "integrate" | "reference"; suggestion_by: "auto" | "human" }>(
    `SELECT type, usage, suggestion_by FROM caphub_v2.capabilities
     WHERE capture_id = $1 AND (type_by = 'human' OR suggestion_by = 'human')`, [captureId]
  )).rows[0];
  if (!row) return null;
  return { type: row.type, ...(row.suggestion_by === "human" ? { usage: row.usage } : {}) };
}

/**
 * This capture's existing capability row, if any, and whether it already has an embedding.
 * A brand-new capture (its first analysis run) has no capability row yet, so `null` here always
 * means "use the text-based similar.ts fallback" (see `loadSimilar` below) -- the embedding
 * worker tick only ever runs against a capability row that already exists.
 */
async function loadExistingCapability(pool: Pick<Pool, "query">, captureId: string): Promise<{ id: string; hasEmbedding: boolean } | null> {
  const row = (await pool.query<{ id: string; has_embedding: boolean }>(
    "SELECT id, embedding IS NOT NULL AS has_embedding FROM caphub_v2.capabilities WHERE capture_id = $1", [captureId]
  )).rows[0];
  return row ? { id: row.id, hasEmbedding: row.has_embedding } : null;
}

/**
 * Candidate cards for both the "similar capabilities" prompt context and overlap-relation
 * detection. In priority order:
 *  1. The vector search against this capture's own stored capability embedding
 *     (`similarByEmbedding({ capabilityId })`), once it has one -- from its second analysis run
 *     onward, after the embedding worker tick has caught up.
 *  2. Otherwise, a throwaway *query* embedding of the material itself (`embedQuery`, e.g. via
 *     Gemini), so overlap candidates are still semantic on a capture's very first run rather
 *     than text-matched only. This embedding is never persisted -- see `embedQuery`'s contract
 *     on PipelineDeps -- and, being an embedding call rather than a reasoning call, it is
 *     deliberately kept OUT of `budget` (the analysis run's 4-call/200k-token cap): it is called
 *     directly here, never through `runStructured`/`runSearch`, so it never touches
 *     `budget.assertCanCall()`/`budget.charge()` (same treatment the embed tick's own calls get).
 *     `embedQuery` is optional/non-fatal by contract (null on no key, provider error or
 *     timeout), so a Gemini outage falls through to (3) rather than failing the run.
 *  3. The existing text-based search (`findSimilar`), when neither of the above has anything to
 *     compare against.
 *
 * `analysis_steps.step`'s CHECK (widened by migration 010 to add 'plan'/'synthesize') does not
 * include 'embed' -- adding it was out of scope for this fix -- so step (2) is logged to stdout
 * instead of recorded as a step row.
 */
async function loadSimilar(
  pool: Pick<Pool, "query">, existing: { id: string; hasEmbedding: boolean } | null, seed: string, captureId: string,
  embedQuery: PipelineDeps["embedQuery"], signal: AbortSignal, runId: string
): Promise<SimilarCandidate[]> {
  if (existing?.hasEmbedding) return similarByEmbedding(pool, { capabilityId: existing.id });
  // `embedQuery` is contractually non-fatal (see PipelineDeps), but this belt-and-braces
  // try/catch guarantees "the analysis must never fail because this lookup failed" even
  // against a misbehaving implementation, rather than relying solely on that contract.
  let embedding: number[] | null = null;
  try {
    embedding = await embedQuery(seed, signal);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`analysis: material embedding lookup threw unexpectedly, falling back to text-similarity candidates (${message})`);
  }
  console.log(JSON.stringify({ runId, step: "embed", ok: embedding !== null }));
  if (embedding) return similarByEmbedding(pool, { embedding, excludeCaptureId: captureId });
  return findSimilar(pool, seed, captureId);
}

export async function runSearch(deps: PipelineDeps, runId: string, query: string, budget: RunBudget, signal: AbortSignal) {
  if (!query.trim()) return { sources: [] };
  budget.assertCanCall();
  budget.calls += 1;
  const started = Date.now();
  const base = { runId, step: "search" as const, provider: deps.search.provider, model: deps.search.model, attempt: 1 };
  const t = withTimeout(signal, TIMEOUTS.search);
  let out: Awaited<ReturnType<SearchCall["search"]>>;
  try {
    out = await deps.search.search(query, t.signal);
  } catch (error) {
    const code = t.timedOut() ? "TIMEOUT" : error instanceof ProviderError ? error.code : "UNAVAILABLE";
    await recordStep(deps.pool, { ...base, durationMs: Date.now() - started, ok: false, error: code });
    // 搜索失败通常不致命：记录后继续，reason 仍可基于素材给卡。
    // 但预算耗尽或运行被取消必须终止整个 run，而不是悄悄吞掉。
    if (code === "BUDGET" || code === "ABORTED") throw error instanceof ProviderError ? error : new ProviderError(code);
    return { sources: [] };
  } finally {
    t.clear();
  }
  try {
    budget.charge(out.usage.inputTokens + out.usage.outputTokens);
  } catch (error) {
    await recordStep(deps.pool, { ...base, inputTokens: out.usage.inputTokens, outputTokens: out.usage.outputTokens, durationMs: Date.now() - started, ok: false, error: "BUDGET", output: out.value });
    throw error;
  }
  await recordStep(deps.pool, { ...base, inputTokens: out.usage.inputTokens, outputTokens: out.usage.outputTokens, durationMs: Date.now() - started, ok: true, output: out.value });
  return out.value;
}

export interface CaptureRow {
  kind: "image" | "text" | "url"; object_key: string | null; mime_type: string | null; text: string | null; url: string | null;
  member_id: string; dedupe_key: string;
  /** The member's image caption (AJ-1851); null when none. */
  note?: string | null;
  /** Where the capture came in (web / telegram / import); only web screenshots may ask which subject is meant (AJ-1853). */
  source?: string;
}

/** The capture being analysed; throws a CAPTURE_NOT_FOUND-coded error when it is gone. */
export async function loadCapture(pool: Pick<Pool, "query">, captureId: string): Promise<CaptureRow> {
  const capture = (await pool.query<CaptureRow>(
    "SELECT kind, object_key, mime_type, text, url, member_id, dedupe_key, note, source FROM caphub_v2.captures WHERE id = $1", [captureId])).rows[0];
  if (!capture) throw Object.assign(new Error("CAPTURE_NOT_FOUND"), { code: "CAPTURE_NOT_FOUND" });
  return capture;
}

/** Reads the capture's stored object (images only) and prepares the model-facing material. */
export async function loadMaterial(
  deps: Pick<PipelineDeps, "objects" | "material">, capture: CaptureRow, signal: AbortSignal
): Promise<Material> {
  let bytes: Uint8Array | null = null;
  if (capture.kind === "image") {
    // schema CHECK guarantees captures.object_key is set for kind = 'image'.
    const key = capture.object_key!;
    try {
      bytes = await deps.objects.get({ key, digest: key.split("/")[2], bytes: 0 });
    } catch (error) {
      throw Object.assign(new Error("OBJECT_UNAVAILABLE"), { code: "OBJECT_UNAVAILABLE", cause: error });
    }
  }
  return prepareMaterial({ kind: capture.kind, bytes: bytes ?? undefined, text: capture.text, url: capture.url }, deps.material, signal);
}

/** The run budget for a material: videos get the roomier VIDEO_BUDGET. */
export function budgetFor(material: Material): RunBudget {
  return new RunBudget(material.kind === "video" ? VIDEO_BUDGET : undefined);
}

/**
 * The vision step: Gemini video understanding for a video (after its YouTube metadata fetch),
 * the vision model for an image, nothing for text/url. Returns the material (a video gains its
 * `meta`), the extraction, and whether a video's content could not be read.
 */
export async function extractMaterial(
  deps: Pick<PipelineDeps, "pool" | "vision" | "video" | "material">, runId: string, material: Material, budget: RunBudget, signal: AbortSignal,
  /** Replaces the image step's prompt and schema (the pilot's identification); the owner never passes it. */
  imageStep?: { prompt: (ocrText: string) => string; schemaName: string; schema: z.ZodType<Extraction> }
): Promise<{ material: Material; extraction: Extraction | null; videoFailed: boolean }> {
  let extraction: Extraction | null = null;
  // Forces the eventual verdict to pending (see runPipeline) rather than running decideVerdict
  // against a card built from metadata alone: a video whose content couldn't be read (no Gemini
  // key, or the call itself failing) always needs a human look, never an auto-keep/auto-discard.
  let videoFailed = false;
  if (material.kind === "video") {
    const started = Date.now();
    const meta = await fetchYouTubeMeta(material.videoId, deps.material.youtubeApiKey, deps.material.fetch, signal);
    await recordStep(deps.pool, { runId, step: "fetch", provider: "youtube", model: "data-api-v3", attempt: 1, durationMs: Date.now() - started, ok: meta !== null, output: meta });
    material = { ...material, meta };
    // "known duration over the clip length" only -- an unknown duration (null, unparseable, or
    // 0 for a live stream) must not claim in the prompt that only the first 90 minutes were
    // shown, since we don't actually know that. The endOffsetSec sent to Gemini is broader: it
    // also defensively clips an unknown-length video, so a long/live video can't blow the
    // token budget just because YouTube's metadata didn't give us a duration to check.
    const durationKnown = meta?.durationSec !== null && meta?.durationSec !== undefined;
    const knownOverClip = durationKnown && meta!.durationSec! > VIDEO_CLIP_SEC;
    const shouldClipRequest = !durationKnown || meta!.durationSec === 0 || knownOverClip;
    if (!deps.video) {
      videoFailed = true;
    } else {
      try {
        extraction = await runStructured({
          pool: deps.pool, runId, step: "vision", call: deps.video,
          prompt: videoPrompt(meta, knownOverClip), video: { url: material.url, ...(shouldClipRequest ? { endOffsetSec: VIDEO_CLIP_SEC } : {}) },
          schemaName: "video_extraction", schema: videoExtractionSchema, budget, timeoutMs: TIMEOUTS.video, signal
        });
      } catch (error) {
        // Budget exhaustion and cancellation must still end the run; anything else (private /
        // removed video, Gemini outage) falls back to a metadata-only analysis sent to Review.
        if (error instanceof ProviderError && (error.code === "BUDGET" || error.code === "ABORTED")) throw error;
        videoFailed = true;
      }
    }
  } else if (material.kind === "image") {
    extraction = await runStructured({
      pool: deps.pool, runId, step: "vision", call: deps.vision,
      prompt: (imageStep?.prompt ?? visionPrompt)(material.ocrText), images: [{ data: material.png, mediaType: "image/png" }],
      schemaName: imageStep?.schemaName ?? "extraction", schema: imageStep?.schema ?? extractionSchema, budget, timeoutMs: TIMEOUTS.vision, signal
    });
  }
  return { material, extraction, videoFailed };
}

export async function runPipeline(deps: PipelineDeps, lease: Lease, signal: AbortSignal): Promise<{ capabilityId: string; verdict: string }> {
  const capture = await loadCapture(deps.pool, lease.captureId);
  const prepared = await loadMaterial(deps, capture, signal);
  const budget = budgetFor(prepared);

  // AJ-1853: a screenshot sent from the web may stop to ask which of several subjects is meant,
  // and is identified with the owner's note. Telegram captures have no choice UI and keep the
  // plain vision step.
  const webImage = capture.kind === "image" && capture.source === "web";
  // A rerun of an existing card keeps the subject chosen for it and never stops to ask again.
  const cardChoice = webImage ? await loadOwnerCardChoice(deps.pool, lease.captureId) : { hasCard: false, choice: null };
  const choice = webImage ? (await loadRunChoice(deps.pool, lease.runId)) ?? cardChoice.choice : null;
  let focus: Candidate | null = choice;
  let material: Material;
  let extraction: Extraction | null;
  let videoFailed = false;
  if (webImage) {
    const reused = choice ? await reuseIdentification(deps.pool, lease.runId, lease.captureId) : null;
    if (reused) {
      material = prepared;
      extraction = reused;
    } else {
      ({ material, extraction } = await extractMaterial(deps, lease.runId, prepared, budget, signal, identificationStep(capture.note ?? null)));
    }
    if (!choice && extraction) {
      const picked = focusOf(extraction as PilotExtraction);
      if (picked.needsChoice && !cardChoice.hasCard) {
        await withLeaseTransaction(deps.pool, lease, signal, (db) => recordCandidates(db, lease.runId, lease.captureId, picked.candidates));
        throw coded("NEEDS_CHOICE");
      }
      if (picked.candidates.length >= 2) await recordSubjectCount(deps.pool, lease.captureId, picked.candidates.length);
      focus = picked.focus;
    }
  } else {
    ({ material, extraction, videoFailed } = await extractMaterial(deps, lease.runId, prepared, budget, signal));
  }
  const label = labelOf(focus, extraction);
  if (label) await recordIdentified(deps.pool, lease.runId, label);
  await assertNotCancelled(deps.pool, lease.runId);

  const query = focus ? `${focus.name} ${focus.hint}`.trim().slice(0, 400) : searchQuery(extraction, material);
  const search = await runSearch(deps, lease.runId, query, budget, signal);
  await assertNotCancelled(deps.pool, lease.runId);
  const similarSeed = focus ? `${focus.name} ${focus.hint}`.trim() : extraction?.what ?? (material.kind === "text" ? material.text
    : material.kind === "url" ? material.text ?? material.url
    : material.kind === "video" ? material.meta?.title ?? material.url : "");
  const [existing, existingTags, scenarios, pinnedSuggestion] = await Promise.all([
    loadExistingCapability(deps.pool, lease.captureId), topTags(deps.pool), loadScenarios(deps.pool), loadPinnedSuggestion(deps.pool, lease.captureId)
  ]);
  const similar = await loadSimilar(deps.pool, existing, similarSeed, lease.captureId, deps.embedQuery, signal, lease.runId);
  if (!scenarios.length) throw new Error("no scenarios configured in caphub_v2.scenarios; cannot run reason step");

  // overlap.target is narrowed to exactly the serial codes offered in the prompt's candidate
  // list (see prompts.ts's reasonPrompt and scenarios.ts's cardSchemaFor/overlapFieldFor) --
  // a candidate with no serial yet (formatSerial returns null) can be shown but never cited.
  const overlapCandidates = similar.map((s) => s.code).filter((code): code is string => code !== null);

  // The pinned type is enforced at the schema layer (cardSchemaFor narrows `type` to a
  // z.literal of it), not by mutating `card.type` after parsing: `refineCard` is what checks
  // `playbook.kind` agrees with `type` (e.g. `experience` requires an `experience`-shaped
  // playbook), so narrowing here makes a disobedient model's mismatched playbook fail
  // validation and retry via the existing invalid-output retry path, instead of silently
  // storing a card whose type and playbook shape disagree.
  const pinnedType = pinnedSuggestion?.type;
  const card = await runStructured({
    pool: deps.pool, runId: lease.runId, step: "reason", call: deps.reason,
    prompt: reasonPrompt({ material, extraction, sources: search.sources, similar, existingTags, scenarios, pinnedType, pinnedUsage: pinnedSuggestion?.usage, focus }),
    schemaName: "capability_card", schema: cardSchemaFor(scenarios.map((s) => s.slug), pinnedSuggestion ?? undefined, overlapCandidates),
    budget, timeoutMs: TIMEOUTS.reason, signal
  });
  // Belt-and-braces only: validation above already guarantees card.type === pinnedType when
  // pinnedType is set (z.literal), so this is a no-op assignment, not the enforcement itself.
  if (pinnedType) card.type = pinnedType;

  // Verbatim prompts come from the input source only (spec 2026-09-22): the vision transcription
  // for an image, or the reason step's locators resolved against the same text it was shown.
  const found = collectPrompts({ material, extraction, locators: card.prompt_locators });
  const decision = videoFailed
    ? { verdict: "pending" as const, by: null }
    : decideVerdict(card, deps.threshold, { count: found.prompts.length, unresolved: found.unresolved });
  // The card and its tag counts are saved atomically: a failing tag bump must not leave a kept card behind.
  const stored = await withLeaseTransaction(deps.pool, lease, signal, async (db) => {
    await assertNotCancelled(db, lease.runId);
    const row = await upsertCapability(db, {
      captureId: lease.captureId, runId: lease.runId, card, verdict: decision.verdict, verdictBy: decision.by,
      prompts: found.prompts, promptUnresolved: found.unresolved, signal
    });
    assertRunNotAborted(signal);
    const enteringKeep = row.verdict === "keep" && row.previousVerdict !== "keep" && !row.deleted;
    if (enteringKeep) {
      await bumpTags(db, card.tags);
      assertRunNotAborted(signal);
    }
    return row;
  });
  // Ruling (M3.7 review, fix round 1): a rerun must re-enrich even when enriched_at is already
  // set, because the first-pass upsert can replace the enriched summary. Keep enqueue separate
  // from the committed card write so recoverable queue failures don't report a false analysis
  // failure. The partial unique index makes an active duplicate a no-op.
  if (stored.verdict === "keep" && !stored.deleted) {
    try {
      await withLeaseTransaction(deps.pool, lease, signal, (db) => enqueueEnrichRun(db, lease.captureId, lease.pipeline).then(() => undefined));
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
      // The main card commit already happened, but a stale/aborted owner still must not return
      // success or finish the run; only ordinary enqueue failures are recoverable here.
      if (code === "LEASE_LOST" || code === "ABORTED") throw error;
      console.warn(JSON.stringify({ runId: lease.runId, enrichEnqueueError: error instanceof Error ? error.message : String(error) }));
    }
  }
  return { capabilityId: stored.id, verdict: stored.verdict };
}

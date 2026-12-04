import { z } from "zod";
import type { Pool } from "pg";
import type { CapabilityType, DeepAnalysis, Overlap, Playbook, ReviewNote, SourceFacts } from "../analysis/card";
import { parseStoredPublicCard, videoExtractionSchema, VIDEO_CLIP_SEC, type StoredPublicCard } from "../analysis/card";
import { toVectorLiteral } from "../analysis/embedding";
import { formatSerial, parseSerialQuery } from "./serial";
import { parseYouTubeUrl } from "../analysis/material/youtube";

export const PAGE_SIZE = 20;
/** Minimum cosine similarity for an embedding-only match to count as a search candidate. */
export const SEMANTIC_MIN = 0.65;
type Q = Pick<Pool, "query">;

const CARD_COLUMNS = `
  cb.id, cb.capture_id AS "captureId", cb.title, cb.type, cb.summary, cb.summary_points AS "summaryPoints", cb.signals,
  cb.suggested_verdict AS "suggestedVerdict", cb.suggested_reason AS "suggestedReason", cb.confidence,
  cb.verdict, cb.verdict_by AS "verdictBy", cb.usage, cb.playbook, cb.tags, cb.source_url AS "sourceUrl",
  cb.serial, cb.scenarios,
  cb.score, cb.score_reason AS "scoreReason", cb.source_facts AS "sourceFacts",
  cb.review_note AS "reviewNote", cb.review_requested_at AS "reviewRequestedAt", cb.review_error AS "reviewError",
  cb.status, cb.superseded_by AS "supersededBy", cb.status_at AS "statusAt", cb.status_note AS "statusNote", cb.overlap,
  jsonb_array_length(cb.prompts) AS "promptCount", cb.prompt_unresolved AS "promptUnresolved",
  (cb.deep_analysis IS NOT NULL) AS "hasDeepAnalysis", cb.public_card AS "publicCard",
  cb.synced_at AS "syncedAt", cb.deleted_at AS "deletedAt", cb.created_at AS "createdAt", cb.updated_at AS "updatedAt",
  json_build_object('kind', c.kind, 'objectKey', c.object_key, 'thumbKey', c.thumb_key, 'text', c.text, 'url', c.url) AS capture`;

export type CapabilityStatus = "active" | "deprecated" | "superseded";

export type MatchReason = "title" | "text" | "semantic" | "scenario";

export interface CapabilityRow {
  id: string; captureId: string; title: string; type: CapabilityType; summary: string;
  /** `**标签。** 说明句` structured detail lines (M3.8) that follow the lead `summary`; `[]` for a card never re-run since migration 012. */
  summaryPoints: Array<{ label: string; text: string }>;
  signals: string[];
  suggestedVerdict: "keep" | "discard"; suggestedReason: string; confidence: number;
  verdict: "keep" | "discard" | "pending"; verdictBy: "auto" | "human" | null;
  usage: "integrate" | "reference"; playbook: Playbook; tags: string[]; sourceUrl: string | null;
  serial: number | null; scenarios: string[];
  /** AI value score 1–5, or null for a card scored before M3.5's backfill — the UI must render nothing rather than a 0. */
  score: number | null; scoreReason: string | null; sourceFacts: SourceFacts;
  reviewNote: ReviewNote | null; reviewRequestedAt: string | null; reviewError: string | null;
  /** Human-managed lifecycle status (M3.6 Task 2); `supersededBy` is the other card's id, only set when status='superseded'. */
  status: CapabilityStatus; supersededBy: string | null; statusAt: string | null; statusNote: string | null;
  /** Library-overlap finding written by the analysis reason step; `target` is a serial code (e.g. "TOL-0009") or null. */
  overlap: Overlap;
  /** How many verbatim prompts the card stores (spec 2026-09-22); the text itself is only loaded on the detail page (see CapabilityDetail.prompts). */
  promptCount: number;
  /** How many prompts the last analysis could not locate verbatim in the source; > 0 sends the card to Review. */
  promptUnresolved: number;
  /** Whether this card has a stored deep analysis (M3.6 Task 4) — the 🔬 已深挖 badge and the 已深度分析 filter. The blob itself is only loaded on the detail page (see {@link CapabilityDetail}). */
  hasDeepAnalysis: boolean;
  /** The plain-language public card (A1-4); null for an old card or unreadable stored data. */
  publicCard: StoredPublicCard | null;
  /** Only on a text-query library search (see listLibrary): which parts of the card the query hit. */
  matchedBy?: MatchReason[];
  syncedAt: string | null; deletedAt: string | null; createdAt: string; updatedAt: string;
  capture: { kind: "image" | "text" | "url"; objectKey: string | null; thumbKey: string | null; text: string | null; url: string | null };
}

/** Escapes ILIKE metacharacters (and the escape char itself) so user input is matched literally. */
function escapeLike(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function toIso<T extends object>(row: T): T {
  const out = { ...row } as Record<string, unknown>;
  for (const [k, v] of Object.entries(out)) if (v instanceof Date) out[k] = v.toISOString();
  // Raw jsonb from the shared card select: only ever surfaced through the safe parser.
  if ("publicCard" in out) out.publicCard = parseStoredPublicCard(out.publicCard);
  return out as unknown as T;
}

/**
 * `extraColumns` bolts additional columns onto the shared card select for one caller — see
 * {@link listLibrary}'s text search, which also returns each row's `matchedBy`.
 */
async function paged(
  pool: Q, where: string, values: unknown[], page: number,
  orderBy = "cb.created_at DESC", extraColumns?: string
) {
  const p = Math.max(1, Math.floor(page) || 1);
  const n = values.length;
  const items = (await pool.query<CapabilityRow>(
    `SELECT ${CARD_COLUMNS}${extraColumns ? `, ${extraColumns}` : ""}
     FROM caphub_v2.capabilities cb JOIN caphub_v2.captures c ON c.id = cb.capture_id
     WHERE ${where} ORDER BY ${orderBy} LIMIT $${n + 1} OFFSET $${n + 2}`,
    [...values, PAGE_SIZE, (p - 1) * PAGE_SIZE])).rows.map(toIso);
  const total = Number((await pool.query<{ total: string }>(
    `SELECT count(*)::text AS total FROM caphub_v2.capabilities cb WHERE ${where}`, values)).rows[0]?.total ?? 0);
  return { items, total };
}

export function listPending(pool: Q, opts: { page: number }) {
  return paged(pool, "cb.verdict = 'pending' AND cb.deleted_at IS NULL", [], opts.page);
}

export interface LibraryFilter {
  q?: string; types?: CapabilityType[]; tags?: string[]; scenarios?: string[];
  usage?: "integrate" | "reference"; discarded?: boolean;
  /** When set, only cards that already carry a stored deep analysis are listed. */
  deepAnalyzed?: boolean;
  /** When falsy (the default), only `status = 'active'` cards are listed — deprecated/superseded ones are hidden. */
  includeRetired?: boolean;
  page: number;
}

/** Extra context for the `q`-driven hybrid search, computed by the caller (web-only concerns). */
export interface LibrarySearchContext {
  /** L2-normalized query embedding, or null/undefined when unavailable (see embedSearchQuery). */
  queryEmbedding?: number[] | null;
  /** Scenario slugs whose label/keywords match `q` (see matchScenarios). */
  matchedScenarioSlugs?: string[];
}

export function listLibrary(pool: Q, f: LibraryFilter, search: LibrarySearchContext = {}) {
  const clauses = [`cb.verdict = '${f.discarded ? "discard" : "keep"}'`, "cb.deleted_at IS NULL"];
  if (!f.includeRetired) clauses.push("cb.status = 'active'");
  const values: unknown[] = [];
  const add = (sql: (i: number) => string, v: unknown) => { values.push(v); clauses.push(sql(values.length)); };

  if (f.types?.length) add((i) => `cb.type = ANY($${i})`, f.types);
  if (f.tags?.length) add((i) => `cb.tags @> $${i}`, f.tags);
  if (f.usage) add((i) => `cb.usage = $${i}`, f.usage);
  if (f.scenarios?.length) add((i) => `cb.scenarios && $${i}::text[]`, f.scenarios);
  if (f.deepAnalyzed) clauses.push("cb.deep_analysis IS NOT NULL");

  const q = f.q?.trim();
  const serial = q ? parseSerialQuery(q) : null;

  if (q && serial === null) {
    const vec = search.queryEmbedding ? toVectorLiteral(search.queryEmbedding) : null;
    values.push(vec); const vecIdx = values.length;
    values.push(q); const qIdx = values.length;
    values.push(`%${escapeLike(q)}%`); const ilikeIdx = values.length;
    values.push(search.matchedScenarioSlugs ?? []); const scenIdx = values.length;
    values.push(SEMANTIC_MIN); const minIdx = values.length;

    const semanticSim = `(1 - (cb.embedding <=> $${vecIdx}::vector))`;
    const ftsMatch = `cb.search @@ websearch_to_tsquery('simple', $${qIdx})`;
    const scenarioMatch = `cb.scenarios && $${scenIdx}::text[]`;
    const titleMatch = `cb.title ILIKE $${ilikeIdx}`;
    const bodyTerms = `cb.summary ILIKE $${ilikeIdx} OR cb.summary_points::text ILIKE $${ilikeIdx} OR EXISTS (SELECT 1 FROM unnest(cb.tags) tg WHERE tg ILIKE $${ilikeIdx})`;
    const bodyMatch = `(${bodyTerms})`;
    const ilikeMatch = `(${titleMatch} OR ${bodyTerms})`;
    const semanticCandidate = `(cb.embedding IS NOT NULL AND $${vecIdx}::vector IS NOT NULL AND ${semanticSim} >= $${minIdx})`;

    clauses.push(`(${semanticCandidate} OR ${ftsMatch} OR ${scenarioMatch} OR ${ilikeMatch})`);

    const score = `(COALESCE(CASE WHEN cb.embedding IS NOT NULL AND $${vecIdx}::vector IS NOT NULL THEN ${semanticSim} END, 0)` +
      ` + CASE WHEN ${ftsMatch} THEN 0.3 ELSE 0 END` +
      ` + CASE WHEN ${scenarioMatch} THEN 0.25 ELSE 0 END` +
      ` + CASE WHEN ${ilikeMatch} THEN 0.15 ELSE 0 END` +
      ` + CASE WHEN cb.score IS NOT NULL THEN 0.05 * (cb.score - 3) ELSE 0 END)`;

    // Why each row matched, for the result card's 命中 line — built from the same expressions
    // (and placeholders) as the WHERE above, so it can never disagree with what was matched.
    const matchedBy = `array_remove(ARRAY[` +
      `CASE WHEN ${titleMatch} THEN 'title' END, ` +
      `CASE WHEN ${ftsMatch} OR ${bodyMatch} THEN 'text' END, ` +
      `CASE WHEN ${semanticCandidate} THEN 'semantic' END, ` +
      `CASE WHEN ${scenarioMatch} THEN 'scenario' END], NULL) AS "matchedBy"`;

    return paged(pool, clauses.join(" AND "), values, f.page, `${score} DESC, cb.updated_at DESC, cb.id`, matchedBy);
  }

  if (serial !== null) add((i) => `cb.serial = $${i}`, serial);

  return paged(pool, clauses.join(" AND "), values, f.page);
}

export interface LibraryStats { byType: Record<CapabilityType, number>; total: number; tagCount: number; pending: number }

/**
 * Per-type counts, and tag count both count `status = 'active'` cards only —
 * deprecated/superseded cards stay in the library (unless explicitly deleted) but no longer
 * count toward these headline numbers. `pending` is unaffected: a card awaiting its first
 * verdict has no meaningful status yet.
 */
export async function libraryStats(pool: Q): Promise<LibraryStats> {
  const byType: Record<CapabilityType, number> = { skill: 0, experience: 0, plugin: 0, prompt: 0, tool: 0, model: 0, other: 0 };
  const rows = (await pool.query<{ type: CapabilityType; n: string }>(
    "SELECT type, count(*)::text AS n FROM caphub_v2.capabilities WHERE verdict = 'keep' AND deleted_at IS NULL AND status = 'active' GROUP BY type")).rows;
  for (const r of rows) byType[r.type] = Number(r.n);
  const tagCount = Number((await pool.query<{ n: string }>(
    "SELECT count(DISTINCT t)::text AS n FROM caphub_v2.capabilities, unnest(tags) AS t WHERE verdict = 'keep' AND deleted_at IS NULL AND status = 'active'")).rows[0]?.n ?? 0);
  const pending = await countPending(pool);
  return { byType, total: Object.values(byType).reduce((a, b) => a + b, 0), tagCount, pending };
}

/** Cards awaiting a verdict — the shell's Review nav count. One cheap query, run on every page. */
export async function countPending(pool: Q): Promise<number> {
  return Number((await pool.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM caphub_v2.capabilities WHERE verdict = 'pending' AND deleted_at IS NULL")).rows[0]?.n ?? 0);
}

/** Per-scenario counts among currently-visible cards (kept, or discarded when `discarded` is set), for the library's scenario chip row. */
export async function scenarioStats(pool: Q, opts: { discarded?: boolean } = {}): Promise<Array<{ slug: string; count: number }>> {
  const verdict = opts.discarded ? "discard" : "keep";
  // Scoped to status='active' like libraryStats' other facet counts (M3.6 fix round 4) — otherwise
  // these chips count deprecated/superseded cards that the library list itself hides by default.
  const r = await pool.query<{ slug: string; count: string }>(
    `SELECT s AS slug, count(*)::text AS count FROM caphub_v2.capabilities, unnest(scenarios) AS s
     WHERE verdict = $1 AND deleted_at IS NULL AND status = 'active' GROUP BY s`, [verdict]);
  return r.rows.map((x) => ({ slug: x.slug, count: Number(x.count) }));
}

export async function allTags(pool: Q): Promise<Array<{ name: string; count: number }>> {
  // Scoped to status='active' for the same reason as scenarioStats above.
  const r = await pool.query<{ name: string; count: string }>(
    `SELECT t AS name, count(*)::text AS count FROM caphub_v2.capabilities, unnest(tags) AS t
     WHERE verdict = 'keep' AND deleted_at IS NULL AND status = 'active' GROUP BY t ORDER BY count(*) DESC, t LIMIT 200`);
  return r.rows.map((x) => ({ name: x.name, count: Number(x.count) }));
}

export interface StepSummary { step: string; provider: string; model: string; attempt: number; ok: boolean; error: string | null; durationMs: number; inputTokens: number | null; outputTokens: number | null }

export interface VideoDetail {
  videoId: string;
  title: string | null;
  channel: string | null;
  durationSec: number | null;
  clipped: boolean;
  failed: boolean;
  moments: Array<{ t: string; note: string }>;
  /** What the video itself covers, point by point (videoExtractionSchema's content_points); `t` is null when the point spans the video. */
  points: Array<{ t: string | null; point: string }>;
}

export interface CapabilityDetail extends CapabilityRow {
  /** Verbatim prompts taken from the input source (spec 2026-09-22); `[]` when none. Never model-written. Detail-only: list rows carry just `promptCount`. */
  prompts: Array<{ text: string }>;
  steps: StepSummary[]; sources: Array<{ title: string; url: string }>; runPipeline: string; runState: string; runId: string;
  /** The original image's retention window, so a purged original's card can point at its thumbnail with an honest date. Null for non-image captures or ones never tracked for retention. */
  retentionEligibleAt: string | null; retentionPurgedAt: string | null;
  /** Formatted serial (e.g. "TOL-0009") of the card named by `supersededBy`, for the header badge's link label. Null unless status='superseded' and that card still exists. */
  supersededBySerial: string | null;
  /** The stored deep analysis (M3.6 Task 3/4), or null when this card has never been deep-analyzed. */
  deepAnalysis: DeepAnalysis | null;
  /** The card's `updated_at` at the time the deep analysis ran — rendered as 依据 X 时的卡片内容. */
  deepAnalysisOf: string | null;
  /** State/error of this capture's most recent `kind='deep'` run, for the detail page's queued/running/failed states. Null when no deep run was ever queued. */
  deepRunState: string | null;
  deepRunErrorCode: string | null;
  /** First pass's ≤3 unresolved "couldn't tell, needs checking" items (M3.7) — the detail page's 待核实 list; whatever the enrich pass (if it ran) still couldn't resolve. */
  openQuestions: string[];
  /** When the M3.7 enrich pass last rewrote this card, or null if it never has. */
  enrichedAt: string | null;
  /** YouTube video details extracted from analysis steps; null for non-YouTube captures or when extraction failed. */
  video: VideoDetail | null;
}

/**
 * Pure function to assemble VideoDetail from a capture URL and analysis steps.
 * Returns null when the URL is not a YouTube URL, or when there is no fetch/youtube step at all
 * (a card analysed before this feature shipped -- the analysis pipeline always records a
 * fetch/youtube step, win or lose, from this feature onward). A fetch/youtube step that exists
 * but failed still yields a VideoDetail, just with null title/channel/durationSec.
 * - Extracts videoId from the URL
 * - Finds the last fetch/youtube step (ok or not) for metadata (null metadata when not ok)
 * - Finds the last successful vision/gemini step for key moments
 * - Sets clipped=true if durationSec > VIDEO_CLIP_SEC
 * - Sets failed=true only if no successful vision extraction exists
 */
export function buildVideoDetail(
  captureUrl: string | null,
  steps: Array<{ step: string; provider: string; ok: boolean; output: unknown }>
): VideoDetail | null {
  if (!captureUrl) return null;

  const videoId = parseYouTubeUrl(captureUrl);
  if (!videoId) return null;

  // Find the last fetch/youtube step, ok or not: its mere presence is what distinguishes a
  // YouTube capture analysed under this feature (always records a fetch step, win or lose) from
  // one analysed before it existed (no fetch step at all) -- only the latter returns null below.
  const fetchStep = steps.findLast((s) => s.step === "fetch" && s.provider === "youtube");
  if (!fetchStep) return null;
  const meta = fetchStep.ok ? (fetchStep.output as { title?: string | null; channel?: string | null; durationSec?: number | null } | null) : null;

  // Find last successful vision/gemini step for extraction
  const visionStep = steps.findLast(
    (s) => s.step === "vision" && s.provider === "gemini" && s.ok
  );
  const visionOutput = visionStep?.output;

  // Validate key_moments from vision output
  let moments: Array<{ t: string; note: string }> = [];
  if (visionOutput) {
    const momentsValidation = storedKeyMomentsSchema.safeParse((visionOutput as Record<string, unknown>).key_moments);
    if (momentsValidation.success) {
      moments = momentsValidation.data.map((m) => ({ t: m.t, note: "point" in m ? m.point : m.note }));
    }
    // If invalid key_moments, moments stays [] but extraction still happened
  }

  // The video's own content, point by point -- the richest thing the extraction holds, and what
  // a reader wants before deciding (Joey, 2026-09-23). Same defensive parse as key_moments:
  // a card analysed before content_points existed simply has none.
  let points: Array<{ t: string | null; point: string }> = [];
  if (visionOutput) {
    const parsed = videoExtractionSchema.shape.content_points.safeParse((visionOutput as Record<string, unknown>).content_points);
    if (parsed.success) points = parsed.data;
  }

  const durationSec = meta?.durationSec ?? null;
  const clipped = (durationSec ?? 0) > VIDEO_CLIP_SEC;
  const failed = !visionStep; // failed only when no successful vision extraction

  return {
    videoId,
    title: meta?.title ?? null,
    channel: meta?.channel ?? null,
    durationSec,
    clipped,
    failed,
    moments,
    points
  };
}

/**
 * key_moments as stored: `{ t, point }` since 2026-09-23 (videoExtractionSchema), `{ t, note }`
 * before that. Both render the same; the current shape is tried first.
 */
const storedKeyMomentsSchema = z.array(z.union([
  videoExtractionSchema.shape.key_moments.unwrap().element,
  z.object({ t: z.string().regex(/^\d{1,2}:\d{2}(?::\d{2})?$/), note: z.string().min(1).max(120) })
]));

export async function getCapabilityDetail(pool: Q, id: string): Promise<CapabilityDetail | null> {
  const row = (await pool.query<CapabilityRow & { runPipeline: string; runState: string; runId: string; retentionEligibleAt: string | null; retentionPurgedAt: string | null; supersededByType: CapabilityType | null; supersededBySerialNum: number | null; deepAnalysis: DeepAnalysis | null; deepAnalysisOf: string | null; deepRunState: string | null; deepRunErrorCode: string | null; openQuestions: string[]; enrichedAt: string | null; prompts: Array<{ text: string }> }>(
    `SELECT ${CARD_COLUMNS}, r.pipeline AS "runPipeline", r.state AS "runState", r.id AS "runId",
            ret.eligible_at AS "retentionEligibleAt", ret.purged_at AS "retentionPurgedAt",
            sup.type AS "supersededByType", sup.serial AS "supersededBySerialNum",
            cb.deep_analysis AS "deepAnalysis", cb.deep_analysis_of AS "deepAnalysisOf",
            dr.state AS "deepRunState", dr.error_code AS "deepRunErrorCode",
            cb.open_questions AS "openQuestions", cb.enriched_at AS "enrichedAt", cb.prompts AS "prompts"
     FROM caphub_v2.capabilities cb JOIN caphub_v2.captures c ON c.id = cb.capture_id
     JOIN caphub_v2.analysis_runs r ON r.id = cb.run_id
     LEFT JOIN caphub_v2.retention ret ON ret.object_key = c.object_key
     LEFT JOIN caphub_v2.capabilities sup ON sup.id = cb.superseded_by
     LEFT JOIN LATERAL (
       SELECT state, error_code FROM caphub_v2.analysis_runs
       WHERE capture_id = cb.capture_id AND kind = 'deep' ORDER BY created_at DESC LIMIT 1
     ) dr ON true
     WHERE cb.id = $1`, [id])).rows[0];
  if (!row) return null;
  const { supersededByType, supersededBySerialNum, ...rowRest } = row;
  const supersededBySerial = supersededByType ? formatSerial(supersededByType, supersededBySerialNum) : null;
  const steps = (await pool.query<StepSummary & { output: unknown }>(
    `SELECT step, provider, model, attempt, ok, error, duration_ms AS "durationMs", input_tokens AS "inputTokens",
            output_tokens AS "outputTokens", CASE WHEN (step = 'search' AND ok) OR (step = 'fetch' AND provider = 'youtube') OR (step = 'vision' AND provider = 'gemini') THEN output ELSE NULL END AS output
     FROM caphub_v2.analysis_steps WHERE run_id = $1 ORDER BY id`, [row.runId])).rows;
  const search = steps.find((s) => s.step === "search" && s.ok)?.output as { sources?: Array<{ title: string; url: string }> } | undefined;
  const video = buildVideoDetail(row.capture.url, steps.map((s) => ({ step: s.step, provider: s.provider, ok: s.ok, output: s.output })));
  const rest = toIso(rowRest);
  return {
    ...rest,
    supersededBySerial,
    steps: steps.map(({ output: _o, ...s }) => { void _o; return s; }),
    sources: (search?.sources ?? []).map((s) => ({ title: s.title, url: s.url })),
    video
  };
}

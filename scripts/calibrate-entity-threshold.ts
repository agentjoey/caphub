import { loadConfig } from "../lib/config";
import { createPool } from "../lib/db/pool";
import { createGeminiEmbed, type GeminiEmbed } from "../lib/providers/gemini-embed";

/**
 * Read-only calibration for ENTITY_MATCH_QUERY_THRESHOLD (pilot vector matching).
 *
 * For every live owner card that belongs to an entity, takes the recognition text (the vision
 * step's `output.what` for images, the capture's text / url otherwise), embeds it as a *query*,
 * and compares it with the *document* embeddings of the other cards:
 *   - positive score: best similarity to another card of the same entity (entities with >= 2 live cards only);
 *   - negative score: best similarity to a card of any other entity.
 * Nothing is written to the database. Needs DATABASE_URL and GEMINI_API_KEY (never printed).
 *
 *   npx tsx scripts/calibrate-entity-threshold.ts [--max-embeds 300]
 */

export const DEFAULT_MAX_EMBEDS = 300;
const EMBED_BATCH = 100;
export const THRESHOLDS: number[] = Array.from({ length: 26 }, (_, i) => (70 + i) / 100);

export interface Quantiles { min: number; p10: number; p50: number; p90: number; max: number }
export interface ThresholdRow { threshold: number; hitRate: number; falseMergeRate: number }
export interface Summary {
  positive: Quantiles | null; negative: Quantiles | null; table: ThresholdRow[]; recommended: number | null;
}

function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

function quantiles(values: number[]): Quantiles | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  return { min: s[0]!, p10: quantile(s, 0.1), p50: quantile(s, 0.5), p90: quantile(s, 0.9), max: s[s.length - 1]! };
}

/**
 * Pure statistics. hitRate = share of positive scores >= threshold; falseMergeRate = share of
 * negative scores >= threshold. The recommendation is the lowest threshold with zero false merges
 * (null when there are no negatives to learn from, or no threshold reaches zero).
 */
export function summarize(pos: number[], neg: number[]): Summary {
  const rate = (xs: number[], t: number) => (xs.length === 0 ? 0 : xs.filter((x) => x >= t).length / xs.length);
  const table = THRESHOLDS.map((threshold) => ({ threshold, hitRate: rate(pos, threshold), falseMergeRate: rate(neg, threshold) }));
  const recommended = neg.length === 0 ? null : (table.find((r) => r.falseMergeRate === 0)?.threshold ?? null);
  return { positive: quantiles(pos), negative: quantiles(neg), table, recommended };
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; na += a[i]! * a[i]!; nb += b[i]! * b[i]!; }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

export interface CalibrationCard { id: string; entityId: string; docEmbedding: number[]; queryEmbedding: number[] }

/** Per-card best similarity to the same entity's other cards (pos) and to other entities' cards (neg). */
export function scoreCards(cards: CalibrationCard[]): { pos: number[]; neg: number[] } {
  const pos: number[] = []; const neg: number[] = [];
  for (const card of cards) {
    let bestSame = -Infinity; let bestOther = -Infinity;
    for (const other of cards) {
      if (other.id === card.id) continue;
      const s = cosine(card.queryEmbedding, other.docEmbedding);
      if (other.entityId === card.entityId) bestSame = Math.max(bestSame, s); else bestOther = Math.max(bestOther, s);
    }
    if (bestSame > -Infinity) pos.push(bestSame);
    if (bestOther > -Infinity) neg.push(bestOther);
  }
  return { pos, neg };
}

export function parseVector(text: string): number[] {
  return text.slice(1, -1).split(",").map(Number);
}

type Row = { id: string; entity_id: string; embedding: string; recognition: string | null };
type Queryable = { query: (text: string) => Promise<{ rows: Row[] }> };

export async function runCalibration(
  pool: Queryable, embedder: GeminiEmbed, maxEmbeds: number, log: (o: Record<string, unknown>) => void
): Promise<Summary> {
  const { rows } = await pool.query(
    `SELECT c.id, c.entity_id, c.embedding::text AS embedding,
            CASE WHEN cap.kind = 'image' THEN (
                   SELECT s.output->>'what' FROM caphub_v2.analysis_steps s
                   WHERE s.run_id = c.run_id AND s.step = 'vision' AND s.ok ORDER BY s.id DESC LIMIT 1)
                 ELSE COALESCE(cap.text, cap.url) END AS recognition
     FROM caphub_v2.capabilities c JOIN caphub_v2.captures cap ON cap.id = c.capture_id
     WHERE c.deleted_at IS NULL AND c.entity_id IS NOT NULL AND c.embedding IS NOT NULL
     ORDER BY c.created_at DESC, c.id`);
  const usable = rows.filter((r) => r.recognition !== null && r.recognition.trim() !== "");
  const picked = usable.slice(0, maxEmbeds);
  log({ liveCards: rows.length, withRecognitionText: usable.length, embedding: picked.length, maxEmbeds });

  const cards: CalibrationCard[] = [];
  for (let i = 0; i < picked.length; i += EMBED_BATCH) {
    const batch = picked.slice(i, i + EMBED_BATCH);
    const vectors = await embedder.embed(batch.map((r) => r.recognition!), "query");
    batch.forEach((r, j) => cards.push({ id: r.id, entityId: r.entity_id, docEmbedding: parseVector(r.embedding), queryEmbedding: vectors[j]! }));
  }
  const { pos, neg } = scoreCards(cards);
  const summary = summarize(pos, neg);
  log({ positives: pos.length, negatives: neg.length, positive: summary.positive, negative: summary.negative });
  for (const row of summary.table) log({ ...row });
  log({ recommendedThreshold: summary.recommended });
  return summary;
}

export function parseMaxEmbeds(argv: string[]): number {
  const i = argv.indexOf("--max-embeds");
  if (i === -1) return DEFAULT_MAX_EMBEDS;
  const n = Number(argv[i + 1]);
  if (!Number.isInteger(n) || n < 1) throw new Error("--max-embeds must be a positive integer");
  return n;
}

async function main() {
  const maxEmbeds = parseMaxEmbeds(process.argv.slice(2));
  const config = loadConfig(process.env, "script");
  if (!config.providers.geminiApiKey) throw new Error("GEMINI_API_KEY is required");
  const pool = createPool(config.databaseUrl);
  const log = (o: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), ...o })}\n`);
  try {
    await runCalibration(pool as unknown as Queryable, createGeminiEmbed({ apiKey: config.providers.geminiApiKey }), maxEmbeds, log);
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`calibrate-entity-threshold failed: ${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  });
}

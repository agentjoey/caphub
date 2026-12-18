import type { Pool, PoolClient } from "pg";
import { candidateSchema, normalizeCandidates, pilotExtractionSchema, type Candidate, type Extraction, type PilotExtraction } from "./card";
import { pilotVisionPrompt } from "./prompts";
import { recordStep } from "./steps";
import { jsonStringifyStripNul } from "../text/sanitize";

// The identification step both pipelines share (AJ-1849–1851 for pilot members, the owner's web
// captures since AJ-1853): which subject of a screenshot the analysis is about, whether to stop
// and ask, what to show as "identified", and the member's stop request.

type Queryable = Pick<Pool | PoolClient, "query">;

/** Longest identified label shown or stored. */
export const IDENTIFIED_LABEL_MAX = 80;

export function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** The image step's prompt and schema for an identification that may ask which subject is meant. */
export function identificationStep(note: string | null) {
  return { prompt: (ocrText: string) => pilotVisionPrompt(ocrText, note), schemaName: "pilot_extraction", schema: pilotExtractionSchema };
}

/** The run's stored choice (a candidate the member picked), or null. */
export async function loadRunChoice(db: Queryable, runId: string): Promise<Candidate | null> {
  const { rows } = await db.query<{ choice: unknown }>("SELECT choice FROM caphub_v2.analysis_runs WHERE id = $1", [runId]);
  const parsed = rows[0]?.choice != null ? candidateSchema.safeParse(rows[0].choice) : null;
  return parsed?.success ? parsed.data : null;
}

/**
 * Ends the run with CANCELLED when the member pressed 不是这个 / 停止 after seeing what it identified.
 * Also checked inside the final write transaction (after the lease lock on the run row), so a stop
 * accepted while the reason step ran still keeps the card out.
 */
export async function assertNotCancelled(db: Queryable, runId: string): Promise<void> {
  const { rows } = await db.query<{ cancel_requested: boolean }>(
    "SELECT cancel_requested FROM caphub_v2.analysis_runs WHERE id = $1", [runId]);
  if (rows[0]?.cancel_requested === true) throw coded("CANCELLED");
}

/**
 * A choice run reuses the capture's latest successful identification instead of paying for
 * another vision call; null when there is none or it no longer parses.
 */
export async function loadLatestIdentification(db: Queryable, captureId: string): Promise<PilotExtraction | null> {
  return readLatestIdentification(db, captureId);
}

/**
 * {@link loadLatestIdentification} for a run that goes on to use it: also records it as this
 * run's own (free) vision step, so the run's stage display moves past 看图 like any other run.
 */
export async function reuseIdentification(db: Queryable, runId: string, captureId: string): Promise<PilotExtraction | null> {
  const found = await readLatestIdentification(db, captureId);
  if (found) await recordStep(db, { runId, step: "vision", provider: "reused", model: "reused", attempt: 1, durationMs: 0, ok: true, output: found });
  return found;
}

async function readLatestIdentification(db: Queryable, captureId: string): Promise<PilotExtraction | null> {
  const { rows } = await db.query<{ output: unknown }>(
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
export function focusOf(extraction: PilotExtraction): { candidates: Candidate[]; focus: Candidate | null; needsChoice: boolean } {
  const candidates = normalizeCandidates(extraction.candidates);
  const { focus } = extraction;
  if (candidates.length < 2) return { candidates, focus: null, needsChoice: false };
  if (focus !== null && focus >= 0 && focus < candidates.length) return { candidates, focus: candidates[focus], needsChoice: false };
  return { candidates, focus: null, needsChoice: true };
}

/** What was identified, for the "认出来是" display: the focus, else the subject, else the extraction's what. */
export function labelOf(focus: Candidate | null, extraction: Extraction | null): string {
  const pilot = extraction as Partial<PilotExtraction> | null;
  const label = (focus?.name ?? (pilot?.subject?.trim() || extraction?.what || "")).trim();
  const chars = Array.from(label);
  return chars.length > IDENTIFIED_LABEL_MAX ? `${chars.slice(0, IDENTIFIED_LABEL_MAX).join("")}…` : label;
}

/** Stores the candidates on a run about to end NEEDS_CHOICE, and marks the capture multi-subject. */
export async function recordCandidates(db: Queryable, runId: string, captureId: string, candidates: Candidate[]): Promise<void> {
  await db.query("UPDATE caphub_v2.analysis_runs SET candidates = $2::jsonb WHERE id = $1", [runId, jsonStringifyStripNul(candidates)]);
  await db.query("UPDATE caphub_v2.captures SET subject_count = $2 WHERE id = $1", [captureId, candidates.length]);
}

/** Marks a capture whose image shows several subjects side by side (kept out of others' exact matches). */
export async function recordSubjectCount(db: Queryable, captureId: string, count: number): Promise<void> {
  await db.query("UPDATE caphub_v2.captures SET subject_count = $2 WHERE id = $1", [captureId, count]);
}

/**
 * AJ-1853: the owner's existing card for a capture, and the subject chosen for it (the choice of
 * the run that wrote it). A rerun keeps that subject and never stops to ask again.
 */
export async function loadOwnerCardChoice(db: Queryable, captureId: string): Promise<{ hasCard: boolean; choice: Candidate | null }> {
  const { rows } = await db.query<{ choice: unknown }>(
    `SELECT r.choice FROM caphub_v2.capabilities cb
       LEFT JOIN caphub_v2.analysis_runs r ON r.id = cb.run_id
      WHERE cb.capture_id = $1`,
    [captureId]
  );
  if (!rows[0]) return { hasCard: false, choice: null };
  const parsed = rows[0].choice != null ? candidateSchema.safeParse(rows[0].choice) : null;
  return { hasCard: true, choice: parsed?.success ? parsed.data : null };
}

/** Stores what the run identified, for the web's "认出来是" line (AJ-1853). Best effort: never throws. */
export async function recordIdentified(db: Queryable, runId: string, label: string): Promise<void> {
  try {
    await db.query("UPDATE caphub_v2.analysis_runs SET identified_label = $2 WHERE id = $1", [runId, label]);
  } catch (error) {
    console.warn(JSON.stringify({ runId, recordIdentifiedFailed: error instanceof Error ? error.message : String(error) }));
  }
}

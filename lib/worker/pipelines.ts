import type { Pool } from "pg";
import { runPilotPipeline, type PilotDeps } from "../analysis/pilot";
import { createPipelineDeps, runPipeline, type PipelineDeps } from "../analysis/pipeline";
import type { Config, Pipeline } from "../config";
import { OWNER_MEMBER_ID } from "../members/members";
import type { Lease } from "../queue/runs";
import type { ObjectStore } from "../storage/s3";

export interface WorkerPipelines {
  minimax: PipelineDeps;
  mixed?: PipelineDeps;
  minimax_tavily?: PipelineDeps;
}

/**
 * Builds the pipeline dependency sets the worker can run a lease against.
 * `minimax` deps are always available. `mixed` and `minimax_tavily` deps are built only
 * when a Tavily API key is configured, since `createPipelineDeps` requires one for both;
 * without a key, they are simply left unavailable.
 */
export function buildWorkerPipelines(config: Config, pool: Pool, objects: ObjectStore): WorkerPipelines {
  const minimax = createPipelineDeps(config, pool, objects, "minimax");
  const mixed = config.providers.tavilyApiKey ? createPipelineDeps(config, pool, objects, "mixed") : undefined;
  const minimax_tavily = config.providers.tavilyApiKey ? createPipelineDeps(config, pool, objects, "minimax_tavily") : undefined;
  return { minimax, mixed, minimax_tavily };
}

/** Selects the deps for a lease's pipeline, or undefined if that pipeline has no deps this run. */
export function selectPipelineDeps(pipelines: WorkerPipelines, pipeline: Pipeline): PipelineDeps | undefined {
  if (pipeline === "mixed") return pipelines.mixed;
  if (pipeline === "minimax_tavily") return pipelines.minimax_tavily;
  return pipelines.minimax;
}

/**
 * Routes an analysis lease by the capture's member: the owner's captures run the existing
 * `runPipeline` unchanged; a pilot member's run `runPilotPipeline` (A1-2). `runners` is a test seam.
 */
export async function runAnalysisLease(
  deps: PipelineDeps, lease: Lease, signal: AbortSignal,
  thresholds: { query: number | null; doc: number; onIdentified?: PilotDeps["onIdentified"] },
  runners: { owner: typeof runPipeline; pilot: typeof runPilotPipeline } = { owner: runPipeline, pilot: runPilotPipeline }
): Promise<unknown> {
  const row = (await deps.pool.query<{ member_id: string }>(
    "SELECT member_id FROM caphub_v2.captures WHERE id = $1", [lease.captureId])).rows[0];
  if (!row) throw Object.assign(new Error("CAPTURE_NOT_FOUND"), { code: "CAPTURE_NOT_FOUND" });
  if (row.member_id === OWNER_MEMBER_ID) return runners.owner(deps, lease, signal);
  return runners.pilot({
    ...deps, queryThreshold: thresholds.query, docThreshold: thresholds.doc,
    ...(thresholds.onIdentified ? { onIdentified: thresholds.onIdentified } : {})
  }, lease, signal);
}

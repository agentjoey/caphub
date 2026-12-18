import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import type { Config } from "../config";
import type { Lease } from "../queue/runs";
import type { ObjectStore } from "../storage/s3";
import type { PipelineDeps } from "../analysis/pipeline";
import { buildWorkerPipelines, runAnalysisLease, selectPipelineDeps } from "./pipelines";
import { runTick } from "./tick";

function config(tavilyApiKey?: string): Config {
  return {
    databaseUrl: "postgres://x",
    s3: { endpoint: "https://x", region: "auto", accessKeyId: "a", secretAccessKey: "b", bucket: "bucket" },
    providers: { minimaxApiKey: "m", deepseekApiKey: "d", tavilyApiKey },
    telegram: { enabled: false },
    access: { aud: "aud", teamDomain: "team" },
    pipeline: "minimax",
    verdictAutoThreshold: 0.8,
    entityMatchDocThreshold: 0.96,
    entityMatchQueryThreshold: null,
    pilotMaxMembers: 50,
    pilotDailyLimit: 20, pilotDailyQuestions: 20,
    analysisEnabled: true,
    retentionEnabled: true,
    geminiVideoModel: "gemini-3.8-flash"
  };
}

const pool = {} as Pool;
const objects = {} as ObjectStore;

describe("buildWorkerPipelines", () => {
  it("always builds minimax deps and leaves mixed/minimax_tavily unavailable without a Tavily key", () => {
    const pipelines = buildWorkerPipelines(config(undefined), pool, objects);
    expect(pipelines.minimax).toBeDefined();
    expect(pipelines.mixed).toBeUndefined();
    expect(pipelines.minimax_tavily).toBeUndefined();
  });

  it("builds mixed and minimax_tavily deps when a Tavily key is configured", () => {
    const pipelines = buildWorkerPipelines(config("tavily-key"), pool, objects);
    expect(pipelines.mixed).toBeDefined();
    expect(pipelines.minimax_tavily).toBeDefined();
  });
});

describe("selectPipelineDeps", () => {
  it("selects deps by lease pipeline, or undefined when that pipeline is unavailable", () => {
    const pipelines = buildWorkerPipelines(config(undefined), pool, objects);
    expect(selectPipelineDeps(pipelines, "minimax")).toBe(pipelines.minimax);
    expect(selectPipelineDeps(pipelines, "mixed")).toBeUndefined();
    expect(selectPipelineDeps(pipelines, "minimax_tavily")).toBeUndefined();
  });

  it("selects minimax_tavily deps when available", () => {
    const pipelines = buildWorkerPipelines(config("tavily-key"), pool, objects);
    expect(selectPipelineDeps(pipelines, "minimax_tavily")).toBe(pipelines.minimax_tavily);
  });
});

describe("a lease whose pipeline has no deps", () => {
  it("finishes failed with PIPELINE_UNAVAILABLE through runTick", async () => {
    const pipelines = buildWorkerPipelines(config(undefined), pool, objects);
    const lease: Lease = { runId: "run_1", captureId: "cap_1", pipeline: "mixed", ownerToken: "t" };
    const finished: unknown[] = [];
    const queue = {
      claim: async () => lease,
      heartbeat: async () => true,
      finish: async (_l: unknown, o: unknown) => { finished.push(o); return true; }
    };
    const run = (l: Lease) => {
      const deps = selectPipelineDeps(pipelines, l.pipeline);
      if (!deps) throw Object.assign(new Error(`no pipeline deps available for '${l.pipeline}'`), { code: "PIPELINE_UNAVAILABLE" });
      return Promise.resolve(deps);
    };
    await runTick({ queue, run, clock: () => new Date(), ownerToken: () => "t" }, new AbortController().signal);
    expect(finished).toEqual([{ state: "failed", errorCode: "PIPELINE_UNAVAILABLE", errorMessage: "no pipeline deps available for 'mixed'" }]);
  });
});

describe("runAnalysisLease", () => {
  const lease: Lease = { runId: "run_1", captureId: "cap_1", pipeline: "mixed", ownerToken: "t" };
  const signal = new AbortController().signal;
  function depsFor(memberId: string | null) {
    const queries: Array<{ text: string; values: unknown[] }> = [];
    const d = {
      pool: { query: async (text: string, values: unknown[]) => { queries.push({ text, values }); return { rows: memberId ? [{ member_id: memberId }] : [] }; } }
    } as unknown as PipelineDeps;
    const runners = { owner: vi.fn(async () => ({ capabilityId: "cab_1", verdict: "keep" })), pilot: vi.fn(async () => ({ entityId: "ent_1", itemId: "itm_1", method: "new" as const })) };
    return { d, queries, runners };
  }

  it("runs the owner's captures through runPipeline unchanged", async () => {
    const { d, queries, runners } = depsFor("mem_owner");
    await expect(runAnalysisLease(d, lease, signal, { query: 0.8, doc: 0.96 }, runners)).resolves.toEqual({ capabilityId: "cab_1", verdict: "keep" });
    expect(queries[0].values).toEqual(["cap_1"]);
    expect(runners.owner).toHaveBeenCalledWith(d, lease, signal);
    expect(runners.pilot).not.toHaveBeenCalled();
  });

  it("runs a pilot member's captures through runPilotPipeline with the query and doc thresholds", async () => {
    const { d, runners } = depsFor("mem_pilot");
    await runAnalysisLease(d, lease, signal, { query: null, doc: 0.96 }, runners);
    expect(runners.owner).not.toHaveBeenCalled();
    expect(runners.pilot).toHaveBeenCalledWith({ ...d, queryThreshold: null, docThreshold: 0.96 }, lease, signal);
  });

  it("passes the identified hook to the pilot runner only (AJ-1850)", async () => {
    const onIdentified = vi.fn(async () => {});
    const pilot = depsFor("mem_pilot");
    await runAnalysisLease(pilot.d, lease, signal, { query: null, doc: 0.96, onIdentified }, pilot.runners);
    expect(pilot.runners.pilot).toHaveBeenCalledWith({ ...pilot.d, queryThreshold: null, docThreshold: 0.96, onIdentified }, lease, signal);
    const owner = depsFor("mem_owner");
    await runAnalysisLease(owner.d, lease, signal, { query: null, doc: 0.96, onIdentified }, owner.runners);
    expect(owner.runners.owner).toHaveBeenCalledWith(owner.d, lease, signal);
  });

  it("fails with CAPTURE_NOT_FOUND when the capture is gone", async () => {
    const { d, runners } = depsFor(null);
    await expect(runAnalysisLease(d, lease, signal, { query: null, doc: 0.96 }, runners)).rejects.toMatchObject({ code: "CAPTURE_NOT_FOUND" });
    expect(runners.owner).not.toHaveBeenCalled();
    expect(runners.pilot).not.toHaveBeenCalled();
  });
});

import { describe, expect, it, vi } from "vitest";
import type { CanonicalResult } from "./canonical";
import { runPilotPipeline, type PilotDeps } from "./pilot";

const publicCard = {
  hook: "一句话说明", does: [{ trigger: "你说 A", result: "它做 B" }, { trigger: "你说 C", result: "它做 D" }, { trigger: "你说 E", result: "它做 F" }],
  verified: ["官方仓库在 GitHub"], good_for: ["新手"], not_for: ["专家"], setup: "ready", cautions: [], usage: []
};
const card = {
  title: "Foo 工具（SKL-0157）", type: "skill", summary: "与 SKL-0157 类似的 s",
  summary_points: [{ label: "l1", text: "像 TOL-0012" }, { label: "l2", text: "t2" }, { label: "l3", text: "t3" }],
  signals: ["a", "b"], suggested_verdict: "keep", suggested_reason: "r",
  confidence: 0.9, usage: "integrate", playbook: { kind: "integrate", install: [], repo: null }, tags: ["x"],
  source_url: "https://github.com/acme/widget",
  scenarios: ["coding"], score: 4, score_reason: "r", source_facts: {}, overlap: { relation: "none", target: null, reason: "" },
  public_card: publicCard, ai_related: true
};
const extraction = { what: "a widget tool", visible_text: "", commands: [], prompts: [], source_hints: [] as string[], questions: [] };

const YOUTUBE_URL = "https://youtu.be/tYvu6IpSfiM";
const LEASE = { runId: "run_p", captureId: "cap_p", pipeline: "mixed" as const, ownerToken: "t" };

type Kind = "image" | "text" | "url" | "video";

function deps(kind: Kind, opts: {
  queryThreshold?: number | null;
  forceNew?: boolean; rejectEntityId?: string | null;
  /** Entities this member already rejected for this capture (entity_mismatches rows). */
  priorRejected?: string[];
  /** Entity matchExact finds. */
  exact?: string | null;
  /** anchor → entity id, as entity_anchors would hold them (live entities only). */
  anchorHits?: Record<string, string>;
  vector?: { id: string; score: number } | null;
  /** Throws for a vector query when this returns true. */
  vectorThrows?: (values: unknown[]) => boolean;
  /** embedDocument's result; null = no embedding. */
  embedDocumentResult?: number[] | null;
  embedQueryResult?: number[] | null;
  extractionValue?: unknown;
  /** saveMemberItem's re-read returns an item for this other capture. */
  otherItemCapture?: string;
  /** saveMemberItem's re-read finds nothing (capture not the member's). */
  notOwned?: boolean;
  /** The capture's own item was deleted by the member: only the unfiltered capture lookup finds it. */
  deletedItem?: boolean;
  /** Entity row returned by the stale-facts lookup; undefined = fresh / no source_url. */
  staleEntity?: { source_url: string; source_facts: Record<string, unknown> | null };
  canonical?: CanonicalResult;
  canonicalThrows?: boolean;
  /** fetchCanonical waits for this before answering. */
  canonicalGate?: Promise<void>;
  text?: string;
  /** Overrides the reason step's card. */
  reasonCard?: unknown;
  /** The run's choice column (AJ-1849). */
  choice?: unknown;
  /** The capture's latest ok vision step output (AJ-1849 reuse); undefined = none. */
  storedVision?: unknown;
  /** cancel_requested answers, in order of the checks; missing = false (AJ-1850). */
  cancelChecks?: boolean[];
  note?: string | null;
} = {}) {
  let cancelCheck = 0;
  const calls: string[] = [];
  const sql: Array<{ text: string; values: unknown[]; client?: boolean }> = [];
  let reasonPromptSeen = "";
  let visionPromptSeen = "";
  let visionSchemaName = "";
  let searchQuerySeen = "";
  let reasonSchemaName = "";
  let embedDocumentText = "";
  const query = async (text: string, values: unknown[] = []) => {
    sql.push({ text, values });
    if (text.includes("FROM caphub_v2.analysis_runs") && text.includes("FOR UPDATE")) return { rows: [{ id: LEASE.runId }] };
    if (text.includes("FROM caphub_v2.analysis_runs") && text.includes("clock_timestamp")) return { rows: [{ lease_active: true }] };
    if (text.startsWith("SELECT kind, object_key")) {
      return {
        rows: [{
          kind: kind === "video" ? "url" : kind,
          object_key: kind === "image" ? "sha256/aa/" + "a".repeat(64) : null,
          mime_type: kind === "image" ? "image/png" : null,
          text: kind === "text" ? (opts.text ?? "看看 https://github.com/acme/widget") : null,
          url: kind === "url" ? "https://example.com/a" : kind === "video" ? YOUTUBE_URL : null,
          member_id: "mem_p", dedupe_key: "dk_1", note: opts.note ?? null
        }]
      };
    }
    if (text.startsWith("SELECT force_new, reject_entity_id")) {
      return { rows: [{ force_new: opts.forceNew ?? false, reject_entity_id: opts.rejectEntityId ?? null, choice: opts.choice ?? null }] };
    }
    if (text.startsWith("SELECT choice FROM caphub_v2.analysis_runs")) return { rows: [{ choice: opts.choice ?? null }] };
    if (text.startsWith("SELECT cancel_requested")) {
      return { rows: [{ cancel_requested: opts.cancelChecks?.[cancelCheck++] ?? false }] };
    }
    if (text.includes("FROM caphub_v2.analysis_steps s")) {
      return { rows: opts.storedVision === undefined ? [] : [{ output: opts.storedVision }] };
    }
    if (text.startsWith("SELECT rejected_entity_id FROM caphub_v2.entity_mismatches")) {
      return { rows: (opts.priorRejected ?? []).map((rejected_entity_id) => ({ rejected_entity_id })) };
    }
    if (text.includes("c.dedupe_key = $1")) return { rows: opts.exact ? [{ entity_id: opts.exact }] : [] };
    if (text.includes("FROM caphub_v2.entity_anchors a")) {
      const wanted = values[0] as string[];
      const exclude = values[1] as string[];
      return {
        rows: Object.entries(opts.anchorHits ?? {})
          .filter(([anchor, id]) => wanted.includes(anchor) && !exclude.includes(id))
          .map(([anchor, entity_id]) => ({ anchor, entity_id }))
      };
    }
    if (text.includes("1 - (e.embedding <=> $1::vector)")) {
      if (opts.vectorThrows && opts.vectorThrows(values)) throw new Error("vector query failed");
      const exclude = values[1] as string[];
      return { rows: opts.vector && !exclude.includes(opts.vector.id) ? [opts.vector] : [] };
    }
    if (text.startsWith("SELECT slug, label_zh, label_en, keywords FROM caphub_v2.scenarios")) {
      return { rows: [{ slug: "coding", label_zh: "编程", label_en: "Coding", keywords: ["code"] }] };
    }
    if (text.includes("FROM caphub_v2.member_items mi")) {
      if (opts.notOwned) return { rows: [] };
      if (opts.deletedItem && text.includes("mi.deleted_at IS NULL")) return { rows: [] };
      return {
        rows: [{
          id: opts.otherItemCapture ? "itm_other" : "itm_1", entityId: values[1], captureId: opts.otherItemCapture ?? values[2],
          createdAt: new Date(), title: "t", type: "skill", card: {}
        }]
      };
    }
    if (text.startsWith("SELECT source_url, source_facts FROM caphub_v2.entities")) return { rows: opts.staleEntity ? [opts.staleEntity] : [] };
    return { rows: [] };
  };
  const pool = {
    query: (text: string, values: unknown[] = []) => query(text, values),
    connect: async () => ({
      query: (text: string, values: unknown[] = []) => { const r = query(text, values); sql[sql.length - 1].client = true; return r; },
      release: () => {}
    })
  };
  const d: PilotDeps = {
    pool: pool as never,
    objects: { get: async () => new Uint8Array([1]) } as never,
    vision: { provider: "minimax", model: "m", invoke: async (input: { prompt: string; schemaName: string }) => { calls.push("vision"); visionPromptSeen = input.prompt; visionSchemaName = input.schemaName; return { value: opts.extractionValue ?? extraction, usage: { inputTokens: 1, outputTokens: 1 } }; } },
    video: { provider: "gemini", model: "v", invoke: async () => { calls.push("video"); return { value: extraction, usage: { inputTokens: 1, outputTokens: 1 } }; } },
    search: { provider: "tavily", model: "s", search: async (q: string) => { calls.push("search"); searchQuerySeen = q; return { value: { sources: [] }, usage: { inputTokens: 0, outputTokens: 0 } }; } },
    reason: {
      provider: "deepseek", model: "d",
      invoke: async (input: { prompt: string; schemaName: string }) => { calls.push("reason"); reasonPromptSeen = input.prompt; reasonSchemaName = input.schemaName; return { value: opts.reasonCard ?? card, usage: { inputTokens: 1, outputTokens: 1 } }; }
    },
    material: {
      ocr: async () => "",
      fetch: kind === "url"
        ? (async () => new Response("page body https://github.com/other/thing", { status: 200, headers: { "content-type": "text/plain" } })) as typeof fetch
        : kind === "video"
          ? (async () => new Response(JSON.stringify({ items: [{ snippet: { title: "v", channelTitle: "c", publishedAt: "2026-09-20T00:00:00Z", description: "" }, contentDetails: { duration: "PT5M" } }] }), { status: 200, headers: { "content-type": "application/json" } })) as typeof fetch
          : undefined,
      youtubeApiKey: "yt"
    },
    threshold: 0.8,
    embedQuery: async () => { calls.push("embedQuery"); return opts.embedQueryResult ?? [0.1, 0.2]; },
    embedDocument: async (text: string) => { calls.push("embedDocument"); embedDocumentText = text; return opts.embedDocumentResult === undefined ? [0.3, 0.4] : opts.embedDocumentResult; },
    docThreshold: 0.96,
    queryThreshold: opts.queryThreshold ?? null,
    fetchCanonical: async () => {
      calls.push("fetchCanonical");
      await opts.canonicalGate;
      if (opts.canonicalThrows) throw new Error("network down");
      return opts.canonical ?? null;
    }
  };
  return {
    d, calls, sql, reasonPrompt: () => reasonPromptSeen, reasonSchemaName: () => reasonSchemaName, embedDocumentText: () => embedDocumentText,
    visionPrompt: () => visionPromptSeen, visionSchemaName: () => visionSchemaName, searchQuery: () => searchQuerySeen
  };
}

async function withPng(d: PilotDeps) {
  const sharp = (await import("sharp")).default;
  const png = new Uint8Array(await sharp({ create: { width: 1, height: 1, channels: 3, background: "#fff" } }).png().toBuffer());
  d.objects = { get: async () => png } as never;
}

const run = (d: PilotDeps) => runPilotPipeline(d, LEASE, new AbortController().signal);
/** Lets the fire-and-forget source-facts refresh run to completion. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const find = (sql: Array<{ text: string; values: unknown[]; client?: boolean }>, needle: string) => sql.filter((q) => q.text.includes(needle));
const MODEL_CALLS = ["vision", "video", "search", "reason", "embedQuery", "embedDocument"];

describe("runPilotPipeline", () => {
  it("exact match: reuses the entity without any model call and records method + verification in one transaction", async () => {
    const { d, calls, sql } = deps("image", { exact: "ent_same", queryThreshold: 0.8 });
    await withPng(d);
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_same", itemId: "itm_1", method: "exact" });
    expect(calls.filter((c) => MODEL_CALLS.includes(c))).toEqual([]);
    const insert = find(sql, "INSERT INTO caphub_v2.member_items")[0];
    expect(insert.values).toEqual(["mem_p", expect.stringMatching(/^itm_/), "ent_same", "cap_p", "exact", null]);
    const ver = find(sql, "INSERT INTO caphub_v2.verification_events")[0];
    expect(ver.values).toEqual(["mem_p", "ent_same", "cap_p"]);
    const tx = sql.filter((q) => q.client).map((q) => q.text.includes("member_items (") ? "save"
      : q.text.includes("FROM caphub_v2.member_items mi") ? "reread"
      : q.text.includes("verification_events") ? "verify"
      : q.text.includes("FOR UPDATE") ? "lease-lock" : q.text.includes("clock_timestamp") ? "lease-check" : q.text);
    expect(tx).toEqual(["BEGIN", "lease-lock", "lease-check", "save", "reread", "verify", "lease-check", "COMMIT"]);
  });

  it("anchor match: only the vision call runs; search and reason are skipped", async () => {
    const { d, calls } = deps("image", {
      extractionValue: { ...extraction, source_hints: ["repo: github.com/acme/widget"] },
      anchorHits: { "github:acme/widget": "ent_a" }
    });
    await withPng(d);
    const out = await run(d);
    expect(out.method).toBe("anchor");
    expect(out.entityId).toBe("ent_a");
    expect(calls).toEqual(["vision"]);
  });

  it("vector match (threshold set): embeds the identification text, skips search and reason, stores the score", async () => {
    const { d, calls, sql } = deps("text", { text: "a note about some tool", queryThreshold: 0.8, vector: { id: "ent_v", score: 0.91 } });
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_v", itemId: "itm_1", method: "vector" });
    expect(calls).toEqual(["embedQuery"]);
    const vectorQuery = find(sql, "1 - (e.embedding <=> $1::vector)")[0];
    expect(vectorQuery.values).toEqual(["[0.1,0.2]", []]);
    expect(find(sql, "entity_mismatches")).toEqual([]);
    const insert = find(sql, "INSERT INTO caphub_v2.member_items")[0];
    expect(insert.values.slice(4)).toEqual(["vector", 0.91]);
  });

  it("miss: runs vision, search and reason with no owner library context, then creates the entity in the same transaction as the item", async () => {
    const { d, calls, sql, reasonPrompt, reasonSchemaName, embedDocumentText } = deps("image", {
      extractionValue: { ...extraction, source_hints: ["https://example.org/tool/page"] }
    });
    await withPng(d);
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(out.entityId).toMatch(/^ent_/);
    expect(calls).toEqual(["vision", "search", "reason", "embedDocument"]);
    expect(reasonPrompt()).not.toContain("SKL-");
    expect(reasonPrompt()).not.toContain("库里已有的相似能力");
    expect(reasonSchemaName()).toBe("pilot_card");
    // Owner library is never read: the only capabilities references are match.ts's liveness checks.
    for (const q of find(sql, "caphub_v2.capabilities")) {
      for (const use of q.text.matchAll(/caphub_v2\.capabilities\s+(\w+\s+\w+\s+\w+\.\w+)/g)) {
        expect(["lc WHERE lc.entity_id", "k ON k.capture_id"]).toContain(use[1].replace(/\s+/g, " "));
      }
    }
    expect(find(sql, "caphub_v2.tags")).toEqual([]);

    const entity = find(sql, "INSERT INTO caphub_v2.entities")[0];
    expect(entity.client).toBe(true);
    expect(entity.values[0]).toBe(out.entityId);
    expect(entity.values[1]).toBe("Foo 工具");
    expect(entity.values[4]).toBe("与 类似的 s");
    expect(String(entity.values[5])).not.toContain("TOL-");
    expect(JSON.parse(String(entity.values[3]))).toEqual({ public_card: { ...publicCard, ai_related: true }, prompt_unresolved: 0 });
    expect(entity.values[8]).toBe("https://github.com/acme/widget");
    expect(entity.values[10]).toBe("[0.3,0.4]");
    expect(embedDocumentText()).toContain("Foo 工具");
    expect(embedDocumentText()).toContain("编程");
    const anchors = find(sql, "INSERT INTO caphub_v2.entity_anchors").map((q) => q.values[0]);
    expect(anchors).toEqual(["url:example.org/tool/page", "github:acme/widget"]);
    const insert = find(sql, "INSERT INTO caphub_v2.member_items")[0];
    expect(insert.client).toBe(true);
    expect(insert.values.slice(2)).toEqual([out.entityId, "cap_p", "new", null]);
    expect(find(sql, "INSERT INTO caphub_v2.verification_events")[0].values).toEqual(["mem_p", out.entityId, "cap_p"]);
    expect(find(sql, "entity_mismatches")).toEqual([]);
    // Same transaction: one BEGIN/COMMIT around entity + item + verification.
    expect(sql.filter((q) => q.text === "BEGIN")).toHaveLength(1);
  });

  it("miss: the reason prompt is the pilot prompt, not the owner one", async () => {
    const { d, reasonPrompt } = deps("text", { text: "一个新工具" });
    await run(d);
    expect(reasonPrompt()).toContain("ai_related");
    expect(reasonPrompt()).toContain("public_card");
    expect(reasonPrompt()).not.toContain("库里没有相似能力");
  });

  it("not AI related: fails with NOT_AI_RELATED before any embedding or write", async () => {
    const { d, calls, sql } = deps("image", { reasonCard: { ...card, ai_related: false } });
    await withPng(d);
    await expect(run(d)).rejects.toMatchObject({ code: "NOT_AI_RELATED" });
    expect(calls).toEqual(["vision", "search", "reason"]);
    for (const table of ["entities", "entity_anchors", "member_items", "verification_events"]) {
      expect(find(sql, `INSERT INTO caphub_v2.${table}`)).toEqual([]);
    }
    expect(sql.some((q) => q.text === "BEGIN")).toBe(false);
  });

  it("forced re-run that is not AI related: soft-deletes the member's item for this capture, then fails with NOT_AI_RELATED", async () => {
    const { d, calls, sql } = deps("image", { forceNew: true, rejectEntityId: "ent_old", queryThreshold: 0.8, reasonCard: { ...card, ai_related: false } });
    await withPng(d);
    await expect(run(d)).rejects.toMatchObject({ code: "NOT_AI_RELATED" });
    expect(calls).toEqual(["vision", "search", "reason"]);
    const del = find(sql, "UPDATE caphub_v2.member_items SET deleted_at = now()");
    expect(del).toHaveLength(1);
    expect(del[0].values).toEqual([LEASE.captureId, "mem_p"]);
    for (const table of ["entities", "entity_anchors", "member_items", "verification_events"]) {
      expect(find(sql, `INSERT INTO caphub_v2.${table}`)).toEqual([]);
    }
  });

  it("a failing pre-analysis vector match only warns and falls through to the full analysis", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { d, calls, sql } = deps("text", {
      text: "a note about some tool", queryThreshold: 0.8, vectorThrows: (values) => values[0] === "[0.1,0.2]"
    });
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(calls).toEqual(["embedQuery", "search", "reason", "embedDocument"]);
    expect(find(sql, "1 - (e.embedding <=> $1::vector)").map((q) => q.values[0])).toEqual(["[0.1,0.2]", "[0.3,0.4]"]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("pre-analysis vector match failed"));
    warn.mockRestore();
  });

  it("does not call embedQuery when the query threshold is null", async () => {
    const { d, calls } = deps("text", { text: "a note about some tool", queryThreshold: null });
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(calls).not.toContain("embedQuery");
    expect(calls).toEqual(["search", "reason", "embedDocument"]);
  });

  it("force_new: skips exact and vector matching, ignores the rejected entity's anchor, re-points the item and resolves the mismatch", async () => {
    const { d, calls, sql } = deps("text", {
      forceNew: true, rejectEntityId: "ent_old", exact: "ent_old", queryThreshold: 0.8, vector: { id: "ent_old", score: 0.99 },
      anchorHits: { "github:acme/widget": "ent_old" }
    });
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(out.entityId).not.toBe("ent_old");
    expect(find(sql, "c.dedupe_key = $1")).toEqual([]);
    // Only the post-analysis card-to-card check runs, and it excludes the rejected entity.
    const vectorQueries = find(sql, "1 - (e.embedding <=> $1::vector)");
    expect(vectorQueries).toHaveLength(1);
    expect(vectorQueries[0].values[1]).toEqual(["ent_old"]);
    expect(calls).not.toContain("embedQuery");
    expect(find(sql, "FROM caphub_v2.entity_anchors a")[0].values).toEqual([["github:acme/widget"], ["ent_old"]]);
    const rejected = find(sql, "SELECT rejected_entity_id FROM caphub_v2.entity_mismatches")[0];
    expect(rejected.text).toContain("WHERE capture_id = $1 AND member_id = $2");
    expect(rejected.values).toEqual(["cap_p", "mem_p"]);
    const insert = find(sql, "INSERT INTO caphub_v2.member_items")[0];
    expect(insert.text).toContain("ON CONFLICT (capture_id) DO UPDATE");
    expect(insert.text).not.toContain("deleted_at = NULL");
    expect(insert.values[2]).toBe(out.entityId);
    const resolved = find(sql, "UPDATE caphub_v2.entity_mismatches")[0];
    expect(resolved.client).toBe(true);
    expect(resolved.values).toEqual([out.entityId, "cap_p", "mem_p"]);
  });

  it("force_new: excludes every entity this member rejected for the capture, not only the last one", async () => {
    const { d, sql } = deps("text", {
      forceNew: true, rejectEntityId: "ent_second", priorRejected: ["ent_first", "ent_second"],
      anchorHits: { "github:acme/widget": "ent_first" }
    });
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(out.entityId).not.toBe("ent_first");
    expect(find(sql, "FROM caphub_v2.entity_anchors a")[0].values[1]).toEqual(["ent_first", "ent_second"]);
  });

  it("force_new: an anchor to a different entity still matches and resolves the mismatch to it", async () => {
    const { d, calls, sql } = deps("text", {
      forceNew: true, rejectEntityId: "ent_old", anchorHits: { "github:acme/widget": "ent_b" }
    });
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_b", itemId: "itm_1", method: "anchor" });
    expect(calls).toEqual([]);
    expect(find(sql, "UPDATE caphub_v2.entity_mismatches")[0].values).toEqual(["ent_b", "cap_p", "mem_p"]);
  });

  it("force_new: when the member already collects the new entity through another capture, retires this capture's item and still moves the verification", async () => {
    const { d, sql } = deps("text", {
      forceNew: true, rejectEntityId: "ent_old", anchorHits: { "github:acme/widget": "ent_b" }, otherItemCapture: "cap_other"
    });
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_b", itemId: "itm_other", method: "anchor" });
    const retire = find(sql, "UPDATE caphub_v2.member_items SET deleted_at = now()")[0];
    expect(retire.client).toBe(true);
    expect(retire.values).toEqual(["cap_p", "mem_p"]);
    expect(find(sql, "INSERT INTO caphub_v2.verification_events")[0].values).toEqual(["mem_p", "ent_b", "cap_p"]);
  });

  it("force_new: a deleted item stays deleted, but the verification and the mismatch still move", async () => {
    const { d, sql } = deps("text", {
      forceNew: true, rejectEntityId: "ent_old", anchorHits: { "github:acme/widget": "ent_b" }, deletedItem: true
    });
    const out = await run(d);
    expect(out).toMatchObject({ entityId: "ent_b", itemId: "itm_1" });
    expect(find(sql, "INSERT INTO caphub_v2.verification_events")[0].values).toEqual(["mem_p", "ent_b", "cap_p"]);
    expect(find(sql, "UPDATE caphub_v2.entity_mismatches")[0].values).toEqual(["ent_b", "cap_p", "mem_p"]);
  });

  it("non-forced run: attaching still revives a deleted item", async () => {
    const { d, sql } = deps("text", {});
    await run(d);
    const insert = find(sql, "INSERT INTO caphub_v2.member_items")[0];
    expect(insert.text).toContain("deleted_at = NULL");
  });

  it("fails with CAPTURE_NOT_FOUND when the capture is not the member's", async () => {
    const { d } = deps("text", { exact: "ent_same", notOwned: true });
    await expect(run(d)).rejects.toMatchObject({ code: "CAPTURE_NOT_FOUND" });
  });

  it("refreshes stale source facts after a hit, merging the canonical repo facts", async () => {
    const { d, calls, sql } = deps("text", {
      exact: "ent_same",
      staleEntity: { source_url: "https://github.com/acme/widget", source_facts: { license: "MIT", stars: 1 } },
      canonical: { kind: "repo", url: "https://github.com/acme/widget", title: "w", text: "", facts: { repo_url: "https://github.com/acme/widget", stars: 42 } }
    });
    const out = await run(d);
    expect(out.method).toBe("exact");
    await settle();
    expect(calls).toEqual(["fetchCanonical"]);
    const lookup = find(sql, "SELECT source_url, source_facts FROM caphub_v2.entities")[0];
    expect(lookup.values).toEqual(["ent_same", 30]);
    const update = find(sql, "UPDATE caphub_v2.entities SET source_facts")[0];
    expect(update.client).toBeUndefined();
    const facts = JSON.parse(String(update.values[1]));
    expect(facts).toMatchObject({ license: "MIT", stars: 42, repo_url: "https://github.com/acme/widget" });
    expect(facts.as_of).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("a failing source-facts refresh does not affect the result", async () => {
    const { d, calls, sql } = deps("text", {
      exact: "ent_same", staleEntity: { source_url: "https://github.com/acme/widget", source_facts: null }, canonicalThrows: true
    });
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_same", itemId: "itm_1", method: "exact" });
    await settle();
    expect(calls).toEqual(["fetchCanonical"]);
    expect(find(sql, "UPDATE caphub_v2.entities")).toEqual([]);
  });

  it("returns without waiting for a slow source-facts refresh, which finishes afterwards through the pool", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { d, calls, sql } = deps("text", {
      exact: "ent_same", canonicalGate: gate,
      staleEntity: { source_url: "https://github.com/acme/widget", source_facts: null },
      canonical: { kind: "repo", url: "https://github.com/acme/widget", title: "w", text: "", facts: { repo_url: "https://github.com/acme/widget", stars: 7 } }
    });
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_same", itemId: "itm_1", method: "exact" });
    await settle();
    expect(calls).toEqual(["fetchCanonical"]);
    expect(find(sql, "UPDATE caphub_v2.entities SET source_facts")).toEqual([]);
    release();
    await vi.waitFor(() => expect(find(sql, "UPDATE caphub_v2.entities SET source_facts")).toHaveLength(1));
    const update = find(sql, "UPDATE caphub_v2.entities SET source_facts")[0];
    expect(update.client).toBeUndefined();
    expect(JSON.parse(String(update.values[1]))).toMatchObject({ stars: 7 });
  });

  it("does not refresh fresh facts or new entities", async () => {
    const hit = deps("text", { exact: "ent_same" });
    await run(hit.d);
    await settle();
    expect(find(hit.sql, "SELECT source_url, source_facts FROM caphub_v2.entities")).toHaveLength(1);
    expect(hit.calls).not.toContain("fetchCanonical");
    const miss = deps("text", { text: "plain note" });
    await run(miss.d);
    await settle();
    expect(miss.calls).not.toContain("fetchCanonical");
    expect(find(miss.sql, "SELECT source_url, source_facts FROM caphub_v2.entities")).toEqual([]);
  });

  it("visible text: a single link is used for matching", async () => {
    const { d, sql } = deps("image", {
      extractionValue: { ...extraction, visible_text: "截图里只有 https://github.com/one/repo 这个" },
      anchorHits: { "github:one/repo": "ent_one" }
    });
    await withPng(d);
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_one", itemId: "itm_1", method: "anchor" });
    expect(find(sql, "FROM caphub_v2.entity_anchors a")[0].values[0]).toEqual(["github:one/repo"]);
  });

  it("visible text: several links are ignored for matching, and a new entity registers none of them", async () => {
    const { d, sql } = deps("image", {
      extractionValue: {
        ...extraction, source_hints: ["https://example.org/tool/page"],
        visible_text: "awesome list: https://github.com/one/repo https://github.com/two/repo https://github.com/three/repo"
      },
      anchorHits: { "github:two/repo": "ent_two" }
    });
    await withPng(d);
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(find(sql, "FROM caphub_v2.entity_anchors a")[0].values[0]).toEqual(["url:example.org/tool/page"]);
    const anchors = find(sql, "INSERT INTO caphub_v2.entity_anchors").map((q) => q.values[0]);
    expect(anchors).toEqual(["url:example.org/tool/page", "github:acme/widget"]);
  });

  it("new entity: registers the capture url, source hints and card facts, never free-text or visible-text anchors", async () => {
    const single = deps("image", { extractionValue: { ...extraction, visible_text: "just https://example.net/one/thing" } });
    await withPng(single.d);
    expect((await run(single.d)).method).toBe("new");
    expect(find(single.sql, "FROM caphub_v2.entity_anchors a")[0].values[0]).toEqual(["url:example.net/one/thing"]);
    expect(find(single.sql, "INSERT INTO caphub_v2.entity_anchors").map((q) => q.values[0])).toEqual(["github:acme/widget"]);

    const text = deps("text", { text: "看看 https://example.net/two/thing 和 https://example.net/three/thing" });
    expect((await run(text.d)).method).toBe("new");
    expect(find(text.sql, "FROM caphub_v2.entity_anchors a")[0].values[0]).toEqual(["url:example.net/two/thing", "url:example.net/three/thing"]);
    expect(find(text.sql, "INSERT INTO caphub_v2.entity_anchors").map((q) => q.values[0])).toEqual(["github:acme/widget"]);

    const url = deps("url");
    expect((await run(url.d)).method).toBe("new");
    expect(find(url.sql, "INSERT INTO caphub_v2.entity_anchors").map((q) => q.values[0])).toEqual(["url:example.com/a", "github:acme/widget"]);
  });

  it("video: identifies by URL anchor only, with no Gemini call on a hit", async () => {
    const { d, calls } = deps("video", { anchorHits: { "url:youtube.com/watch?v=tYvu6IpSfiM": "ent_vid" } });
    const out = await run(d);
    expect(out).toEqual({ entityId: "ent_vid", itemId: "itm_1", method: "anchor" });
    expect(calls).toEqual([]);
  });

  it("video: runs the owner pipeline's video extraction only on a miss", async () => {
    const { d, calls } = deps("video");
    const out = await run(d);
    expect(out.method).toBe("new");
    expect(calls).toEqual(["video", "search", "reason", "embedDocument"]);
  });
  describe("post-analysis card-to-card dedupe", () => {
    it("attaches to the existing entity with method vector and skips createEntity", async () => {
      const { d, sql } = deps("text", { vector: { id: "ent_old", score: 0.97 } });
      const out = await run(d);
      await settle();
      expect(out).toEqual({ entityId: "ent_old", itemId: "itm_1", method: "vector" });
      expect(find(sql, "INSERT INTO caphub_v2.entities")).toEqual([]);
      const insert = find(sql, "INSERT INTO caphub_v2.member_items")[0];
      expect(insert.client).toBe(true);
      expect(insert.values.slice(2)).toEqual(["ent_old", "cap_p", "vector", 0.97]);
      expect(find(sql, "SELECT source_url, source_facts FROM caphub_v2.entities")[0].values[0]).toBe("ent_old");
    });

    it("fills the hit entity's public card inside the attach transaction, guarded so an existing one is never overwritten", async () => {
      const { d, sql } = deps("text", { vector: { id: "ent_old", score: 0.97 } });
      await run(d);
      await settle();
      const fill = find(sql, "jsonb_set(card, '{public_card}'")[0];
      expect(fill.client).toBe(true);
      expect(fill.text).toContain("NOT (card ? 'public_card')");
      expect(fill.values[0]).toBe("ent_old");
      expect(JSON.parse(String(fill.values[1]))).toEqual({ ...publicCard, ai_related: true });
      const order = sql.map((q) => q.text);
      expect(order.indexOf(fill.text)).toBeLessThan(order.findIndex((t) => t.includes("INSERT INTO caphub_v2.member_items")));
    });

    it("adds this capture's anchors to the hit entity inside the same transaction (R9)", async () => {
      const { d, sql } = deps("text", { vector: { id: "ent_old", score: 0.97 } });
      await run(d);
      await settle();
      const anchorInserts = find(sql, "INSERT INTO caphub_v2.entity_anchors");
      expect(anchorInserts.length).toBeGreaterThan(0);
      for (const a of anchorInserts) {
        expect(a.client).toBe(true);
        expect(a.values[1]).toBe("ent_old");
      }
      expect(anchorInserts.map((q) => q.values[0])).toContain("github:acme/widget");
      const order = sql.map((q) => q.text);
      expect(order.indexOf(anchorInserts[0].text)).toBeLessThan(order.findIndex((t) => t.includes("INSERT INTO caphub_v2.member_items")));
    });

    it("never writes this capture's unlocated-prompt count onto the hit entity (R13)", async () => {
      const { d, sql } = deps("text", { vector: { id: "ent_old", score: 0.97 } });
      await run(d);
      await settle();
      expect(find(sql, "jsonb_set(card, '{prompt_unresolved}'")).toEqual([]);
    });

    it("a pre-analysis hit adds no anchors and fills nothing", async () => {
      const { d, sql } = deps("text", { text: "a note about some tool", queryThreshold: 0.8, vector: { id: "ent_v", score: 0.91 } });
      await run(d);
      await settle();
      expect(find(sql, "INSERT INTO caphub_v2.entity_anchors")).toEqual([]);
      expect(find(sql, "jsonb_set(card, '{prompt_unresolved}'")).toEqual([]);
    });

    it("a pre-analysis hit generates no card, so it fills nothing", async () => {
      const { d, sql } = deps("text", { text: "a note about some tool", queryThreshold: 0.8, vector: { id: "ent_v", score: 0.91 } });
      await run(d);
      await settle();
      expect(find(sql, "jsonb_set(card, '{public_card}'")).toEqual([]);
    });

    it("creates a new entity when nothing clears the doc threshold", async () => {
      const { d, sql } = deps("text", { vector: null });
      const out = await run(d);
      expect(out.method).toBe("new");
      expect(find(sql, "INSERT INTO caphub_v2.entities")).toHaveLength(1);
      expect(find(sql, "1 - (e.embedding <=> $1::vector)")).toHaveLength(1);
    });

    it("force_new: passes every rejected entity as excludeEntityIds", async () => {
      const { d, sql } = deps("text", {
        forceNew: true, rejectEntityId: "ent_second", priorRejected: ["ent_first", "ent_second"],
        vector: { id: "ent_first", score: 0.99 }
      });
      const out = await run(d);
      expect(out.method).toBe("new");
      expect(find(sql, "1 - (e.embedding <=> $1::vector)")[0].values[1]).toEqual(["ent_first", "ent_second"]);
    });

    it("a matchVector failure only logs and still creates the entity", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { d } = deps("text", { vectorThrows: () => true });
      const out = await run(d);
      expect(out.method).toBe("new");
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
    });

    it("does not check when there is no embedding", async () => {
      const { d, sql } = deps("text", { embedDocumentResult: null, vector: { id: "ent_old", score: 0.99 } });
      const out = await run(d);
      expect(out.method).toBe("new");
      expect(find(sql, "1 - (e.embedding <=> $1::vector)")).toEqual([]);
    });
  });

  describe("several subjects, identification first, stop (AJ-1849/1850/1851)", () => {
    const multi = {
      ...extraction, what: "十个 AI 工具清单", subject: "AI 工具清单",
      source_hints: ["github.com/acme/widget", "github.com/other/thing"],
      candidates: [{ name: "Widget", hint: "github.com/acme/widget" }, { name: "Thing", hint: "github.com/other/thing" }],
      focus: null
    };

    it("uses the pilot identification prompt with the member's note, and the pilot schema", async () => {
      const { d, visionPrompt, visionSchemaName } = deps("image", { note: "第二个能在手机用吗" });
      await withPng(d);
      await run(d);
      expect(visionSchemaName()).toBe("pilot_extraction");
      expect(visionPrompt()).toContain("candidates");
      expect(visionPrompt()).toContain("用户发图时写的说明：\n第二个能在手机用吗");
    });

    it("two candidates and no focus: records them, marks the capture multi-subject and ends NEEDS_CHOICE before any matching", async () => {
      const { d, calls, sql } = deps("image", { extractionValue: multi, anchorHits: { "github:acme/widget": "ent_a" }, queryThreshold: 0.8 });
      await withPng(d);
      await expect(run(d)).rejects.toMatchObject({ code: "NEEDS_CHOICE" });
      expect(calls).toEqual(["vision"]);
      const saved = find(sql, "SET candidates = $2::jsonb")[0];
      expect(saved.client).toBe(true);
      expect(JSON.parse(saved.values[1] as string)).toEqual(multi.candidates);
      expect(find(sql, "SET subject_count = $2")[0].values).toEqual(["cap_p", 2]);
      expect(find(sql, "FROM caphub_v2.entity_anchors a")).toEqual([]);
      expect(find(sql, "INSERT INTO caphub_v2.member_items")).toEqual([]);
    });

    it("a single candidate is an ordinary capture", async () => {
      const { d, calls } = deps("image", { extractionValue: { ...multi, candidates: [multi.candidates[0]] } });
      await withPng(d);
      await run(d);
      expect(calls).toContain("reason");
    });

    it("exact matching skips other members' multi-subject captures", async () => {
      const { d, sql } = deps("image");
      await withPng(d);
      await run(d);
      expect(find(sql, "c.dedupe_key = $1")[0].text).toContain("coalesce(c.subject_count, 1) <= 1");
    });

    it("a note pointing at one candidate focuses anchors, search, reason and the new entity's anchors on it", async () => {
      const { d, sql, reasonPrompt, searchQuery } = deps("image", {
        extractionValue: { ...multi, focus: 1 }, anchorHits: { "github:acme/widget": "ent_a" },
        reasonCard: { ...card, source_url: "https://github.com/other/thing" }
      });
      await withPng(d);
      const out = await run(d);
      // Widget's anchor exists, but the member means Thing: no anchor hit, a new entity.
      expect(out.method).toBe("new");
      expect(find(sql, "FROM caphub_v2.entity_anchors a")[0].values[0]).toEqual(["github:other/thing"]);
      expect(searchQuery()).toBe("Thing github.com/other/thing");
      expect(reasonPrompt()).toContain("用户要核实的是：Thing（线索：github.com/other/thing）");
      const anchors = find(sql, "INSERT INTO caphub_v2.entity_anchors").flatMap((q) => q.values.flat());
      expect(anchors).toContain("github:other/thing");
      expect(anchors).not.toContain("github:acme/widget");
    });

    it("an out-of-range focus is no focus: still asks", async () => {
      const { d } = deps("image", { extractionValue: { ...multi, focus: 5 } });
      await withPng(d);
      await expect(run(d)).rejects.toMatchObject({ code: "NEEDS_CHOICE" });
    });

    it("a choice run reuses the stored identification (no vision call), skips exact matching and focuses on the choice", async () => {
      const { d, calls, sql, reasonPrompt } = deps("image", {
        choice: { name: "Widget", hint: "github.com/acme/widget" }, storedVision: multi, exact: "ent_same"
      });
      await withPng(d);
      const out = await run(d);
      expect(calls).not.toContain("vision");
      expect(find(sql, "c.dedupe_key = $1")).toEqual([]);
      expect(find(sql, "FROM caphub_v2.analysis_steps s")[0].values).toEqual(["cap_p"]);
      expect(out.method).toBe("new");
      expect(reasonPrompt()).toContain("用户要核实的是：Widget");
    });

    it("a choice run with no reusable identification runs the vision step, and never asks again", async () => {
      const { d, calls } = deps("image", { choice: { name: "Widget", hint: "" }, extractionValue: multi });
      await withPng(d);
      const out = await run(d);
      expect(calls).toContain("vision");
      expect(out.method).toBe("new");
    });

    it("a choice run's anchor matching uses the chosen hint", async () => {
      const { d } = deps("image", { choice: { name: "Widget", hint: "github.com/acme/widget" }, storedVision: multi, anchorHits: { "github:acme/widget": "ent_a" } });
      await withPng(d);
      expect(await run(d)).toMatchObject({ method: "anchor", entityId: "ent_a" });
    });

    it("stores the identified label on the run for the web (AJ-1853)", async () => {
      const { d, sql } = deps("image", { extractionValue: { ...extraction, subject: "Widget 工具" } });
      await withPng(d);
      await run(d);
      expect(find(sql, "SET identified_label = $2")[0].values).toEqual(["run_p", "Widget 工具"]);
    });

    it("tells onIdentified the label before the search, and not on a hit", async () => {
      const order: string[] = [];
      const { d, calls } = deps("image", { extractionValue: { ...extraction, subject: "Widget 工具" } });
      await withPng(d);
      d.onIdentified = async (e) => { order.push(`identified:${e.label}:${e.captureId}:${e.runId}:${calls.join(",")}`); };
      await run(d);
      expect(order).toEqual(["identified:Widget 工具:cap_p:run_p:vision"]);

      const hit = deps("image", { exact: "ent_same" });
      await withPng(hit.d);
      const seen: string[] = [];
      hit.d.onIdentified = async (e) => { seen.push(e.label); };
      await run(hit.d);
      expect(seen).toEqual([]);
    });

    it("falls back to the extraction's what for the label, and a throwing hook does not fail the run", async () => {
      const { d, calls } = deps("image");
      await withPng(d);
      const labels: string[] = [];
      d.onIdentified = async (e) => { labels.push(e.label); throw new Error("telegram down"); };
      await run(d);
      expect(labels).toEqual(["a widget tool"]);
      expect(calls).toContain("reason");
    });

    it("a stop pressed before the search ends the run CANCELLED with no search", async () => {
      const { d, calls } = deps("image", { cancelChecks: [true] });
      await withPng(d);
      await expect(run(d)).rejects.toMatchObject({ code: "CANCELLED" });
      expect(calls).toEqual(["vision"]);
    });

    it("a list longer than six, or with over-long or blank names, is trimmed rather than failing the run", async () => {
      const many = Array.from({ length: 10 }, (_, i) => ({ name: i === 0 ? "   " : `工具${i}${"长".repeat(i === 1 ? 120 : 0)}`, hint: "" }));
      const { d, sql } = deps("image", { extractionValue: { ...multi, candidates: many } });
      await withPng(d);
      await expect(run(d)).rejects.toMatchObject({ code: "NEEDS_CHOICE" });
      const stored = JSON.parse(find(sql, "SET candidates = $2::jsonb")[0].values[1] as string) as Array<{ name: string }>;
      expect(stored).toHaveLength(6);
      expect(stored[0].name.startsWith("工具1")).toBe(true);
      expect(Array.from(stored[0].name)).toHaveLength(80);
      expect(find(sql, "SET subject_count = $2")[0].values).toEqual(["cap_p", 6]);
    });

    it("a note-picked focus still marks the capture multi-subject (kept out of others' exact matches)", async () => {
      const { d, sql } = deps("image", { extractionValue: { ...multi, focus: 0 } });
      await withPng(d);
      await run(d);
      expect(find(sql, "SET subject_count = $2")[0].values).toEqual(["cap_p", 2]);
    });

    it("a stop accepted during the reason step is honoured in the final write: no entity, no item", async () => {
      const { d, calls, sql } = deps("image", { cancelChecks: [false, false, true] });
      await withPng(d);
      await expect(run(d)).rejects.toMatchObject({ code: "CANCELLED" });
      expect(calls).toContain("reason");
      const check = find(sql, "SELECT cancel_requested").at(-1)!;
      expect(check.client).toBe(true);
      expect(find(sql, "INSERT INTO caphub_v2.entities")).toEqual([]);
      expect(find(sql, "INSERT INTO caphub_v2.member_items")).toEqual([]);
    });

    it("a stop pressed during the search ends the run CANCELLED before the reason step", async () => {
      const { d, calls } = deps("image", { cancelChecks: [false, true] });
      await withPng(d);
      await expect(run(d)).rejects.toMatchObject({ code: "CANCELLED" });
      expect(calls).toEqual(["vision", "search"]);
    });
  });
});

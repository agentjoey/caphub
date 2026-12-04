import { describe, expect, it } from "vitest";
import { runBackfill } from "./backfill-entities";

const base = { type: "tool", summary: "s", summary_points: [], playbook: {}, prompts: null, superseded_by: null };
const rows = [
  { ...base, id: "cab_1", title: "old", created_at: "2026-01-01", source_url: "https://github.com/x/y", source_facts: null },
  { ...base, id: "cab_2", title: "new", created_at: "2026-02-01", source_url: "https://github.com/x/y/", source_facts: null },
  { ...base, id: "cab_3", title: "solo", created_at: "2026-03-01", source_url: null, source_facts: null }
];

function fake() {
  const calls: string[] = [];
  const params: unknown[][] = [];
  const client = {
    query: async (text: string, values: unknown[] = []) => { calls.push(text.trim().split(/\s+/).slice(0, 3).join(" ")); params.push(values); return { rows: [] }; },
    release: () => { calls.push("RELEASE"); }
  };
  const pool = {
    query: async (text: string) => {
      expect(text).toContain("entity_id IS NULL");
      expect(text).not.toContain("deleted_at");
      expect(text).not.toContain("superseded_by IS NULL");
      return { rows };
    },
    connect: async () => client
  };
  return { pool, calls, params };
}

describe("runBackfill", () => {
  it("dry-run writes nothing", async () => {
    const { pool, calls } = fake();
    const logs: Array<Record<string, unknown>> = [];
    const res = await runBackfill(pool as never, false, (o) => logs.push(o));
    expect(res).toEqual({ cards: 3, groups: 2, applied: 0 });
    expect(calls).toEqual([]);
  });

  it("apply: one transaction per group, newest card supplies content and embedding", async () => {
    const { pool, calls, params } = fake();
    const res = await runBackfill(pool as never, true, () => undefined);
    expect(res.applied).toBe(2);
    expect(calls.filter((c) => c === "BEGIN")).toHaveLength(2);
    expect(calls.filter((c) => c === "COMMIT")).toHaveLength(2);
    const insert = params.find((p) => p[2] === "tool" && p[1] === "new");
    expect(insert).toBeDefined();
    const emb = params.find((p) => p.length === 2 && p[1] === "cab_2");
    expect(emb).toBeDefined();
    expect(calls.filter((c) => c.startsWith("UPDATE caphub_v2.cap"))).toHaveLength(3);
  });
});

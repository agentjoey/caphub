import { describe, expect, it } from "vitest";
import { runBackfill } from "./backfill-entities";

const base = { type: "tool", summary: "s", summary_points: [], playbook: {}, prompts: null, superseded_by: null };
const rows: Array<Record<string, unknown>> = [
  { ...base, id: "cab_1", title: "old", created_at: "2026-01-01", source_url: "https://github.com/x/y", source_facts: null },
  { ...base, id: "cab_2", title: "new", created_at: "2026-02-01", source_url: "https://github.com/x/y/", source_facts: null },
  { ...base, id: "cab_3", title: "solo", created_at: "2026-03-01", source_url: null, source_facts: null }
];

function fake(answers: { anchorHit?: string; linkedTarget?: string } = {}) {
  const calls: string[] = [];
  const params: unknown[][] = [];
  const texts: string[] = [];
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push(text.trim().split(/\s+/).slice(0, 3).join(" ")); params.push(values); texts.push(text);
      if (text.includes("SELECT anchor, entity_id")) {
        return { rows: answers.anchorHit ? [{ anchor: (values[0] as string[])[0], entity_id: answers.anchorHit }] : [] };
      }
      if (text.includes("SELECT entity_id FROM caphub_v2.capabilities")) {
        return { rows: answers.linkedTarget ? [{ entity_id: answers.linkedTarget }] : [] };
      }
      return { rows: [] };
    },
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
  return { pool, calls, params, texts };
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

  it("reuses an existing entity that already owns an anchor (no new entity)", async () => {
    const { pool, params, texts } = fake({ anchorHit: "ent_old" });
    await runBackfill(pool as never, true, () => undefined);
    // Only the anchorless solo card (cab_3) may create an entity; the anchored group must not.
    expect(texts.filter((t) => t.includes("INSERT INTO caphub_v2.entities"))).toHaveLength(1);
    const links = params.filter((p, i) => texts[i].includes("SET entity_id = $2"));
    expect(links.filter((p) => p[1] === "ent_old").map((p) => p[0])).toEqual(["cab_1", "cab_2"]);
  });

  it("joins the entity of an already-linked superseded_by target", async () => {
    const { pool, params, texts } = fake({ linkedTarget: "ent_target" });
    const saved = rows.map((r) => ({ ...r }));
    rows[2] = { ...rows[2], superseded_by: "cab_old_linked" };
    try {
      await runBackfill(pool as never, true, () => undefined);
    } finally {
      rows.splice(0, rows.length, ...saved);
    }
    const links = params.filter((p, i) => texts[i].includes("SET entity_id = $2"));
    expect(links.find((p) => p[0] === "cab_3")?.[1]).toBe("ent_target");
    expect(texts.filter((t) => t.includes("INSERT INTO caphub_v2.entities"))).toHaveLength(1);
  });
});

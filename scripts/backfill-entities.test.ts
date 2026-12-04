import { describe, expect, it } from "vitest";
import { runBackfill } from "./backfill-entities";

const base = { type: "tool", summary: "s", summary_points: [], playbook: {}, prompts: null, superseded_by: null, deleted_at: null, verdict: "keep" };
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
    // Every multi-card group is logged in full; single-card groups are only counted.
    expect(logs.filter((l) => "group" in l)).toEqual([
      { group: ["cab_1", "cab_2"], titles: ["old", "new"], content: "cab_2", anchors: ["github:x/y"] }
    ]);
    expect(logs.find((l) => "singleCardGroups" in l)?.singleCardGroups).toBe(1);
  });

  it("apply: one transaction per group, newest card supplies content and embedding", async () => {
    const { pool, calls, params } = fake();
    const res = await runBackfill(pool as never, true, () => undefined);
    expect(res.applied).toBe(2);
    expect(calls.filter((c) => c === "BEGIN")).toHaveLength(2);
    expect(calls.filter((c) => c === "COMMIT")).toHaveLength(2);
    const insert = params.find((p) => p[2] === "tool" && p[1] === "new");
    expect(insert).toBeDefined();
    const emb = params.find((p) => p.length === 3 && p[1] === "cab_2");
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
    // Anchors go through attachAnchors: taken over from a non-live entity, never from a live one.
    const anchorWrites = texts.map((t, i) => ({ t, p: params[i] })).filter((w) => w.t.includes("INSERT INTO caphub_v2.entity_anchors"));
    expect(anchorWrites.map((w) => w.p)).toEqual([["github:x/y", "ent_old"]]);
    expect(anchorWrites[0].t).toContain("ON CONFLICT (anchor) DO UPDATE SET entity_id = excluded.entity_id");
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

  async function withRows(replacement: Array<Record<string, unknown>>, fn: () => Promise<void>) {
    const saved = rows.map((r) => ({ ...r }));
    rows.splice(0, rows.length, ...replacement);
    try {
      await fn();
    } finally {
      rows.splice(0, rows.length, ...saved);
    }
  }

  it("takes content from the newest live card when the newest card is deleted", async () => {
    const group = [
      { ...base, id: "cab_1", title: "live-old", created_at: "2026-01-01", source_url: "https://github.com/x/y", source_facts: null },
      { ...base, id: "cab_2", title: "live-mid", created_at: "2026-02-01", source_url: "https://github.com/x/y", source_facts: null },
      { ...base, id: "cab_3", title: "deleted-new", created_at: "2026-03-01", deleted_at: "2026-03-02", source_url: "https://github.com/x/y", source_facts: null }
    ];
    await withRows(group, async () => {
      const { pool, params } = fake();
      await runBackfill(pool as never, true, () => undefined);
      expect(params.find((p) => p[2] === "tool")?.[1]).toBe("live-mid");
      expect(params.find((p) => p.length === 3 && Array.isArray(p[2]))?.[1]).toBe("cab_2");
    });
  });

  it("prefers a keep card over a newer live non-keep card, and falls back to the newest when all are deleted", async () => {
    const mixed = [
      { ...base, id: "cab_1", title: "kept", created_at: "2026-01-01", source_url: "https://github.com/x/y", source_facts: null },
      { ...base, id: "cab_2", title: "review", verdict: "review", created_at: "2026-02-01", source_url: "https://github.com/x/y", source_facts: null }
    ];
    await withRows(mixed, async () => {
      const { pool, params } = fake();
      await runBackfill(pool as never, true, () => undefined);
      expect(params.find((p) => p[2] === "tool")?.[1]).toBe("kept");
    });
    const allDeleted = mixed.map((r) => ({ ...r, deleted_at: "2026-04-01" }));
    await withRows(allDeleted, async () => {
      const { pool, params } = fake();
      await runBackfill(pool as never, true, () => undefined);
      expect(params.find((p) => p[2] === "tool")?.[1]).toBe("review");
    });
  });

  it("copies the embedding from another card in the group when the content card has none", async () => {
    const { pool, params, texts } = fake();
    await runBackfill(pool as never, true, () => undefined);
    const i = texts.findIndex((t) => t.includes("SET embedding = COALESCE"));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(texts[i]).toContain("embedding IS NOT NULL ORDER BY created_at DESC");
    expect(params[i]).toEqual([expect.any(String), "cab_2", ["cab_1", "cab_2"]]);
  });
});

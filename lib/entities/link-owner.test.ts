import { describe, expect, it } from "vitest";
import { liveEntitySql } from "./entities";
import { linkBackoffMs, linkOwnerCards, syncEntityFromOwnerCard, type LinkFailureMap } from "./link-owner";

const vec = `[${Array(768).fill(0.1).join(",")}]`;
const card = (over: Record<string, unknown> = {}) => ({
  id: "cab_1", title: "工具 A（SKL-0157）", type: "skill", summary: "与 SKL-0012 重叠",
  summary_points: [{ label: "x", text: "参见 TOL-0001 了解" }], playbook: null, prompts: [{ text: "用 SKL-0003 做" }],
  source_url: "https://github.com/o/r", source_facts: { repo_url: "https://github.com/o/r" },
  capture_id: "cap_1", public_card: null, embedding_text: vec, ...over
});

function fakeDb(cards: unknown[], opts: { anchorHit?: string; vectorHit?: { id: string; score: number } } = {}) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const q = async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    if (text.includes("embedding::text AS embedding_text")) return { rows: cards };
    if (text.includes("FROM caphub_v2.entity_anchors a")) {
      return { rows: opts.anchorHit ? [{ anchor: "github:o/r", entity_id: opts.anchorHit }] : [] };
    }
    if (text.includes("<=> $1::vector")) return { rows: opts.vectorHit ? [{ id: opts.vectorHit.id, score: opts.vectorHit.score }] : [] };
    return { rows: [], rowCount: 1 };
  };
  const released: number[] = [];
  return { calls, released, db: { query: q, connect: async () => ({ query: q, release: () => released.push(1) }) } as never };
}

const inserted = (calls: Array<{ text: string; values: unknown[] }>) => calls.find((c) => c.text.includes("INSERT INTO caphub_v2.entities"));

describe("linkOwnerCards", () => {
  it("links to the anchor-matched entity without creating one", async () => {
    const { db, calls } = fakeDb([card()], { anchorHit: "ent_a" });
    expect(await linkOwnerCards(db, { docThreshold: 0.96, limit: 20 })).toBe(1);
    expect(inserted(calls)).toBeUndefined();
    expect(calls.some((c) => c.text.includes("<=> $1::vector"))).toBe(false);
    expect(calls.find((c) => c.text.startsWith("UPDATE caphub_v2.capabilities SET entity_id"))?.values).toEqual(["cab_1", "ent_a"]);
    const anchorWrites = calls.filter((c) => c.text.includes("INSERT INTO caphub_v2.entity_anchors"));
    expect(anchorWrites.map((c) => c.values)).toEqual([["github:o/r", "ent_a"]]);
    // Taken over from a non-live entity, never from a live one.
    expect(anchorWrites[0].text).toContain("WHERE NOT " + liveEntitySql("a.entity_id"));
    expect(calls.map((c) => c.text)).toContain("COMMIT");
  });

  it("selects unlinked cards of every verdict (liveness, not linking, depends on 'keep')", async () => {
    const { db, calls } = fakeDb([]);
    expect(await linkOwnerCards(db, { docThreshold: 0.96, limit: 20 })).toBe(0);
    expect(calls[0].text).toContain("entity_id IS NULL AND embedding IS NOT NULL AND deleted_at IS NULL");
    expect(calls[0].text).not.toContain("verdict");
  });

  it("links on a 0.97 vector match", async () => {
    const { db, calls } = fakeDb([card()], { vectorHit: { id: "ent_v", score: 0.97 } });
    expect(await linkOwnerCards(db, { docThreshold: 0.96, limit: 20 })).toBe(1);
    expect(inserted(calls)).toBeUndefined();
    expect(calls.find((c) => c.text.startsWith("UPDATE caphub_v2.capabilities SET entity_id"))?.values).toEqual(["cab_1", "ent_v"]);
  });

  it("creates a scrubbed entity at 0.95, copies the embedding SQL-side and records verification", async () => {
    const { db, calls } = fakeDb([card()], { vectorHit: { id: "ent_v", score: 0.95 } });
    expect(await linkOwnerCards(db, { docThreshold: 0.96, limit: 20 })).toBe(1);
    const ins = inserted(calls)!;
    // Model-written fields are scrubbed; verbatim prompts (values[7]) are kept as submitted.
    expect(JSON.stringify(ins.values.filter((_, i) => i !== 7))).not.toMatch(/[A-Z]{3}-\d{4}/);
    expect(ins.values[7]).toBe(JSON.stringify([{ text: "用 SKL-0003 做" }]));
    expect(ins.values[1]).toBe("工具 A");
    expect(ins.values[4]).toBe("与 重叠");
    expect(calls.some((c) => c.text.includes("SELECT embedding FROM caphub_v2.capabilities WHERE id = $2"))).toBe(true);
    const v = calls.find((c) => c.text.includes("INSERT INTO caphub_v2.verification_events"))!;
    expect(v.values[0]).toBe("mem_owner");
    expect(v.values[2]).toBe("cap_1");
  });

  it("creates the entity with the scrubbed public card, or an empty card when none", async () => {
    const stored = {
      hook: "类似 SKL-0012 的工具", does: [{ trigger: "a", result: "b" }, { trigger: "c", result: "d" }, { trigger: "e", result: "f" }],
      verified: ["v"], good_for: ["g"], not_for: ["n"], setup: "config", cautions: [],
      usage: [{ kind: "install", text: "npm i x", basis: "source" }], ai_related: true
    };
    const withCard = fakeDb([card({ public_card: stored })]);
    await linkOwnerCards(withCard.db, { docThreshold: 0.96, limit: 20 });
    const got = JSON.parse(inserted(withCard.calls)!.values[3] as string);
    expect(got.public_card.hook).toBe("类似 的工具");
    expect(got.public_card.ai_related).toBe(true);
    expect(JSON.stringify(got)).not.toMatch(/[A-Z]{3}-\d{4}/);

    for (const bad of [null, { hook: 1 }]) {
      const none = fakeDb([card({ public_card: bad })]);
      await linkOwnerCards(none.db, { docThreshold: 0.96, limit: 20 });
      expect(inserted(none.calls)!.values[3]).toBe("{}");
    }
  });

  it("rolls back, releases and continues when a card fails", async () => {
    const { db, calls, released } = fakeDb([card(), card({ id: "cab_2" })]);
    let n = 0;
    const orig = (db as { connect: () => Promise<{ query: (t: string, v?: unknown[]) => Promise<unknown> }> }).connect;
    (db as { connect: unknown }).connect = async () => {
      const c = await orig();
      const idx = n++;
      return { ...c, query: async (t: string, v?: unknown[]) => { if (idx === 0 && t.includes("INSERT INTO caphub_v2.entities")) throw new Error("boom"); return c.query(t, v); } };
    };
    const logs: Record<string, unknown>[] = [];
    expect(await linkOwnerCards(db, { docThreshold: 0.96, limit: 20 }, (o) => logs.push(o))).toBe(1);
    expect(calls.map((c) => c.text)).toContain("ROLLBACK");
    expect(logs[0]).toMatchObject({ linkOwner: "failed", capability: "cab_1" });
    expect(released.length).toBe(2);
  });
});

describe("linkOwnerCards backoff", () => {
  const failingDb = () => {
    const f = fakeDb([card()]);
    const orig = (f.db as { connect: () => Promise<{ query: (t: string, v?: unknown[]) => Promise<unknown> }> }).connect;
    let fail = true;
    (f.db as { connect: unknown }).connect = async () => {
      const c = await orig();
      return { ...c, query: async (t: string, v?: unknown[]) => { if (fail && t.includes("INSERT INTO caphub_v2.entities")) throw new Error("boom"); return c.query(t, v); } };
    };
    return { ...f, heal: () => { fail = false; } };
  };

  it("backoff doubles from 1 minute and caps at 6 hours", () => {
    expect([1, 2, 3].map(linkBackoffMs)).toEqual([60_000, 120_000, 240_000]);
    expect(linkBackoffMs(30)).toBe(6 * 60 * 60_000);
  });

  it("records a failure, excludes the card from selection during backoff, retries after, clears on success", async () => {
    const { db, calls, heal } = failingDb();
    const failures: LinkFailureMap = new Map();
    let t = 1_000;
    const opts = { docThreshold: 0.96, limit: 20, failures, now: () => t };
    await linkOwnerCards(db, opts);
    expect(calls[0].values).toEqual([20, []]);
    expect(failures.get("cab_1")).toEqual({ failures: 1, retryAt: 1_000 + 60_000 });

    t = 30_000;
    await linkOwnerCards(db, opts);
    const second = calls.filter((c) => c.text.includes("embedding::text AS embedding_text"))[1];
    expect(second.text).toContain("NOT (id = ANY($2::text[]))");
    expect(second.values).toEqual([20, ["cab_1"]]);

    t = 70_000;
    heal();
    expect(await linkOwnerCards(db, opts)).toBe(1);
    expect(failures.has("cab_1")).toBe(false);
  });
});

describe("syncEntityFromOwnerCard", () => {
  it("rewrites scrubbed fields when the card is the newest live keep card", async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const db = { query: async (text: string, values: unknown[] = []) => { calls.push({ text, values }); return { rows: text.startsWith("SELECT") ? [card()] : [] }; } } as never;
    expect(await syncEntityFromOwnerCard(db, "ent_1", "cab_1")).toBe(true);
    const upd = calls.find((c) => c.text.includes("UPDATE caphub_v2.entities"))!;
    expect(upd.values[1]).toBe("工具 A");
    expect(JSON.stringify(upd.values.filter((_, i) => i !== 6))).not.toMatch(/[A-Z]{3}-\d{4}/);
    expect(upd.values[6]).toBe(JSON.stringify([{ text: "用 SKL-0003 做" }]));
  });

  it("passes the scrubbed public card to the card merge, or NULL when the owner card has none", async () => {
    const run = async (public_card: unknown) => {
      const calls: Array<{ text: string; values: unknown[] }> = [];
      const db = { query: async (text: string, values: unknown[] = []) => { calls.push({ text, values }); return { rows: text.startsWith("SELECT") ? [card({ public_card })] : [] }; } } as never;
      await syncEntityFromOwnerCard(db, "ent_1", "cab_1");
      return calls.find((c) => c.text.includes("UPDATE caphub_v2.entities"))!;
    };
    const stored = {
      hook: "见 SKL-0012", does: [{ trigger: "a", result: "b" }, { trigger: "c", result: "d" }, { trigger: "e", result: "f" }],
      verified: ["v"], good_for: ["g"], not_for: ["n"], setup: "config", cautions: [],
      usage: [{ kind: "install", text: "npm i x", basis: "source" }], ai_related: false
    };
    const withCard = await run(stored);
    expect(withCard.text).toContain("jsonb_set(card, '{public_card}'");
    expect(JSON.parse(withCard.values[10] as string)).toMatchObject({ hook: "见", ai_related: false });
    expect((await run(null)).values[10]).toBeNull();
  });

  it("does nothing when another card is the newest keep card", async () => {
    const calls: string[] = [];
    const db = { query: async (text: string) => { calls.push(text); return { rows: [card({ id: "cab_9" })] }; } } as never;
    expect(await syncEntityFromOwnerCard(db, "ent_1", "cab_1")).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("syncEntityFromOwnerCard preserves refreshed facts and prompts", () => {
  const run = async (cardOver: Record<string, unknown>, entityPrompts: unknown) => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const db = { query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (text.includes("FROM caphub_v2.capabilities")) return { rows: [card({ updated_at: new Date("2026-01-01T00:00:00Z"), ...cardOver })] };
      if (text.includes("SELECT prompts FROM caphub_v2.entities")) return { rows: [{ prompts: entityPrompts }] };
      return { rows: [] };
    } } as never;
    await syncEntityFromOwnerCard(db, "ent_1", "cab_1");
    return calls.find((c) => c.text.includes("UPDATE caphub_v2.entities"))!;
  };

  it("keeps entity source_facts when facts_refreshed_at is later than the card's updated_at", async () => {
    const upd = await run({}, null);
    expect(upd.text).toContain("CASE WHEN facts_refreshed_at IS NOT NULL AND facts_refreshed_at > $12::timestamptz");
    expect(upd.text).toContain("THEN source_facts ELSE $9::jsonb END");
    expect(upd.values[11]).toEqual(new Date("2026-01-01T00:00:00Z"));
  });

  it("merges prompts: card first, entity extras appended, deduped, capped", async () => {
    // Realistic owner shape: [{ text }]; entity side mixes {text} (owner-created) and string (pilot-created).
    const upd = await run({ prompts: [{ text: "a" }, { text: "b" }] }, [{ text: "b" }, "c", { text: "d", extra: 1 }]);
    expect(upd.values[6]).toBe(JSON.stringify([{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d", extra: 1 }]));
    const strOnly = await run({ prompts: [{ text: "a" }] }, ["a", "z"]);
    expect(strOnly.values[6]).toBe(JSON.stringify([{ text: "a" }, { text: "z" }]));
    const many = Array.from({ length: 25 }, (_, i) => ({ text: `e${i}` }));
    const capped = await run({ prompts: [{ text: "a" }] }, many);
    expect(JSON.parse(capped.values[6] as string)).toHaveLength(20);
    expect(JSON.parse(capped.values[6] as string)[0]).toEqual({ text: "a" });
    // An empty entity side keeps the card's prompts intact.
    expect((await run({ prompts: [{ text: "a" }] }, null)).values[6]).toBe(JSON.stringify([{ text: "a" }]));
  });
});

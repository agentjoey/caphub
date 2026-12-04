import { describe, expect, it } from "vitest";
import { parseMaxEmbeds, parseVector, runCalibration, scoreCards, summarize } from "./calibrate-entity-threshold";

describe("summarize", () => {
  it("computes quantiles, per-threshold rates and the lowest zero-false-merge threshold", () => {
    const pos = [0.99, 0.97, 0.95, 0.9, 0.8];
    const neg = [0.85, 0.7, 0.6, 0.5];
    const s = summarize(pos, neg);
    expect(s.positive).toMatchObject({ min: 0.8, p50: 0.95, max: 0.99 });
    expect(s.positive!.p10).toBeCloseTo(0.84, 10);
    expect(s.negative).toMatchObject({ min: 0.5, max: 0.85 });
    expect(s.table).toHaveLength(26);
    expect(s.table[0]).toEqual({ threshold: 0.7, hitRate: 1, falseMergeRate: 0.5 });
    const at86 = s.table.find((r) => r.threshold === 0.86)!;
    expect(at86).toEqual({ threshold: 0.86, hitRate: 0.8, falseMergeRate: 0 });
    expect(s.recommended).toBe(0.86);
    expect(s.table.at(-1)!.threshold).toBe(0.95);
  });

  it("returns null recommendation without negatives or when none reaches zero", () => {
    expect(summarize([0.9], []).recommended).toBeNull();
    expect(summarize([], []).positive).toBeNull();
    expect(summarize([0.9], [0.99]).recommended).toBeNull();
  });
});

describe("scoreCards", () => {
  it("scores same-entity best match as positive and other-entity best match as negative", () => {
    const v = (x: number, y: number) => [x, y];
    const cards = [
      { id: "a1", entityId: "e1", docEmbedding: v(1, 0), queryEmbedding: v(1, 0) },
      { id: "a2", entityId: "e1", docEmbedding: v(0.8, 0.6), queryEmbedding: v(0.8, 0.6) },
      { id: "b1", entityId: "e2", docEmbedding: v(0, 1), queryEmbedding: v(0, 1) }
    ];
    const { pos, neg } = scoreCards(cards);
    expect(pos).toHaveLength(2); // b1 has no sibling
    expect(pos[0]).toBeCloseTo(0.8, 10);
    expect(neg).toHaveLength(3);
    expect(neg[0]).toBeCloseTo(0, 10);
  });
});

describe("helpers", () => {
  it("parses pgvector text and the --max-embeds flag", () => {
    expect(parseVector("[0.5,-1,2]")).toEqual([0.5, -1, 2]);
    expect(parseMaxEmbeds([])).toBe(300);
    expect(parseMaxEmbeds(["--max-embeds", "50"])).toBe(50);
    expect(() => parseMaxEmbeds(["--max-embeds", "0"])).toThrow();
  });
});

describe("runCalibration", () => {
  it("caps embedded texts, batches query embeds, and only reads", async () => {
    const queries: string[] = [];
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: `c${i}`, entity_id: i < 2 ? "e1" : `e${i}`, embedding: `[${i === 0 ? "1,0" : "0,1"}]`, recognition: i === 4 ? null : `text ${i}`
    }));
    const pool = { query: async (t: string) => { queries.push(t); return { rows }; } };
    const calls: Array<{ n: number; kind: string }> = [];
    const embedder = { embed: async (texts: string[], kind: "query" | "document") => { calls.push({ n: texts.length, kind }); return texts.map(() => [1, 0]); } };
    const out: Record<string, unknown>[] = [];
    const s = await runCalibration(pool, embedder, 3, (o) => out.push(o));
    expect(calls).toEqual([{ n: 3, kind: "query" }]);
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatch(/^\s*SELECT/);
    expect(s.table).toHaveLength(26);
    expect(out.at(-1)).toHaveProperty("recommendedThreshold");
  });
});

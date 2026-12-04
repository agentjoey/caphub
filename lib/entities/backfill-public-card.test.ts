import { describe, expect, it } from "vitest";
import { parseArgs } from "../../scripts/backfill-public-cards";
import { publicCardBackfillPrompt, runPublicCardBackfill } from "./backfill-public-card";

const card = {
  hook: "一句话", does: [{ trigger: "a", result: "b" }, { trigger: "c", result: "d" }, { trigger: "e", result: "f" }],
  verified: ["有仓库"], good_for: ["新手"], not_for: ["老手"], setup: "ready", cautions: [], usage: []
};
const rows = [
  { id: "ent_1", title: "T1", type: "skill", summary: "s", summary_points: [], playbook: {}, prompts: ["p1", { text: "p2" }], source_url: null, source_facts: {} },
  { id: "ent_2", title: "T2", type: "tool", summary: null, summary_points: [], playbook: {}, prompts: [], source_url: null, source_facts: {} }
];

function fake(output: unknown = { public_card: card, ai_related: true }) {
  const queries: { text: string; values: unknown[] }[] = [];
  const invoked: string[] = [];
  return {
    queries, invoked,
    pool: { query: (async (text: string, values: unknown[] = []) => { queries.push({ text, values }); return text.startsWith("SELECT") ? { rows } : { rows: [], rowCount: 1 }; }) as never },
    call: { invoke: async (i: { prompt: string }) => { invoked.push(i.prompt); return { value: output }; } }
  };
}

describe("publicCardBackfillPrompt", () => {
  it("has no owner wording and carries the input", () => {
    const p = publicCardBackfillPrompt({ ...rows[0] });
    for (const w of ["Joey", "库内", "重叠", "评分"]) expect(p).not.toContain(w);
    expect(p).toContain("T1");
    expect(p).toContain("p2");
    expect(p).toContain("不是截图");
  });
  it("sends at most 3 prompts", () => {
    const p = publicCardBackfillPrompt({ ...rows[0], prompts: ["a1", "a2", "a3", "a4"] });
    expect(p).toContain("a3");
    expect(p).not.toContain("a4");
  });
});

describe("runPublicCardBackfill", () => {
  it("selects entities without a public card that are live, newest first, honouring limit", async () => {
    const f = fake();
    await runPublicCardBackfill(f.pool, f.call, { apply: false, limit: 5 }, () => {});
    const sql = f.queries[0]!;
    expect(sql.text).toContain("NOT (e.card ? 'public_card')");
    expect(sql.text).toContain("caphub_v2.capabilities lc");
    expect(sql.text).toContain("ORDER BY e.updated_at DESC");
    expect(sql.text).toContain("LIMIT $1");
    expect(sql.values).toEqual([5]);
  });
  it("preview writes nothing and calls the model once", async () => {
    const f = fake();
    const r = await runPublicCardBackfill(f.pool, f.call, { apply: false }, () => {});
    expect(f.queries.filter((q) => q.text.startsWith("UPDATE"))).toHaveLength(0);
    expect(f.queries[0]!.text).not.toContain("LIMIT");
    expect(f.invoked).toHaveLength(1);
    expect(r).toEqual({ candidates: 2, done: 1, skipped: 0, failed: 0, calls: 1 });
  });
  it("apply writes guarded, scrubbed cards for every candidate", async () => {
    const f = fake({ public_card: { ...card, hook: "好用 TOL-0009" }, ai_related: false });
    const r = await runPublicCardBackfill(f.pool, f.call, { apply: true }, () => {});
    const updates = f.queries.filter((q) => q.text.startsWith("UPDATE"));
    expect(updates).toHaveLength(2);
    expect(updates[0]!.text).toContain("jsonb_set(card, '{public_card}', $2::jsonb)");
    expect(updates[0]!.text).toContain("AND NOT (card ? 'public_card')");
    const written = JSON.parse(updates[0]!.values[1] as string);
    expect(written.ai_related).toBe(false);
    expect(written.hook).not.toContain("TOL-0009");
    expect(r).toEqual({ candidates: 2, done: 2, skipped: 0, failed: 0, calls: 2 });
  });
  it("counts a guarded UPDATE that matched nothing as skipped, not done", async () => {
    const f = fake();
    const pool = { query: (async (text: string) => (text.startsWith("SELECT") ? { rows } : { rows: [], rowCount: 0 })) as never };
    const r = await runPublicCardBackfill(pool, f.call, { apply: true }, () => {});
    expect(r).toEqual({ candidates: 2, done: 0, skipped: 2, failed: 0, calls: 2 });
  });
  it("counts a bad model output as failed and continues", async () => {
    const f = fake({ nope: 1 });
    const r = await runPublicCardBackfill(f.pool, f.call, { apply: true }, () => {});
    expect(r).toEqual({ candidates: 2, done: 0, skipped: 0, failed: 2, calls: 2 });
    expect(f.queries.filter((q) => q.text.startsWith("UPDATE"))).toHaveLength(0);
  });
});

describe("parseArgs", () => {
  it("defaults to preview and parses --limit", () => {
    expect(parseArgs([])).toEqual({ apply: false, limit: undefined });
    expect(parseArgs(["--apply", "--limit=7"])).toEqual({ apply: true, limit: 7 });
    for (const bad of [["--limit=0"], ["--apply", "--limit", "5"], ["--limit=7abc"], ["--limit=-1"], ["--limit="], ["--aply"], ["5"]]) {
      expect(() => parseArgs(bad)).toThrow(/usage/);
    }
  });
});

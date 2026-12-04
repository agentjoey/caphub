import { describe, expect, it } from "vitest";
import { findEntities, mergeEntities } from "./merge";

function fake(existing: string[] = ["ent_keep", "ent_drop"], failOn?: RegExp) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  let released = false;
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (failOn?.test(text)) throw new Error("boom");
      if (/FROM caphub_v2.entities WHERE id = ANY/.test(text)) return { rows: existing.map((id) => ({ id })), rowCount: existing.length };
      return { rows: [], rowCount: 2 };
    },
    release: () => { released = true; }
  };
  return { calls, isReleased: () => released, pool: { connect: async () => client } as never };
}
const idx = (calls: Array<{ text: string }>, re: RegExp) => calls.findIndex((c) => re.test(c.text));

describe("mergeEntities", () => {
  it("runs every step with keep/drop params in order, drops the entity last, rolls back in preview", async () => {
    const { pool, calls, isReleased } = fake();
    const res = await mergeEntities(pool, { keep: "ent_keep", drop: "ent_drop", apply: false });
    expect(calls[0].text).toBe("BEGIN");
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
    expect(res.applied).toBe(false);
    expect(res.steps.map((s) => s.step)).toEqual([
      "anchors", "member_items_conflicts_soft_deleted", "member_items_repointed", "verification_events",
      "capabilities", "entity_mismatches_rejected", "entity_mismatches_resolved",
      "analysis_runs_reject_entity", "public_card_copied", "entity_deleted"
    ]);
    expect(res.steps.every((s) => s.rowCount === 2)).toBe(true);
    for (const c of calls.filter((c) => /^UPDATE/.test(c.text))) expect(c.values).toEqual(["ent_keep", "ent_drop"]);
    const del = calls.find((c) => /^DELETE FROM caphub_v2.entities/.test(c.text))!;
    expect(del.values).toEqual(["ent_drop"]);
    // conflicting live items are soft-deleted before any item is repointed; delete is last
    expect(idx(calls, /deleted_at = now\(\)/)).toBeLessThan(idx(calls, /UPDATE caphub_v2.member_items SET entity_id/));
    expect(idx(calls, /^DELETE FROM caphub_v2.entities/)).toBe(calls.length - 2);
    expect(idx(calls, /UPDATE caphub_v2.entity_anchors/)).toBeLessThan(idx(calls, /deleted_at = now\(\)/));
    expect(isReleased()).toBe(true);
  });

  it("commits with apply", async () => {
    const { pool, calls } = fake();
    const res = await mergeEntities(pool, { keep: "ent_keep", drop: "ent_drop", apply: true });
    expect(res.applied).toBe(true);
    expect(calls.at(-1)!.text).toBe("COMMIT");
    expect(calls.some((c) => c.text === "ROLLBACK")).toBe(false);
  });

  it("copies public_card only when keep lacks one", async () => {
    const { pool, calls } = fake();
    await mergeEntities(pool, { keep: "ent_keep", drop: "ent_drop", apply: false });
    const copy = calls.find((c) => /jsonb_set/.test(c.text))!;
    expect(copy.text).toContain("NOT (k.card ? 'public_card')");
    expect(copy.text).toContain("d.card ? 'public_card'");
  });

  it("rejects keep === drop before touching the database", async () => {
    const { pool, calls } = fake();
    await expect(mergeEntities(pool, { keep: "ent_a", drop: "ent_a", apply: true })).rejects.toThrow(/different/);
    expect(calls).toEqual([]);
  });

  it.each([["ent_keep"], ["ent_drop"]])("fails clearly and rolls back when %s is missing", async (missing) => {
    const present = ["ent_keep", "ent_drop"].filter((x) => x !== missing);
    const { pool, calls, isReleased } = fake(present);
    await expect(mergeEntities(pool, { keep: "ent_keep", drop: "ent_drop", apply: true })).rejects.toThrow(new RegExp(`${missing} does not exist`));
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
    expect(calls.some((c) => /^UPDATE|^DELETE/.test(c.text))).toBe(false);
    expect(isReleased()).toBe(true);
  });

  it("rolls back and releases on a mid-merge failure, even with apply", async () => {
    const { pool, calls, isReleased } = fake(undefined, /^DELETE FROM caphub_v2.entities/);
    await expect(mergeEntities(pool, { keep: "ent_keep", drop: "ent_drop", apply: true })).rejects.toThrow("boom");
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
    expect(calls.some((c) => c.text === "COMMIT")).toBe(false);
    expect(isReleased()).toBe(true);
  });
});

describe("findEntities", () => {
  it("is a read-only ILIKE query with wildcards escaped", async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const pool = { query: async (text: string, values: unknown[]) => { calls.push({ text, values }); return { rows: [{ id: "ent_1" }] }; } };
    const rows = await findEntities(pool as never, "100%_x");
    expect(rows).toEqual([{ id: "ent_1" }]);
    expect(calls[0].text).toContain("ILIKE");
    expect(calls[0].text).not.toMatch(/UPDATE|DELETE|INSERT/);
    expect(calls[0].values).toEqual(["%100\\%\\_x%"]);
  });
});

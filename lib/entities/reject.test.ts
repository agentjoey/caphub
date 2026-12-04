import { describe, expect, it } from "vitest";
import { rejectMatch } from "./reject";

const ITEM = { capture_id: "cap_1", entity_id: "ent_old", match_method: "vector", match_score: 0.97 };

function fake(opts: { item?: unknown; active?: unknown; latest?: unknown; inserted?: unknown }) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  let released = false;
  const client = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (/FROM caphub_v2.member_items/.test(text)) return { rows: opts.item ? [opts.item] : [] };
      if (/state IN \('queued','running'\) LIMIT 1/.test(text)) return { rows: opts.active ? [opts.active] : [] };
      if (/ORDER BY created_at DESC/.test(text)) return { rows: opts.latest ? [opts.latest] : [] };
      if (/INSERT INTO caphub_v2.analysis_runs/.test(text)) return { rows: opts.inserted ? [opts.inserted] : [] };
      return { rows: [] };
    },
    release: () => { released = true; }
  };
  return { calls, isReleased: () => released, pool: { connect: async () => client } as never };
}
const has = (calls: Array<{ text: string }>, re: RegExp) => calls.some((c) => re.test(c.text));

describe("rejectMatch", () => {
  it("returns null for an item the member does not own, scoped by member_id and locked", async () => {
    const { pool, calls, isReleased } = fake({});
    expect(await rejectMatch(pool, "mem_a", "itm_x")).toBeNull();
    const select = calls.find((c) => /FROM caphub_v2.member_items/.test(c.text))!;
    expect(select.text).toMatch(/member_id = \$1/);
    expect(select.text).toContain("FOR UPDATE");
    expect(select.values).toEqual(["mem_a", "itm_x"]);
    expect(has(calls, /entity_mismatches|analysis_runs \(/)).toBe(false);
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
    expect(isReleased()).toBe(true);
  });

  it("records the mismatch and queues a forced run that excludes the rejected entity", async () => {
    const { pool, calls } = fake({ item: ITEM, latest: { pipeline: "mixed" }, inserted: { id: "run_new" } });
    expect(await rejectMatch(pool, "mem_a", "itm_1")).toEqual({ runId: expect.any(String) });
    const run = calls.find((c) => /INSERT INTO caphub_v2.analysis_runs/.test(c.text))!;
    expect(run.text).toContain("force_new");
    expect(run.text).toContain("reject_entity_id");
    expect(run.values.slice(1)).toEqual(["cap_1", "mixed", "ent_old"]);
    const mismatch = calls.find((c) => /INSERT INTO caphub_v2.entity_mismatches/.test(c.text))!;
    expect(mismatch.values).toEqual(["mem_a", "cap_1", "ent_old", "vector", 0.97]);
    expect(calls.at(-1)!.text).toBe("COMMIT");
  });

  it("does not insert a duplicate run or a second mismatch when one is already active", async () => {
    const { pool, calls } = fake({ item: ITEM, active: { id: "run_active" } });
    expect(await rejectMatch(pool, "mem_a", "itm_1")).toEqual({ runId: "run_active" });
    expect(has(calls, /INSERT INTO/)).toBe(false);
    expect(calls.at(-1)!.text).toBe("COMMIT");
  });

  it("returns the existing run without a mismatch when the insert loses a race", async () => {
    const { pool, calls } = fake({ item: ITEM, latest: { pipeline: "mixed" } });
    let n = 0;
    const orig = (pool as unknown as { connect: () => Promise<{ query: (t: string, v?: unknown[]) => Promise<{ rows: unknown[] }> }> }).connect;
    const client = await orig();
    const q = client.query;
    client.query = async (t, v) => (/state IN \('queued','running'\) LIMIT 1/.test(t) && n++ === 1 ? { rows: [{ id: "run_race" }] } : q(t, v));
    expect(await rejectMatch(pool, "mem_a", "itm_1")).toEqual({ runId: "run_race" });
    expect(has(calls, /entity_mismatches/)).toBe(false);
  });

  it("rolls back and rethrows on error", async () => {
    const { pool, calls, isReleased } = fake({ item: ITEM });
    const client = await (pool as unknown as { connect: () => Promise<{ query: (t: string, v?: unknown[]) => Promise<unknown> }> }).connect();
    const q = client.query;
    client.query = async (t, v) => { if (/ORDER BY created_at/.test(t)) throw new Error("boom"); return q(t, v); };
    await expect(rejectMatch(pool, "mem_a", "itm_1")).rejects.toThrow("boom");
    expect(calls.at(-1)!.text).toBe("ROLLBACK");
    expect(isReleased()).toBe(true);
  });
});

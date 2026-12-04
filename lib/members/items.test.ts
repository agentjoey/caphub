import { describe, expect, it } from "vitest";
import {
  deleteMemberItem, findLiveItemForEntity, getMemberItem, getMemberItemCard, listMemberItems, resolveCaptureEntity, saveMemberItem,
  searchMemberItems
} from "./items";

const ITEM = { id: "itm_1", entityId: "ent_1", captureId: "cap_1", createdAt: new Date("2026-12-04"), title: "T", type: "skill", card: {} };

function recorder(rowCount = 1) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const pool = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      return { rows: text.trimStart().startsWith("SELECT") ? [ITEM] : [], rowCount };
    }
  } as never;
  return { calls, pool };
}

const runAll: Array<[string, (pool: never) => Promise<unknown>]> = [
  ["saveMemberItem", (p) => saveMemberItem(p, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "new" })],
  ["listMemberItems", (p) => listMemberItems(p, "mem_x")],
  ["searchMemberItems", (p) => searchMemberItems(p, "mem_x", "agent")],
  ["getMemberItem", (p) => getMemberItem(p, "mem_x", "itm_1")],
  ["getMemberItemCard", (p) => getMemberItemCard(p, "mem_x", "itm_1")],
  ["deleteMemberItem", (p) => deleteMemberItem(p, "mem_x", "itm_1")],
  ["resolveCaptureEntity", (p) => resolveCaptureEntity(p, "mem_x", "cap_1")],
  ["findLiveItemForEntity", (p) => findLiveItemForEntity(p, "mem_x", "ent_1", "cap_1")]
];

describe("member items isolation", () => {
  for (const [name, run] of runAll) {
    it(`${name}: every SQL filters member_id = $1 with the caller's member id`, async () => {
      const { pool, calls } = recorder();
      await run(pool);
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        expect(c.text).toMatch(/member_id = \$1/);
        expect(c.values[0]).toBe("mem_x");
      }
    });
    it(`${name}: never touches capabilities or object_key`, async () => {
      const { pool, calls } = recorder();
      await run(pool);
      for (const c of calls) {
        expect(c.text).not.toContain("caphub_v2.capabilities");
        expect(c.text).not.toContain("object_key");
      }
    });
  }

  it("reads only return non-deleted rows", async () => {
    const { pool, calls } = recorder();
    await listMemberItems(pool, "mem_x");
    await searchMemberItems(pool, "mem_x", "a");
    await getMemberItem(pool, "mem_x", "itm_1");
    await getMemberItemCard(pool, "mem_x", "itm_1");
    for (const c of calls) expect(c.text).toMatch(/deleted_at IS NULL/);
  });

  it("getMemberItemCard reads the entity's card fields for the member's item; null when absent", async () => {
    const row = { itemId: "itm_1", title: "T", type: "skill", summary: "s", summaryPoints: null, sourceUrl: null };
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const pool = { query: async (text: string, values: unknown[]) => { calls.push({ text, values }); return { rows: [row] }; } } as never;
    expect(await getMemberItemCard(pool, "mem_x", "itm_1")).toEqual({ ...row, publicCard: null, promptUnresolved: 0 });
    expect(calls[0].text).toMatch(/mi\.id = \$2/);
    expect(calls[0].text).toMatch(/e\.summary_points/);
    expect(calls[0].values).toEqual(["mem_x", "itm_1"]);
    const empty = { query: async () => ({ rows: [] }) } as never;
    expect(await getMemberItemCard(empty, "mem_x", "itm_1")).toBeNull();
  });

  it("search matches title and card text with an escaped ILIKE pattern", async () => {
    const { pool, calls } = recorder();
    await searchMemberItems(pool, "mem_x", "50%_a", 5);
    expect(calls[0].text).toMatch(/e\.title ILIKE/);
    expect(calls[0].text).toMatch(/e\.card::text ILIKE/);
    expect(calls[0].values).toEqual(["mem_x", "%50\\%\\_a%", 5]);
  });

  it("saveMemberItem returns the active item for the entity", async () => {
    const { pool } = recorder();
    expect(await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "exact", score: 1 })).toEqual(ITEM);
  });

  it("saveMemberItem checks capture ownership, restores a deleted item and records the match", async () => {
    const { pool, calls } = recorder();
    await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "vector", score: 0.97 });
    const [insert, select] = calls;
    expect(insert.text).toMatch(/EXISTS \(SELECT 1 FROM caphub_v2\.captures WHERE id = \$4 AND member_id = \$1\)/);
    expect(insert.text).toMatch(/ON CONFLICT \(capture_id\) DO UPDATE/);
    expect(insert.text).toMatch(/deleted_at = NULL/);
    expect(insert.text).toMatch(/WHERE member_items\.member_id = excluded\.member_id/);
    expect(insert.text).toMatch(/capture_id <> \$4/);
    expect(insert.values).toEqual(["mem_x", expect.stringMatching(/^itm_/), "ent_1", "cap_1", "vector", 0.97]);
    expect(select.text).toMatch(/EXISTS \(SELECT 1 FROM caphub_v2\.captures WHERE id = \$3 AND member_id = \$1\)/);
  });

  it("saveMemberItem with reviveDeleted: false only updates a live capture item", async () => {
    const { pool, calls } = recorder();
    await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "new" }, { reviveDeleted: false });
    // Still repointed at the new entity, but deleted_at is left alone.
    expect(calls[0].text).toMatch(/SET entity_id = excluded\.entity_id/);
    expect(calls[0].text).not.toMatch(/deleted_at = NULL/);
  });

  it("saveMemberItem defaults to reviving a deleted item", async () => {
    const { pool, calls } = recorder();
    await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "new" });
    expect(calls[0].text).toMatch(/SET deleted_at = NULL, entity_id = excluded\.entity_id/);
  });

  it("saveMemberItem with reviveDeleted: false returns the capture's deleted item instead of null", async () => {
    const calls: string[] = [];
    const pool = {
      query: async (text: string) => {
        calls.push(text);
        const isSelect = text.trimStart().startsWith("SELECT");
        return { rows: isSelect && calls.filter((t) => t.trimStart().startsWith("SELECT")).length === 2 ? [ITEM] : [], rowCount: 0 };
      }
    } as never;
    expect(await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "new" }, { reviveDeleted: false })).toEqual(ITEM);
    expect(calls[2]).toMatch(/mi\.capture_id = \$2/);
    expect(calls[2]).not.toMatch(/deleted_at IS NULL/);
  });

  it("resolveCaptureEntity excludes entities rejected for the capture and not yet re-resolved", async () => {
    const calls: Array<{ text: string }> = [];
    const pool = { query: async (text: string) => { calls.push({ text }); return { rows: [], rowCount: 0 }; } } as never;
    await resolveCaptureEntity(pool, "mem_x", "cap_1");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const c of calls) {
      expect(c.text).toMatch(/NOT EXISTS \(SELECT 1 FROM caphub_v2\.entity_mismatches mm/);
      expect(c.text).toMatch(/mm\.resolved_entity_id IS NULL/);
      expect(c.text).toMatch(/mm\.rejected_entity_id = entity_id/);
    }
  });

  it("saveMemberItem returns null when the capture is not this member's", async () => {
    const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as never;
    expect(await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_other", method: "new" })).toBeNull();
  });

  it("saveMemberItem defaults a missing score to null", async () => {
    const { pool, calls } = recorder();
    await saveMemberItem(pool, "mem_x", { entityId: "ent_1", captureId: "cap_1", method: "new" });
    expect(calls[0].values[5]).toBeNull();
  });

  it("deleteMemberItem conditions on id and member_id; false when nothing matched", async () => {
    const { pool, calls } = recorder(0);
    expect(await deleteMemberItem(pool, "mem_other", "itm_1")).toBe(false);
    expect(calls[0].text).toMatch(/id = \$2 AND member_id = \$1/);
    expect(calls[0].values).toEqual(["mem_other", "itm_1"]);
    const ok = recorder(1);
    expect(await deleteMemberItem(ok.pool, "mem_x", "itm_1")).toBe(true);
  });

  it("getMemberItemCard exposes the stored public card, or null for old / malformed data", async () => {
    const card = { hook: "h", does: [{ trigger: "a", result: "b" }, { trigger: "c", result: "d" }], verified: ["v"], good_for: ["g"], not_for: ["n"], setup: "ready" };
    const row = { itemId: "itm_1", title: "T", type: "skill", summary: null, summaryPoints: null, sourceUrl: null };
    const make = (c: unknown) => ({ query: async () => ({ rows: [{ ...row, card: c }] }) }) as never;
    expect((await getMemberItemCard(make({ public_card: card }), "mem_x", "itm_1"))?.publicCard?.hook).toBe("h");
    expect((await getMemberItemCard(make({}), "mem_x", "itm_1"))?.publicCard).toBeNull();
    expect((await getMemberItemCard(make({ public_card: { hook: 1 } }), "mem_x", "itm_1"))?.publicCard).toBeNull();
    expect((await getMemberItemCard(make(null), "mem_x", "itm_1"))?.publicCard).toBeNull();
    expect(await getMemberItemCard({ query: async () => ({ rows: [] }) } as never, "mem_x", "itm_1")).toBeNull();
  });
});

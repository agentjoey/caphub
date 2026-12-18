import { describe, expect, it } from "vitest";
import { countRunsToday, hasActiveRun, isCaptureObjectPurged, queueAnalysisRun, restoreDuplicateItem } from "./usage";

type Call = { text: string; values: unknown[] };

function fakePool(respond: (text: string, values: unknown[]) => unknown[]) {
  const calls: Call[] = [];
  const pool = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      const rows = respond(text, values);
      return { rows, rowCount: rows.length };
    }
  } as never;
  return { calls, pool };
}

describe("countRunsToday", () => {
  it("passes the time point, scopes by member and uses the Shanghai day", async () => {
    const { pool, calls } = fakePool(() => [{ n: "3" }]);
    const now = new Date("2026-12-04T16:30:00Z");
    expect(await countRunsToday(pool, "mem_a", now)).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain("Asia/Shanghai");
    expect(calls[0].text).toMatch(/member_id = \$1/);
    expect(calls[0].values).toEqual(["mem_a", now]);
  });
  it("leaves out choice runs and runs the member stopped (AJ-1849/1850)", async () => {
    const { pool, calls } = fakePool(() => [{ n: "1" }]);
    await countRunsToday(pool, "mem_a");
    expect(calls[0].text).toContain("ar.choice IS NULL");
    expect(calls[0].text).toContain("ar.error_code IS DISTINCT FROM 'CANCELLED'");
  });
  it("defaults to the current time", async () => {
    const { pool, calls } = fakePool(() => [{ n: "0" }]);
    expect(await countRunsToday(pool, "mem_a")).toBe(0);
    expect(calls[0].values[1]).toBeInstanceOf(Date);
  });
});

describe("restoreDuplicateItem", () => {
  interface Row { id: string; member: string; entity: string; capture: string; method: string; score: number | null; deleted: boolean }
  interface Verification { member: string; capture: string; entity: string }

  /**
   * member_items / verification_events as small tables (creation order), with saveMemberItem's
   * insert guard and upsert applied, so the resulting collection state can be asserted.
   */
  function tables(items: Row[], verifications: Verification[]) {
    const { pool, calls } = fakePool((text, v) => {
      if (text.includes("FROM caphub_v2.verification_events")) {
        return verifications.filter((x) => x.member === v[0] && x.capture === v[1]).map((x) => ({ entity_id: x.entity }));
      }
      if (text.startsWith("SELECT entity_id FROM caphub_v2.member_items")) {
        return items.filter((i) => i.member === v[0] && i.capture === v[1]).map((i) => ({ entity_id: i.entity }));
      }
      if (text.includes("SELECT match_method, match_score")) {
        const mine = items.filter((i) => i.member === v[0] && i.entity === v[1]);
        const pick = mine.find((i) => i.capture === v[2]) ?? mine.at(-1);
        return pick ? [{ match_method: pick.method, match_score: pick.score }] : [];
      }
      if (text.includes("INSERT INTO caphub_v2.member_items")) {
        const [member, id, entity, capture, method, score] = v as [string, string, string, string, string, number | null];
        if (items.some((i) => i.member === member && i.entity === entity && !i.deleted && i.capture !== capture)) return [];
        const own = items.find((i) => i.capture === capture);
        if (own) Object.assign(own, { deleted: false, entity, method, score });
        else items.push({ id, member, entity, capture, method, score, deleted: false });
        return [];
      }
      if (text.includes("mi.entity_id = $2")) {
        return items.filter((i) => i.member === v[0] && i.entity === v[1] && !i.deleted)
          .map((i) => ({ id: i.id, entityId: i.entity, captureId: i.capture, createdAt: new Date(), title: "T", type: "skill", card: {} }));
      }
      return [];
    });
    return { pool, calls, items };
  }

  it("restores the capture's own deleted item with its stored entity and match method", async () => {
    const { pool, calls, items } = tables(
      [{ id: "itm_1", member: "mem_a", entity: "ent_9", capture: "cap_1", method: "anchor", score: 0.7, deleted: true }],
      [{ member: "mem_a", capture: "cap_1", entity: "ent_9" }]
    );
    const item = await restoreDuplicateItem(pool, "mem_a", "cap_1");
    expect(item).toMatchObject({ id: "itm_1", entityId: "ent_9", captureId: "cap_1" });
    expect(items[0].deleted).toBe(false);
    const insert = calls.find((c) => c.text.includes("INSERT INTO caphub_v2.member_items"));
    expect(insert?.values).toContain("ent_9");
    expect(insert?.values).toContain("anchor");
    for (const c of calls) {
      expect(c.text).toMatch(/member_id = \$1/);
      expect(c.values[0]).toBe("mem_a");
      expect(c.text).not.toContain("caphub_v2.capabilities");
    }
  });

  it("no own item row but a verification event: returns the member's live item for that entity", async () => {
    const { pool, items } = tables(
      [{ id: "itm_c1", member: "mem_a", entity: "ent_e", capture: "cap_1", method: "new", score: null, deleted: false }],
      [{ member: "mem_a", capture: "cap_2", entity: "ent_e" }]
    );
    const item = await restoreDuplicateItem(pool, "mem_a", "cap_2");
    expect(item).toMatchObject({ id: "itm_c1", entityId: "ent_e" });
    expect(items).toHaveLength(1);
  });

  it("own row soft-deleted at the rejected entity, verification event at E: resolves E, never the rejected one", async () => {
    const { pool, calls, items } = tables(
      [
        { id: "itm_c1", member: "mem_a", entity: "ent_e", capture: "cap_1", method: "new", score: null, deleted: false },
        { id: "itm_wrong", member: "mem_a", entity: "ent_wrong", capture: "cap_2", method: "vector", score: 0.9, deleted: true }
      ],
      [{ member: "mem_a", capture: "cap_2", entity: "ent_e" }]
    );
    const item = await restoreDuplicateItem(pool, "mem_a", "cap_2");
    expect(item).toMatchObject({ id: "itm_c1", entityId: "ent_e" });
    expect(items.find((i) => i.id === "itm_wrong")).toMatchObject({ entity: "ent_wrong", deleted: true });
    for (const c of calls) expect(c.values).not.toContain("ent_wrong");
  });

  it("re-saves this capture at E when the member no longer holds E anywhere", async () => {
    const { pool, items } = tables(
      [
        { id: "itm_c1", member: "mem_a", entity: "ent_e", capture: "cap_1", method: "anchor", score: null, deleted: true },
        { id: "itm_wrong", member: "mem_a", entity: "ent_wrong", capture: "cap_2", method: "vector", score: 0.9, deleted: true }
      ],
      [{ member: "mem_a", capture: "cap_2", entity: "ent_e" }]
    );
    const item = await restoreDuplicateItem(pool, "mem_a", "cap_2");
    expect(item).toMatchObject({ id: "itm_wrong", entityId: "ent_e", captureId: "cap_2" });
    expect(items.find((i) => i.id === "itm_wrong")).toMatchObject({ entity: "ent_e", method: "anchor", deleted: false });
  });

  it("falls back to the capture's own row when there is no verification event", async () => {
    const { pool } = tables(
      [{ id: "itm_1", member: "mem_a", entity: "ent_9", capture: "cap_1", method: "exact", score: null, deleted: true }], []
    );
    expect(await restoreDuplicateItem(pool, "mem_a", "cap_1")).toMatchObject({ id: "itm_1", entityId: "ent_9" });
  });

  it("returns null and writes nothing when there is no record", async () => {
    const { pool, calls } = fakePool(() => []);
    expect(await restoreDuplicateItem(pool, "mem_a", "cap_1")).toBeNull();
    expect(calls.some((c) => /INSERT|UPDATE/.test(c.text))).toBe(false);
    for (const c of calls) expect(c.values[0]).toBe("mem_a");
  });
});

describe("hasActiveRun", () => {
  it("is true when a queued or running analysis run exists", async () => {
    const yes = fakePool(() => [{ id: "run_1" }]);
    expect(await hasActiveRun(yes.pool, "cap_1")).toBe(true);
    expect(yes.calls[0].text).toContain("'queued','running'");
    expect(await hasActiveRun(fakePool(() => []).pool, "cap_1")).toBe(false);
  });
});

describe("queueAnalysisRun", () => {
  it("returns null without inserting when the capture is not the member's", async () => {
    const { pool, calls } = fakePool(() => []);
    expect(await queueAnalysisRun(pool, "mem_a", "cap_1", "mixed")).toBeNull();
    expect(calls.some((c) => c.text.includes("INSERT"))).toBe(false);
    expect(calls[0].text).toMatch(/member_id = \$1/);
    expect(calls[0].values[0]).toBe("mem_a");
  });
  it("inserts a non-forced run for an owned capture", async () => {
    const { pool, calls } = fakePool((text) => (text.includes("INSERT") ? [{ id: "run_new" }] : [{ one: 1 }]));
    expect(await queueAnalysisRun(pool, "mem_a", "cap_1", "mixed")).toEqual({ runId: "run_new" });
    const insert = calls.find((c) => c.text.includes("INSERT"));
    expect(insert?.text).toContain("ON CONFLICT (capture_id, pipeline) WHERE state IN ('queued','running') AND kind = 'analysis' DO NOTHING");
    expect(insert?.values.slice(3)).toEqual([false, null]);
    const pending = calls.find((c) => c.text.includes("entity_mismatches"));
    expect(pending?.text).toMatch(/member_id = \$1 AND capture_id = \$2 AND resolved_entity_id IS NULL/);
    expect(pending?.values).toEqual(["mem_a", "cap_1"]);
  });
  it("queues a forced re-run excluding the latest unresolved rejected entity", async () => {
    const { pool, calls } = fakePool((text) => {
      if (text.includes("INSERT")) return [{ id: "run_new" }];
      if (text.includes("entity_mismatches")) return [{ rejected_entity_id: "ent_bad" }];
      return [{ one: 1 }];
    });
    expect(await queueAnalysisRun(pool, "mem_a", "cap_1", "mixed")).toEqual({ runId: "run_new" });
    const insert = calls.find((c) => c.text.includes("INSERT"));
    expect(insert?.text).toContain("force_new, reject_entity_id");
    expect(insert?.values.slice(3)).toEqual([true, "ent_bad"]);
  });
  it("returns the existing run on conflict", async () => {
    const { pool } = fakePool((text) => {
      if (text.includes("INSERT")) return [];
      if (text.includes("analysis_runs")) return [{ id: "run_old" }];
      return [{ one: 1 }];
    });
    expect(await queueAnalysisRun(pool, "mem_a", "cap_1", "mixed")).toEqual({ runId: "run_old" });
  });
});

describe("isCaptureObjectPurged", () => {
  it("is true for an image whose retention row is purged, scoped by member", async () => {
    const { pool, calls } = fakePool(() => [{ purged: true }]);
    expect(await isCaptureObjectPurged(pool, "mem_a", "cap_1")).toBe(true);
    expect(calls[0].text).toMatch(/member_id = \$1/);
    expect(calls[0].values[0]).toBe("mem_a");
  });
  it("is false for text / link captures or unpurged images", async () => {
    expect(await isCaptureObjectPurged(fakePool(() => [{ purged: false }]).pool, "mem_a", "cap_1")).toBe(false);
    expect(await isCaptureObjectPurged(fakePool(() => []).pool, "mem_a", "cap_1")).toBe(false);
  });
});

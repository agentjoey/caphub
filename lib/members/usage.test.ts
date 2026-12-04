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
  it("defaults to the current time", async () => {
    const { pool, calls } = fakePool(() => [{ n: "0" }]);
    expect(await countRunsToday(pool, "mem_a")).toBe(0);
    expect(calls[0].values[1]).toBeInstanceOf(Date);
  });
});

describe("restoreDuplicateItem", () => {
  const ITEM = { id: "itm_1", entityId: "ent_9", captureId: "cap_1", createdAt: new Date(), title: "T", type: "skill", card: {} };

  it("restores with the stored entity and match method", async () => {
    const { pool, calls } = fakePool((text) => {
      if (text.includes("FROM caphub_v2.member_items mi") && text.includes("match_method")) {
        return [{ entity_id: "ent_9", match_method: "anchor", match_score: 0.7 }];
      }
      return text.trimStart().startsWith("SELECT") ? [ITEM] : [];
    });
    const item = await restoreDuplicateItem(pool, "mem_a", "cap_1");
    expect(item).toEqual(ITEM);
    const insert = calls.find((c) => c.text.includes("INSERT INTO caphub_v2.member_items"));
    expect(insert?.values).toContain("ent_9");
    expect(insert?.values).toContain("anchor");
    for (const c of calls) {
      expect(c.text).toMatch(/member_id = \$1/);
      expect(c.values[0]).toBe("mem_a");
    }
  });
  it("returns null and writes nothing when there is no record", async () => {
    const { pool, calls } = fakePool(() => []);
    expect(await restoreDuplicateItem(pool, "mem_a", "cap_1")).toBeNull();
    expect(calls.some((c) => /INSERT|UPDATE/.test(c.text))).toBe(false);
    expect(calls[0].values[0]).toBe("mem_a");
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
    expect(insert?.text).toContain("false");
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

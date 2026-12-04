import { describe, expect, it } from "vitest";
import { purgeDeletedCapabilities, purgeOrphanEntities, sweepRetention } from "./retention";

describe("sweepRetention", () => {
  it("dry-run reports eligible without deleting", async () => {
    const deleted: string[] = [];
    const key = "sha256/aa/" + "a".repeat(64);
    const client = {
      async query(text: string) {
        if (text.startsWith("SELECT object_key FROM caphub_v2.retention")) return { rows: [{ object_key: key }] };
        if (text.startsWith("SELECT 1 FROM caphub_v2.retention")) return { rows: [{ "?column?": 1 }] };
        return { rows: [] };
      },
      release() {}
    };
    const pool = { connect: async () => client, query: client.query } as never;
    const out = await sweepRetention({ pool, objects: { deleteExact: async (k: string) => { deleted.push(k); } } }, { now: new Date(), dryRun: true });
    expect(out).toEqual([{ objectKey: key, state: "eligible" }]);
    expect(deleted).toEqual([]);
  });

  it("non-dry-run deletes the object and marks it purged", async () => {
    const deleted: string[] = [];
    const key = "sha256/bb/" + "b".repeat(64);
    const updates: string[] = [];
    const client = {
      async query(text: string, params?: unknown[]) {
        if (text.startsWith("SELECT object_key FROM caphub_v2.retention")) return { rows: [{ object_key: key }] };
        if (text.startsWith("SELECT 1 FROM caphub_v2.retention")) return { rows: [{ "?column?": 1 }] };
        if (text.startsWith("UPDATE caphub_v2.retention SET purged_at")) { updates.push(String(params?.[0])); return { rows: [] }; }
        return { rows: [] };
      },
      release() {}
    };
    const pool = { connect: async () => client, query: client.query } as never;
    const out = await sweepRetention({ pool, objects: { deleteExact: async (k: string) => { deleted.push(k); } } }, { now: new Date(), dryRun: false });
    expect(out).toEqual([{ objectKey: key, state: "purged" }]);
    expect(deleted).toEqual([key]);
    expect(updates).toEqual([key]);
  });

  it("marks failed and does not update purged_at when deleteExact throws", async () => {
    const key = "sha256/cc/" + "c".repeat(64);
    const errorUpdates: string[] = [];
    const purgedUpdates: string[] = [];
    const client = {
      async query(text: string, params?: unknown[]) {
        if (text.startsWith("SELECT object_key FROM caphub_v2.retention")) return { rows: [{ object_key: key }] };
        if (text.startsWith("SELECT 1 FROM caphub_v2.retention")) return { rows: [{ "?column?": 1 }] };
        if (text.startsWith("UPDATE caphub_v2.retention SET error_code")) { errorUpdates.push(String(params?.[0])); return { rows: [] }; }
        if (text.startsWith("UPDATE caphub_v2.retention SET purged_at")) { purgedUpdates.push(String(params?.[0])); return { rows: [] }; }
        return { rows: [] };
      },
      release() {}
    };
    const pool = { connect: async () => client, query: client.query } as never;
    const out = await sweepRetention({ pool, objects: { deleteExact: async () => { throw new Error("boom"); } } }, { now: new Date(), dryRun: false });
    expect(out).toEqual([{ objectKey: key, state: "failed" }]);
    expect(errorUpdates).toEqual([key]);
    expect(purgedUpdates).toEqual([]);
  });

  it("skips silently, without deleting, when the row is no longer eligible after the lock", async () => {
    const key = "sha256/dd/" + "d".repeat(64);
    const deleted: string[] = [];
    const client = {
      async query(text: string) {
        if (text.startsWith("SELECT object_key FROM caphub_v2.retention")) return { rows: [{ object_key: key }] };
        if (text.startsWith("SELECT 1 FROM caphub_v2.retention")) return { rows: [] };
        return { rows: [] };
      },
      release() {}
    };
    const pool = { connect: async () => client, query: client.query } as never;
    const out = await sweepRetention({ pool, objects: { deleteExact: async (k: string) => { deleted.push(k); } } }, { now: new Date(), dryRun: false });
    expect(out).toEqual([]);
    expect(deleted).toEqual([]);
  });

  it("rejects a limit outside 1..25", async () => {
    const pool = { connect: async () => ({ query: async () => ({ rows: [] }), release() {} }), query: async () => ({ rows: [] }) } as never;
    await expect(sweepRetention({ pool, objects: { deleteExact: async () => {} } }, { now: new Date(), dryRun: true, limit: 0 })).rejects.toThrow();
    await expect(sweepRetention({ pool, objects: { deleteExact: async () => {} } }, { now: new Date(), dryRun: true, limit: 26 })).rejects.toThrow();
    await expect(sweepRetention({ pool, objects: { deleteExact: async () => {} } }, { now: new Date(), dryRun: true, limit: 1.5 })).rejects.toThrow();
  });

  it("hard-deletes capabilities soft-deleted more than 30 days ago", async () => {
    const calls: string[] = [];
    const pool = { query: async (t: string) => { calls.push(t); return { rows: [], rowCount: 2 }; } } as never;
    expect(await purgeDeletedCapabilities(pool, new Date("2026-10-20T00:00:00Z"))).toBe(2);
    expect(calls[0]).toMatch(/DELETE FROM caphub_v2\.capabilities WHERE deleted_at <= \$1::timestamptz - interval '30 days'/);
  });
  it("deletes only entities with no capabilities and no member_items reference", async () => {
    const calls: string[] = [];
    const pool = { query: async (t: string) => { calls.push(t); return { rows: [], rowCount: 3 }; } } as never;
    expect(await purgeOrphanEntities(pool)).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/DELETE FROM caphub_v2\.entities e/);
    expect(calls[0]).toMatch(/NOT EXISTS \(SELECT 1 FROM caphub_v2\.capabilities c WHERE c\.entity_id = e\.id\)/);
    expect(calls[0]).toMatch(/NOT EXISTS \(SELECT 1 FROM caphub_v2\.member_items m WHERE m\.entity_id = e\.id\)/);
    expect(calls[0]).not.toMatch(/deleted_at/);
  });
});

import { describe, expect, it } from "vitest";
import { submitCapture, listRecentCaptures, requeueStoppedCapture } from "./captures";
import { collectPrompts } from "../analysis/prompt-locate";

function fakePool(existing: { id: string } | null) {
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const client = {
    async query(text: string, values: unknown[] = []) {
      queries.push({ text, values });
      if (text.startsWith("SELECT id FROM caphub_v2.captures")) return { rows: existing ? [existing] : [], rowCount: existing ? 1 : 0 };
      return { rows: [], rowCount: 1 };
    },
    release() {}
  };
  return { queries, pool: { connect: async () => client } as never };
}

const objects = {
  putIfAbsent: async () => ({ key: "sha256/ab/" + "a".repeat(64), digest: "a".repeat(64), bytes: 1 }),
  putThumbnail: async () => {}
} as never;

describe("submitCapture", () => {
  it("inserts and enqueues a pilot member's capture like any other (AJ-1636)", async () => {
    const { pool, queries } = fakePool(null);
    const out = await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "telegram", kind: "text", text: "hi", memberId: "mem_pilot" });
    expect(out.duplicate).toBe(false);
    expect(out.runId).toMatch(/^run_/);
    const dedupe = queries.find((q) => q.text.startsWith("SELECT id FROM caphub_v2.captures"))!;
    expect(dedupe.values[1]).toBe("mem_pilot");
    const insert = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
    expect(insert.values[11]).toBe("mem_pilot");
    expect(queries.some((q) => q.text.startsWith("INSERT INTO caphub_v2.analysis_runs"))).toBe(true);
  });
  it("inserts capture and queued run for new text", async () => {
    const { pool, queries } = fakePool(null);
    const out = await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: "hi" });
    expect(out.duplicate).toBe(false);
    expect(out.runId).toMatch(/^run_/);
    expect(queries.some((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))).toBe(true);
    expect(queries.some((q) => q.text.startsWith("INSERT INTO caphub_v2.analysis_runs"))).toBe(true);
  });
  it("preserves multiline prompt text from capture persistence through prompt extraction", async () => {
    const { pool, queries } = fakePool(null);
    const original = "Follow this configuration:\n  model:\n    name: example\n\n  output:\n    format: yaml\nKeep the indentation exactly.";

    await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: original });

    const insert = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
    const persistedText = String(insert.values[5]);
    const result = collectPrompts({
      material: { kind: "text", text: persistedText },
      extraction: null,
      locators: [{ start: "Follow this configuration:", end: "Keep the indentation exactly." }]
    });

    expect(persistedText).toBe(original);
    expect(result.prompts).toEqual([original]);
  });
  it("strips NUL from persisted capture text while preserving surrounding whitespace", async () => {
    const { pool, queries } = fakePool(null);
    const original = "  first line\n\tsecond\u0000 line  ";

    await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: original });

    const insert = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
    expect(insert.values[5]).toBe("  first line\n\tsecond line  ");
  });
  it("scopes dedupe and insert by member, defaulting to the owner", async () => {
    for (const [memberId, expected] of [["mem_owner", "mem_owner"], [undefined, "mem_owner"]] as const) {
      const { pool, queries } = fakePool(null);
      await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: "hi", memberId });
      const select = queries.find((q) => q.text.startsWith("SELECT id FROM caphub_v2.captures"))!;
      expect(select.text).toMatch(/dedupe_key = \$1 AND member_id = \$2/);
      expect(select.values[1]).toBe(expected);
      const insert = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
      expect(insert.text).toContain("member_id");
      expect(insert.values).toContain(expected);
    }
  });
  it("returns existing capture on duplicate without enqueuing", async () => {
    const { pool, queries } = fakePool({ id: "cap_existing" });
    const out = await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: "hi" });
    expect(out).toEqual({ captureId: "cap_existing", runId: null, duplicate: true });
    expect(queries.some((q) => q.text.startsWith("INSERT INTO caphub_v2.analysis_runs"))).toBe(false);
  });
  it("stores the note on a new capture and replaces it on a duplicate, before the commit (AJ-1851)", async () => {
    const fresh = fakePool(null);
    await submitCapture({ pool: fresh.pool, objects, pipeline: "minimax" }, { source: "telegram", kind: "image", bytes: new Uint8Array([1]), mimeType: "image/png", memberId: "mem_p", note: "第三个\u0000" });
    const insert = fresh.queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
    expect(insert.text).toContain("note");
    expect(insert.values[12]).toBe("第三个");
    const noNote = fakePool(null);
    await submitCapture({ pool: noNote.pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: "hi" });
    expect(noNote.queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!.values[12]).toBeNull();

    const dup = fakePool({ id: "cap_existing" });
    await submitCapture({ pool: dup.pool, objects, pipeline: "minimax" }, { source: "telegram", kind: "image", bytes: new Uint8Array([1]), mimeType: "image/png", memberId: "mem_p", note: "能在手机用吗" });
    const texts = dup.queries.map((q) => q.text);
    const update = dup.queries.find((q) => q.text.startsWith("UPDATE caphub_v2.captures SET note"))!;
    expect(update.values).toEqual(["cap_existing", "能在手机用吗"]);
    expect(texts.indexOf(update.text)).toBeLessThan(texts.indexOf("COMMIT"));
    const dupNoNote = fakePool({ id: "cap_existing" });
    await submitCapture({ pool: dupNoNote.pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: "hi" });
    expect(dupNoNote.queries.some((q) => q.text.includes("SET note"))).toBe(false);
  });
  it("tracks a new image's object for retention", async () => {
    const { pool, queries } = fakePool(null);
    await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "image", bytes: new Uint8Array([1]), mimeType: "image/png" });
    const r = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.retention"))!;
    expect(r.values).toEqual(["sha256/ab/" + "a".repeat(64)]);
    expect(r.text).toContain("VALUES ($1, now() + interval '30 days')");
  });
  it("resets a purged retention row when the image is re-uploaded, including as a duplicate", async () => {
    for (const existing of [null, { id: "cap_existing" }]) {
      const { pool, queries } = fakePool(existing);
      await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "image", bytes: new Uint8Array([1]), mimeType: "image/png" });
      const r = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.retention"))!;
      expect(r.text).toContain("ON CONFLICT (object_key) DO UPDATE SET purged_at = NULL, error_code = NULL, eligible_at = excluded.eligible_at");
      expect(r.text).toContain("WHERE caphub_v2.retention.purged_at IS NOT NULL");
      const idx = queries.indexOf(r);
      expect(queries.findIndex((q) => q.text === "COMMIT")).toBeGreaterThan(idx);
    }
  });
  it("does not touch retention for text captures", async () => {
    const { pool, queries } = fakePool(null);
    await submitCapture({ pool, objects, pipeline: "minimax" }, { source: "web", kind: "text", text: "hi" });
    expect(queries.some((q) => q.text.includes("caphub_v2.retention"))).toBe(false);
  });

  it("generates and stores a thumbnail for an image capture, writing thumb_key", async () => {
    const { pool, queries } = fakePool(null);
    const stored: Array<{ key: string; bytes: Uint8Array }> = [];
    const objectsWithThumb = {
      putIfAbsent: async () => ({ key: "sha256/ab/" + "a".repeat(64), digest: "a".repeat(64), bytes: 1 }),
      putThumbnail: async (key: string, bytes: Uint8Array) => { stored.push({ key, bytes }); }
    } as never;
    const pngBytes = await realPng();
    await submitCapture({ pool, objects: objectsWithThumb, pipeline: "minimax" }, { source: "web", kind: "image", bytes: pngBytes, mimeType: "image/png" });
    expect(stored).toHaveLength(1);
    expect(stored[0]!.key).toBe(`thumb/sha256/aa/${"a".repeat(64)}.webp`);
    const insert = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
    expect(insert.text).toContain("thumb_key");
    expect(insert.values).toContain(`thumb/sha256/aa/${"a".repeat(64)}.webp`);
  });

  it("does not block the capture when thumbnail generation fails, leaving thumb_key null", async () => {
    const { pool, queries } = fakePool(null);
    const objectsThumbFails = {
      putIfAbsent: async () => ({ key: "sha256/ab/" + "a".repeat(64), digest: "a".repeat(64), bytes: 1 }),
      putThumbnail: async () => { throw new Error("s3 down"); }
    } as never;
    const out = await submitCapture({ pool, objects: objectsThumbFails, pipeline: "minimax" }, { source: "web", kind: "image", bytes: new Uint8Array([1, 2, 3]), mimeType: "image/png" });
    expect(out.duplicate).toBe(false);
    const insert = queries.find((q) => q.text.startsWith("INSERT INTO caphub_v2.captures"))!;
    expect(insert.values).toContain(null);
    expect(insert.text).toContain("thumb_key");
  });
});

async function realPng(): Promise<Uint8Array> {
  const sharp = (await import("sharp")).default;
  const buf = await sharp({ create: { width: 20, height: 20, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer();
  return new Uint8Array(buf);
}

describe("listRecentCaptures", () => {
  it("selects capture and capability preview fields", async () => {
    const row = {
      id: "cap_1", kind: "text", createdAt: "2026-09-19T00:00:00.000Z", runState: "done",
      capabilityId: "cab_1", errorCode: null, objectKey: null, thumbKey: null, text: "hello", url: null,
      title: "Some capability", verdict: "keep", deleted: false
    };
    let queryText = "";
    let queryValues: unknown[] = [];
    const pool = { query: async (text: string, values: unknown[]) => { queryText = text; queryValues = values; return { rows: [row] }; } } as never;
    const out = await listRecentCaptures(pool, 20);
    expect(out).toEqual([row]);
    expect(queryText).toContain("WHERE c.member_id = $2");
    expect(queryValues).toEqual([20, "mem_owner"]);
    expect(queryText).toContain('c.object_key AS "objectKey"');
    expect(queryText).toContain('c.thumb_key AS "thumbKey"');
    expect(queryText).toContain('left(c.text, 140) AS text');
    expect(queryText).toContain("c.url, cb.title, cb.verdict");
    expect(queryText).toContain('(cb.deleted_at IS NOT NULL) AS deleted');
    // The row's run state describes the capture's ANALYSIS: a deep run must not make a recent
    // row read 分析中/失败 (and offer 重跑) for a dive that has nothing to do with the capture's
    // own analysis (M3.6 fix round 2).
    expect(queryText).toContain("WHERE capture_id = c.id AND kind = 'analysis'");
  });

  it("reads the succeeded steps of a running analysis only, for the live stage display", async () => {
    let queryText = "";
    const pool = { query: async (text: string) => { queryText = text; return { rows: [] }; } } as never;
    await listRecentCaptures(pool, 20);
    expect(queryText).toContain('AS "okSteps"');
    // Only succeeded attempts move the stage on, and only while the run is still running.
    expect(queryText).toMatch(/FILTER \(WHERE s\.ok\)/);
    expect(queryText).toContain("s.run_id = r.id AND r.state = 'running'");
  });
});

describe("requeueStoppedCapture (AJ-1853)", () => {
  it("queues only when the latest run stopped or waits for a choice and there is no live card", async () => {
    const calls: Array<{ text: string; values: unknown[] }> = [];
    const pool = { query: async (text: string, values: unknown[]) => { calls.push({ text, values }); return { rows: [{ id: values[0] }] }; } } as never;
    const id = await requeueStoppedCapture(pool, "cap_1", "mixed");
    expect(id).toMatch(/^run_/);
    const text = calls[0].text.replace(/\s+/g, " ");
    expect(text).toContain("ar.error_code IN ('NEEDS_CHOICE', 'CANCELLED')");
    expect(text).toContain("ORDER BY ar.created_at DESC LIMIT 1");
    expect(text).toContain("NOT EXISTS (SELECT 1 FROM caphub_v2.capabilities cb WHERE cb.capture_id = $2 AND cb.deleted_at IS NULL)");
    expect(text).toContain("ON CONFLICT (capture_id, pipeline) WHERE state IN ('queued','running') AND kind = 'analysis' DO NOTHING");
    expect(calls[0].values.slice(1)).toEqual(["cap_1", "mixed"]);
    const none = { query: async () => ({ rows: [] }) } as never;
    expect(await requeueStoppedCapture(none, "cap_1", "mixed")).toBeNull();
  });
});

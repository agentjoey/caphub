import { describe, expect, it } from "vitest";
import { buildPilotDashboard, loadPilotData, shanghaiWeekStart, type PilotData } from "./stats";

const d = (s: string) => new Date(s);
// Now: Wed 2026-12-02 12:00 UTC => Shanghai Wed 20:00; current week starts Mon 2026-11-30 (Shanghai).
const NOW = d("2026-12-02T12:00:00Z");

describe("shanghaiWeekStart", () => {
  it("returns Monday 00:00 Shanghai as a UTC instant", () => {
    expect(shanghaiWeekStart(NOW).toISOString()).toBe("2026-11-29T16:00:00.000Z");
  });
  it("Sunday 20:00 UTC is already Monday in Shanghai (next week); Sunday 15:59 UTC is still the old week", () => {
    expect(shanghaiWeekStart(d("2026-11-29T16:00:00Z")).toISOString()).toBe("2026-11-29T16:00:00.000Z");
    expect(shanghaiWeekStart(d("2026-11-29T15:59:59Z")).toISOString()).toBe("2026-11-22T16:00:00.000Z");
    expect(shanghaiWeekStart(d("2026-11-29T20:00:00Z")).toISOString()).toBe("2026-11-29T16:00:00.000Z");
  });
});

const base: PilotData = { members: [], captures: [], verifications: [], mismatches: [] };

describe("buildPilotDashboard", () => {
  it("returns nulls, not NaN, for empty data", () => {
    const r = buildPilotDashboard(base, NOW);
    expect(r.overview).toEqual({ pilotCount: 0, retention: { rate: null, eligible: 0 }, avgWeeklySubmissions: null, hitRate: null, mismatchRate: null });
    expect(r.weeks).toHaveLength(8);
    expect(r.weeks.every((w) => w.hitRate === null && w.submissions === 0)).toBe(true);
    expect(r.overlap).toEqual([]);
  });

  const data: PilotData = {
    members: [
      { id: "old", displayName: "Old", status: "active", registeredAt: d("2026-10-01T00:00:00Z") }, // >= 4 weeks
      { id: "new", displayName: null, status: "blocked", registeredAt: d("2026-11-28T00:00:00Z") }, // < 2 weeks
    ],
    captures: [
      { id: "c1", memberId: "old", createdAt: d("2026-10-10T00:00:00Z"), matchMethod: "new" }, // week 2
      { id: "c2", memberId: "old", createdAt: d("2026-10-17T00:00:00Z"), matchMethod: "exact" }, // week 3
      { id: "c3", memberId: "old", createdAt: d("2026-10-24T00:00:00Z"), matchMethod: "vector" }, // week 4
      { id: "c4", memberId: "old", createdAt: d("2026-11-30T01:00:00Z"), matchMethod: null }, // this week, no item
      { id: "c5", memberId: "new", createdAt: d("2026-11-29T15:59:00Z"), matchMethod: "anchor" }, // Sun 23:59 Shanghai: previous week
      { id: "c6", memberId: "new", createdAt: d("2026-11-29T16:01:00Z"), matchMethod: "new" }, // Mon 00:01 Shanghai: this week
    ],
    verifications: [],
    mismatches: [{ memberId: "old", at: d("2026-12-01T00:00:00Z") }],
  };

  it("counts submissions without an item only as submissions, not in the hit-rate denominator", () => {
    const r = buildPilotDashboard(data, NOW);
    expect(r.overview.hitRate).toBe(3 / 5); // exact, vector, anchor hit; 2 new
    expect(r.overview.mismatchRate).toBe(1 / 5);
    const old = r.members.find((m) => m.id === "old")!;
    expect(old.total).toBe(4);
    expect(old.hitRate).toBe(2 / 3);
  });

  it("orders members by registration, newest first; last7 is a rolling 7x24h window", () => {
    const r = buildPilotDashboard(data, NOW);
    expect(r.members.map((m) => m.id)).toEqual(["new", "old"]);
    expect(r.members[0].last7).toBe(2);
    expect(r.members[1].last7).toBe(1);
  });

  it("member-weeks: pending (not ✗) when the week has not ended; yes/no for finished weeks", () => {
    const r = buildPilotDashboard(data, NOW);
    expect(r.members[0].retention).toEqual(["pending", "pending", "pending"]); // registered 4 days ago
    expect(r.members[1].retention).toEqual(["yes", "yes", "yes"]);
    const gap = buildPilotDashboard({ ...data, captures: data.captures.filter((c) => c.id !== "c2") }, NOW);
    expect(gap.members[1].retention).toEqual(["yes", "no", "yes"]);
  });

  it("retention only counts pilots registered >= 28 days ago", () => {
    expect(buildPilotDashboard(data, NOW).overview.retention).toEqual({ rate: 1, eligible: 1 });
    const gap = buildPilotDashboard({ ...data, captures: data.captures.filter((c) => c.id !== "c2") }, NOW);
    expect(gap.overview.retention).toEqual({ rate: 0, eligible: 1 });
    const none = buildPilotDashboard({ ...data, members: [data.members[1]], captures: [], mismatches: [] }, NOW);
    expect(none.overview.retention).toEqual({ rate: null, eligible: 0 });
  });

  it("weekly table splits at the Shanghai Monday boundary, newest first, with mismatches", () => {
    const r = buildPilotDashboard(data, NOW);
    expect(r.weeks[0]).toMatchObject({ weekStart: "2026-11-30", submissions: 2, hits: 0, created: 1, hitRate: 0, mismatches: 1 });
    expect(r.weeks[1]).toMatchObject({ weekStart: "2026-11-23", submissions: 1, hits: 1, created: 0, hitRate: 1 });
    expect(r.memberWeeks.weeks).toEqual(["2026-11-30", "2026-11-23", "2026-11-16", "2026-11-09"]);
    expect(r.memberWeeks.rows).toEqual([
      { memberId: "new", displayName: null, counts: [1, 1, 0, 0] },
      { memberId: "old", displayName: "Old", counts: [1, 0, 0, 0] },
    ]);
  });

  it("average weekly submissions uses the last 4 complete weeks, per pilot registered by then", () => {
    // Complete weeks start 11-23, 11-16, 11-09, 11-02. c5 falls in 11-23 (1 submission, 2 pilots registered before its end).
    const r = buildPilotDashboard(data, NOW);
    expect(r.overview.avgWeeklySubmissions).toBeCloseTo((1 / 2 + 0 + 0 + 0) / 4);
  });

  it("overlap: >=2 distinct verifiers (owner counts), repeats by one member do not, sorted and weekly counts", () => {
    const v = (memberId: string, entityId: string, at: string) => ({ memberId, entityId, entityTitle: `T-${entityId}`, at: d(at) });
    const r = buildPilotDashboard({ ...base, verifications: [
      v("a", "e1", "2026-12-01T00:00:00Z"), v("b", "e1", "2026-11-25T00:00:00Z"), v("mem_owner", "e1", "2026-11-10T00:00:00Z"),
      v("a", "e2", "2026-12-01T00:00:00Z"), v("b", "e2", "2026-11-20T00:00:00Z"),
      v("a", "e3", "2026-12-01T00:00:00Z"), v("a", "e3", "2026-12-02T00:00:00Z"), // one person twice
    ] }, NOW);
    expect(r.overlap.map((o) => [o.entityId, o.verifierCount])).toEqual([["e1", 3], ["e2", 2]]);
    expect(r.overlap[0].firstAt).toEqual(d("2026-11-10T00:00:00Z"));
    expect(r.overlap[0].lastAt).toEqual(d("2026-12-01T00:00:00Z"));
    expect(r.overlap[0].weekly).toEqual([1, 1, 0, 1]);
    expect(r.overlapWeeks).toEqual(r.memberWeeks.weeks);
  });

  it("caps overlap at 50 rows", () => {
    const verifications = Array.from({ length: 60 }, (_, i) => [
      { memberId: "a", entityId: `e${i}`, entityTitle: "t", at: NOW }, { memberId: "b", entityId: `e${i}`, entityTitle: "t", at: NOW },
    ]).flat();
    expect(buildPilotDashboard({ ...base, verifications }, NOW).overlap).toHaveLength(50);
  });
});

describe("loadPilotData", () => {
  it("queries pilots only and never selects capture content columns", async () => {
    const calls: string[] = [];
    const pool = { query: async (text: string) => { calls.push(text); return { rows: [] }; } } as never;
    const out = await loadPilotData(pool);
    expect(out).toEqual({ members: [], captures: [], verifications: [], mismatches: [] });
    const all = calls.join("\n");
    expect(all).toMatch(/role = 'pilot'/);
    expect(all).not.toMatch(/\.text\b|\.url\b|object_key|thumb_key|\bc\.\*|SELECT \*/);
    // captures and mismatches are restricted to pilots; the latest member_item wins whether or not deleted
    expect(calls[1]).toMatch(/DISTINCT ON \(capture_id\)/);
    expect(calls[1]).not.toMatch(/deleted_at/);
    expect(calls[3]).toMatch(/role = 'pilot'/);
    // verifications deliberately include every member
    expect(calls[2]).not.toMatch(/role/);
  });
});

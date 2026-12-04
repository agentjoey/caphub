import { describe, expect, it } from "vitest";
import {
  LIVE_ENTITY_SQL, anchorsFromText, matchAnchors, matchExact, matchVector,
  recordVerification, scrubOwnerRefs, weeklyVerifiers
} from "./match";

function fake(rows: unknown[] = []) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  return {
    calls,
    db: { query: async (text: string, values: unknown[] = []) => { calls.push({ text, values }); return { rows }; } } as never
  };
}

describe("anchorsFromText", () => {
  it("extracts URLs glued to Chinese text and strips trailing punctuation", () => {
    expect(anchorsFromText("看看这个（https://github.com/Foo/Bar）真不错，还有https://example.com/a/b。")).toEqual([
      "github:foo/bar", "url:example.com/a/b"
    ]);
    expect(anchorsFromText("项目地址https://github.com/foo/bar这个工具")).toEqual(["github:foo/bar"]);
  });
  it("accepts bare github.com/owner/repo and dedupes", () => {
    expect(anchorsFromText("github.com/foo/bar 和 https://github.com/foo/bar.git 以及 www.github.com/x/y")).toEqual([
      "github:foo/bar", "github:x/y"
    ]);
  });
  it("drops bare platform hosts and non-URLs", () => {
    expect(anchorsFromText("https://github.com 和 https://x.com/ 没有链接")).toEqual([]);
  });
});

describe("scrubOwnerRefs", () => {
  it("removes bare serials and their leading space", () => {
    expect(scrubOwnerRefs("与 SKL-0157 重叠")).toBe("与 重叠");
  });
  it("removes bracketed serials, half or full width", () => {
    expect(scrubOwnerRefs("类似工具（TOL-0012）")).toBe("类似工具");
    expect(scrubOwnerRefs("类似工具 (TOL-0012) 更好")).toBe("类似工具 更好");
  });
  it("collapses doubled spaces left by a removal", () => {
    expect(scrubOwnerRefs("与 SKL-0157 和 TOL-0012 重叠")).toBe("与 和 重叠");
    expect(scrubOwnerRefs("a  b")).toBe("a  b");
  });
  it("leaves other text alone", () => {
    expect(scrubOwnerRefs("GPT-4 and ABCD-0001")).toBe("GPT-4 and ABCD-0001");
  });
});

describe("SQL matchers", () => {
  it("matchExact scopes by dedupe key, excludes the capture and requires a live entity", async () => {
    const { db, calls } = fake([{ entity_id: "ent_1" }]);
    expect(await matchExact(db, { dedupeKey: "k", captureId: "cap_1" })).toBe("ent_1");
    expect(calls[0].text).toContain(LIVE_ENTITY_SQL);
    expect(calls[0].text).toContain("member_items");
    expect(calls[0].text).toContain("capabilities");
    expect(calls[0].values).toEqual(["k", "cap_1"]);
  });
  it("matchExact returns null with no rows", async () => {
    expect(await matchExact(fake().db, { dedupeKey: "k", captureId: "c" })).toBeNull();
  });
  it("matchAnchors skips the query without anchors", async () => {
    const { db, calls } = fake();
    expect(await matchAnchors(db, [])).toBeNull();
    expect(calls).toHaveLength(0);
  });
  it("matchAnchors keeps anchor order, applies live + exclude conditions", async () => {
    const { db, calls } = fake([
      { anchor: "url:b.com", entity_id: "ent_b" }, { anchor: "github:a/a", entity_id: "ent_a" }
    ]);
    expect(await matchAnchors(db, ["github:a/a", "url:b.com"], { excludeEntityId: "ent_x" })).toBe("ent_a");
    expect(calls[0].text).toContain(LIVE_ENTITY_SQL);
    expect(calls[0].text).toContain("<> $2");
    expect(calls[0].values).toEqual([["github:a/a", "url:b.com"], "ent_x"]);
  });
  it("matchVector respects the threshold and passes the vector literal", async () => {
    const { db, calls } = fake([{ id: "ent_1", score: "0.97" }]);
    expect(await matchVector(db, [0.1, 0.2], 0.96)).toEqual({ entityId: "ent_1", score: 0.97 });
    expect(calls[0].text).toContain("<=>");
    expect(calls[0].text).toContain(LIVE_ENTITY_SQL);
    expect(calls[0].values).toEqual(["[0.1,0.2]", null]);
    expect(await matchVector(fake([{ id: "ent_1", score: 0.9 }]).db, [0.1], 0.96)).toBeNull();
    expect(await matchVector(fake().db, [0.1], 0.5, { excludeEntityId: "e" })).toBeNull();
  });
});

describe("recordVerification / weeklyVerifiers", () => {
  it("upserts on capture_id", async () => {
    const { db, calls } = fake();
    await recordVerification(db, { memberId: "mem_1", entityId: "ent_1", captureId: "cap_1" });
    expect(calls[0].text).toContain("ON CONFLICT (capture_id) DO UPDATE");
    expect(calls[0].values).toEqual(["mem_1", "ent_1", "cap_1"]);
  });
  it("maps weekly rows", async () => {
    const { db, calls } = fake([
      { week: new Date("2026-11-30T00:00:00Z"), members: "2" }, { week: "2026-12-07", members: 1 }
    ]);
    expect(await weeklyVerifiers(db, "ent_1")).toEqual([
      { week: "2026-11-30T00:00:00.000Z", members: 2 }, { week: "2026-12-07", members: 1 }
    ]);
    expect(calls[0].text).toContain("date_trunc('week', at)");
    expect(calls[0].text).toContain("DISTINCT member_id");
    expect(calls[0].values).toEqual(["ent_1"]);
  });
});

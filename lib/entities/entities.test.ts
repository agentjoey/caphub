import { describe, expect, it } from "vitest";
import { createEntity, findEntityByAnchors, groupForBackfill, linkCapabilityToEntity, type EntityContent } from "./entities";

const content: EntityContent = {
  title: "Foo", type: "tool", summary: "s", summaryPoints: ["a"], playbook: { steps: [] }, prompts: null,
  sourceUrl: "https://github.com/x/y", sourceFacts: { repo_url: "https://github.com/x/y" }
};

function recorder() {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  return {
    calls,
    client: { query: async (text: string, values: unknown[] = []) => { calls.push({ text, values }); return { rows: [{ entity_id: "ent_x" }] }; } }
  };
}

describe("groupForBackfill", () => {
  it("groups by shared anchors and supersede links, keeping input order", () => {
    expect(groupForBackfill([
      { id: "a", supersededBy: null, anchors: ["github:x/y"] },
      { id: "b", supersededBy: null, anchors: ["github:x/y", "url:y.dev"] },
      { id: "c", supersededBy: "d", anchors: [] },
      { id: "d", supersededBy: null, anchors: ["url:d.com"] },
      { id: "e", supersededBy: null, anchors: [] },
      { id: "f", supersededBy: null, anchors: [] }
    ])).toEqual([["a", "b"], ["c", "d"], ["e"], ["f"]]);
  });

  it("ignores superseded_by pointing outside the input", () => {
    expect(groupForBackfill([{ id: "a", supersededBy: "zzz", anchors: [] }])).toEqual([["a"]]);
  });
});

describe("createEntity", () => {
  it("returns an ent_ id and writes anchors with ON CONFLICT DO NOTHING", async () => {
    const { client, calls } = recorder();
    const id = await createEntity(client as never, content, ["github:x/y", "url:y.dev"], null);
    expect(id).toMatch(/^ent_[0-9a-f]{16}$/);
    const anchorCalls = calls.filter((c) => c.text.includes("entity_anchors"));
    expect(anchorCalls).toHaveLength(2);
    for (const c of anchorCalls) expect(c.text).toContain("ON CONFLICT (anchor) DO NOTHING");
  });

  it("never writes verdict/score/tags/serial/object_key columns", async () => {
    const { client, calls } = recorder();
    await createEntity(client as never, content, ["github:x/y"], [0.1, 0.2]);
    for (const c of calls) expect(c.text).not.toMatch(/verdict|score|tags|serial|object_key/);
    expect(calls[0].values).toContain("[0.1,0.2]");
  });
});

describe("findEntityByAnchors", () => {
  it("returns null without querying for no anchors", async () => {
    const { client, calls } = recorder();
    expect(await findEntityByAnchors(client as never, [])).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("returns the entity of the first matching anchor in input order", async () => {
    const pool = { query: async () => ({ rows: [{ anchor: "url:b", entity_id: "ent_b" }, { anchor: "url:a", entity_id: "ent_a" }] }) };
    expect(await findEntityByAnchors(pool as never, ["url:a", "url:b"])).toBe("ent_a");
  });

  it("returns null when nothing matches", async () => {
    const pool = { query: async () => ({ rows: [] }) };
    expect(await findEntityByAnchors(pool as never, ["url:a"])).toBeNull();
  });
});

describe("linkCapabilityToEntity", () => {
  it("sets capabilities.entity_id", async () => {
    const { client, calls } = recorder();
    await linkCapabilityToEntity(client as never, "cab_1", "ent_1");
    expect(calls[0].text).toContain("UPDATE caphub_v2.capabilities SET entity_id = $2 WHERE id = $1");
    expect(calls[0].values).toEqual(["cab_1", "ent_1"]);
  });
});

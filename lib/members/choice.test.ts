import { describe, expect, it } from "vitest";
import { chooseCandidate, declineChoice, requestCancel } from "./choice";

type Call = { text: string; values: unknown[] };

function fakePool(opts: { run?: Record<string, unknown> | null; inserted?: boolean; cancelled?: boolean; exists?: boolean } = {}) {
  const calls: Call[] = [];
  const query = async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    if (text.includes("ar.error_code = 'NEEDS_CHOICE'")) return { rows: opts.run ? [opts.run] : [] };
    if (text.startsWith("INSERT INTO caphub_v2.analysis_runs")) return { rows: opts.inserted === false ? [] : [{ id: values[0] }] };
    if (text.includes("SET cancel_requested = true")) return { rows: opts.cancelled ? [{ id: "run_1" }] : [] };
    if (text.startsWith("SELECT 1 FROM caphub_v2.analysis_runs")) return { rows: opts.exists ? [{}] : [] };
    return { rows: [] };
  };
  return { calls, pool: { query, connect: async () => ({ query, release: () => {} }) } as never };
}

const RUN = {
  capture_id: "cap_1", pipeline: "mixed", force_new: true, reject_entity_id: "ent_bad",
  candidates: [{ name: "Widget", hint: "github.com/acme/widget" }, { name: "Thing", hint: "" }]
};

describe("chooseCandidate", () => {
  it("queues a run carrying the choice and the previous run's force_new / reject_entity_id", async () => {
    const { pool, calls } = fakePool({ run: RUN });
    const out = await chooseCandidate(pool, "mem_a", "run_1", 1);
    expect(out).toMatchObject({ kind: "queued", captureId: "cap_1", choice: { name: "Thing", hint: "" } });
    const select = calls.find((c) => c.text.includes("NEEDS_CHOICE"))!;
    expect(select.values).toEqual(["run_1", "mem_a"]);
    expect(select.text).toContain("c.member_id = $2");
    expect(select.text).toContain("ORDER BY created_at DESC LIMIT 1");
    const insert = calls.find((c) => c.text.startsWith("INSERT INTO caphub_v2.analysis_runs"))!;
    expect(insert.values.slice(1)).toEqual(["cap_1", "mixed", true, "ent_bad", JSON.stringify({ name: "Thing", hint: "" })]);
    expect(calls.map((c) => c.text).at(-1)).toBe("COMMIT");
  });

  it("都不是 writes nothing", async () => {
    const { pool, calls } = fakePool({ run: RUN });
    expect(await chooseCandidate(pool, "mem_a", "run_1", "none")).toEqual({ kind: "declined" });
    expect(calls.some((c) => c.text.startsWith("INSERT"))).toBe(false);
  });

  it("stale: not waiting / not the latest / not the member's, an option past the candidates, or an active run already", async () => {
    expect(await chooseCandidate(fakePool({ run: null }).pool, "mem_a", "run_1", 0)).toEqual({ kind: "stale" });
    expect(await chooseCandidate(fakePool({ run: RUN }).pool, "mem_a", "run_1", 4)).toEqual({ kind: "stale" });
    expect(await chooseCandidate(fakePool({ run: { ...RUN, candidates: null } }).pool, "mem_a", "run_1", 0)).toEqual({ kind: "stale" });
    const raced = fakePool({ run: RUN, inserted: false });
    expect(await chooseCandidate(raced.pool, "mem_a", "run_1", 0)).toEqual({ kind: "stale" });
    expect(raced.calls.map((c) => c.text).at(-1)).toBe("ROLLBACK");
  });
});

describe("requestCancel", () => {
  it("flags only the member's active analysis run", async () => {
    const { pool, calls } = fakePool({ cancelled: true });
    expect(await requestCancel(pool, "mem_a", "run_1")).toBe("cancelled");
    expect(calls[0].text).toContain("ar.state IN ('queued','running')");
    expect(calls[0].text).toContain("c.member_id = $2");
    // Too late once the reason step succeeded: the card is about to arrive.
    expect(calls[0].text).toContain("s.step = 'reason' AND s.ok");
    expect(calls[0].values).toEqual(["run_1", "mem_a"]);
  });

  it("finished when the run exists but is done; not-found otherwise", async () => {
    expect(await requestCancel(fakePool({ exists: true }).pool, "mem_a", "run_1")).toBe("finished");
    expect(await requestCancel(fakePool().pool, "mem_a", "run_1")).toBe("not-found");
  });
});

describe("declineChoice (AJ-1853)", () => {
  it("marks only the member's NEEDS_CHOICE run as CANCELLED", async () => {
    const { pool, calls } = fakePool();
    await declineChoice(pool, "mem_owner", "run_1");
    expect(calls[0].text).toContain("SET error_code = 'CANCELLED'");
    expect(calls[0].text).toContain("ar.error_code = 'NEEDS_CHOICE'");
    expect(calls[0].text).toContain("c.member_id = $2");
    expect(calls[0].values).toEqual(["run_1", "mem_owner"]);
  });
});

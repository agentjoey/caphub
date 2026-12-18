import { beforeEach, describe, expect, it, vi } from "vitest";

const chooseCandidate = vi.fn();
const declineChoice = vi.fn();
const requestCancel = vi.fn();
const createWebQuestion = vi.fn();
const deleteOwnerQuestion = vi.fn();
vi.mock("../members/choice", () => ({
  chooseCandidate: (...a: unknown[]) => chooseCandidate(...a), declineChoice: (...a: unknown[]) => declineChoice(...a),
  requestCancel: (...a: unknown[]) => requestCancel(...a)
}));
vi.mock("../members/questions", () => ({
  QUESTION_MAX_CHARS: 1000,
  createWebQuestion: (...a: unknown[]) => createWebQuestion(...a), deleteOwnerQuestion: (...a: unknown[]) => deleteOwnerQuestion(...a)
}));

import { askForOwner, chooseForOwner, deleteQuestionForOwner, stopForOwner } from "./lens-actions";

function pool(rows: unknown[] = [{}]) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  return { calls, pool: { query: async (text: string, values: unknown[]) => { calls.push({ text, values }); return { rows }; } } as never };
}

beforeEach(() => vi.resetAllMocks());

describe("owner lens actions (AJ-1853)", () => {
  it("choose: always as the owner; a pick queues, none marks the run stopped, stale is a conflict, bad input is invalid", async () => {
    chooseCandidate.mockResolvedValueOnce({ kind: "queued", runId: "run_2", captureId: "cap_1", choice: { name: "A", hint: "" } });
    expect(await chooseForOwner(pool().pool, { runId: "run_1", option: 1 })).toMatchObject({ ok: true });
    expect(chooseCandidate).toHaveBeenCalledWith(expect.anything(), "mem_owner", "run_1", 1);
    expect(declineChoice).not.toHaveBeenCalled();

    chooseCandidate.mockResolvedValueOnce({ kind: "declined" });
    expect(await chooseForOwner(pool().pool, { runId: "run_1", option: "none" })).toMatchObject({ ok: true });
    expect(declineChoice).toHaveBeenCalledWith(expect.anything(), "mem_owner", "run_1");

    chooseCandidate.mockResolvedValueOnce({ kind: "stale" });
    expect(await chooseForOwner(pool().pool, { runId: "run_1", option: 0 })).toMatchObject({ ok: false, reason: "CONFLICT" });

    for (const option of [6, -1, 1.5]) {
      expect(await chooseForOwner(pool().pool, { runId: "run_1", option })).toMatchObject({ ok: false, reason: "INVALID" });
    }
    expect(await chooseForOwner(pool().pool, { runId: "", option: 0 })).toMatchObject({ ok: false, reason: "INVALID" });
  });

  it("stop: cancelled ok, too late is a conflict, someone else's run is not found", async () => {
    requestCancel.mockResolvedValueOnce("cancelled").mockResolvedValueOnce("finished").mockResolvedValueOnce("not-found");
    expect(await stopForOwner(pool().pool, { runId: "run_1" })).toMatchObject({ ok: true });
    expect(requestCancel).toHaveBeenCalledWith(expect.anything(), "mem_owner", "run_1");
    expect(await stopForOwner(pool().pool, { runId: "run_1" })).toMatchObject({ ok: false, reason: "CONFLICT", message: "已经在写卡片了，停不下来" });
    expect(await stopForOwner(pool().pool, { runId: "run_1" })).toMatchObject({ ok: false, reason: "NOT_FOUND" });
  });

  it("ask: only on the owner's live card, trimmed, within 1000 characters", async () => {
    const live = pool();
    expect(await askForOwner(live.pool, { capabilityId: "cab_1", question: " 怎么装 " })).toMatchObject({ ok: true });
    expect(live.calls[0].text).toContain("cb.deleted_at IS NULL AND c.member_id = $2");
    expect(live.calls[0].values).toEqual(["cab_1", "mem_owner"]);
    expect(createWebQuestion).toHaveBeenCalledWith(expect.anything(), { capabilityId: "cab_1", question: "怎么装" });

    expect(await askForOwner(pool([]).pool, { capabilityId: "cab_x", question: "q" })).toMatchObject({ ok: false, reason: "NOT_FOUND" });
    for (const question of ["", "   ", "问".repeat(1001)]) {
      expect(await askForOwner(pool().pool, { capabilityId: "cab_1", question })).toMatchObject({ ok: false, reason: "INVALID" });
    }
    expect(createWebQuestion).toHaveBeenCalledTimes(1);
  });

  it("delete: the owner's question, or not found", async () => {
    deleteOwnerQuestion.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await deleteQuestionForOwner(pool().pool, { questionId: "qst_1" })).toMatchObject({ ok: true });
    expect(await deleteQuestionForOwner(pool().pool, { questionId: "qst_1" })).toMatchObject({ ok: false, reason: "NOT_FOUND" });
  });
});

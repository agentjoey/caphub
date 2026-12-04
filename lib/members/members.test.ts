import { describe, expect, it } from "vitest";
import { ensureOwnerTelegramId, findMemberByTelegramId, listMembers, registerPilot, setMemberStatus } from "./members";

type Call = { text: string; values: unknown[] };

/** Fake pool + client: records every query; `reply` picks canned rows by SQL text. */
function fake(reply: (text: string) => unknown[] = () => []) {
  const calls: Call[] = [];
  const run = async (text: string, values: unknown[] = []) => { calls.push({ text, values }); return { rows: reply(text) }; };
  const client = { query: run, release: () => {} };
  return { calls, pool: { query: run, connect: async () => client } as never };
}

const row = { id: "mem_x", telegram_user_id: "9", display_name: "Ann", role: "pilot", status: "active", registered_at: "2026-12-04T00:00:00Z", consent_at: "2026-12-04T00:00:00Z" };

describe("members", () => {
  it("ensureOwnerTelegramId updates only mem_owner and only when changed", async () => {
    const { pool, calls } = fake();
    await ensureOwnerTelegramId(pool, "12345");
    expect(calls).toHaveLength(1);
    expect(calls[0].text).toContain("WHERE id = 'mem_owner'");
    expect(calls[0].text).toContain("IS DISTINCT FROM $1");
    expect(calls[0].values).toEqual(["12345"]);
  });

  it("registerPilot returns full without inserting when the pilot count reached the cap", async () => {
    const { pool, calls } = fake((t) => (/count\(\*\)/i.test(t) ? [{ n: "50" }] : []));
    const r = await registerPilot(pool, { telegramUserId: "9", displayName: "Ann", maxMembers: 50 });
    expect(r).toEqual({ ok: false, reason: "full" });
    expect(calls.some((c) => /INSERT/i.test(c.text))).toBe(false);
    expect(calls.at(-1)?.text).toBe("ROLLBACK");
  });

  it("registerPilot returns exists for an already registered telegram id", async () => {
    const { pool, calls } = fake((t) => (/WHERE telegram_user_id/.test(t) ? [row] : []));
    const r = await registerPilot(pool, { telegramUserId: "9", displayName: "Ann", maxMembers: 50 });
    expect(r).toEqual({ ok: false, reason: "exists" });
    expect(calls.some((c) => /INSERT/i.test(c.text))).toBe(false);
  });

  it("registerPilot inserts a pilot with consent_at and a mem_ id, in a transaction", async () => {
    const { pool, calls } = fake((t) => (/count\(\*\)/i.test(t) ? [{ n: "3" }] : /INSERT/i.test(t) ? [row] : []));
    const r = await registerPilot(pool, { telegramUserId: "9", displayName: "Ann", maxMembers: 50 });
    expect(r).toMatchObject({ ok: true, member: { id: "mem_x", telegramUserId: "9", role: "pilot" } });
    const insert = calls.find((c) => /INSERT/i.test(c.text))!;
    expect(insert.text).toContain("'pilot'");
    expect(insert.text).toMatch(/consent_at/);
    expect(insert.text).toMatch(/now\(\)/);
    expect(insert.values[0]).toMatch(/^mem_[0-9a-f]{16}$/);
    expect(calls[0].text).toBe("BEGIN");
    expect(calls.at(-1)?.text).toBe("COMMIT");
  });

  it("setMemberStatus refuses mem_owner without running SQL", async () => {
    const { pool, calls } = fake();
    expect(await setMemberStatus(pool, "mem_owner", "blocked")).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("setMemberStatus updates a pilot and reports whether a row changed", async () => {
    const { pool, calls } = fake(() => [{ id: "mem_x" }]);
    expect(await setMemberStatus(pool, "mem_x", "blocked")).toBe(true);
    expect(calls[0].values).toEqual(["blocked", "mem_x"]);
    expect(calls[0].text).toMatch(/RETURNING id/);
    const none = fake(() => []);
    expect(await setMemberStatus(none.pool, "mem_nope", "active")).toBe(false);
  });

  it("findMemberByTelegramId maps a row, or returns null", async () => {
    expect(await findMemberByTelegramId(fake(() => [row]).pool, "9")).toEqual({
      id: "mem_x", telegramUserId: "9", displayName: "Ann", role: "pilot", status: "active",
      registeredAt: "2026-12-04T00:00:00Z", consentAt: "2026-12-04T00:00:00Z"
    });
    expect(await findMemberByTelegramId(fake().pool, "1")).toBeNull();
  });

  it("listMembers adds the 7-day capture count", async () => {
    const { pool, calls } = fake(() => [{ ...row, captures_last_7d: "4" }]);
    const list = await listMembers(pool);
    expect(list[0]).toMatchObject({ id: "mem_x", capturesLast7d: 4 });
    expect(calls[0].text).toMatch(/interval '7 days'/);
  });
});

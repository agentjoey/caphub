import { describe, expect, it } from "vitest";
import { TelegramError } from "./errors";
import type { NotifyTickDeps } from "./notify";
import { notifyIdentified, runPilotNotify } from "./pilot-notify";
import { formatPilotCard, PILOT_TEXT } from "./pilot-format";

const CARD = {
  itemId: "itm_live", title: "示例工具", type: "skill", summary: "一句话摘要",
  summaryPoints: [{ label: "what", text: "做什么" }], sourceUrl: "https://example.com/x"
};

function runRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    runId: "run_1", captureId: "cap_1", memberId: "mem_a", state: "done", errorCode: null,
    telegramChatId: "2000", telegramMessageId: "55", ...overrides
  };
}

interface ItemRow { id: string; memberId: string; entityId: string; captureId: string; deleted: boolean }
interface VerificationRow { memberId: string; captureId: string; entityId: string }

const LIVE_ITEM: ItemRow = { id: "itm_live", memberId: "mem_a", entityId: "ent_1", captureId: "cap_1", deleted: false };
const VERIFIED: VerificationRow = { memberId: "mem_a", captureId: "cap_1", entityId: "ent_1" };

/**
 * Answers the item lookup from small member_items / verification_events tables (filtered by the
 * statement's parameters, rows in creation order), so the resolution order is really exercised.
 */
function fakePool(opts: {
  runs?: Array<Record<string, unknown>>; items?: ItemRow[]; verifications?: VerificationRow[];
  card?: typeof CARD | null; throwOn?: (t: string) => boolean;
  questions?: Array<Record<string, unknown>>;
  receipt?: { chatId: string | null; messageId: string | null } | null;
} = {}) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const items = opts.items ?? [LIVE_ITEM];
  const verifications = opts.verifications ?? [VERIFIED];
  const card = opts.card === undefined ? CARD : opts.card;
  const query = async (text: string, values: unknown[] = []) => {
    calls.push({ text, values });
    if (opts.throwOn?.(text)) throw Object.assign(new Error("connection terminated"), { code: "57P01" });
    if (text.includes("SELECT * FROM (")) return { rows: opts.runs ?? [] };
    if (text.includes("FROM caphub_v2.verification_events")) {
      return { rows: verifications.filter((v) => v.memberId === values[0] && v.captureId === values[1]).map((v) => ({ entity_id: v.entityId })) };
    }
    if (text.startsWith("SELECT entity_id FROM caphub_v2.member_items")) {
      return { rows: items.filter((i) => i.memberId === values[0] && i.captureId === values[1]).map((i) => ({ entity_id: i.entityId })) };
    }
    if (text.includes("FROM caphub_v2.member_items") && text.includes("entity_id = $2 AND deleted_at IS NULL")) {
      const live = items.filter((i) => i.memberId === values[0] && i.entityId === values[1] && !i.deleted);
      const preferred = [...live.filter((i) => i.captureId === values[2]), ...live.filter((i) => i.captureId !== values[2]).reverse()];
      return { rows: preferred.slice(0, 1).map((i) => ({ id: i.id })) };
    }
    if (text.includes("e.summary_points")) return { rows: card ? [card] : [] };
    if (text.includes("FROM caphub_v2.member_questions q")) return { rows: opts.questions ?? [] };
    if (text.includes('telegram_chat_id AS "chatId"')) return { rows: opts.receipt ? [opts.receipt] : [] };
    return { rows: [], rowCount: 1 };
  };
  return { calls, pool: { query } as never };
}

function fakeApi(overrides: Partial<NotifyTickDeps["api"]> = {}) {
  const edited: Array<Record<string, unknown>> = [];
  const sent: Array<Record<string, unknown>> = [];
  const api = {
    editMessageText: async (p: Record<string, unknown>) => { edited.push(p); return true; },
    sendMessage: async (p: Record<string, unknown>) => { sent.push(p); return { message_id: 901 }; },
    ...overrides
  } as unknown as NotifyTickDeps["api"];
  return { api, edited, sent };
}

const signal = () => new AbortController().signal;
const notifiedUpdate = (calls: Array<{ text: string; values: unknown[] }>) =>
  calls.find((c) => c.text.includes("UPDATE caphub_v2.analysis_runs SET notified_at"));

describe("runPilotNotify", () => {
  it("selects finished analysis runs of non-owner captures with a receipt, newest per capture", async () => {
    const { pool, calls } = fakePool();
    const { api } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("idle");
    const select = calls[0];
    expect(select.text).toContain("kind = 'analysis'");
    expect(select.text).toContain("member_id <> $1");
    expect(select.text).toContain("ar.state IN ('done', 'failed')");
    expect(select.text).toContain("ar.notified_at IS NULL");
    expect(select.text).toContain("DISTINCT ON (c.id)");
    expect(select.text).toContain("LIMIT 10");
    expect(select.values).toEqual(["mem_owner"]);
    expect(select.text).not.toContain("capabilities");
    // A capture whose receipt failed has a chat but no message id; it must still be selected.
    expect(select.text).toContain("c.telegram_chat_id IS NOT NULL");
    expect(select.text).not.toContain("telegram_message_id IS NOT NULL");
  });

  it("sends a new message (no edit) when the capture has a chat but no receipt message, and records its id", async () => {
    const { pool, calls } = fakePool({ runs: [runRow({ telegramMessageId: null })] });
    const { api, edited, sent } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(edited).toEqual([]);
    const expected = formatPilotCard(CARD);
    expect(sent).toEqual([{ chatId: "2000", text: expected.text, replyMarkup: expected.replyMarkup }]);
    const record = calls.find((c) => c.text.includes("UPDATE caphub_v2.captures SET telegram_message_id"))!;
    expect(record.values).toEqual(["cap_1", "901", "mem_a"]);
    expect(record.text).toContain("AND member_id = $3");
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("still marks the run notified when recording the message id fails (no duplicate send next tick)", async () => {
    const { pool, calls } = fakePool({ runs: [runRow({ telegramMessageId: null })], throwOn: (t) => t.includes("SET telegram_message_id") });
    const { api, sent } = fakeApi();
    const logs: Array<Record<string, unknown>> = [];
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000, log: (o) => logs.push(o) }, signal())).toBe("notified");
    expect(sent).toHaveLength(1);
    expect(notifiedUpdate(calls)).toBeDefined();
    expect(logs.some((l) => l.pilotNotify === "record-message-id-failed")).toBe(true);
  });

  it("a chat-only capture whose send fails transiently stays unpushed", async () => {
    const { pool, calls } = fakePool({ runs: [runRow({ telegramMessageId: null })] });
    const { api, edited } = fakeApi({ sendMessage: async () => { throw new TelegramError(502, "Bad Gateway"); } });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("error");
    expect(edited).toEqual([]);
    expect(notifiedUpdate(calls)).toBeUndefined();
  });

  it("edits the receipt in the capture's own chat with the pilot card, then marks the run pushed", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api, edited, sent } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    const expected = formatPilotCard(CARD);
    expect(edited).toEqual([{ chatId: "2000", messageId: 55, text: expected.text, replyMarkup: expected.replyMarkup }]);
    expect(sent).toEqual([]);
    const mark = notifiedUpdate(calls)!;
    expect(mark.values).toEqual(["run_1", "cap_1"]);
    // earlier unpushed runs of the same capture are retired in the same statement
    expect(mark.text).toContain("capture_id = $2");
    expect(mark.text).toContain("<=");
  });

  it("looks the item up member-scoped: the capture's verification event, then the member's live item for it", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api, edited } = fakeApi();
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    const verified = calls.find((c) => c.text.includes("FROM caphub_v2.verification_events"))!;
    expect(verified.text).toContain("member_id = $1");
    expect(verified.values).toEqual(["mem_a", "cap_1"]);
    const live = calls.find((c) => c.text.includes("deleted_at IS NULL") && c.text.includes("FROM caphub_v2.member_items"))!;
    expect(live.text).toContain("member_id = $1");
    expect(live.values).toEqual(["mem_a", "ent_1", "cap_1"]);
    const card = calls.find((c) => c.text.includes("e.summary_points"))!;
    expect(card.values).toEqual(["mem_a", "itm_live"]);
    expect(JSON.stringify((edited[0] as { replyMarkup: unknown }).replyMarkup)).toContain("itm_live");
    for (const c of calls) expect(c.text).not.toContain("capabilities");
  });

  it("builds the buttons from the surviving item when the capture's own item was deleted", async () => {
    const survivor = { ...CARD, itemId: "itm_survivor" };
    const { pool, calls } = fakePool({
      runs: [runRow()], card: survivor,
      items: [
        { id: "itm_survivor", memberId: "mem_a", entityId: "ent_1", captureId: "cap_0", deleted: false },
        { ...LIVE_ITEM, deleted: true }
      ]
    });
    const { api, edited } = fakeApi();
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    expect(calls.find((c) => c.text.includes("e.summary_points"))!.values).toEqual(["mem_a", "itm_survivor"]);
    expect(edited[0].replyMarkup).toEqual(formatPilotCard(survivor).replyMarkup);
  });

  it("re-verifying something already collected: no own item row, the verification event leads to the earlier item", async () => {
    const earlier = { ...CARD, itemId: "itm_c1" };
    const { pool, calls } = fakePool({
      runs: [runRow({ captureId: "cap_2" })], card: earlier,
      items: [{ id: "itm_c1", memberId: "mem_a", entityId: "ent_e", captureId: "cap_1", deleted: false }],
      verifications: [{ memberId: "mem_a", captureId: "cap_2", entityId: "ent_e" }]
    });
    const { api, edited } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(calls.find((c) => c.text.includes("e.summary_points"))!.values).toEqual(["mem_a", "itm_c1"]);
    expect(edited[0].text).toBe(formatPilotCard(earlier).text);
    expect(edited[0].text).not.toBe(PILOT_TEXT.failed);
  });

  it("after 不是这个 resolves to an entity already held, shows that item, never the rejected one", async () => {
    const held = { ...CARD, itemId: "itm_c1" };
    const { pool, calls } = fakePool({
      runs: [runRow({ captureId: "cap_2" })], card: held,
      items: [
        { id: "itm_c1", memberId: "mem_a", entityId: "ent_e", captureId: "cap_1", deleted: false },
        { id: "itm_wrong", memberId: "mem_a", entityId: "ent_wrong", captureId: "cap_2", deleted: true }
      ],
      verifications: [{ memberId: "mem_a", captureId: "cap_2", entityId: "ent_e" }]
    });
    const { api, edited } = fakeApi();
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    const lookups = calls.filter((c) => c.text.includes("entity_id = $2 AND deleted_at IS NULL"));
    expect(lookups.map((c) => c.values[1])).toEqual(["ent_e"]);
    expect(calls.find((c) => c.text.includes("e.summary_points"))!.values).toEqual(["mem_a", "itm_c1"]);
    expect(JSON.stringify(edited[0].replyMarkup)).not.toContain("itm_wrong");
  });

  it("falls back to the capture's own item row when there is no verification event", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()], verifications: [] });
    const { api, edited } = fakeApi();
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    const own = calls.find((c) => c.text.startsWith("SELECT entity_id FROM caphub_v2.member_items"))!;
    expect(own.values).toEqual(["mem_a", "cap_1"]);
    expect(edited[0].text).toBe(formatPilotCard(CARD).text);
  });

  it("sends the failure text when a done run has no live item left", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()], items: [{ ...LIVE_ITEM, deleted: true }] });
    const { api, edited } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(edited[0].text).toBe(PILOT_TEXT.failed);
    expect(edited[0].replyMarkup).toEqual({ inline_keyboard: [] });
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("falls back to a new message when the receipt can't be edited, and records the new id", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api, sent } = fakeApi({
      editMessageText: async () => { throw new TelegramError(400, "Bad Request: message to edit not found"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(sent).toHaveLength(1);
    expect(sent[0].chatId).toBe("2000");
    expect(sent[0].text).toBe(formatPilotCard(CARD).text);
    const record = calls.find((c) => c.text.includes("UPDATE caphub_v2.captures SET telegram_message_id"))!;
    expect(record.values).toEqual(["cap_1", "901", "mem_a"]);
    expect(record.text).toContain("AND member_id = $3");
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("treats 'message is not modified' as success without sending", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api, sent } = fakeApi({
      editMessageText: async () => { throw new TelegramError(400, "Bad Request: message is not modified"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(sent).toEqual([]);
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("failed + OBJECT_UNAVAILABLE says the original image is gone; other failures say something went wrong", async () => {
    for (const [errorCode, text] of [["OBJECT_UNAVAILABLE", PILOT_TEXT.objectGone], ["NOT_AI_RELATED", PILOT_TEXT.notAiRelated], ["MODEL_ERROR", PILOT_TEXT.failed], [null, PILOT_TEXT.failed]] as const) {
      const { pool, calls } = fakePool({ runs: [runRow({ state: "failed", errorCode })] });
      const { api, edited } = fakeApi();
      expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
      expect(edited[0].text).toBe(text);
      expect(edited[0].replyMarkup).toEqual({ inline_keyboard: [] });
      expect(calls.some((c) => c.text.includes("e.summary_points"))).toBe(false);
      expect(notifiedUpdate(calls)).toBeDefined();
    }
  });

  it("leaves the run unpushed and returns error on a transient send failure (edit then send)", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api } = fakeApi({
      editMessageText: async () => { throw new TelegramError(400, "Bad Request: message to edit not found"); },
      sendMessage: async () => { throw new TelegramError(500, "Internal Server Error"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("error");
    expect(notifiedUpdate(calls)).toBeUndefined();
  });

  it("leaves the run unpushed and returns error on a transient edit failure, without sending", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api, sent } = fakeApi({ editMessageText: async () => { throw new TelegramError(429, "Too Many Requests", 3); } });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("error");
    expect(sent).toEqual([]);
    expect(notifiedUpdate(calls)).toBeUndefined();
  });

  it("retires a run whose chat is permanently unreachable, without counting it as notified", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api } = fakeApi({
      editMessageText: async () => { throw new TelegramError(403, "Forbidden: bot was blocked by the user"); },
      sendMessage: async () => { throw new TelegramError(403, "Forbidden: bot was blocked by the user"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("idle");
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("never falls back to the owner chat when the receipt chat is used", async () => {
    const { pool } = fakePool({ runs: [runRow()] });
    const { api, edited, sent } = fakeApi({
      editMessageText: async () => { throw new TelegramError(400, "Bad Request: message to edit not found"); }
    });
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    expect([...edited, ...sent].every((m) => String(m.chatId) !== "1000")).toBe(true);
    expect(sent[0].chatId).toBe("2000");
  });

  it("returns error and keeps going when a DB write fails", async () => {
    const { pool } = fakePool({ runs: [runRow(), runRow({ runId: "run_2", captureId: "cap_2" })], throwOn: (t) => t.includes("UPDATE caphub_v2.analysis_runs") });
    const { api, edited } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("error");
    expect(edited).toHaveLength(2);
  });

  it("does nothing once aborted", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const ac = new AbortController();
    ac.abort();
    expect(await runPilotNotify({ pool, api: fakeApi().api, ownerChatId: 1000 }, ac.signal)).toBe("idle");
    expect(calls).toEqual([]);
  });

  it("falls back to a plain failure text on a parse error and retires the run", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const parse = new TelegramError(400, "Bad Request: can't parse entities: Unsupported start tag");
    const edited2: unknown[] = [];
    const { api, sent } = fakeApi({
      editMessageText: async (p: never) => {
        edited2.push(p);
        if ((p as { text: string }).text !== PILOT_TEXT.failed) throw parse;
        return true;
      }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(edited2).toHaveLength(2);
    expect(edited2[1]).toMatchObject({ chatId: "2000", messageId: 55, text: PILOT_TEXT.failed });
    expect(sent).toEqual([]);
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("retires the run even when the parse-error fallback also fails", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const parse = new TelegramError(400, "Bad Request: can't parse entities");
    const { api } = fakeApi({
      editMessageText: async () => { throw parse; },
      sendMessage: async () => { throw new TelegramError(500, "boom"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("idle");
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("retires a run whose send fails with a non-Telegram, non-transient error", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api } = fakeApi({
      editMessageText: async () => { throw new TelegramError(400, "Bad Request: message to edit not found"); },
      sendMessage: async () => { throw new TypeError("unexpected"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("idle");
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("keeps the run unpushed and returns error on a global auth failure (401)", async () => {
    const { pool, calls } = fakePool({ runs: [runRow()] });
    const { api } = fakeApi({
      editMessageText: async () => { throw new TelegramError(400, "Bad Request: message to edit not found"); },
      sendMessage: async () => { throw new TelegramError(401, "Unauthorized"); }
    });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("error");
    expect(notifiedUpdate(calls)).toBeUndefined();
  });
});

describe("choice, stop and answers (AJ-1849–1852)", () => {
  const candidates = [{ name: "Widget", hint: "github.com/acme/widget" }, { name: "Thing", hint: "" }];

  it("a NEEDS_CHOICE run edits the receipt into the choice message with one button per candidate and 都不是", async () => {
    const { pool, calls } = fakePool({ runs: [runRow({ runId: "run_0123456789abcdef", state: "failed", errorCode: "NEEDS_CHOICE", candidates })] });
    const { api, edited } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(edited[0].text).toBe(PILOT_TEXT.chooseHeading);
    expect(edited[0].replyMarkup).toEqual({
      inline_keyboard: [
        [{ text: "Widget", callback_data: "pk|run_0123456789abcdef|0" }],
        [{ text: "Thing", callback_data: "pk|run_0123456789abcdef|1" }],
        [{ text: "都不是", callback_data: "pk|run_0123456789abcdef|x" }]
      ]
    });
    expect(calls[0].text).toContain("ar.candidates");
    expect(notifiedUpdate(calls)).toBeDefined();
  });

  it("a NEEDS_CHOICE run with unusable candidates says it failed; a CANCELLED run says it stopped", async () => {
    const bad = fakePool({ runs: [runRow({ state: "failed", errorCode: "NEEDS_CHOICE", candidates: [candidates[0]] })] });
    const first = fakeApi();
    await runPilotNotify({ pool: bad.pool, api: first.api, ownerChatId: 1000 }, signal());
    expect(first.edited[0].text).toBe(PILOT_TEXT.failed);

    const stopped = fakePool({ runs: [runRow({ state: "failed", errorCode: "CANCELLED" })] });
    const second = fakeApi();
    await runPilotNotify({ pool: stopped.pool, api: second.api, ownerChatId: 1000 }, signal());
    expect(second.edited[0].text).toBe(PILOT_TEXT.cancelled);
  });

  const question = (overrides: Record<string, unknown> = {}) => ({
    id: "qst_1", memberId: "mem_a", source: "reply", question: "免费吗", state: "answered", answer: "免费 <开源>",
    chatId: "2000", askMessageId: "70", receiptMessageId: "71", cardMessageId: null, ...overrides
  });
  const markAnswered = (calls: Array<{ text: string; values: unknown[] }>) =>
    calls.find((c) => c.text.startsWith("UPDATE caphub_v2.member_questions SET notified_at"));

  it("a reply answer edits the receipt, escaped, and records it as the answer message", async () => {
    const { pool, calls } = fakePool({ questions: [question()] });
    const { api, edited, sent } = fakeApi();
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("notified");
    expect(edited).toEqual([{ chatId: "2000", messageId: 71, text: "免费 &lt;开源&gt;" }]);
    expect(sent).toEqual([]);
    expect(markAnswered(calls)!.values).toEqual(["mem_a", "qst_1", "71"]);
    const select = calls.find((c) => c.text.includes("FROM caphub_v2.member_questions q"))!.text;
    expect(select).toContain("q.notified_at IS NULL");
    // Owner questions (web, or a web screenshot's note) never go to Telegram.
    expect(select).toContain("q.chat_id IS NOT NULL AND q.member_id <> 'mem_owner'");
    expect(select).toContain("ar.notified_at");
  });

  it("a failed reply question says so; a failed edit falls back to a reply to the question", async () => {
    const { pool, calls } = fakePool({ questions: [question({ state: "failed", answer: null })] });
    const { api, sent } = fakeApi({ editMessageText: async () => { throw new TelegramError(400, "Bad Request: message to edit not found"); } });
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    expect(sent).toEqual([{ chatId: "2000", text: PILOT_TEXT.answerFailed, replyToMessageId: 70 }]);
    expect(markAnswered(calls)!.values).toEqual(["mem_a", "qst_1", "901"]);
  });

  it("a caption answer is a new reply to the card that repeats the question", async () => {
    const { pool } = fakePool({ questions: [question({ source: "caption", question: "能在手机上用吗", receiptMessageId: null, askMessageId: null, cardMessageId: "55" })] });
    const { api, sent, edited } = fakeApi();
    await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal());
    expect(edited).toEqual([]);
    expect(sent).toEqual([{ chatId: "2000", text: "你问：能在手机上用吗\n\n免费 &lt;开源&gt;", replyToMessageId: 55 }]);
  });

  it("a transient failure leaves the answer for the next tick", async () => {
    const { pool, calls } = fakePool({ questions: [question()] });
    const { api } = fakeApi({ editMessageText: async () => { throw new TelegramError(429, "Too Many Requests", 3); } });
    expect(await runPilotNotify({ pool, api, ownerChatId: 1000 }, signal())).toBe("error");
    expect(markAnswered(calls)).toBeUndefined();
  });

  it("notifyIdentified edits the receipt with the label and a stop button; no receipt, no call; never throws", async () => {
    const { pool, calls } = fakePool({ receipt: { chatId: "2000", messageId: "55" } });
    const { api, edited } = fakeApi();
    await notifyIdentified({ pool, api }, { captureId: "cap_1", runId: "run_0123456789abcdef", label: "Widget <beta>" });
    expect(edited[0]).toMatchObject({
      chatId: "2000", messageId: 55, text: "认出来是：<b>Widget &lt;beta&gt;</b>\n正在核实，通常一两分钟。",
      replyMarkup: { inline_keyboard: [[{ text: "不是这个", callback_data: "px|run_0123456789abcdef" }]] }
    });
    expect(edited[0].signal).toBeInstanceOf(AbortSignal);
    expect(calls[0].values).toEqual(["cap_1", "mem_owner"]);

    const none = fakePool({ receipt: { chatId: "2000", messageId: null } });
    const second = fakeApi();
    await notifyIdentified({ pool: none.pool, api: second.api }, { captureId: "cap_1", runId: "run_1", label: "x" });
    expect(second.edited).toEqual([]);

    const logs: unknown[] = [];
    const failing = fakeApi({ editMessageText: async () => { throw new Error("network"); } });
    await expect(notifyIdentified({ pool, api: failing.api, log: (o) => logs.push(o) }, { captureId: "cap_1", runId: "run_1", label: "x" })).resolves.toBeUndefined();
    expect(logs).toHaveLength(1);
  });
});

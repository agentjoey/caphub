import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordTelegramReceipt, submitCapture } from "../captures/captures";
import { rejectMatch } from "../entities/reject";
import { deleteMemberItem, getMemberItem, getMemberItemCard, listMemberItems, searchMemberItems, type MemberItem } from "../members/items";
import { findMemberByTelegramId, registerPilot, type Member } from "../members/members";
import { chooseCandidate, requestCancel } from "../members/choice";
import { countQuestionsToday, createCaptionQuestion, createReplyQuestion, findReplyTarget, setQuestionReceipt } from "../members/questions";
import { countRunsToday, hasActiveRun, isCaptureObjectPurged, queueAnalysisRun, recordReceiptChat, restoreDuplicateItem } from "../members/usage";
import { TelegramError } from "./errors";
import { createIntroThrottle } from "./intro-throttle";
import { handlePilotUpdate, type PilotBotDeps } from "./pilot-bot";
import { PILOT_TEXT } from "./pilot-format";

vi.mock("../members/members", async (orig) => ({
  ...(await orig<typeof import("../members/members")>()),
  findMemberByTelegramId: vi.fn(), registerPilot: vi.fn()
}));
vi.mock("../members/items", () => ({
  listMemberItems: vi.fn(), searchMemberItems: vi.fn(), getMemberItem: vi.fn(),
  deleteMemberItem: vi.fn(), getMemberItemCard: vi.fn()
}));
vi.mock("../members/usage", () => ({
  countRunsToday: vi.fn(), restoreDuplicateItem: vi.fn(), hasActiveRun: vi.fn(),
  queueAnalysisRun: vi.fn(), isCaptureObjectPurged: vi.fn(), recordReceiptChat: vi.fn()
}));
vi.mock("../entities/reject", () => ({ rejectMatch: vi.fn() }));
vi.mock("../members/choice", () => ({ chooseCandidate: vi.fn(), requestCancel: vi.fn() }));
vi.mock("../members/questions", () => ({
  countQuestionsToday: vi.fn(), createCaptionQuestion: vi.fn(), createReplyQuestion: vi.fn(), findReplyTarget: vi.fn(), setQuestionReceipt: vi.fn()
}));
vi.mock("../captures/captures", () => ({ submitCapture: vi.fn(), recordTelegramReceipt: vi.fn() }));

const POOL = { fake: "pool" } as never;
const OBJECTS = { fake: "objects" } as never;
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]);
const USER_ID = 4242;
const CHAT_ID = 4242;

const PILOT: Member = {
  id: "mem_p1", telegramUserId: String(USER_ID), displayName: "Ann", role: "pilot", status: "active",
  registeredAt: new Date(), consentAt: new Date()
};
const ITEM: MemberItem = {
  id: "itm_x", entityId: "ent_1", captureId: "cap_9", createdAt: new Date(), title: "Tool", type: "skill", card: {}
};

type Call = { method: string; params: Record<string, unknown> };

function fakeApi() {
  const calls: Call[] = [];
  let nextMessageId = 900;
  const record = (method: string) => async (params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "sendMessage") return { message_id: nextMessageId++ };
    if (method === "getFile") return { file_id: "f1", file_unique_id: "u1", file_path: "photos/f1.jpg" };
    if (method === "downloadFile") return PNG_BYTES;
    return true;
  };
  const api = {
    sendMessage: vi.fn(record("sendMessage")),
    editMessageText: vi.fn(record("editMessageText")),
    answerCallbackQuery: vi.fn(record("answerCallbackQuery")),
    getFile: vi.fn(record("getFile")),
    downloadFile: vi.fn(record("downloadFile"))
  };
  return { api: api as unknown as PilotBotDeps["api"], raw: api, calls };
}

const clock = { t: 0 };

function makeDeps() {
  const { api, raw, calls } = fakeApi();
  const logs: Array<Record<string, unknown>> = [];
  const deps: PilotBotDeps = {
    pool: POOL, api, objects: OBJECTS, pipeline: "mixed", maxMembers: 50, dailyLimit: 20, dailyQuestions: 20, introThrottle: createIntroThrottle({ now: () => clock.t }),
    log: (o) => logs.push(o)
  };
  return { deps, api: raw, calls, logs };
}

const FROM = { id: USER_ID, is_bot: false, first_name: "Ann" };
const CHAT = { id: CHAT_ID, type: "private" };

function message(extra: Record<string, unknown>) {
  return { update_id: 1, message: { message_id: 10, chat: CHAT, from: FROM, ...extra } };
}
const textMsg = (text: string) => message({ text });
const photoMsg = () => message({ photo: [{ file_id: "f1", file_unique_id: "u1", width: 100, height: 100 }] });
function callback(data: string) {
  return {
    update_id: 2,
    callback_query: { id: "cq1", from: FROM, data, message: { message_id: 77, chat: CHAT } }
  };
}

const sentTexts = (calls: Call[]) => calls.filter((c) => c.method === "sendMessage").map((c) => c.params.text);
const methods = (calls: Call[]) => calls.map((c) => c.method);
const answers = (calls: Call[]) => calls.filter((c) => c.method === "answerCallbackQuery").map((c) => c.params);

beforeEach(() => {
  clock.t = 0;
  vi.resetAllMocks();
  vi.mocked(findMemberByTelegramId).mockResolvedValue(PILOT);
  vi.mocked(countRunsToday).mockResolvedValue(0);
  vi.mocked(submitCapture).mockResolvedValue({ captureId: "cap_1", runId: "run_1", duplicate: false });
  vi.mocked(recordTelegramReceipt).mockResolvedValue(undefined);
  vi.mocked(countQuestionsToday).mockResolvedValue(0);
  vi.mocked(findReplyTarget).mockResolvedValue({ kind: "none" });
});

describe("unregistered user", () => {
  beforeEach(() => vi.mocked(findMemberByTelegramId).mockResolvedValue(null));

  it("sending an image gets only the intro with a register button — no download, no capture", async () => {
    const { deps, calls } = makeDeps();
    const out = await handlePilotUpdate(deps, photoMsg());
    expect(out).toEqual({ kind: "intro" });
    expect(findMemberByTelegramId).toHaveBeenCalledWith(POOL, String(USER_ID));
    expect(methods(calls)).toEqual(["sendMessage"]);
    expect(calls[0].params).toMatchObject({
      chatId: CHAT_ID, text: PILOT_TEXT.intro,
      replyMarkup: { inline_keyboard: [[{ text: "注册", callback_data: "pr" }]] }
    });
    expect(submitCapture).not.toHaveBeenCalled();
    expect(countRunsToday).not.toHaveBeenCalled();
  });

  it("replies with the intro once per 10 minutes per user; the register button is never throttled", async () => {
    vi.mocked(registerPilot).mockResolvedValue({ ok: true, member: PILOT });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, textMsg("hi"))).toEqual({ kind: "intro" });
    clock.t = 60_000;
    expect(await handlePilotUpdate(deps, textMsg("hi again"))).toEqual({ kind: "ignored", reason: "intro-throttled" });
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.intro]);
    expect(await handlePilotUpdate(deps, callback("pr"))).toEqual({ kind: "registered" });
    clock.t = 10 * 60_000 + 1;
    vi.mocked(findMemberByTelegramId).mockResolvedValue(null);
    expect(await handlePilotUpdate(deps, textMsg("hello"))).toEqual({ kind: "intro" });
  });

  it("a forwarded delete button also gets only the intro", async () => {
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pd|itm_x"))).toEqual({ kind: "intro" });
    expect(methods(calls)).toEqual(["answerCallbackQuery", "sendMessage"]);
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.intro]);
    expect(deleteMemberItem).not.toHaveBeenCalled();
  });

  it("pressing register registers with deps.maxMembers and edits the button message", async () => {
    vi.mocked(registerPilot).mockResolvedValue({ ok: true, member: PILOT });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pr"))).toEqual({ kind: "registered" });
    expect(registerPilot).toHaveBeenCalledWith(POOL, { telegramUserId: String(USER_ID), displayName: "Ann", maxMembers: 50 });
    expect(methods(calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(calls[1].params).toEqual({ chatId: CHAT_ID, messageId: 77, text: PILOT_TEXT.registered });
  });

  it("register when full replies full", async () => {
    vi.mocked(registerPilot).mockResolvedValue({ ok: false, reason: "full" });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pr"))).toEqual({ kind: "full" });
    expect(calls[1].params).toEqual({ chatId: CHAT_ID, messageId: 77, text: PILOT_TEXT.full });
  });

  it("register when the account already exists counts as registered", async () => {
    vi.mocked(registerPilot).mockResolvedValue({ ok: false, reason: "exists" });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pr"))).toEqual({ kind: "registered" });
    expect(calls[1].params.text).toBe(PILOT_TEXT.registered);
  });

  it("falls back to a new message when the edit fails", async () => {
    vi.mocked(registerPilot).mockResolvedValue({ ok: true, member: PILOT });
    const { deps, api, calls } = makeDeps();
    api.editMessageText.mockRejectedValueOnce(new Error("message to edit not found"));
    expect(await handlePilotUpdate(deps, callback("pr"))).toEqual({ kind: "registered" });
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.registered]);
  });
});

describe("member gating", () => {
  it("a blocked member's message and button press make no api call at all", async () => {
    vi.mocked(findMemberByTelegramId).mockResolvedValue({ ...PILOT, status: "blocked" });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, photoMsg())).toEqual({ kind: "blocked" });
    expect(await handlePilotUpdate(deps, callback("pd|itm_x"))).toEqual({ kind: "blocked" });
    expect(calls).toEqual([]);
    expect(submitCapture).not.toHaveBeenCalled();
    expect(deleteMemberItem).not.toHaveBeenCalled();
  });

  it("a press on a button the bot does not act on (e.g. an owner k| button) is answered silently", async () => {
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("k|cab_x|123"))).toEqual({ kind: "ignored", reason: "bad-callback" });
    expect(findMemberByTelegramId).toHaveBeenCalledWith(POOL, String(USER_ID));
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1" } }]);
  });

  it("a stranger's unknown button press is answered silently too", async () => {
    vi.mocked(findMemberByTelegramId).mockResolvedValue(null);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pd|"))).toEqual({ kind: "ignored", reason: "bad-callback" });
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1" } }]);
  });

  it("a blocked member's unknown button press makes no api call (R11)", async () => {
    vi.mocked(findMemberByTelegramId).mockResolvedValue({ ...PILOT, status: "blocked" });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("k|cab_x|123"))).toEqual({ kind: "ignored", reason: "bad-callback" });
    expect(calls).toEqual([]);
  });

  it("an unknown button press is left unanswered, without throwing, when the member lookup fails", async () => {
    vi.mocked(findMemberByTelegramId).mockRejectedValue(new Error("db down"));
    const { deps, calls, logs } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("k|cab_x|123"))).toEqual({ kind: "ignored", reason: "bad-callback" });
    expect(calls).toEqual([]);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("the owner row is ignored without any api call", async () => {
    vi.mocked(findMemberByTelegramId).mockResolvedValue({ ...PILOT, id: "mem_owner", role: "owner" });
    const { deps, calls } = makeDeps();
    expect((await handlePilotUpdate(deps, textMsg("hi"))).kind).toBe("ignored");
    expect(calls).toEqual([]);
  });

  it("ignored updates (group chat) touch nothing", async () => {
    const { deps, calls } = makeDeps();
    const out = await handlePilotUpdate(deps, { update_id: 3, message: { message_id: 1, chat: { id: -5, type: "group" }, from: FROM, text: "x" } });
    expect(out).toEqual({ kind: "ignored", reason: "not-private" });
    expect(findMemberByTelegramId).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

describe("submission", () => {
  it("usage 19 of 20 submits an image with the member id and records the receipt", async () => {
    vi.mocked(countRunsToday).mockResolvedValue(19);
    const { deps, calls } = makeDeps();
    const out = await handlePilotUpdate(deps, photoMsg());
    expect(out).toEqual({ kind: "submitted", captureId: "cap_1", runId: "run_1" });
    expect(countRunsToday).toHaveBeenCalledWith(POOL, "mem_p1");
    expect(submitCapture).toHaveBeenCalledWith(
      { pool: POOL, objects: OBJECTS, pipeline: "mixed" },
      { source: "telegram", kind: "image", bytes: PNG_BYTES, mimeType: "image/png", memberId: "mem_p1", note: null }
    );
    expect(methods(calls)).toEqual(["getFile", "downloadFile", "sendMessage"]);
    expect(calls[2].params).toMatchObject({ chatId: CHAT_ID, text: PILOT_TEXT.verifying, replyToMessageId: 10 });
    expect(recordTelegramReceipt).toHaveBeenCalledWith(POOL, "cap_1", { chatId: CHAT_ID, messageId: 900 });
  });

  it("when the receipt can't be sent, still links the chat (no message id) so the result is pushed", async () => {
    const { deps, api } = makeDeps();
    api.sendMessage.mockRejectedValueOnce(new Error("network down"));
    expect(await handlePilotUpdate(deps, textMsg("a tool"))).toEqual({ kind: "submitted", captureId: "cap_1", runId: "run_1" });
    expect(recordReceiptChat).toHaveBeenCalledWith(POOL, "mem_p1", "cap_1", CHAT_ID);
    expect(recordTelegramReceipt).not.toHaveBeenCalled();
  });

  it("a receipt that was sent is recorded with its message id, not as chat-only", async () => {
    const { deps } = makeDeps();
    await handlePilotUpdate(deps, textMsg("a tool"));
    expect(recordTelegramReceipt).toHaveBeenCalledWith(POOL, "cap_1", { chatId: CHAT_ID, messageId: 900 });
    expect(recordReceiptChat).not.toHaveBeenCalled();
  });

  it("usage 20 of 20 replies limited before any download or submit", async () => {
    vi.mocked(countRunsToday).mockResolvedValue(20);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, photoMsg())).toEqual({ kind: "limited" });
    expect(methods(calls)).toEqual(["sendMessage"]);
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.limited]);
    expect(submitCapture).not.toHaveBeenCalled();
  });

  it("plain text and links are submissions too", async () => {
    const { deps } = makeDeps();
    await handlePilotUpdate(deps, textMsg("a tool called foo"));
    await handlePilotUpdate(deps, textMsg("https://example.com/x"));
    expect(vi.mocked(submitCapture).mock.calls.map((c) => c[1])).toEqual([
      { source: "telegram", kind: "text", text: "a tool called foo", memberId: "mem_p1", note: null },
      { source: "telegram", kind: "url", url: "https://example.com/x", memberId: "mem_p1", note: null }
    ]);
  });

  it("a rejected image download replies with the reason and submits nothing", async () => {
    const { deps, api, calls } = makeDeps();
    api.getFile.mockResolvedValueOnce({ file_id: "f1", file_unique_id: "u1", file_path: "p", file_size: 11 * 1024 * 1024 } as never);
    expect(await handlePilotUpdate(deps, photoMsg())).toEqual({ kind: "failed", reason: "oversized" });
    expect(sentTexts(calls)).toEqual(["图片太大了，最大支持 10 MB"]);
    expect(submitCapture).not.toHaveBeenCalled();
  });

  describe("duplicate", () => {
    beforeEach(() => {
      vi.mocked(submitCapture).mockResolvedValue({ captureId: "cap_1", runId: null, duplicate: true });
    });

    it("restores the item and sends its card", async () => {
      vi.mocked(hasActiveRun).mockResolvedValue(false);
      vi.mocked(restoreDuplicateItem).mockResolvedValue({ ...ITEM, id: "itm_1" });
      vi.mocked(getMemberItemCard).mockResolvedValue({
        itemId: "itm_1", title: "Tool", type: "skill", summary: "s", summaryPoints: null, sourceUrl: null, publicCard: null, promptUnresolved: 0
      });
      const { deps, calls } = makeDeps();
      expect(await handlePilotUpdate(deps, textMsg("again"))).toEqual({ kind: "restored", itemId: "itm_1" });
      expect(restoreDuplicateItem).toHaveBeenCalledWith(POOL, "mem_p1", "cap_1");
      expect(getMemberItemCard).toHaveBeenCalledWith(POOL, "mem_p1", "itm_1");
      expect(methods(calls)).toEqual(["sendMessage"]);
      expect(calls[0].params.text).toContain("<b>Tool</b>");
      expect(calls[0].params.replyMarkup).toEqual({ inline_keyboard: [[
        { text: "删除", callback_data: "pd|itm_1" }, { text: "不是这个", callback_data: "pn|itm_1" }
      ]] });
      expect(queueAnalysisRun).not.toHaveBeenCalled();
      expect(recordTelegramReceipt).not.toHaveBeenCalled();
    });

    it("says still verifying when a run is active, before any restore (e.g. mid 不是这个 re-run)", async () => {
      // The capture's item still points at the rejected entity during the re-run: never re-show it.
      vi.mocked(restoreDuplicateItem).mockResolvedValue({ ...ITEM, id: "itm_rejected" });
      vi.mocked(hasActiveRun).mockResolvedValue(true);
      const { deps, calls } = makeDeps();
      expect(await handlePilotUpdate(deps, textMsg("again"))).toEqual({ kind: "still-verifying", captureId: "cap_1" });
      expect(hasActiveRun).toHaveBeenCalledWith(POOL, "cap_1");
      expect(restoreDuplicateItem).not.toHaveBeenCalled();
      expect(getMemberItemCard).not.toHaveBeenCalled();
      expect(sentTexts(calls)).toEqual([PILOT_TEXT.stillVerifying]);
      expect(queueAnalysisRun).not.toHaveBeenCalled();
      expect(countRunsToday).toHaveBeenCalledTimes(1);
    });

    it("queues a new run and replies verifying otherwise", async () => {
      vi.mocked(restoreDuplicateItem).mockResolvedValue(null);
      vi.mocked(hasActiveRun).mockResolvedValue(false);
      vi.mocked(queueAnalysisRun).mockResolvedValue({ runId: "run_2" });
      const { deps, calls } = makeDeps();
      expect(await handlePilotUpdate(deps, textMsg("again"))).toEqual({ kind: "submitted", captureId: "cap_1", runId: "run_2" });
      expect(countRunsToday).toHaveBeenCalledTimes(2);
      expect(queueAnalysisRun).toHaveBeenCalledWith(POOL, "mem_p1", "cap_1", "mixed");
      expect(sentTexts(calls)).toEqual([PILOT_TEXT.verifying]);
      expect(recordTelegramReceipt).toHaveBeenCalledWith(POOL, "cap_1", { chatId: CHAT_ID, messageId: 900 });
    });

    it("re-checks the limit before queueing", async () => {
      vi.mocked(countRunsToday).mockResolvedValueOnce(19).mockResolvedValueOnce(20);
      vi.mocked(restoreDuplicateItem).mockResolvedValue(null);
      vi.mocked(hasActiveRun).mockResolvedValue(false);
      const { deps, calls } = makeDeps();
      expect(await handlePilotUpdate(deps, textMsg("again"))).toEqual({ kind: "limited" });
      expect(queueAnalysisRun).not.toHaveBeenCalled();
      expect(sentTexts(calls)).toEqual([PILOT_TEXT.limited]);
    });
  });
});

describe("commands", () => {
  it("/list lists the member's items", async () => {
    vi.mocked(listMemberItems).mockResolvedValue([ITEM]);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, textMsg("/list"))).toEqual({ kind: "listed", count: 1 });
    expect(listMemberItems).toHaveBeenCalledWith(POOL, "mem_p1", 10);
    expect(sentTexts(calls)[0]).toContain("1. Tool");
    expect(submitCapture).not.toHaveBeenCalled();
  });

  it("/list with nothing saved says so", async () => {
    vi.mocked(listMemberItems).mockResolvedValue([]);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, textMsg("/list"))).toEqual({ kind: "listed", count: 0 });
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.listEmpty]);
  });

  it("/search with a keyword searches the member's items", async () => {
    vi.mocked(searchMemberItems).mockResolvedValue([]);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, textMsg("/search agent"))).toEqual({ kind: "searched", count: 0 });
    expect(searchMemberItems).toHaveBeenCalledWith(POOL, "mem_p1", "agent", 10);
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.searchEmpty]);
  });

  it("/search without a keyword shows the usage", async () => {
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, textMsg("/search"))).toEqual({ kind: "help" });
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.searchUsage]);
    expect(searchMemberItems).not.toHaveBeenCalled();
  });

  it("/start, /help and an unknown command (/add) reply help and submit nothing", async () => {
    const { deps, calls } = makeDeps();
    for (const cmd of ["/start", "/help", "/add https://x.com"]) {
      expect(await handlePilotUpdate(deps, textMsg(cmd))).toEqual({ kind: "help" });
    }
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.help, PILOT_TEXT.help, PILOT_TEXT.help]);
    expect(submitCapture).not.toHaveBeenCalled();
  });
});

describe("buttons", () => {
  it("register by an existing member answers and replies registered", async () => {
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pr"))).toEqual({ kind: "registered" });
    expect(registerPilot).not.toHaveBeenCalled();
    expect(methods(calls)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(calls[0].params).toEqual({ callbackQueryId: "cq1" });
  });

  it("delete edits the card to deleted", async () => {
    vi.mocked(deleteMemberItem).mockResolvedValue(true);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pd|itm_x"))).toEqual({ kind: "deleted" });
    expect(deleteMemberItem).toHaveBeenCalledWith(POOL, "mem_p1", "itm_x");
    expect(answers(calls)).toEqual([{ callbackQueryId: "cq1" }]);
    expect(calls[1]).toEqual({ method: "editMessageText", params: { chatId: CHAT_ID, messageId: 77, text: PILOT_TEXT.deleted } });
  });

  it("delete of an unknown item toasts not found and edits or sends nothing", async () => {
    vi.mocked(deleteMemberItem).mockResolvedValue(false);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pd|itm_x"))).toEqual({ kind: "not-found" });
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1", text: PILOT_TEXT.notFound } }]);
  });

  it("not-this on an unknown item says not found", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(null);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "not-found" });
    expect(getMemberItem).toHaveBeenCalledWith(POOL, "mem_p1", "itm_x");
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1", text: PILOT_TEXT.notFound } }]);
    expect(rejectMatch).not.toHaveBeenCalled();
  });

  it("not-this with a purged original says object gone and queues nothing", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(ITEM);
    vi.mocked(isCaptureObjectPurged).mockResolvedValue(true);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "object-gone" });
    expect(isCaptureObjectPurged).toHaveBeenCalledWith(POOL, "mem_p1", "cap_9");
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1", text: PILOT_TEXT.objectGone } }]);
    expect(rejectMatch).not.toHaveBeenCalled();
    expect(countRunsToday).not.toHaveBeenCalled();
  });

  it("not-this over the limit says limited", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(ITEM);
    vi.mocked(isCaptureObjectPurged).mockResolvedValue(false);
    vi.mocked(countRunsToday).mockResolvedValue(20);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "limited" });
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1", text: PILOT_TEXT.limited } }]);
    expect(rejectMatch).not.toHaveBeenCalled();
  });

  it("not-this queues a re-run, edits the card to verifying and records it as the receipt", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(ITEM);
    vi.mocked(isCaptureObjectPurged).mockResolvedValue(false);
    vi.mocked(rejectMatch).mockResolvedValue({ runId: "run_7" });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "rejected", runId: "run_7" });
    expect(rejectMatch).toHaveBeenCalledWith(POOL, "mem_p1", "itm_x");
    expect(answers(calls)).toEqual([{ callbackQueryId: "cq1" }]);
    expect(calls[1]).toEqual({ method: "editMessageText", params: { chatId: CHAT_ID, messageId: 77, text: PILOT_TEXT.verifying } });
    expect(recordTelegramReceipt).toHaveBeenCalledWith(POOL, "cap_9", { chatId: CHAT_ID, messageId: 77 });
  });

  it("a repeated not-this press whose edit is 'not modified' keeps that message and sends nothing new", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(ITEM);
    vi.mocked(isCaptureObjectPurged).mockResolvedValue(false);
    // rejectMatch returns the already-active run on a second press.
    vi.mocked(rejectMatch).mockResolvedValue({ runId: "run_7" });
    const { deps, api } = makeDeps();
    api.editMessageText.mockRejectedValueOnce(new TelegramError(400, "Bad Request: message is not modified: specified new message content and reply markup are exactly the same"));
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "rejected", runId: "run_7" });
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(recordTelegramReceipt).toHaveBeenCalledWith(POOL, "cap_9", { chatId: CHAT_ID, messageId: 77 });
  });

  it("not-this links the chat without a message id when the verifying edit and send both fail", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(ITEM);
    vi.mocked(isCaptureObjectPurged).mockResolvedValue(false);
    vi.mocked(rejectMatch).mockResolvedValue({ runId: "run_7" });
    const { deps, api } = makeDeps();
    api.editMessageText.mockRejectedValueOnce(new Error("edit failed"));
    api.sendMessage.mockRejectedValueOnce(new Error("send failed"));
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "rejected", runId: "run_7" });
    expect(recordReceiptChat).toHaveBeenCalledWith(POOL, "mem_p1", "cap_9", CHAT_ID);
    expect(recordTelegramReceipt).not.toHaveBeenCalled();
  });

  it("not-this toasts not found when rejectMatch finds no item", async () => {
    vi.mocked(getMemberItem).mockResolvedValue(ITEM);
    vi.mocked(isCaptureObjectPurged).mockResolvedValue(false);
    vi.mocked(rejectMatch).mockResolvedValue(null);
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pn|itm_x"))).toEqual({ kind: "not-found" });
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1", text: PILOT_TEXT.notFound } }]);
  });

  it("a press that fails before answering gets the failure as its only toast", async () => {
    vi.mocked(deleteMemberItem).mockRejectedValue(new Error("db down"));
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pd|itm_x"))).toEqual({ kind: "failed", reason: "db down" });
    expect(calls).toEqual([{ method: "answerCallbackQuery", params: { callbackQueryId: "cq1", text: PILOT_TEXT.failed } }]);
  });

  it("keeps going when answerCallbackQuery fails", async () => {
    vi.mocked(deleteMemberItem).mockResolvedValue(true);
    const { deps, api } = makeDeps();
    api.answerCallbackQuery.mockRejectedValueOnce(new Error("query is too old"));
    expect(await handlePilotUpdate(deps, callback("pd|itm_x"))).toEqual({ kind: "deleted" });
  });
});

describe("failures", () => {
  it("a throwing dependency becomes a failed outcome and a failed reply", async () => {
    vi.mocked(submitCapture).mockRejectedValue(new Error("db down"));
    const { deps, calls, logs } = makeDeps();
    const out = await handlePilotUpdate(deps, textMsg("hello"));
    expect(out).toEqual({ kind: "failed", reason: "db down" });
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.failed]);
    expect(logs.length).toBeGreaterThan(0);
  });

  it("does not throw even when the failure reply also fails", async () => {
    vi.mocked(findMemberByTelegramId).mockRejectedValue(new Error("db down"));
    const { deps, api } = makeDeps();
    api.sendMessage.mockRejectedValue(new Error("network"));
    await expect(handlePilotUpdate(deps, textMsg("hello"))).resolves.toEqual({ kind: "failed", reason: "db down" });
  });

  it("never throws on garbage input", async () => {
    const { deps, calls } = makeDeps();
    for (const raw of [null, 1, "x", {}, { message: null }]) {
      expect((await handlePilotUpdate(deps, raw)).kind).toBe("ignored");
    }
    expect(calls).toEqual([]);
  });
});

describe("caption, choice, stop and reply questions (AJ-1849–1852)", () => {
  const captioned = (caption: string) => message({ caption, photo: [{ file_id: "f1", file_unique_id: "u1", width: 100, height: 100 }] });
  const reply = (text: string, replyTo: Record<string, unknown>) => message({ text, reply_to_message: replyTo });

  it("an image caption goes to submitCapture as the note and becomes a caption question", async () => {
    const { deps } = makeDeps();
    const out = await handlePilotUpdate(deps, captioned("第二个能在手机上用吗"));
    expect(out).toMatchObject({ kind: "submitted", captureId: "cap_1" });
    expect(vi.mocked(submitCapture).mock.calls[0][1]).toMatchObject({ kind: "image", note: "第二个能在手机上用吗" });
    expect(createCaptionQuestion).toHaveBeenCalledWith(POOL, { memberId: "mem_p1", captureId: "cap_1", question: "第二个能在手机上用吗", chatId: CHAT_ID });
  });

  it("no caption question past the question limit, and a failing insert does not fail the submission", async () => {
    vi.mocked(countQuestionsToday).mockResolvedValue(20);
    const { deps } = makeDeps();
    await handlePilotUpdate(deps, captioned("能用吗"));
    expect(createCaptionQuestion).not.toHaveBeenCalled();

    vi.mocked(countQuestionsToday).mockResolvedValue(0);
    vi.mocked(createCaptionQuestion).mockRejectedValue(new Error("db"));
    const second = makeDeps();
    expect(await handlePilotUpdate(second.deps, captioned("能用吗"))).toMatchObject({ kind: "submitted" });
  });

  it("a duplicate image with a caption still records the question (the card is restored)", async () => {
    vi.mocked(submitCapture).mockResolvedValue({ captureId: "cap_9", runId: null, duplicate: true });
    vi.mocked(hasActiveRun).mockResolvedValue(false);
    vi.mocked(restoreDuplicateItem).mockResolvedValue(ITEM);
    const { deps } = makeDeps();
    expect(await handlePilotUpdate(deps, captioned("免费吗"))).toEqual({ kind: "restored", itemId: "itm_x" });
    expect(createCaptionQuestion).toHaveBeenCalledWith(POOL, expect.objectContaining({ captureId: "cap_9", question: "免费吗" }));
  });

  it("a re-sent image with a caption records the question only after the new run is queued", async () => {
    vi.mocked(submitCapture).mockResolvedValue({ captureId: "cap_9", runId: null, duplicate: true });
    vi.mocked(hasActiveRun).mockResolvedValue(false);
    vi.mocked(restoreDuplicateItem).mockResolvedValue(null);
    vi.mocked(queueAnalysisRun).mockResolvedValue({ runId: "run_9" });
    const { deps } = makeDeps();
    expect(await handlePilotUpdate(deps, captioned("第三个"))).toMatchObject({ kind: "submitted", runId: "run_9" });
    expect(vi.mocked(queueAnalysisRun).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(createCaptionQuestion).mock.invocationCallOrder[0]);
  });

  it("choose: queues the choice and turns the message into a verifying one linked to the capture", async () => {
    vi.mocked(chooseCandidate).mockResolvedValue({ kind: "queued", runId: "run_2", captureId: "cap_1", choice: { name: "Widget", hint: "" } });
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, callback("pk|run_1|1"))).toEqual({ kind: "chosen", runId: "run_2" });
    expect(chooseCandidate).toHaveBeenCalledWith(POOL, "mem_p1", "run_1", 1);
    expect(calls.find((c) => c.method === "editMessageText")!.params).toMatchObject({ messageId: 77, text: "好，核实「Widget」…" });
    expect(recordTelegramReceipt).toHaveBeenCalledWith(POOL, "cap_1", { chatId: CHAT_ID, messageId: 77 });
    expect(answers(calls)).toEqual([{ callbackQueryId: "cq1" }]);
  });

  it("choose none: edits the message, queues nothing; a stale choice only toasts", async () => {
    vi.mocked(chooseCandidate).mockResolvedValue({ kind: "declined" });
    const first = makeDeps();
    expect(await handlePilotUpdate(first.deps, callback("pk|run_1|x"))).toEqual({ kind: "declined" });
    expect(chooseCandidate).toHaveBeenCalledWith(POOL, "mem_p1", "run_1", "none");
    expect(first.calls.find((c) => c.method === "editMessageText")!.params.text).toBe(PILOT_TEXT.declined);
    expect(recordTelegramReceipt).not.toHaveBeenCalled();

    vi.mocked(chooseCandidate).mockResolvedValue({ kind: "stale" });
    const second = makeDeps();
    expect(await handlePilotUpdate(second.deps, callback("pk|run_1|0"))).toEqual({ kind: "stale" });
    expect(answers(second.calls)).toEqual([{ callbackQueryId: "cq1", text: PILOT_TEXT.alreadyHandled }]);
    expect(methods(second.calls)).not.toContain("editMessageText");
  });

  it("stop: flags the run and edits the receipt; a finished run or someone else's only toasts", async () => {
    vi.mocked(requestCancel).mockResolvedValue("cancelled");
    const first = makeDeps();
    expect(await handlePilotUpdate(first.deps, callback("px|run_1"))).toEqual({ kind: "cancelled" });
    expect(requestCancel).toHaveBeenCalledWith(POOL, "mem_p1", "run_1");
    expect(first.calls.find((c) => c.method === "editMessageText")!.params.text).toBe(PILOT_TEXT.cancelled);

    vi.mocked(requestCancel).mockResolvedValue("finished");
    const second = makeDeps();
    expect(await handlePilotUpdate(second.deps, callback("px|run_1"))).toEqual({ kind: "already-done" });
    expect(answers(second.calls)).toEqual([{ callbackQueryId: "cq1", text: PILOT_TEXT.alreadyDone }]);

    vi.mocked(requestCancel).mockResolvedValue("not-found");
    const third = makeDeps();
    expect(await handlePilotUpdate(third.deps, callback("px|run_x"))).toEqual({ kind: "not-found" });
    expect(methods(third.calls)).toEqual(["answerCallbackQuery"]);
  });

  it("a reply to a card is a question: recorded, acknowledged, receipt linked; nothing submitted", async () => {
    vi.mocked(findReplyTarget).mockResolvedValue({ kind: "item", itemId: "itm_x" });
    vi.mocked(createReplyQuestion).mockResolvedValue("qst_1");
    const card = { message_id: 55, reply_markup: { inline_keyboard: [[{ text: "删除", callback_data: "pd|itm_x" }]] } };
    const { deps, calls } = makeDeps();
    expect(await handlePilotUpdate(deps, reply("免费吗", card))).toEqual({ kind: "asked", questionId: "qst_1" });
    expect(findReplyTarget).toHaveBeenCalledWith(POOL, "mem_p1", CHAT_ID, { messageId: 55, itemId: "itm_x" });
    expect(createReplyQuestion).toHaveBeenCalledWith(POOL, { memberId: "mem_p1", itemId: "itm_x", question: "免费吗", chatId: CHAT_ID, askMessageId: 10 });
    expect(sentTexts(calls)).toEqual([PILOT_TEXT.asking]);
    expect(setQuestionReceipt).toHaveBeenCalledWith(POOL, "mem_p1", "qst_1", 900);
    expect(submitCapture).not.toHaveBeenCalled();
  });

  it("a reply to an unknown message is an ordinary submission; to a deleted card says so; over the limit says so", async () => {
    const first = makeDeps();
    expect(await handlePilotUpdate(first.deps, reply("看看这个工具", { message_id: 3 }))).toMatchObject({ kind: "submitted" });

    vi.mocked(findReplyTarget).mockResolvedValue({ kind: "gone" });
    const second = makeDeps();
    expect(await handlePilotUpdate(second.deps, reply("免费吗", { message_id: 55 }))).toEqual({ kind: "not-found" });
    expect(sentTexts(second.calls)).toEqual([PILOT_TEXT.notFound]);

    vi.mocked(findReplyTarget).mockResolvedValue({ kind: "item", itemId: "itm_x" });
    vi.mocked(countQuestionsToday).mockResolvedValue(20);
    const third = makeDeps();
    expect(await handlePilotUpdate(third.deps, reply("免费吗", { message_id: 55 }))).toEqual({ kind: "questions-limited" });
    expect(sentTexts(third.calls)).toEqual([PILOT_TEXT.questionsLimited]);
    expect(createReplyQuestion).not.toHaveBeenCalled();
  });

  it("a command sent as a reply is still a command", async () => {
    vi.mocked(listMemberItems).mockResolvedValue([]);
    const { deps } = makeDeps();
    expect(await handlePilotUpdate(deps, reply("/list", { message_id: 55 }))).toEqual({ kind: "listed", count: 0 });
    expect(findReplyTarget).not.toHaveBeenCalled();
  });
});

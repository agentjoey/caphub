import { describe, expect, it } from "vitest";
import { decodePilotCallback, classifyPilotUpdate, encodePilotCallback } from "./pilot-router";

const FROM = { id: 777, first_name: "Ann", last_name: "Lee" };
const SENDER = { telegramUserId: "777", displayName: "Ann Lee" };

function msg(extra: Record<string, unknown>, chatType = "private", from: unknown = FROM) {
  return { update_id: 1, message: { message_id: 10, chat: { id: 555, type: chatType }, ...(from ? { from } : {}), ...extra } };
}

function cb(data: unknown, chatType = "private") {
  return {
    update_id: 2,
    callback_query: { id: "cbq1", from: FROM, data, message: { message_id: 11, chat: { id: 555, type: chatType } } }
  };
}

describe("classifyPilotUpdate messages", () => {
  it("classifies the largest photo as image and keeps its caption as the note", () => {
    const r = classifyPilotUpdate(
      msg({
        caption: "hi",
        photo: [
          { file_id: "small", width: 10, height: 10 },
          { file_id: "big", width: 100, height: 100 }
        ]
      })
    );
    expect(r).toEqual({ kind: "image", from: SENDER, chatId: 555, messageId: 10, fileId: "big", note: "hi" });
  });

  it("note: trimmed, null when blank or absent, capped at 1000 chars, also read from image documents", () => {
    const photo = [{ file_id: "p", width: 1, height: 1 }];
    expect(classifyPilotUpdate(msg({ photo, caption: "  第三个  " }))).toMatchObject({ note: "第三个" });
    expect(classifyPilotUpdate(msg({ photo, caption: "   " }))).toMatchObject({ note: null });
    expect(classifyPilotUpdate(msg({ photo }))).toMatchObject({ note: null });
    const long = classifyPilotUpdate(msg({ photo, caption: "问".repeat(1200) })) as { note: string };
    expect(Array.from(long.note).length).toBeLessThanOrEqual(1000);
    expect(classifyPilotUpdate(msg({ document: { file_id: "d", mime_type: "image/png" }, caption: "能用吗" }))).toMatchObject({ kind: "image", note: "能用吗" });
  });

  it("text replying to a card carries the replied message id and the card's item id", () => {
    const card = { message_id: 42, text: "card", reply_markup: { inline_keyboard: [[{ text: "删除", callback_data: "pd|itm_9" }, { text: "不是这个", callback_data: "pn|itm_9" }]] } };
    expect(classifyPilotUpdate(msg({ text: "免费吗", reply_to_message: card }))).toMatchObject({
      kind: "text", text: "免费吗", replyTo: { messageId: 42, itemId: "itm_9" }
    });
    // A replied message without our buttons still gives its id; a malformed one is ignored.
    expect(classifyPilotUpdate(msg({ text: "q", reply_to_message: { message_id: 43, text: "answer" } }))).toMatchObject({ replyTo: { messageId: 43, itemId: null } });
    expect(classifyPilotUpdate(msg({ text: "q", reply_to_message: { text: "no id" } }))).toMatchObject({ replyTo: null });
    expect(classifyPilotUpdate(msg({ text: "q", reply_to_message: { message_id: 44, reply_markup: { inline_keyboard: "bad" } } }))).toMatchObject({ replyTo: { messageId: 44, itemId: null } });
  });

  it("accepts png/jpeg/webp documents and rejects other documents", () => {
    expect(classifyPilotUpdate(msg({ document: { file_id: "d1", mime_type: "image/webp" } }))).toMatchObject({
      kind: "image",
      fileId: "d1"
    });
    expect(classifyPilotUpdate(msg({ document: { file_id: "d2", mime_type: "application/pdf" } }))).toEqual({
      kind: "ignored",
      reason: "unsupported"
    });
  });

  it("classifies a lone URL as url", () => {
    expect(classifyPilotUpdate(msg({ text: " https://example.com/a?b=1 " }))).toEqual({
      kind: "url",
      from: SENDER,
      chatId: 555,
      messageId: 10,
      url: "https://example.com/a?b=1"
    });
  });

  it("classifies plain text as text, truncating at the capture cap", () => {
    expect(classifyPilotUpdate(msg({ text: "some idea" }))).toEqual({
      kind: "text",
      from: SENDER,
      chatId: 555,
      messageId: 10,
      text: "some idea",
      truncated: false,
      replyTo: null
    });
    const long = classifyPilotUpdate(msg({ text: "字".repeat(4001) }));
    expect(long).toMatchObject({ kind: "text", truncated: true });
    expect((long as { text: string }).text).toHaveLength(4000);
  });

  it("classifies commands, lowercasing and stripping @bot", () => {
    expect(classifyPilotUpdate(msg({ text: "/search 关键词" }))).toMatchObject({
      kind: "command",
      name: "search",
      arg: "关键词"
    });
    expect(classifyPilotUpdate(msg({ text: "/List@caphub_bot" }))).toMatchObject({ kind: "command", name: "list", arg: "" });
  });

  it("truncates the /search argument at the search cap", () => {
    const r = classifyPilotUpdate(msg({ text: `/search ${"a".repeat(300)}` })) as { arg: string };
    expect(r.arg).toHaveLength(200);
  });

  it("ignores empty text, stickers and malformed commands", () => {
    expect(classifyPilotUpdate(msg({ text: "   " }))).toEqual({ kind: "ignored", reason: "unsupported" });
    expect(classifyPilotUpdate(msg({ sticker: {} }))).toEqual({ kind: "ignored", reason: "unsupported" });
    expect(classifyPilotUpdate(msg({ text: "/" }))).toEqual({ kind: "ignored", reason: "unsupported" });
  });

  it.each(["group", "supergroup", "channel"])("ignores %s chats", (type) => {
    expect(classifyPilotUpdate(msg({ text: "hi" }, type))).toEqual({ kind: "ignored", reason: "not-private" });
    expect(classifyPilotUpdate(cb("pr", type))).toEqual({ kind: "ignored", reason: "not-private" });
  });

  it("ignores updates without a sender", () => {
    expect(classifyPilotUpdate(msg({ text: "hi" }, "private", null))).toEqual({ kind: "ignored", reason: "no-sender" });
  });
});

describe("displayName", () => {
  const name = (from: unknown) => {
    const r = classifyPilotUpdate(msg({ text: "hi" }, "private", from));
    return r.kind === "text" ? r.from : r;
  };

  it("joins first and last name, falls back to first-only, username, then null", () => {
    expect(name({ id: 1, first_name: "Ann", last_name: "Lee" })).toEqual({ telegramUserId: "1", displayName: "Ann Lee" });
    expect(name({ id: 1, first_name: "Ann" })).toEqual({ telegramUserId: "1", displayName: "Ann" });
    expect(name({ id: 1, last_name: "Lee", username: "u" })).toEqual({ telegramUserId: "1", displayName: "Lee" });
    expect(name({ id: 1, username: "ann_l" })).toEqual({ telegramUserId: "1", displayName: "ann_l" });
    expect(name({ id: 1 })).toEqual({ telegramUserId: "1", displayName: null });
    expect(name({ id: 1, first_name: "  ", username: "u" })).toEqual({ telegramUserId: "1", displayName: "u" });
  });

  it("truncates to 64 characters by codepoint", () => {
    const n = name({ id: 1, first_name: "😀".repeat(70) }) as { displayName: string };
    expect(Array.from(n.displayName)).toHaveLength(64);
  });

  it("treats a sender without a numeric id as no-sender", () => {
    expect(name({ first_name: "x" })).toEqual({ kind: "ignored", reason: "no-sender" });
    expect(name("nope")).toEqual({ kind: "ignored", reason: "no-sender" });
  });
});

describe("pilot callback data", () => {
  it("encodes and decodes each action", () => {
    expect(encodePilotCallback("register")).toBe("pr");
    expect(encodePilotCallback("delete", "itm_abc")).toBe("pd|itm_abc");
    expect(encodePilotCallback("reject", "itm_abc")).toBe("pn|itm_abc");
    expect(decodePilotCallback("pd|itm_abc")).toEqual({ action: "delete", itemId: "itm_abc" });
    expect(decodePilotCallback("pn|itm_abc")).toEqual({ action: "reject", itemId: "itm_abc" });
    expect(decodePilotCallback("pr")).toEqual({ action: "register", itemId: null });
    expect(encodePilotCallback("choose", "run_0123456789abcdef", 2)).toBe("pk|run_0123456789abcdef|2");
    expect(encodePilotCallback("choose", "run_0123456789abcdef", "none")).toBe("pk|run_0123456789abcdef|x");
    expect(encodePilotCallback("cancel", "run_0123456789abcdef")).toBe("px|run_0123456789abcdef");
    expect(decodePilotCallback("pk|run_1|2")).toEqual({ action: "choose", itemId: null, runId: "run_1", option: 2 });
    expect(decodePilotCallback("pk|run_1|x")).toEqual({ action: "choose", itemId: null, runId: "run_1", option: "none" });
    expect(decodePilotCallback("px|run_1")).toEqual({ action: "cancel", itemId: null, runId: "run_1" });
    for (const bad of ["pk|run_1", "pk|run_1|6", "pk|run_1|12", "pk||1", "pk|run_1|-1", "px|", "px|a|b", "pk|run_1|1|2"]) {
      expect(decodePilotCallback(bad)).toBeNull();
    }
  });

  it("rejects owner codes, malformed data and oversized data", () => {
    for (const bad of ["k|cab_x|123", "d|x", "pd|", "pd", "pd|a|b", "pr|x", "", "x".repeat(65), `pd|${"x".repeat(62)}`]) {
      expect(decodePilotCallback(bad)).toBeNull();
    }
    expect(decodePilotCallback(undefined as unknown as string)).toBeNull();
  });

  it("does not match inherited Object.prototype keys", () => {
    for (const code of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(decodePilotCallback(`${code}|x`)).toBeNull();
      expect(classifyPilotUpdate(cb(`${code}|x`))).toEqual({ kind: "ignored", reason: "bad-callback", callbackId: "cbq1", from: SENDER });
    }
  });

  it("encode throws on caller bugs", () => {
    expect(() => encodePilotCallback("choose", "run_1", 6)).toThrow();
    expect(() => encodePilotCallback("choose", "run_1", -1)).toThrow();
    expect(() => encodePilotCallback("cancel", "a|b")).toThrow();
    expect(() => (encodePilotCallback as (a: string, b?: string) => string)("delete")).toThrow();
    expect(() => encodePilotCallback("delete", "a|b")).toThrow();
    expect(() => encodePilotCallback("reject", "x".repeat(70))).toThrow();
  });

  it("classifies callbacks and maps bad data to bad-callback", () => {
    expect(classifyPilotUpdate(cb("pd|itm_abc"))).toEqual({
      kind: "callback",
      from: SENDER,
      chatId: 555,
      messageId: 11,
      callbackId: "cbq1",
      action: "delete",
      itemId: "itm_abc"
    });
    expect(classifyPilotUpdate(cb("pr"))).toMatchObject({ kind: "callback", action: "register", itemId: null });
    for (const bad of ["k|cab_x|123", "pd|", "pd|a|b", "x".repeat(65), undefined, 5]) {
      expect(classifyPilotUpdate(cb(bad))).toEqual({ kind: "ignored", reason: "bad-callback", callbackId: "cbq1", from: SENDER });
    }
    // Without a callback id there is nothing to answer.
    const noId = cb("k|cab_x|123") as { callback_query: Record<string, unknown> };
    delete noId.callback_query.id;
    expect(classifyPilotUpdate(noId)).toEqual({ kind: "ignored", reason: "bad-callback" });
  });
});

describe("totality", () => {
  it("never throws on malformed input", () => {
    const inputs: unknown[] = [
      null,
      undefined,
      42,
      "x",
      [],
      {},
      { message: null },
      { message: 5 },
      { message: { chat: null } },
      { message: { chat: { type: "private" } } },
      { message: { message_id: 1, chat: { id: 1, type: "private" }, from: { id: 1 }, text: 5 } },
      { message: { message_id: 1, chat: { id: 1, type: "private" }, from: { id: 1 }, photo: "x", document: null } },
      { callback_query: null },
      { callback_query: 7 },
      { callback_query: { id: 1, data: "pr", from: { id: 1 }, message: { message_id: 1, chat: { id: 1, type: "private" } } } },
      { callback_query: { id: "a", data: "pr", from: { id: 1 } } }
    ];
    for (const input of inputs) {
      expect(() => classifyPilotUpdate(input)).not.toThrow();
    }
  });
});

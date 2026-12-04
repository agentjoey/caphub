import { describe, expect, it } from "vitest";
import type { MemberItem } from "../members/items";
import { PROMPT_UNRESOLVED_LINE, TELEGRAM_MESSAGE_MAX_LEN } from "./format";
import { PUBLIC_CARD } from "./public-card.fixture";
import { telegramTextLength } from "./text-length";
import { formatPilotCard, formatPilotList, PILOT_TEXT, type PilotCardInput } from "./pilot-format";

const CARD: PilotCardInput = {
  itemId: "itm_1",
  title: "Claude <Code> & friends",
  type: "skill",
  summary: "一个 <b>命令行</b> 工具 & 助手",
  summaryPoints: [
    { label: "定位", text: "第一条" },
    { label: "用法", text: "第二条" },
    { label: "门槛", text: "第三条" },
    { label: "备注", text: "第四条" }
  ],
  sourceUrl: "https://example.com/a?b=1&c=2"
};

describe("formatPilotCard", () => {
  it("bolds the title and escapes every field", () => {
    const { text } = formatPilotCard(CARD);
    expect(text).toContain("<b>Claude &lt;Code&gt; &amp; friends</b>");
    expect(text).toContain("一个 &lt;b&gt;命令行&lt;/b&gt; 工具 &amp; 助手");
    expect(text).not.toContain("<Code>");
  });

  it("falls back to the raw (escaped) type for Object.prototype names and unknown types", () => {
    for (const type of ["constructor", "__proto__", "toString", "hasOwnProperty", "a<b>"]) {
      expect(() => formatPilotCard({ ...CARD, type })).not.toThrow();
      expect(formatPilotCard({ ...CARD, type }).text).toContain(`类型：${type.replace("<", "&lt;").replace(">", "&gt;")}`);
      const item = { id: "itm_1", entityId: "ent_1", captureId: "cap_1", createdAt: new Date(), title: "T", type, card: {} } as MemberItem;
      expect(() => formatPilotList([item], "h")).not.toThrow();
    }
  });

  it("adds the unlocated-prompt notice only when promptUnresolved > 0, in both layouts (R13)", () => {
    const withPublic = { ...CARD, publicCard: PUBLIC_CARD };
    for (const input of [CARD, withPublic]) {
      expect(formatPilotCard(input).text).not.toContain(PROMPT_UNRESOLVED_LINE);
      expect(formatPilotCard({ ...input, promptUnresolved: 0 }).text).toBe(formatPilotCard(input).text);
      expect(formatPilotCard({ ...input, promptUnresolved: 2 }).text).toContain("⚠️ 有提示词原文没能定位，内容可能不全。");
    }
  });

  it("keeps a maxed-out card with the notice within the Telegram limit", () => {
    const long = "长😀".repeat(2000);
    for (const input of [
      { ...CARD, title: long, summary: long, sourceUrl: `https://example.com/${"a".repeat(3000)}` },
      { ...CARD, title: long, publicCard: PUBLIC_CARD }
    ]) {
      const { text } = formatPilotCard({ ...input, promptUnresolved: 2 });
      expect(telegramTextLength(text)).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX_LEN);
      expect(text).toContain(PROMPT_UNRESOLVED_LINE);
    }
  });

  it("shows the type label in Chinese", () => {
    expect(formatPilotCard(CARD).text).toContain("类型：");
    expect(formatPilotCard(CARD).text).not.toMatch(/类型：skill/);
  });

  it("shows only the first three summary points", () => {
    const { text } = formatPilotCard(CARD);
    expect(text).toContain("第一条");
    expect(text).toContain("第三条");
    expect(text).not.toContain("第四条");
  });

  it("links the source when there is one, escaped", () => {
    const { text } = formatPilotCard(CARD);
    expect(text).toContain('<a href="https://example.com/a?b=1&amp;c=2">来源</a>');
  });

  it("has no source line without a sourceUrl, or with a non-http one", () => {
    expect(formatPilotCard({ ...CARD, sourceUrl: null }).text).not.toContain("来源");
    expect(formatPilotCard({ ...CARD, sourceUrl: 'javascript:alert("x")' }).text).not.toContain("来源");
  });

  it("tolerates null summary and malformed points", () => {
    const { text } = formatPilotCard({
      ...CARD, summary: null, summaryPoints: [{ label: 1, text: null }, { label: "", text: "只有正文" }] as never
    });
    expect(text).toContain("只有正文");
  });

  it("never reveals the match method", () => {
    const { text } = formatPilotCard(CARD);
    for (const word of ["exact", "anchor", "vector", "new"]) expect(text).not.toContain(word);
  });

  it("has delete and not-this buttons in one row", () => {
    const { replyMarkup } = formatPilotCard(CARD);
    expect(replyMarkup.inline_keyboard).toEqual([[
      { text: "删除", callback_data: "pd|itm_1" },
      { text: "不是这个", callback_data: "pn|itm_1" }
    ]]);
  });

  it("stays within Telegram's message limit even with huge, escape-heavy fields", () => {
    const huge = "&<".repeat(5000);
    const { text } = formatPilotCard({
      ...CARD, title: huge, summary: huge,
      summaryPoints: [{ label: huge, text: huge }, { label: "x", text: huge }, { label: "y", text: huge }]
    });
    expect(telegramTextLength(text)).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX_LEN);
    expect(text).toMatch(/^<b>/);
  });
});

describe("formatPilotList", () => {
  const item = (id: string, title: string): MemberItem => ({
    id, entityId: "ent_" + id, captureId: "cap_" + id, createdAt: new Date(), title, type: "skill", card: {}
  });

  it("numbers the items under an escaped heading", () => {
    const text = formatPilotList([item("1", "A & B"), item("2", "<C>")], "搜索「<x>」");
    expect(text.split("\n")[0]).toBe("<b>搜索「&lt;x&gt;」</b>");
    expect(text).toContain("1. A &amp; B");
    expect(text).toContain("2. &lt;C&gt;");
  });
});

describe("PILOT_TEXT", () => {
  it("carries the required copy", () => {
    expect(PILOT_TEXT.full).toBe("试点名额已满，暂时不能注册。");
    expect(PILOT_TEXT.limited).toBe("今天的验证次数用完了，明天再来。");
    expect(PILOT_TEXT.verifying).toBe("收到，验证中…");
    expect(PILOT_TEXT.objectGone).toBe("原图已过期，请重新发一次截图。");
    for (const fact of ["截图", "链接", "文字", "30 天", "只有你自己", "共享档案", "注册"]) {
      expect(PILOT_TEXT.intro).toContain(fact);
    }
  });

  it("is safe to send with parse_mode HTML", () => {
    for (const text of Object.values(PILOT_TEXT)) expect(text).not.toMatch(/[<>&]/);
  });
});

describe("formatPilotCard — public card (A1-4)", () => {
  const publicCard = PUBLIC_CARD;

  it("shows title, the public card and the source link instead of the summary", () => {
    const { text, replyMarkup } = formatPilotCard({ ...CARD, publicCard });
    expect(text).toContain("<b>Claude &lt;Code&gt; &amp; friends</b>");
    expect(text).toContain("<b>让 AI 自己写周报</b>");
    expect(text).toContain("能帮你干什么");
    expect(text).not.toContain("第一条");
    expect(text).not.toContain("命令行");
    expect(text).toContain(">来源</a>");
    expect(replyMarkup.inline_keyboard[0].map((b) => b.text)).toEqual(["删除", "不是这个"]);
  });

  it("is byte-identical to the old card when publicCard is null or absent", () => {
    const old = formatPilotCard(CARD);
    expect(formatPilotCard({ ...CARD, publicCard: null })).toEqual(old);
  });

  it("stays within the message limit for a maxed-out card", () => {
    const big = "&".repeat(60);
    const { text } = formatPilotCard({
      ...CARD,
      publicCard: {
        ...publicCard,
        does: Array.from({ length: 4 }, () => ({ trigger: big, result: big })),
        verified: Array.from({ length: 4 }, () => "&".repeat(90)),
        usage: Array.from({ length: 6 }, () => ({ kind: "step" as const, text: "&".repeat(500), basis: "source" as const }))
      }
    });
    expect(telegramTextLength(text)).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX_LEN);
  });
});

describe("formatPilotCard — Telegram-counted length", () => {
  it("emoji count as two units, so a codepoint-sized message is still cut to fit", () => {
    const { text } = formatPilotCard({ ...CARD, summary: "😀".repeat(3000), summaryPoints: [{ label: "a", text: "😀".repeat(2000) }] });
    expect(telegramTextLength(text)).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX_LEN);
  });

  it("entities count as one character, so an ampersand-heavy field is not over-shrunk", () => {
    const { text } = formatPilotCard({ ...CARD, summary: "&".repeat(3500), summaryPoints: [] });
    expect(text).toContain("&amp;".repeat(3000));
  });
});

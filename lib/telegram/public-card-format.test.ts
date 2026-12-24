import { describe, expect, it } from "vitest";
import { telegramTextLength } from "./text-length";
import type { StoredPublicCard } from "../analysis/card";
import { PUBLIC_CARD } from "./public-card.fixture";
import { formatPublicCardHtml, PUBLIC_CARD_MAX_LEN } from "./public-card-format";

describe("formatPublicCardHtml", () => {
  it("renders sections in the R8 order", () => {
    const text = formatPublicCardHtml(PUBLIC_CARD);
    const order = ["<b>让 AI 自己写周报</b>", "能帮你干什么", "验证结论", "适合", "不适合", "上手成本", "注意", "用法"].map((s) => text.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).toContain("每周五下午 → 自动汇总本周工作");
  });

  it("labels setup as 装上即用 or 要配置", () => {
    expect(formatPublicCardHtml({ ...PUBLIC_CARD, setup: "ready" })).toContain("上手成本</b> 装上即用");
    expect(formatPublicCardHtml(PUBLIC_CARD)).toContain("上手成本</b> 要配置");
  });

  it("joins 适合 / 不适合 without a full stop before the separator, still escaped", () => {
    const text = formatPublicCardHtml({ ...PUBLIC_CARD, good_for: ["写网页、做界面的人。", "用 A&B 的人。"], not_for: ["不想配置的人。"] });
    expect(text).toContain("<b>适合</b> 写网页、做界面的人；用 A&amp;B 的人\n<b>不适合</b> 不想配置的人\n");
  });

  it("tags each usage with 原文 or 推断, code for install and prompt only", () => {
    const text = formatPublicCardHtml(PUBLIC_CARD);
    expect(text).toContain("[原文] <code>npx skills add weekly</code>");
    expect(text).toContain("[推断] <code>帮我写本周周报</code>");
    expect(text).toContain("[推断] 把结果粘贴到文档");
    expect(text).not.toContain("<code>把结果粘贴到文档");
  });

  it("omits 注意 when there are no cautions and 用法 when there is no usage", () => {
    const text = formatPublicCardHtml({ ...PUBLIC_CARD, cautions: [], usage: [] });
    expect(text).not.toContain("注意");
    expect(text).not.toContain("用法");
  });

  it("escapes dynamic text", () => {
    const text = formatPublicCardHtml({ ...PUBLIC_CARD, hook: "<script>x</script> & y", usage: [{ kind: "install", text: "a<b", basis: "source" }] });
    expect(text).toContain("<b>&lt;script&gt;x&lt;/script&gt; &amp; y</b>");
    expect(text).toContain("<code>a&lt;b</code>");
    expect(text).not.toContain("<script>");
  });

  it("cuts a usage line to 300 chars", () => {
    const text = formatPublicCardHtml({ ...PUBLIC_CARD, usage: [{ kind: "step", text: "长".repeat(500), basis: "source" }] });
    expect(text).toContain(`${"长".repeat(299)}…`);
    expect(text).not.toContain("长".repeat(300));
  });

  it("drops 用法 then 验证结论 once over the budget", () => {
    // Not "&": entities decode to one character in the Telegram count, so escape-heavy text no longer inflates it.
    const fat = "长".repeat(450);
    const card: StoredPublicCard = {
      ...PUBLIC_CARD,
      does: Array.from({ length: 4 }, () => ({ trigger: "长".repeat(250), result: "长".repeat(250) })),
      verified: [fat, fat, fat, fat],
      good_for: ["长".repeat(250), "长".repeat(250), "长".repeat(250)],
      not_for: ["长".repeat(250), "长".repeat(250), "长".repeat(250)],
      cautions: ["长".repeat(250), "长".repeat(250), "长".repeat(250)],
      usage: Array.from({ length: 20 }, () => ({ kind: "step" as const, text: "长".repeat(500), basis: "source" as const }))
    };
    // Middle state: only 用法 overshoots, so 验证结论 stays.
    const usageHeavy = { ...PUBLIC_CARD, usage: Array.from({ length: 20 }, () => ({ kind: "step" as const, text: "长".repeat(500), basis: "source" as const })) };
    const middle = formatPublicCardHtml(usageHeavy);
    expect(middle).not.toContain("用法");
    expect(middle).toContain("验证结论");
    const text = formatPublicCardHtml(card);
    expect(telegramTextLength(text)).toBeLessThanOrEqual(PUBLIC_CARD_MAX_LEN);
    expect(text).not.toContain("用法");
    expect(text).not.toContain("验证结论");
    expect(text).toContain("<b>能帮你干什么</b>");
  });

  it("collapses newlines in usage text so no markup spans a line", () => {
    const text = formatPublicCardHtml({ ...PUBLIC_CARD, usage: [{ kind: "install", text: "a\n\n  b\r\nc", basis: "source" }] });
    expect(text).toContain("<code>a b c</code>");
  });
});

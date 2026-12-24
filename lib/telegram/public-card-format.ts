import type { StoredPublicCard } from "../analysis/card";
import { joinClauses } from "../text/join-clauses";
import { escapeHtml } from "./api";
import { telegramTextLength } from "./text-length";

// Telegram HTML for the public card (A1-4, R8). Pure; every dynamic value is escaped.

/** A card's whole public block stays within this many Telegram-counted characters (UTF-16 units after entity decoding; the message cap is 4096). */
export const PUBLIC_CARD_MAX_LEN = 3800;
const USAGE_TEXT_MAX_LEN = 300;

const SETUP_LABEL: Record<StoredPublicCard["setup"], string> = { ready: "装上即用", config: "要配置" };
const BASIS_LABEL: Record<StoredPublicCard["usage"][number]["basis"], string> = { source: "原文", inferred: "推断" };

function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

interface Keep { verified: boolean; usage: boolean; cautions: boolean; extraDoes: boolean }

function build(card: StoredPublicCard, keep: Keep): string {
  const paragraphs = [`<b>${escapeHtml(card.hook)}</b>`];
  paragraphs.push(["<b>能帮你干什么</b>", ...(keep.extraDoes ? card.does : card.does.slice(0, 2)).map((d) => `· ${escapeHtml(d.trigger)} → ${escapeHtml(d.result)}`)].join("\n"));
  if (keep.verified) paragraphs.push(["<b>验证结论</b>", ...card.verified.map((v) => `· ${escapeHtml(v)}`)].join("\n"));
  paragraphs.push(`<b>适合</b> ${escapeHtml(joinClauses(card.good_for, "；"))}\n<b>不适合</b> ${escapeHtml(joinClauses(card.not_for, "；"))}`);
  paragraphs.push(`<b>上手成本</b> ${SETUP_LABEL[card.setup]}`);
  if (keep.cautions && card.cautions.length > 0) paragraphs.push(["<b>注意</b>", ...card.cautions.map((c) => `· ${escapeHtml(c)}`)].join("\n"));
  if (keep.usage && card.usage.length > 0) {
    paragraphs.push(["<b>用法</b>", ...card.usage.map((u) => {
      const text = escapeHtml(truncate(u.text.replace(/\s*[\r\n]+\s*/g, " "), USAGE_TEXT_MAX_LEN));
      return `[${BASIS_LABEL[u.basis]}] ${u.kind === "step" ? text : `<code>${text}</code>`}`;
    })].join("\n"));
  }
  return paragraphs.join("\n\n");
}

/**
 * hook → 能帮你干什么 → 验证结论 → 适合 / 不适合 → 上手成本 → 注意 (if any) → 用法 (each tagged
 * 原文 / 推断). Over `maxChars` (default {@link PUBLIC_CARD_MAX_LEN}) Telegram-counted characters (tags stripped, entities decoded, UTF-16) the 用法 section goes first, then 验证结论.
 * Escaping does not lengthen the count (`&amp;` is one character to Telegram), but non-BMP text such as
 * emoji counts two units each, so as a last resort for hostile text 注意 and the third / fourth
 * 能帮你干什么 line go too, keeping the message sendable.
 */
export function formatPublicCardHtml(card: StoredPublicCard, opts: { maxChars?: number } = {}): string {
  const maxChars = Math.min(opts.maxChars ?? PUBLIC_CARD_MAX_LEN, PUBLIC_CARD_MAX_LEN);
  const levels: Keep[] = [
    { verified: true, usage: true, cautions: true, extraDoes: true },
    { verified: true, usage: false, cautions: true, extraDoes: true },
    { verified: false, usage: false, cautions: true, extraDoes: true },
    { verified: false, usage: false, cautions: false, extraDoes: false }
  ];
  for (const keep of levels) {
    const text = build(card, keep);
    if (telegramTextLength(text) <= maxChars) return text;
  }
  return build(card, levels[levels.length - 1]);
}

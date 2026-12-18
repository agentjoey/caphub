import { summaryPointLabel, type Candidate, type CapabilityType, type StoredPublicCard } from "../analysis/card";
import { TYPE_LABEL, typeLabel } from "../library/labels";
import type { MemberItem } from "../members/items";
import { escapeHtml, type InlineKeyboardMarkup } from "./api";
import { PROMPT_UNRESOLVED_LINE, TELEGRAM_MESSAGE_MAX_LEN } from "./format";
import { encodePilotCallback, MAX_CHOICE_OPTIONS } from "./pilot-router";
import { formatPublicCardHtml } from "./public-card-format";
import { truncate } from "./router";
import { telegramTextLength } from "./text-length";

// Pilot-facing copy and cards. Everything is sent with parse_mode HTML, so the copy below must
// stay free of `<`, `>` and `&`, and every card field is escaped. Nothing here may reveal how a
// submission was matched (exact / anchor / vector / new).

export const PILOT_TEXT: {
  intro: string; registered: string; full: string; limited: string; verifying: string; stillVerifying: string;
  help: string; searchUsage: string; notFound: string; deleted: string; objectGone: string; notAiRelated: string; failed: string;
  listEmpty: string; searchEmpty: string;
  chooseHeading: string; chooseNone: string; declined: string; alreadyHandled: string; cancelled: string; alreadyDone: string;
  asking: string; questionsLimited: string; answerFailed: string; replyHint: string;
} = {
  intro: [
    "你好！看到 AI 工具或新玩法，把截图、链接或一段文字发给我，我帮你核实它是什么、靠不靠谱，并收进你的收藏。",
    "· 截图保存 30 天，只有你自己能看到",
    "· 识别出的、关于这个东西本身的事实会进入共享档案",
    "点下面的「注册」按钮后才能开始使用。"
  ].join("\n"),
  registered: [
    "注册好了！直接发截图、链接或文字给我就行。",
    "发截图时可以在图下写一句：想核实图里哪一个，或者想问什么。",
    "对哪张卡片有问题，直接回复那张卡片问我。",
    "/list 看最近的收藏，/search 关键词 搜收藏。"
  ].join("\n"),
  full: "试点名额已满，暂时不能注册。",
  limited: "今天的验证次数用完了，明天再来。",
  verifying: "收到，验证中…",
  stillVerifying: "这条还在验证中，稍等一下。",
  help: [
    "发截图、链接或文字给我，我帮你核实并收藏。",
    "发截图时可以在图下写一句：想核实图里哪一个，或者想问什么。",
    "对哪张卡片有问题，直接回复那张卡片问我。",
    "/list 最近的收藏",
    "/search 关键词 搜索收藏",
    "/help 查看说明"
  ].join("\n"),
  searchUsage: "用法：/search 关键词",
  notFound: "找不到这条收藏，可能已经删掉了。",
  deleted: "已删除这条收藏。",
  objectGone: "原图已过期，请重新发一次截图。",
  notAiRelated: "这条内容看起来和 AI 没什么关系，就不收藏了。",
  failed: "出了点问题，请稍后重试。",
  listEmpty: "还没有收藏。发一张截图、一个链接或一段文字试试。",
  searchEmpty: "没有找到相关的收藏。",
  chooseHeading: "这张图里有好几个，你想核实哪一个？",
  chooseNone: "都不是",
  declined: "好的，这张先不核实了。想核实图里别的，在截图下面写一句是哪个，再发一次。",
  alreadyHandled: "这条已经处理过了。",
  cancelled: "好的，这次先不核实了。可以在截图下面写一句你想核实的是哪个，再发一次。",
  alreadyDone: "已经核实完了。",
  asking: "我查一下这份档案…",
  questionsLimited: "今天的提问次数用完了，明天再来。",
  answerFailed: "没能回答这个问题，请稍后再问。",
  replyHint: "有问题可以直接回复这条消息问我。"
};

/** Longest candidate name on a choice button. */
const CHOICE_BUTTON_MAX_LEN = 30;
const IDENTIFIED_LABEL_MAX_LEN = 80;
const ASKED_ECHO_MAX_LEN = 60;

/** AJ-1849: the choice message for a NEEDS_CHOICE run — one button per candidate (up to six) and 都不是. */
export function formatChoice(runId: string, candidates: Candidate[]): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const shown = candidates.slice(0, MAX_CHOICE_OPTIONS);
  return {
    text: PILOT_TEXT.chooseHeading,
    replyMarkup: {
      inline_keyboard: [
        ...shown.map((c, i) => [{ text: truncate(c.name, CHOICE_BUTTON_MAX_LEN).text, callback_data: encodePilotCallback("choose", runId, i) }]),
        [{ text: PILOT_TEXT.chooseNone, callback_data: encodePilotCallback("choose", runId, "none") }]
      ]
    }
  };
}

/** AJ-1849: what the choice message turns into once a candidate is picked. */
export function formatChosen(name: string): string {
  return `好，核实「${escapeHtml(truncate(name, IDENTIFIED_LABEL_MAX_LEN).text)}」…`;
}

/** AJ-1850: the receipt once the analysis has identified something, with a stop button. */
export function formatIdentified(runId: string, label: string): { text: string; replyMarkup: InlineKeyboardMarkup } {
  return {
    text: `认出来是：<b>${escapeHtml(truncate(label, IDENTIFIED_LABEL_MAX_LEN).text)}</b>\n正在核实，通常一两分钟。`,
    replyMarkup: { inline_keyboard: [[{ text: "不是这个", callback_data: encodePilotCallback("cancel", runId) }]] }
  };
}

/** AJ-1851/1852: an answer to a member's question; a caption answer repeats what was asked. */
export function formatAnswer(input: { answer: string | null; question: string; source: "reply" | "caption" }): string {
  const body = input.answer ? escapeHtml(input.answer) : PILOT_TEXT.answerFailed;
  const text = input.source === "caption"
    ? `你问：${escapeHtml(truncate(input.question, ASKED_ECHO_MAX_LEN).text)}\n\n${body}`
    : body;
  return fits(text) ? text : escapeHtml(truncate(input.answer ?? PILOT_TEXT.answerFailed, 1000).text);
}

export const REGISTER_BUTTON_TEXT = "注册";

export interface PilotCardInput {
  itemId: string;
  title: string;
  type: string;
  summary: string | null;
  summaryPoints: Array<{ label: string; text: string }> | null;
  sourceUrl: string | null;
  /** The public card (A1-4); when present it replaces the summary and points. */
  publicCard?: StoredPublicCard | null;
  /** How many prompt originals could not be located (R13); a positive count adds a warning line. */
  promptUnresolved?: number;
}

const CARD_POINTS_MAX = 3;
const LIST_TITLE_MAX_LEN = 80;

function pilotTypeLabel(type: string): string {
  // entities.type is free text; fall back to the raw value for a type the labels don't know.
  // Only own keys count: "constructor" etc. would otherwise return an Object.prototype member.
  return Object.hasOwn(TYPE_LABEL, type) ? typeLabel(type as CapabilityType, "zh") : type;
}

function fits(text: string): boolean {
  return telegramTextLength(text) <= TELEGRAM_MESSAGE_MAX_LEN;
}

/** Halves a raw (pre-escape) value until `ok` accepts it, so a cut never lands inside markup. */
function shrinkToFit(value: string, ok: (v: string) => boolean): string {
  let chars = Array.from(value);
  let v = value;
  while (!ok(v) && chars.length > 0) {
    chars = chars.slice(0, Math.floor(chars.length / 2));
    v = chars.length > 0 ? `${chars.join("")}…` : "";
  }
  return v;
}

/** An http(s) URL as an attribute-safe href, or null. */
function safeHref(url: string | null): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    if (protocol !== "http:" && protocol !== "https:") return null;
  } catch {
    return null;
  }
  return escapeHtml(url).replace(/"/g, "&quot;");
}

/** jsonb read defensively: malformed points are dropped, then the first three kept. */
function readPoints(points: PilotCardInput["summaryPoints"]): Array<{ label: string; text: string }> {
  return (Array.isArray(points) ? points : [])
    .map((p) => ({
      label: summaryPointLabel(typeof p?.label === "string" ? p.label : ""),
      text: typeof p?.text === "string" ? p.text.trim() : ""
    }))
    .filter((p) => p.text !== "")
    .slice(0, CARD_POINTS_MAX);
}

interface CardFields {
  title: string;
  summary: string;
  points: Array<{ label: string; text: string }>;
  href: string | null;
  publicHtml: string | null;
  unresolved: boolean;
}

function buildCard(type: string, f: CardFields): string {
  const paragraphs = [`<b>${escapeHtml(f.title)}</b>\n类型：${escapeHtml(pilotTypeLabel(type))}`];
  if (f.publicHtml) paragraphs.push(f.publicHtml);
  if (f.summary !== "") paragraphs.push(escapeHtml(f.summary));
  if (f.points.length > 0) {
    paragraphs.push(f.points
      .map((p) => (p.label === "" ? escapeHtml(p.text) : `<b>${escapeHtml(p.label)}</b> ${escapeHtml(p.text)}`))
      .join("\n"));
  }
  if (f.unresolved) paragraphs.push(PROMPT_UNRESOLVED_LINE);
  if (f.href) paragraphs.push(`<a href="${f.href}">来源</a>`);
  paragraphs.push(PILOT_TEXT.replyHint);
  return paragraphs.join("\n\n");
}

/**
 * A pilot's collection card (R5): title, type, summary, the first three summary points and the
 * source link, with 删除 / 不是这个 buttons. Over-long fields are shrunk on their raw values —
 * summary, then points, then source, then title — until the HTML fits the message limit.
 */
export function formatPilotCard(card: PilotCardInput): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const publicHtml = card.publicCard ? formatPublicCardHtml(card.publicCard) : null;
  const f: CardFields = {
    title: card.title,
    summary: publicHtml ? "" : (card.summary ?? "").trim(),
    points: publicHtml ? [] : readPoints(card.summaryPoints),
    href: safeHref(card.sourceUrl),
    publicHtml,
    unresolved: (card.promptUnresolved ?? 0) > 0
  };
  const ok = (next: Partial<CardFields>) => fits(buildCard(card.type, { ...f, ...next }));

  if (!ok({})) f.summary = shrinkToFit(f.summary, (summary) => ok({ summary }));
  while (!ok({}) && f.points.length > 0) f.points = f.points.slice(0, -1);
  if (!ok({})) f.href = null;
  if (!ok({})) f.title = shrinkToFit(f.title, (title) => ok({ title }));

  return {
    text: buildCard(card.type, f),
    replyMarkup: {
      inline_keyboard: [[
        { text: "删除", callback_data: encodePilotCallback("delete", card.itemId) },
        { text: "不是这个", callback_data: encodePilotCallback("reject", card.itemId) }
      ]]
    }
  };
}

/** A numbered list of the member's items under a bold heading (for /list and /search). */
export function formatPilotList(items: MemberItem[], heading: string): string {
  const lines = items.map((item, i) =>
    `${i + 1}. ${escapeHtml(truncate(item.title, LIST_TITLE_MAX_LEN).text)} · ${escapeHtml(pilotTypeLabel(item.type))}`);
  return [`<b>${escapeHtml(heading)}</b>`, ...lines].join("\n");
}

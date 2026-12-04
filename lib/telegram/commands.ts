import type { CapabilityType } from "../analysis/card";
import { loadScenarios } from "../analysis/scenarios";
import { recordTelegramReceipt } from "../captures/captures";
import { typeLabel } from "../library/labels";
import { findMemberById, findMemberByTelegramId, listMembers, OWNER_MEMBER_ID, setMemberStatus } from "../members/members";
import { listPending, libraryStats, type CapabilityRow } from "../library/queries";
import { escapeHtml, type BotCommand, type TelegramApi } from "./api";
import { publicBaseUrl } from "./capture";
import { formatResult, TELEGRAM_MESSAGE_MAX_LEN, type DecidedCardInput } from "./format";
import { handleSearch, type SearchDeps, type SearchOutcome } from "./search";

/** At most this many pending cards are pushed as individual messages; the rest get a web link. */
export const PENDING_SHOW_LIMIT = 5;

const TYPES: CapabilityType[] = ["skill", "experience", "plugin", "prompt", "tool", "model", "other"];

const HELP_TEXT = [
  "Caphub 使用说明",
  "· 发图 = 投递",
  "· 发链接 = 投递",
  "· /add 文字 = 投递（也可以回复一条消息发送 /add 投递）",
  "· 直接打字 = 搜索",
  "· 待处理卡片下方的按钮可以直接保留 / 丢弃 / 重跑分析",
  "· 已保留卡片下方的 🔬 深度分析 会深挖这张卡，完成后推送摘要，全文在 web 看",
  "· /members = 查看试点成员（含成员 id 和 Telegram id）",
  "· /block 成员 id 或 Telegram id = 停用试点成员",
  "· /unblock 成员 id 或 Telegram id = 恢复试点成员"
].join("\n");

// Replies go out with parse_mode HTML, so the `<placeholder>` in usage texts must be escaped
// (a raw one is rejected as an unsupported tag and the reply is lost).
const ADD_USAGE_TEXT = escapeHtml("用法：/add <文字>，或回复一条消息发送 /add 投递");
const FIND_USAGE_TEXT = escapeHtml("用法：/find <关键词>，直接打字也可以搜索");
const NO_PENDING_TEXT = "目前没有待处理的卡片";
const UNKNOWN_COMMAND_TEXT = "不认识这个命令，发送 /help 看看能做什么";
const BLOCK_USAGE_TEXT = escapeHtml("用法：/block <成员 id 或 Telegram id>，成员列表见 /members");
const UNBLOCK_USAGE_TEXT = escapeHtml("用法：/unblock <成员 id 或 Telegram id>，成员列表见 /members");
const NO_PILOT_MEMBERS_TEXT = "还没有试点成员";
const CANNOT_BLOCK_OWNER_TEXT = "不能停用 owner";
const MEMBER_NOT_FOUND_TEXT = "没找到这个成员";
const GENERIC_ERROR_TEXT = "出了点问题，请稍后重试";

/** Owner chat command menu (`setMyCommands` with a `chat` scope). */
export const OWNER_COMMANDS: BotCommand[] = [
  { command: "help", description: "查看使用说明" },
  { command: "find", description: "搜索能力库" },
  { command: "add", description: "投递一段文字" },
  { command: "pending", description: "查看待处理卡片" },
  { command: "stats", description: "查看统计信息" },
  { command: "members", description: "查看试点成员" },
  { command: "block", description: "停用成员" },
  { command: "unblock", description: "恢复成员" }
];

/** Default command menu, shown to every chat except the owner's (pilot members). */
export const PILOT_COMMANDS: BotCommand[] = [
  { command: "list", description: "我最近的收藏" },
  { command: "search", description: "搜索我的收藏" },
  { command: "help", description: "使用说明" }
];

export type CommandDeps = SearchDeps;

export interface CommandParams {
  chatId: number;
  messageId: number;
  name: string;
  arg: string;
}

export type CommandOutcome =
  | { kind: "help" }
  | { kind: "search"; result: SearchOutcome }
  | { kind: "find-usage" }
  | { kind: "add-usage" }
  | { kind: "pending"; shown: number; total: number }
  | { kind: "stats" }
  | { kind: "members"; total: number }
  | { kind: "block-usage" | "unblock-usage" }
  | { kind: "member-status"; status: "blocked" | "active"; memberId: string }
  | { kind: "member-refused"; reason: "owner" | "not-found" }
  | { kind: "unknown"; name: string }
  | { kind: "failed"; command: string; reason: string };

function libraryReviewLink(): string {
  return `${publicBaseUrl()}/review`;
}

function toDecidedCardInput(row: CapabilityRow, scenarioLabel: Map<string, string>): DecidedCardInput {
  return {
    status: "pending",
    id: row.id,
    title: row.title,
    type: row.type,
    usage: row.usage,
    suggestedVerdict: row.suggestedVerdict,
    suggestedReason: row.suggestedReason,
    summary: row.summary,
    summaryPoints: row.summaryPoints,
    tags: row.tags,
    scenarioLabels: row.scenarios.map((slug) => scenarioLabel.get(slug) ?? slug),
    serial: row.serial,
    score: row.score,
    scoreReason: row.scoreReason,
    deepAnalyzed: row.hasDeepAnalysis,
    publicCard: row.publicCard,
    promptUnresolved: row.promptUnresolved,
    updatedAt: row.updatedAt
  };
}

/** Best-effort reply; a failed send here must not throw out of the command handler. */
async function reply(deps: CommandDeps, chatId: number, text: string, replyToMessageId?: number): Promise<void> {
  try {
    await deps.api.sendMessage({ chatId, text, replyToMessageId });
  } catch (error) {
    console.error(JSON.stringify({ msg: "telegram command reply failed", chatId, error: error instanceof Error ? error.message : String(error) }));
  }
}

async function handleHelp(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  await reply(deps, params.chatId, HELP_TEXT, params.messageId);
  return { kind: "help" };
}

async function handleFind(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  const query = params.arg.trim();
  if (query === "") {
    await reply(deps, params.chatId, FIND_USAGE_TEXT, params.messageId);
    return { kind: "find-usage" };
  }
  const result = await handleSearch(deps, { chatId: params.chatId, messageId: params.messageId, query });
  return { kind: "search", result };
}

async function handleAdd(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  // A non-empty argument (or a reply-to-message) is turned into a `text-capture` update by
  // router.ts's classifyUpdate *before* it ever reaches here — so reaching `handleAdd` at all
  // means there was nothing to submit. This only routes/validates; the actual capture path is
  // Task 3's handleCapture.
  await reply(deps, params.chatId, ADD_USAGE_TEXT, params.messageId);
  return { kind: "add-usage" };
}

/**
 * Renders up to {@link PENDING_SHOW_LIMIT} pending cards, each as its own Telegram message with
 * the same 保留/丢弃/重跑分析 buttons a push uses — via `formatResult`'s existing "pending"
 * rendering, never rebuilt here.
 */
async function handlePending(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  try {
    const { items, total } = await listPending(deps.pool, { page: 1 });
    if (items.length === 0) {
      await reply(deps, params.chatId, NO_PENDING_TEXT, params.messageId);
      return { kind: "pending", shown: 0, total: 0 };
    }

    const scenarios = await loadScenarios(deps.pool);
    const scenarioLabel = new Map(scenarios.map((s) => [s.slug, s.labelZh]));
    const shown = items.slice(0, PENDING_SHOW_LIMIT);

    for (const row of shown) {
      const rendered = formatResult(toDecidedCardInput(row, scenarioLabel));
      const sent = await deps.api.sendMessage({ chatId: params.chatId, text: rendered.text, replyMarkup: rendered.replyMarkup });
      // Regardless of the capture's source (telegram or web), record this message's ids on its
      // capture — this is how notify.ts's runNotifyTick later knows there is a Telegram message
      // to edit with the eventual (re)analysis result (see notify.ts's selectCandidates). A
      // failure here must not break the reply — the card was already sent.
      try {
        await recordTelegramReceipt(deps.pool, row.captureId, { chatId: params.chatId, messageId: sent.message_id });
      } catch (error) {
        console.error(JSON.stringify({
          msg: "telegram /pending record receipt failed", chatId: params.chatId, captureId: row.captureId,
          error: error instanceof Error ? error.message : String(error)
        }));
      }
    }
    if (total > shown.length) {
      await deps.api.sendMessage({
        chatId: params.chatId,
        text: `还有更多待处理卡片，去 web 看看：${escapeHtml(libraryReviewLink())}`
      });
    }
    return { kind: "pending", shown: shown.length, total };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ msg: "telegram /pending failed", chatId: params.chatId, error: message }));
    await reply(deps, params.chatId, GENERIC_ERROR_TEXT, params.messageId);
    return { kind: "failed", command: "pending", reason: message };
  }
}

async function handleStats(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  try {
    const stats = await libraryStats(deps.pool);
    const lines = [
      "📊 统计",
      ...TYPES.map((type) => `${typeLabel(type, "zh")}：${stats.byType[type]}`),
      `标签数：${stats.tagCount}`,
      `待 Review：${stats.pending}`
    ];
    await reply(deps, params.chatId, lines.join("\n"), params.messageId);
    return { kind: "stats" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ msg: "telegram /stats failed", chatId: params.chatId, error: message }));
    await reply(deps, params.chatId, GENERIC_ERROR_TEXT, params.messageId);
    return { kind: "failed", command: "stats", reason: message };
  }
}

const MEMBER_BLOCK_SEPARATOR = "\n\n";

/**
 * Greedily joins `blocks` with `separator` into texts of at most `max` UTF-16 units (an upper
 * bound for Telegram's count). A block is never split; one longer than `max` goes out alone.
 */
function packBlocks(blocks: string[], separator: string, max: number): string[] {
  const out: string[] = [];
  let current = "";
  for (const block of blocks) {
    if (current !== "" && current.length + separator.length + block.length > max) {
      out.push(current);
      current = "";
    }
    current = current === "" ? block : `${current}${separator}${block}`;
  }
  if (current !== "") out.push(current);
  return out;
}

async function handleMembers(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  try {
    const members = await listMembers(deps.pool);
    const lines = members.map((m) =>
      `${escapeHtml(m.displayName ?? "未命名")} · ${m.role === "owner" ? "owner" : "试点"} · ${m.status === "blocked" ? "已停用" : "正常"}`
      + ` · 近 7 天 ${m.capturesLast7d} 条\n成员 id：${escapeHtml(m.id)} · Telegram id：${escapeHtml(m.telegramUserId ?? "-")}`
    );
    const pilots = members.filter((m) => m.role === "pilot").length;
    const blocks = [pilots > 0 ? `试点成员（${pilots}）` : NO_PILOT_MEMBERS_TEXT, ...lines];
    // A long list would exceed Telegram's message limit (and fail silently in reply()), so send
    // it in several messages, each breaking only between members.
    const messages = packBlocks(blocks, MEMBER_BLOCK_SEPARATOR, TELEGRAM_MESSAGE_MAX_LEN);
    for (const [i, text] of messages.entries()) await reply(deps, params.chatId, text, i === 0 ? params.messageId : undefined);
    return { kind: "members", total: members.length };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ msg: "telegram /members failed", chatId: params.chatId, error: message }));
    await reply(deps, params.chatId, GENERIC_ERROR_TEXT, params.messageId);
    return { kind: "failed", command: "members", reason: message };
  }
}

/** `/block` and `/unblock`: the argument is a member id (`mem_…`) or a Telegram user id. */
async function handleSetStatus(deps: CommandDeps, params: CommandParams, status: "blocked" | "active"): Promise<CommandOutcome> {
  const arg = params.arg.trim();
  if (arg === "") {
    const blocking = status === "blocked";
    await reply(deps, params.chatId, blocking ? BLOCK_USAGE_TEXT : UNBLOCK_USAGE_TEXT, params.messageId);
    return { kind: blocking ? "block-usage" : "unblock-usage" };
  }
  const member = arg.startsWith("mem_") ? await findMemberById(deps.pool, arg) : await findMemberByTelegramId(deps.pool, arg);
  if (!member) {
    await reply(deps, params.chatId, MEMBER_NOT_FOUND_TEXT, params.messageId);
    return { kind: "member-refused", reason: "not-found" };
  }
  if (member.id === OWNER_MEMBER_ID || member.role === "owner") {
    await reply(deps, params.chatId, CANNOT_BLOCK_OWNER_TEXT, params.messageId);
    return { kind: "member-refused", reason: "owner" };
  }
  if (!(await setMemberStatus(deps.pool, member.id, status))) {
    await reply(deps, params.chatId, MEMBER_NOT_FOUND_TEXT, params.messageId);
    return { kind: "member-refused", reason: "not-found" };
  }
  const name = escapeHtml(member.displayName ?? "未命名");
  await reply(deps, params.chatId, status === "blocked" ? `已停用 ${name}` : `已恢复 ${name}`, params.messageId);
  return { kind: "member-status", status, memberId: member.id };
}

/**
 * Dispatches a classified `{kind: "command"}` update (see router.ts). Every branch replies
 * exactly once and this never throws — it runs inside the worker's poll loop.
 */
export async function handleCommand(deps: CommandDeps, params: CommandParams): Promise<CommandOutcome> {
  const name = params.name.toLowerCase();
  try {
    switch (name) {
      case "help":
        return await handleHelp(deps, params);
      case "find":
        return await handleFind(deps, params);
      case "add":
        return await handleAdd(deps, params);
      case "pending":
        return await handlePending(deps, params);
      case "stats":
        return await handleStats(deps, params);
      case "members":
        return await handleMembers(deps, params);
      case "block":
        return await handleSetStatus(deps, params, "blocked");
      case "unblock":
        return await handleSetStatus(deps, params, "active");
      default:
        await reply(deps, params.chatId, UNKNOWN_COMMAND_TEXT, params.messageId);
        return { kind: "unknown", name };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(JSON.stringify({ msg: "telegram command crashed", chatId: params.chatId, command: name, error: message }));
    await reply(deps, params.chatId, GENERIC_ERROR_TEXT, params.messageId);
    return { kind: "failed", command: name, reason: message };
  }
}

/** The text on the owner's menu button that opens the Mini App (`/mini`). */
const MENU_BUTTON_TEXT = "能力库";

/**
 * Per-chat command menus and menu buttons at worker startup: everyone gets the pilot commands and
 * the plain `commands` menu button by default; only the owner's chat gets the owner commands and
 * the Mini App button (a `web_app` button, which Telegram honors in private chats only). Each call
 * only logs on failure — a stale menu is never fatal, and one failing must not skip the others.
 */
export async function syncCommands(
  api: Pick<TelegramApi, "setMyCommands" | "setChatMenuButton">,
  ownerChatId: number | string
): Promise<void> {
  const attempt = async (what: string, call: () => Promise<unknown>) => {
    try {
      await call();
    } catch (error) {
      console.error(JSON.stringify({ msg: `telegram ${what} failed`, error: error instanceof Error ? error.message : String(error) }));
    }
  };
  await attempt("setMyCommands (default)", () => api.setMyCommands({ commands: PILOT_COMMANDS }));
  await attempt("setMyCommands (owner)", () => api.setMyCommands({ commands: OWNER_COMMANDS, scope: { type: "chat", chat_id: ownerChatId } }));
  await attempt("setChatMenuButton (default)", () => api.setChatMenuButton({ menuButton: { type: "commands" } }));
  await attempt("setChatMenuButton (owner)", () => api.setChatMenuButton({
    menuButton: { type: "web_app", text: MENU_BUTTON_TEXT, web_app: { url: `${publicBaseUrl()}/mini` } },
    chatId: ownerChatId
  }));
}

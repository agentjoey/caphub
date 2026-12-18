import { MAX_CANDIDATES } from "../analysis/card";
import {
  CALLBACK_DATA_MAX_BYTES,
  CAPTURE_TEXT_MAX_LEN,
  COMMAND_PATTERN,
  IMAGE_MIME_TYPES,
  SEARCH_QUERY_MAX_LEN,
  URL_PATTERN,
  isRecord,
  largestPhoto,
  truncate
} from "./router";

export type PilotAction = "register" | "delete" | "reject" | "choose" | "cancel";

/** A decoded pilot button press. `runId` / `option` are set only for choose and cancel. */
export interface PilotCallbackData {
  action: PilotAction;
  itemId: string | null;
  runId?: string;
  /** choose: the candidate's index, or "none" for 都不是. */
  option?: number | "none";
}

/** The card (or receipt / answer) a text message replies to, as far as the message itself tells. */
export interface PilotReplyTarget {
  messageId: number;
  /** The item id carried by the replied-to card's buttons (pd|<itemId>), when it has them. */
  itemId: string | null;
}

/** Longest image caption kept as the capture's note (AJ-1851). */
export const NOTE_MAX_LEN = 1000;

export interface PilotSender {
  telegramUserId: string;
  displayName: string | null;
}

interface PilotBase {
  from: PilotSender;
  chatId: number;
  messageId: number;
}

export type PilotUpdate =
  | { kind: "ignored"; reason: "not-private" | "no-sender" | "unsupported" | "bad-callback" }
  // A private-chat button press with data we don't act on: still carries what is needed to
  // answer it (so the button stops spinning) and to check the sender first.
  | { kind: "ignored"; reason: "bad-callback"; callbackId: string; from: PilotSender }
  | ({ kind: "image"; fileId: string; note: string | null } & PilotBase)
  | ({ kind: "url"; url: string } & PilotBase)
  | ({ kind: "text"; text: string; truncated: boolean; replyTo: PilotReplyTarget | null } & PilotBase)
  | ({ kind: "command"; name: string; arg: string } & PilotBase)
  | ({ kind: "callback"; callbackId: string } & PilotCallbackData & PilotBase);

const DISPLAY_NAME_MAX_LEN = 64;
const UNSUPPORTED: PilotUpdate = { kind: "ignored", reason: "unsupported" };

function str(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === "string" ? v : undefined;
}

function num(value: unknown, key: string): number | undefined {
  if (!isRecord(value)) return undefined;
  const v = value[key];
  return typeof v === "number" ? v : undefined;
}

function readSender(from: unknown): PilotSender | undefined {
  const id = num(from, "id");
  if (id === undefined) return undefined;
  const full = [str(from, "first_name"), str(from, "last_name")]
    .map((part) => (part ?? "").trim())
    .filter((part) => part !== "")
    .join(" ");
  const name = full !== "" ? full : (str(from, "username")?.trim() ?? "");
  return {
    telegramUserId: String(id),
    displayName: name === "" ? null : truncate(name, DISPLAY_NAME_MAX_LEN).text
  };
}

/** The item id in a card's delete button (pd|<itemId>), if the message has one. */
function keyboardItemId(message: Record<string, unknown>): string | null {
  const markup = message.reply_markup;
  if (!isRecord(markup) || !Array.isArray(markup.inline_keyboard)) return null;
  for (const row of markup.inline_keyboard) {
    if (!Array.isArray(row)) continue;
    for (const button of row) {
      const data = str(button, "callback_data");
      const decoded = data !== undefined ? decodePilotCallback(data) : null;
      if (decoded?.action === "delete" && decoded.itemId) return decoded.itemId;
    }
  }
  return null;
}

function readReplyTarget(message: Record<string, unknown>): PilotReplyTarget | null {
  const replyTo = message.reply_to_message;
  if (!isRecord(replyTo)) return null;
  const messageId = num(replyTo, "message_id");
  if (messageId === undefined) return null;
  return { messageId, itemId: keyboardItemId(replyTo) };
}

function readNote(message: Record<string, unknown>): string | null {
  const caption = str(message, "caption")?.trim() ?? "";
  return caption === "" ? null : truncate(caption, NOTE_MAX_LEN).text;
}

function classifyText(base: PilotBase, text: string, replyTo: PilotReplyTarget | null): PilotUpdate {
  const trimmed = text.trim();
  if (trimmed === "") return UNSUPPORTED;

  if (trimmed.startsWith("/")) {
    const match = COMMAND_PATTERN.exec(trimmed);
    if (!match) return UNSUPPORTED;
    const name = match[1].toLowerCase();
    const arg = (match[2] ?? "").trim();
    return {
      kind: "command",
      ...base,
      name,
      arg: name === "search" ? truncate(arg, SEARCH_QUERY_MAX_LEN).text : arg
    };
  }

  if (URL_PATTERN.test(trimmed)) return { kind: "url", ...base, url: trimmed };

  const { text: capped, truncated } = truncate(trimmed, CAPTURE_TEXT_MAX_LEN);
  return { kind: "text", ...base, text: capped, truncated, replyTo };
}

function classifyMessage(message: Record<string, unknown>, base: PilotBase): PilotUpdate {
  const photo = largestPhoto(message.photo);
  if (photo) return { kind: "image", ...base, fileId: photo.file_id, note: readNote(message) };

  if (message.document !== undefined && message.document !== null) {
    const mimeType = str(message.document, "mime_type");
    const fileId = str(message.document, "file_id");
    if (mimeType && fileId && IMAGE_MIME_TYPES.has(mimeType)) return { kind: "image", ...base, fileId, note: readNote(message) };
    return UNSUPPORTED;
  }

  if (message.sticker || message.voice || message.video || message.location) return UNSUPPORTED;

  return typeof message.text === "string" ? classifyText(base, message.text, readReplyTarget(message)) : UNSUPPORTED;
}

/**
 * Classifies an update from a non-owner (pilot) user. Pure and total: never throws, for any
 * input. Only private chats with an identifiable sender are actionable.
 */
export function classifyPilotUpdate(update: unknown): PilotUpdate {
  if (!isRecord(update)) return UNSUPPORTED;

  const callbackQuery = isRecord(update.callback_query) ? update.callback_query : undefined;
  const message = callbackQuery ? callbackQuery.message : update.message;
  if (!isRecord(message) || !isRecord(message.chat)) return UNSUPPORTED;

  const chatId = num(message.chat, "id");
  const messageId = num(message, "message_id");
  if (chatId === undefined || messageId === undefined) return UNSUPPORTED;
  if (message.chat.type !== "private") return { kind: "ignored", reason: "not-private" };

  const from = readSender((callbackQuery ?? message).from);
  if (!from) return { kind: "ignored", reason: "no-sender" };

  const base: PilotBase = { from, chatId, messageId };

  if (callbackQuery) {
    const callbackId = str(callbackQuery, "id");
    const data = str(callbackQuery, "data");
    const decoded = callbackId !== undefined && data !== undefined ? decodePilotCallback(data) : null;
    if (callbackId === undefined) return { kind: "ignored", reason: "bad-callback" };
    if (!decoded) return { kind: "ignored", reason: "bad-callback", callbackId, from };
    return { kind: "callback", ...base, callbackId, ...decoded };
  }

  return classifyMessage(message, base);
}

const ACTION_TO_CODE: Record<PilotAction, string> = { register: "pr", delete: "pd", reject: "pn", choose: "pk", cancel: "px" };
const ITEM_ACTIONS = new Map<string, PilotAction>([
  ["pd", "delete"],
  ["pn", "reject"]
]);
/** Most candidate buttons a choice message shows (AJ-1849): every candidate an identification keeps. */
export const MAX_CHOICE_OPTIONS = MAX_CANDIDATES;

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

function checkedData(data: string): string {
  if (byteLength(data) > CALLBACK_DATA_MAX_BYTES) {
    throw new Error(`encodePilotCallback: callback_data exceeds ${CALLBACK_DATA_MAX_BYTES} bytes: ${data}`);
  }
  return data;
}

function validId(id: string | undefined): id is string {
  return typeof id === "string" && id !== "" && !id.includes("|");
}

/**
 * Encodes pilot `callback_data`: `pr` (register), `pd|<itemId>` (delete), `pn|<itemId>` (not this
 * one), `pk|<runId>|<index>` / `pk|<runId>|x` (choose a candidate / none of them), `px|<runId>`
 * (stop an analysis before it is done). Disjoint from the owner's `k|`, `d|`, `r|`, `rc|`, `da|`.
 * Arguments are our own data, so a bad one is a caller bug and throws.
 */
export function encodePilotCallback(action: "register"): string;
export function encodePilotCallback(action: "delete" | "reject", itemId: string): string;
export function encodePilotCallback(action: "cancel", runId: string): string;
export function encodePilotCallback(action: "choose", runId: string, option: number | "none"): string;
export function encodePilotCallback(action: PilotAction, id?: string, option?: number | "none"): string {
  if (action === "register") return ACTION_TO_CODE.register;
  if (!validId(id)) throw new Error(`encodePilotCallback: invalid id ${JSON.stringify(id)}`);
  if (action === "choose") {
    if (option !== "none" && !(Number.isInteger(option) && (option as number) >= 0 && (option as number) < MAX_CHOICE_OPTIONS)) {
      throw new Error(`encodePilotCallback: invalid option ${JSON.stringify(option)}`);
    }
    return checkedData(`${ACTION_TO_CODE.choose}|${id}|${option === "none" ? "x" : option}`);
  }
  return checkedData(`${ACTION_TO_CODE[action]}|${id}`);
}

/** Decodes pilot `callback_data`. Never throws; returns `null` for anything not produced by {@link encodePilotCallback}. */
export function decodePilotCallback(data: string): PilotCallbackData | null {
  if (typeof data !== "string" || data === "") return null;
  if (byteLength(data) > CALLBACK_DATA_MAX_BYTES) return null;
  if (data === ACTION_TO_CODE.register) return { action: "register", itemId: null };

  const parts = data.split("|");
  if (parts[0] === ACTION_TO_CODE.choose) {
    if (parts.length !== 3 || !parts[1]) return null;
    if (parts[2] === "x") return { action: "choose", itemId: null, runId: parts[1], option: "none" };
    if (!/^\d$/.test(parts[2])) return null;
    const option = Number(parts[2]);
    return option < MAX_CHOICE_OPTIONS ? { action: "choose", itemId: null, runId: parts[1], option } : null;
  }
  if (parts.length !== 2 || !parts[1]) return null;
  if (parts[0] === ACTION_TO_CODE.cancel) return { action: "cancel", itemId: null, runId: parts[1] };
  const action = ITEM_ACTIONS.get(parts[0]);
  if (!action) return null;
  return { action, itemId: parts[1] };
}

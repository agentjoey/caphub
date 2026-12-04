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

export type PilotAction = "register" | "delete" | "reject";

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
  | ({ kind: "image"; fileId: string } & PilotBase)
  | ({ kind: "url"; url: string } & PilotBase)
  | ({ kind: "text"; text: string; truncated: boolean } & PilotBase)
  | ({ kind: "command"; name: string; arg: string } & PilotBase)
  | ({ kind: "callback"; callbackId: string; action: PilotAction; itemId: string | null } & PilotBase);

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

function classifyText(base: PilotBase, text: string): PilotUpdate {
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
  return { kind: "text", ...base, text: capped, truncated };
}

function classifyMessage(message: Record<string, unknown>, base: PilotBase): PilotUpdate {
  const photo = largestPhoto(message.photo);
  if (photo) return { kind: "image", ...base, fileId: photo.file_id };

  if (message.document !== undefined && message.document !== null) {
    const mimeType = str(message.document, "mime_type");
    const fileId = str(message.document, "file_id");
    if (mimeType && fileId && IMAGE_MIME_TYPES.has(mimeType)) return { kind: "image", ...base, fileId };
    return UNSUPPORTED;
  }

  if (message.sticker || message.voice || message.video || message.location) return UNSUPPORTED;

  return typeof message.text === "string" ? classifyText(base, message.text) : UNSUPPORTED;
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

const ACTION_TO_CODE: Record<PilotAction, string> = { register: "pr", delete: "pd", reject: "pn" };
const CODE_TO_ACTION = new Map<string, PilotAction>([
  ["pd", "delete"],
  ["pn", "reject"]
]);

function byteLength(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * Encodes pilot `callback_data`: `pr` (register), `pd|<itemId>` (delete), `pn|<itemId>`
 * (not this one). Disjoint from the owner's `k|`, `d|`, `r|`, `rc|`, `da|`. Arguments are our
 * own data, so a bad one is a caller bug and throws.
 */
export function encodePilotCallback(action: PilotAction, itemId?: string): string {
  if (action === "register") return ACTION_TO_CODE.register;
  if (!itemId || itemId.includes("|")) {
    throw new Error(`encodePilotCallback: invalid itemId ${JSON.stringify(itemId)}`);
  }
  const data = `${ACTION_TO_CODE[action]}|${itemId}`;
  if (byteLength(data) > CALLBACK_DATA_MAX_BYTES) {
    throw new Error(`encodePilotCallback: callback_data exceeds ${CALLBACK_DATA_MAX_BYTES} bytes: ${data}`);
  }
  return data;
}

/** Decodes pilot `callback_data`. Never throws; returns `null` for anything not produced by {@link encodePilotCallback}. */
export function decodePilotCallback(data: string): { action: PilotAction; itemId: string | null } | null {
  if (typeof data !== "string" || data === "") return null;
  if (byteLength(data) > CALLBACK_DATA_MAX_BYTES) return null;
  if (data === ACTION_TO_CODE.register) return { action: "register", itemId: null };

  const parts = data.split("|");
  if (parts.length !== 2) return null;
  const action = CODE_TO_ACTION.get(parts[0]);
  if (!action || !parts[1]) return null;
  return { action, itemId: parts[1] };
}

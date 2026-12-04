import { TelegramError } from "./errors";

// Telegram/Postgres error classification shared by the owner notifier (notify.ts) and the pilot notifier (pilot-notify.ts).

/** True for a transport failure (network error/timeout), a 429, or a 5xx — all transient and should back off/retry, not retire the card. */
export function isTransient(error: unknown): boolean {
  if (!(error instanceof TelegramError)) return false;
  if (error.code === 0 || error.code === 429) return true;
  return error.code >= 500 && error.code < 600;
}

/**
 * True for a non-transient 4xx (e.g. 403 "bot was blocked by the user", 400 "chat not found",
 * or 400 for a message over Telegram's length limit) — a permanent, card-local failure that will
 * never succeed on retry, so the card must be retired rather than re-selected forever. Checked
 * only after {@link isGlobalAuthFailure} and {@link isEntityParseError} have ruled themselves
 * out — both are also non-transient 4xx codes, but neither is a card-local failure.
 */
export function isPermanentClientError(error: unknown): error is TelegramError {
  return error instanceof TelegramError && error.code >= 400 && error.code < 500 && error.code !== 429;
}

/** Telegram returns 400 "Bad Request: message is not modified" when an edit is byte-identical to the current message — this is a success (the message already reflects the intended state), not evidence the stored receipt is gone. */
export function isMessageNotModified(error: unknown): boolean {
  return error instanceof TelegramError && error.code === 400 && error.description.toLowerCase().includes("message is not modified");
}

/**
 * True for a 400 Telegram rejects as malformed HTML (e.g. "Bad Request: can't parse entities:
 * Unsupported start tag …") — a formatting bug in *our* rendering, not evidence the chat/message
 * is gone. Callers check it before {@link isPermanentClientError} (which would retire the card
 * as undeliverable) and handle it themselves: the owner push leaves the card
 * pending, to get a fresh chance once the formatting bug is fixed (`format.ts`'s own shrinking
 * should make this unreachable in practice); the pilot push sends a plain-text failure message
 * once instead and retires the run, so it cannot be re-selected every tick.
 */
export function isEntityParseError(error: unknown): error is TelegramError {
  if (!(error instanceof TelegramError) || error.code !== 400) return false;
  const d = error.description.toLowerCase();
  return d.includes("parse") || d.includes("entit");
}

/**
 * True for an auth failure that isn't scoped to one chat: a 401 (invalid/revoked bot token)
 * always, or a 403 that isn't the well-known "bot was blocked by the user" per-chat message
 * (e.g. a generic "Forbidden" surfaced by a bad token or removed integration). Unlike a
 * card-local permanent failure, this affects every push in the batch — retiring candidates one
 * by one here would silently hide a global misconfiguration behind a slow trickle of retired
 * cards instead of surfacing it as the tick-level error it actually is.
 */
export function isGlobalAuthFailure(error: unknown): error is TelegramError {
  if (!(error instanceof TelegramError)) return false;
  if (error.code === 401) return true;
  if (error.code === 403) return !error.description.toLowerCase().includes("blocked by the user");
  return false;
}

/** Postgres error code (e.g. '23505'), when the thrown value carries one — never the error message, which may embed row content. */
export function dbErrorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error && typeof (error as { code: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

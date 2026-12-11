/** Why the Mini App's client could not sign in. Shared by the client that reports it
 * (components/mini/telegram-webapp.tsx) and the route that logs it (app/api/mini/report). */
export const MINI_CLIENT_FAILURE_REASONS = ["no_bridge", "no_init_data", "request_failed", "network", "cookie_rejected"] as const;
export type MiniClientFailureReason = (typeof MINI_CLIENT_FAILURE_REASONS)[number];

export function isMiniClientFailureReason(value: unknown): value is MiniClientFailureReason {
  return typeof value === "string" && (MINI_CLIENT_FAILURE_REASONS as readonly string[]).includes(value);
}

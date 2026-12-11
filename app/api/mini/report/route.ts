import { isMiniClientFailureReason } from "../../../../lib/telegram/mini-report";

/**
 * `POST /api/mini/report` — the Mini App's client says why it could not sign in.
 *
 * Reached without a mini cookie (lib/auth/guard.ts), so it accepts nothing but one of a fixed set
 * of reason codes and logs only that code: no initData, no user agent, no free text. It exists so
 * a Mini App stuck on its sign-in shell leaves a trace in the web log, where before it left none.
 */
export async function POST(request: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return new Response(null, { status: 400 });
  }
  const reason = typeof body === "object" && body !== null && "reason" in body ? (body as { reason: unknown }).reason : undefined;
  if (!isMiniClientFailureReason(reason)) return new Response(null, { status: 400 });
  console.log(JSON.stringify({ event: "mini_session_client_failure", reason }));
  return new Response(null, { status: 204 });
}

import { NextResponse, type NextRequest } from "next/server";
import { verifyAccessJwt } from "./access";
import { MINI_COOKIE, verifyMiniSession } from "../telegram/mini-session";

export interface GuardDeps {
  verify?: typeof verifyAccessJwt;
}

function unauthorized(): NextResponse {
  return NextResponse.json({ error: "unauthorized" }, { status: 401 });
}

// Deliberately minimal: a reason code and the path, nothing that could leak a credential (no
// token, no JWT claims, no common_name, no cookie value). This exists only so a rejected request
// leaves a trace instead of vanishing with no way to tell which check failed.
function logAuthRefusal(
  reason:
    | "no_token"
    | "verify_failed"
    | "allowlist_unset"
    | "cn_mismatch"
    | "mini_secrets_unset"
    | "mini_session_invalid",
  path: string
): void {
  console.log(JSON.stringify({ event: "auth_refused", reason, path }));
}

function isMiniPath(path: string): boolean {
  return path === "/mini" || path.startsWith("/mini/") || path === "/api/mini" || path.startsWith("/api/mini/");
}

/** Paths that must answer without a mini cookie, because they are how a client gets one (or
 * says why it could not). Each does its own checking — see the comments at the call site. */
const MINI_COOKIELESS_API = new Set(["/api/mini/session", "/api/mini/report"]);

function guardMini(request: NextRequest, env: Record<string, string | undefined>, path: string): NextResponse {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  const ownerId = env.TELEGRAM_OWNER_CHAT_ID?.trim();
  // Fail closed: without the secrets nothing can be verified, so not even the shell loads.
  if (!botToken || !ownerId) {
    logAuthRefusal("mini_secrets_unset", path);
    return unauthorized();
  }
  // /api/mini/session verifies Telegram's initData signature and the owner id itself before it
  // mints the cookie; /api/mini/report only logs a fixed reason code. Neither reads any data.
  if (MINI_COOKIELESS_API.has(path)) {
    return NextResponse.next();
  }
  if (path === "/mini" && request.method === "GET") {
    // Chicken-and-egg: the very first load inside Telegram has no mini cookie yet. Only the
    // top-level entry DOCUMENT is exempt. The page it serves calls POST /api/mini/session
    // client-side, then router.refresh()es to pick the cookie up. Every other /mini/* path, and
    // any server-action POST back to "/mini" itself, falls through to the cookie check below.
    //
    // The exemption is not a hole: app/mini/page.tsx re-checks this very cookie with
    // `verifyMiniSession` and renders only the shell — no query, no library data — when it is
    // missing or invalid. Keep those two in step; loosening either one alone would let anyone
    // with the URL read the whole library.
    return NextResponse.next();
  }
  // Next server actions POST back to the current page path, so gating these prefixes covers
  // page loads and writes alike, with no per-action checks needed.
  if (!verifyMiniSession(request.cookies.get(MINI_COOKIE)?.value, { botToken, ownerId })) {
    // A chat card's "去 web" button opens /mini/library/<id> straight away, often with no cookie
    // yet (first open, or the 12h session ran out). A bare 401 there loads no shell, so nothing
    // ever exchanges initData. Instead a GET gets the /mini shell under its own URL — the URL and
    // its `#tgWebAppData` fragment stay put, the shell signs in and router.refresh()es into the
    // real page. Same no-data guarantee as the GET /mini exemption above: the /mini page renders
    // nothing without a valid cookie.
    //
    // This cannot be narrowed to document loads: Next strips the RSC headers and the `_rsc`
    // query off the request before the proxy runs (next/dist/server/web/adapter.js), so an RSC
    // fetch looks the same here. That is harmless — it just receives the shell's tree. Server
    // actions (POST) and /api/mini/* still get the 401.
    if (path.startsWith("/mini/") && request.method === "GET") {
      return NextResponse.rewrite(new URL("/mini", request.url));
    }
    logAuthRefusal("mini_session_invalid", path);
    return unauthorized();
  }
  return NextResponse.next();
}


export async function guardRequest(
  request: NextRequest,
  env: Record<string, string | undefined>,
  deps: GuardDeps = {}
): Promise<NextResponse> {
  if (env.NODE_ENV === "development" && env.ACCESS_BYPASS === "1") {
    return NextResponse.next();
  }

  const path = request.nextUrl.pathname;
  // The Telegram Mini App never goes through Cloudflare Access (Access bypasses these paths at
  // the edge, AJ-1723): an Access login inside Telegram's WebView redirects away and back, which
  // drops the `#tgWebAppData` fragment the whole sign-in depends on. Its only credential is the
  // mini session cookie minted from Telegram-signed initData, so it is checked on its own here
  // and never combined with, or substituted for, an Access identity on any other path.
  if (isMiniPath(path)) {
    return guardMini(request, env, path);
  }

  const aud = env.CF_ACCESS_AUD;
  const teamDomain = env.CF_ACCESS_TEAM_DOMAIN;
  if (!aud || !aud.trim() || !teamDomain || !teamDomain.trim()) {
    return unauthorized();
  }

  const isMcp = path === "/api/mcp";

  const token = request.headers.get("cf-access-jwt-assertion") ?? request.cookies.get("CF_Authorization")?.value;
  if (!token) {
    if (isMcp) logAuthRefusal("no_token", path);
    return unauthorized();
  }

  const verify = deps.verify ?? verifyAccessJwt;
  try {
    const identity = await verify(token, { aud, teamDomain });
    if (isMcp) {
      const expected = env.CF_ACCESS_SERVICE_TOKEN_CN?.trim();
      // Fail closed: with no allowlisted common name configured, nobody gets in —
      // verifying the signature alone would let any service token in the same
      // Access team through this route.
      if (!expected) {
        logAuthRefusal("allowlist_unset", path);
        return unauthorized();
      }
      if (identity.commonName !== expected) {
        logAuthRefusal("cn_mismatch", path);
        return unauthorized();
      }
    } else if (!identity.email) {
      return unauthorized();
    }
    return NextResponse.next();
  } catch {
    if (isMcp) logAuthRefusal("verify_failed", path);
    return unauthorized();
  }
}

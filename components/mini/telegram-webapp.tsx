"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { getDict, type Locale } from "../../lib/i18n";
import type { MiniClientFailureReason } from "../../lib/telegram/mini-report";

/** How long the Mini App waits for the Telegram bridge before it calls the sign-in failed. The
 * SDK is loaded before hydration (`beforeInteractive`), so in Telegram it is normally there on the
 * first effect; the grace only covers the `subscribeToBridge` late-load path. */
export const BRIDGE_GRACE_MS = 3000;

/** Tells the server why sign-in could not even be attempted or did not succeed — a reason code
 * only, never initData. Best effort: a failure to report must not change what the owner sees. */
function reportFailure(reason: MiniClientFailureReason): void {
  fetch("/api/mini/report", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ reason }),
    keepalive: true,
  }).catch(() => {});
}

/** The one URL that turns `window.Telegram.WebApp` into something other than `undefined`.
 * `app/mini/layout.tsx` loads it (`beforeInteractive`) and `subscribeToBridge` below waits on
 * that very tag — both must name the same src, hence this shared constant. */
export const TELEGRAM_SDK_SRC = "https://telegram.org/js/telegram-web-app.js";

export interface TelegramThemeParams {
  bg_color?: string;
  text_color?: string;
  [key: string]: string | undefined;
}

export interface TelegramWebApp {
  initData: string;
  colorScheme: "light" | "dark";
  themeParams: TelegramThemeParams;
  ready(): void;
  expand(): void;
  onEvent(event: string, handler: () => void): void;
  offEvent(event: string, handler: () => void): void;
  BackButton: {
    show(): void;
    hide(): void;
    onClick(handler: () => void): void;
    offClick(handler: () => void): void;
  };
  MainButton: {
    setText(text: string): void;
    show(): void;
    hide(): void;
    onClick(handler: () => void): void;
    offClick(handler: () => void): void;
    enable(): void;
    disable(): void;
  };
  HapticFeedback: {
    impactOccurred(style: string): void;
    notificationOccurred(type: string): void;
  };
}

declare global {
  interface Window {
    Telegram?: { WebApp?: TelegramWebApp };
  }
}

/**
 * Reads the live Telegram WebApp bridge, or null outside Telegram (SSR, a plain browser tab,
 * or any environment without the Telegram client). BackButton/MainButton use this directly
 * instead of going through context, so they work standalone in any /mini page.
 */
export function getTelegramWebApp(): TelegramWebApp | null {
  if (typeof window === "undefined") return null;
  return window.Telegram?.WebApp ?? null;
}

// `ready` and `colorScheme` are read from window.Telegram.WebApp, an external system React does
// not own — useSyncExternalStore (not useState+useEffect) is the correct primitive for that.
// It is also what keeps first render SSR-safe: the server snapshot is always
// "not ready / light", matching the very first client render bit-for-bit, and React
// reconciles to the real client value right after that render with no manual effect needed.
function subscribeToThemeChange(callback: () => void): () => void {
  const webApp = getTelegramWebApp();
  if (!webApp) return () => {};
  webApp.onEvent("themeChanged", callback);
  return () => webApp.offEvent("themeChanged", callback);
}

/**
 * Subscribes to "the Telegram bridge appeared". `beforeInteractive` guarantees the SDK's script
 * tag is in the server HTML ahead of every Next.js module, but explicitly *not* that it has
 * executed before hydration — so a snapshot taken at hydration time can legitimately still be
 * `null`, and without this subscription `ready` would stay `false` forever and the initData
 * exchange would never fire. Both listeners are one-shot in effect: the snapshot is a boolean
 * that only ever goes false -> true, so React re-reads it and settles.
 */
function subscribeToBridge(callback: () => void): () => void {
  if (typeof window === "undefined" || getTelegramWebApp() !== null) return () => {};
  const script = document.querySelector<HTMLScriptElement>(`script[src="${TELEGRAM_SDK_SRC}"]`);
  // The script tag's own `load` is the precise signal; `window.load` is the backstop for the
  // cases where the tag is not found by that selector (a differently-injected copy, or a
  // client-side navigation into /mini after the document already loaded).
  script?.addEventListener("load", callback);
  window.addEventListener("load", callback);
  return () => {
    script?.removeEventListener("load", callback);
    window.removeEventListener("load", callback);
  };
}

function getReadySnapshot(): boolean {
  return getTelegramWebApp() !== null;
}

function getReadyServerSnapshot(): boolean {
  return false;
}

function getColorSchemeSnapshot(): "light" | "dark" {
  return getTelegramWebApp()?.colorScheme ?? "light";
}

function getColorSchemeServerSnapshot(): "light" | "dark" {
  return "light";
}

/** Whether this browser holds a mini cookie the server still accepts. */
async function sessionHolds(): Promise<boolean> {
  return (await fetch("/api/mini/session", { method: "GET", cache: "no-store" })).ok;
}

interface TelegramContextValue {
  ready: boolean;
  /** A session was confirmed since this document loaded. It can still run out later. */
  signedIn: boolean;
  colorScheme: "light" | "dark";
  haptic: (kind: "impact" | "success" | "warning") => void;
}

const defaultContext: TelegramContextValue = {
  ready: false,
  signedIn: false,
  colorScheme: "light",
  haptic: () => {},
};

const TelegramContext = createContext<TelegramContextValue>(defaultContext);

export function useTelegram(): TelegramContextValue {
  return useContext(TelegramContext);
}

// Only background/foreground follow Telegram's live theme — cards, pills and fonts keep their
// own tokens (globals.css). This is deliberately narrow: two properties, no new palette.
export function TelegramProvider({ children, locale = "zh" }: { children: ReactNode; locale?: Locale }) {
  const router = useRouter();
  const dict = getDict(locale);
  const ready = useSyncExternalStore(subscribeToBridge, getReadySnapshot, getReadyServerSnapshot);
  // The session exchange is the only thing standing between the owner and an empty shell, so a
  // failure must be visible: with the Criticals fixed, /mini renders no data until the cookie
  // lands, and a silent `catch` would leave a blank page with nothing to act on.
  const [sessionFailed, setSessionFailed] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const colorScheme = useSyncExternalStore(
    subscribeToThemeChange,
    getColorSchemeSnapshot,
    getColorSchemeServerSnapshot
  );
  // Guards against requesting a session twice if the setup effect below ever re-runs — the
  // POST carries initData and should fire at most once per mount.
  const sessionRequested = useRef(false);

  // Mirrors Telegram's colorScheme onto <html data-theme>, and nothing else. Caphub has exactly
  // one palette today (app/globals.css defines --paper/--ink once, with no dark block), so the
  // Mini App must look like the mobile web it mirrors — writing Telegram's themeParams onto
  // --paper/--ink turned the paper background white, which is what this deliberately no longer
  // does. The attribute stays as the hook for the day Caphub gets a real dark palette.
  useEffect(() => {
    const webApp = getTelegramWebApp();
    if (!webApp) return;
    document.documentElement.dataset.theme = webApp.colorScheme;
  }, [colorScheme]);

  // A sign-in that cannot even start must say so, not leave the "signing in…" shell up forever:
  // that silent hang is exactly what an Access redirect that dropped `#tgWebAppData` looked like
  // (AJ-1723). Each failure is shown once and reported once per mount.
  const failureReported = useRef(false);
  const reportOnce = useCallback((reason: MiniClientFailureReason) => {
    if (failureReported.current) return;
    failureReported.current = true;
    reportFailure(reason);
  }, []);
  const fail = useCallback((reason: MiniClientFailureReason) => {
    setSessionFailed(true);
    reportOnce(reason);
  }, [reportOnce]);
  // Empty initData is known at render time once the bridge is up, so it is derived rather than
  // stored; the effect below only reports it.
  const initDataMissing = ready && !getTelegramWebApp()?.initData;

  // No Telegram bridge at all (a plain browser tab, or the SDK failed to load): give the late-load
  // path a short grace, then fail visibly.
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => {
      if (getTelegramWebApp() === null) fail("no_bridge");
    }, BRIDGE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [ready, fail]);

  // One-time setup once Telegram is confirmed present: acknowledge readiness, expand to full
  // height, and exchange initData for the mini session cookie.
  useEffect(() => {
    if (!ready) return;
    const webApp = getTelegramWebApp();
    if (!webApp) return;

    webApp.ready();
    webApp.expand();

    if (sessionRequested.current) return;
    sessionRequested.current = true;
    // Telegram hands initData over in the URL fragment; anything that navigates away and back
    // before this page loads (an Access login did, before AJ-1723) leaves it empty, and there is
    // no API to ask Telegram for it again — only reopening the Mini App gets a fresh one.
    if (!webApp.initData) {
      reportOnce("no_init_data");
      return;
    }
    // Never log or forward initData anywhere else — this is its only destination.
    fetch("/api/mini/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ initData: webApp.initData }),
    })
      .then(async (res) => {
        if (!res.ok) {
          // A full page load inside the app (the search form) replays the initData from when the
          // app was opened, which the server refuses after five minutes. The cookie it earned
          // back then is what counts, and the page was already rendered with it.
          if (await sessionHolds()) {
            setSignedIn(true);
            return;
          }
          // The server already logged which check failed; the client only adds that it saw it.
          fail("request_failed");
          return;
        }
        // A WebView or the web.telegram.org iframe may refuse the SameSite=None cookie; refreshing
        // then would only re-render the signing-in shell, forever. Confirm it stuck first.
        if (!(await sessionHolds())) {
          fail("cookie_rejected");
          return;
        }
        setSessionFailed(false);
        setSignedIn(true);
        router.refresh();
      })
      .catch(() => {
        // Never surfaces *why* (the endpoint deliberately does not say either) — just that the
        // Mini App has no session, which is the one thing the owner can act on by reopening it.
        fail("network");
      });
  }, [ready, router, fail, reportOnce]);

  const haptic = useCallback((kind: "impact" | "success" | "warning") => {
    const webApp = getTelegramWebApp();
    if (!webApp) return;
    if (kind === "impact") webApp.HapticFeedback.impactOccurred("light");
    else webApp.HapticFeedback.notificationOccurred(kind);
  }, []);

  return (
    <TelegramContext.Provider value={{ ready, signedIn, colorScheme, haptic }}>
      {(sessionFailed || initDataMissing) && <p className="inline-error mini-session-error" role="alert">{dict.mini.sessionFailed}</p>}
      {children}
    </TelegramContext.Provider>
  );
}

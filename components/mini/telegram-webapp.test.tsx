// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import type { TelegramWebApp } from "./telegram-webapp";

const refresh = vi.fn();
// One object, as in the App Router: a new one per render would re-run the setup effect.
const router = { refresh };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
}));

// Imported after the mock above so TelegramProvider picks up the mocked useRouter.
const { TelegramProvider, useTelegram, BRIDGE_GRACE_MS } = await import("./telegram-webapp");
const { SigningIn } = await import("./signing-in");

function sessionPosts(): number {
  return vi.mocked(fetch).mock.calls.filter(([url, init]) => url === "/api/mini/session" && (init as RequestInit)?.method === "POST").length;
}

function reportedReasons(): string[] {
  return vi.mocked(fetch).mock.calls
    .filter(([url]) => url === "/api/mini/report")
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)).reason);
}

function fakeWebApp(): TelegramWebApp & { _fire: (event: string) => void } {
  const handlers: Record<string, () => void> = {};
  return {
    initData: "stub",
    colorScheme: "light",
    themeParams: { bg_color: "#ffffff", text_color: "#000000" },
    ready: vi.fn(),
    expand: vi.fn(),
    onEvent: vi.fn((e: string, h: () => void) => {
      handlers[e] = h;
    }),
    offEvent: vi.fn(),
    BackButton: { show: vi.fn(), hide: vi.fn(), onClick: vi.fn(), offClick: vi.fn() },
    MainButton: {
      setText: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      onClick: vi.fn(),
      offClick: vi.fn(),
      enable: vi.fn(),
      disable: vi.fn(),
    },
    HapticFeedback: { impactOccurred: vi.fn(), notificationOccurred: vi.fn() },
    _fire: (e: string) => handlers[e]?.(),
  };
}

function withFakeTelegram(wa: TelegramWebApp) {
  window.Telegram = { WebApp: wa };
  return function Wrapper({ children }: { children: ReactNode }) {
    return <TelegramProvider>{children}</TelegramProvider>;
  };
}

afterEach(() => {
  cleanup();
  delete window.Telegram;
  vi.restoreAllMocks();
  refresh.mockClear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.style.removeProperty("--paper");
  document.documentElement.style.removeProperty("--ink");
});

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true })
  );
});

describe("TelegramProvider", () => {
  it("renders children before Telegram is available and does not crash", () => {
    render(
      <TelegramProvider>
        <p>hello</p>
      </TelegramProvider>
    );
    expect(screen.getByText("hello")).not.toBeNull();
  });

  it("calls ready() and expand() on mount when Telegram is available", () => {
    const wa = fakeWebApp();
    render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });
    expect(wa.ready).toHaveBeenCalled();
    expect(wa.expand).toHaveBeenCalled();
  });

  it("posts initData to /api/mini/session once and refreshes on success", async () => {
    const wa = fakeWebApp();
    render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });

    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });

    expect(sessionPosts()).toBe(1);
    expect(fetch).toHaveBeenCalledWith(
      "/api/mini/session",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ initData: "stub" }),
      })
    );
    expect(refresh).toHaveBeenCalled();
  });

  it("follows a colorScheme change", () => {
    const wa = fakeWebApp();
    render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });
    expect(document.documentElement.dataset.theme).toBe("light");

    wa.colorScheme = "dark";
    wa.themeParams = { bg_color: "#000000", text_color: "#ffffff" };
    act(() => {
      wa._fire("themeChanged");
    });

    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("never paints Telegram's own colours over Caphub's palette", () => {
    // Telegram hands us a white background; the Mini App is meant to look like the mobile web,
    // whose paper cream lives in globals.css. Writing themeParams onto --paper is what made the
    // Mini App near-white, so the inline override must stay absent in both schemes.
    const wa = fakeWebApp();
    wa.themeParams = { bg_color: "#ffffff", text_color: "#000000" };
    render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });
    expect(document.documentElement.style.getPropertyValue("--paper")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ink")).toBe("");

    wa.colorScheme = "dark";
    wa.themeParams = { bg_color: "#000000", text_color: "#ffffff" };
    act(() => {
      wa._fire("themeChanged");
    });
    expect(document.documentElement.style.getPropertyValue("--paper")).toBe("");
    expect(document.documentElement.style.getPropertyValue("--ink")).toBe("");
  });

  it("unsubscribes themeChanged on unmount", () => {
    const wa = fakeWebApp();
    const { unmount } = render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });
    unmount();
    expect(wa.offEvent).toHaveBeenCalledWith("themeChanged", expect.any(Function));
  });

  // `beforeInteractive` puts the SDK's <script> in the server HTML ahead of every Next module
  // but explicitly does not block hydration on its execution, so "no bridge at hydration, bridge
  // a moment later" is a real ordering, not a hypothetical. Before the fix `ready` was snapshot
  // through a no-op subscribe and stayed false forever, which meant no ready(), no expand() and
  // no session exchange — the Mini App simply never worked.
  it("flips ready when the SDK script arrives after hydration", async () => {
    function Probe() {
      const { ready } = useTelegram();
      return <p>ready:{String(ready)}</p>;
    }
    render(
      <TelegramProvider>
        <Probe />
      </TelegramProvider>
    );
    expect(screen.getByText("ready:false")).not.toBeNull();
    expect(fetch).not.toHaveBeenCalled();

    const wa = fakeWebApp();
    await act(async () => {
      window.Telegram = { WebApp: wa };
      window.dispatchEvent(new Event("load"));
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });

    expect(screen.getByText("ready:true")).not.toBeNull();
    expect(wa.ready).toHaveBeenCalledTimes(1);
    expect(wa.expand).toHaveBeenCalledTimes(1);
    expect(sessionPosts()).toBe(1);
    expect(refresh).toHaveBeenCalled();
  });

  it("shows a visible error when the session exchange fails instead of failing silently", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    const wa = fakeWebApp();
    render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("alert").textContent).toContain("Telegram");
    expect(refresh).not.toHaveBeenCalled();
  });

  // AJ-1723: an Access login redirect dropped `#tgWebAppData`, initData came back empty, and the
  // provider silently never posted — the shell sat on "signing in…" forever.
  it("fails visibly and reports no_init_data when Telegram hands over no initData", async () => {
    const wa = fakeWebApp();
    wa.initData = "";
    render(<p>hi</p>, { wrapper: withFakeTelegram(wa) });

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByRole("alert")).not.toBeNull();
    expect(fetch).not.toHaveBeenCalledWith("/api/mini/session", expect.anything());
    expect(reportedReasons()).toEqual(["no_init_data"]);
  });

  it("fails visibly and reports no_bridge when Telegram never appears", async () => {
    vi.useFakeTimers();
    try {
      render(
        <TelegramProvider>
          <p>hi</p>
        </TelegramProvider>
      );
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(BRIDGE_GRACE_MS);
      });
      expect(screen.getByRole("alert")).not.toBeNull();
      expect(reportedReasons()).toEqual(["no_bridge"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not report no_bridge when the bridge arrives within the grace period", async () => {
    vi.useFakeTimers();
    try {
      render(
        <TelegramProvider>
          <p>hi</p>
        </TelegramProvider>
      );
      await act(async () => {
        window.Telegram = { WebApp: fakeWebApp() };
        window.dispatchEvent(new Event("load"));
      });
      await act(async () => {
        vi.advanceTimersByTime(BRIDGE_GRACE_MS);
      });
      expect(reportedReasons()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports request_failed when the session exchange is refused", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    render(<p>hi</p>, { wrapper: withFakeTelegram(fakeWebApp()) });
    await act(async () => {
      await Promise.resolve();
    });
    expect(reportedReasons()).toEqual(["request_failed"]);
  });

  it("reports network when the session exchange cannot reach the server", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => (url === "/api/mini/session" ? Promise.reject(new Error("offline")) : Promise.resolve({ ok: true })))
    );
    render(<p>hi</p>, { wrapper: withFakeTelegram(fakeWebApp()) });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("alert")).not.toBeNull();
    expect(reportedReasons()).toEqual(["network"]);
  });

  it("reports cookie_rejected and does not refresh when the cookie did not stick", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) =>
        Promise.resolve(url === "/api/mini/session" && init?.method === "GET" ? { ok: false, status: 401 } : { ok: true })
      )
    );
    render(<p>hi</p>, { wrapper: withFakeTelegram(fakeWebApp()) });
    await act(async () => {
      for (let i = 0; i < 4; i++) await Promise.resolve();
    });
    expect(screen.getByRole("alert")).not.toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(reportedReasons()).toEqual(["cookie_rejected"]);
  });

  // The search form is a full page load: it replays the initData from when the app was opened,
  // which the server refuses once it is five minutes old, while the cookie is good for 12 hours.
  it("stays quiet when old initData is refused but the session still holds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) =>
        Promise.resolve(url === "/api/mini/session" && init?.method === "POST" ? { ok: false, status: 401 } : { ok: true })
      )
    );
    render(<p>hi</p>, { wrapper: withFakeTelegram(fakeWebApp()) });
    await act(async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(reportedReasons()).toEqual([]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("says the sign-in expired when the shell comes back after signing in, not while signing in", async () => {
    window.Telegram = { WebApp: fakeWebApp() };
    const tree = (page: ReactNode) => <TelegramProvider>{page}</TelegramProvider>;
    const { rerender } = render(tree(<SigningIn />));
    await act(async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve();
    });
    // Signed in, but the refresh has not replaced the shell yet: still the plain wait.
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByText(/正在通过 Telegram 登录/)).not.toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    rerender(tree(<p>library</p>));
    rerender(tree(<SigningIn />));
    expect(screen.getByRole("alert").textContent).toContain("已过期");
    expect(screen.queryByText(/正在通过 Telegram 登录/)).toBeNull();
  });

  it("never sends initData to the report endpoint", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    render(<p>hi</p>, { wrapper: withFakeTelegram(fakeWebApp()) });
    await act(async () => {
      await Promise.resolve();
    });
    const reportBodies = vi.mocked(fetch).mock.calls
      .filter(([url]) => url === "/api/mini/report")
      .map(([, init]) => String((init as RequestInit).body));
    expect(reportBodies.length).toBe(1);
    expect(reportBodies.join("")).not.toContain("stub");
  });

  it("exposes ready/colorScheme/haptic via useTelegram", () => {
    const wa = fakeWebApp();
    function Probe() {
      const { ready, colorScheme } = useTelegram();
      return (
        <p>
          {String(ready)}-{colorScheme}
        </p>
      );
    }
    render(<Probe />, { wrapper: withFakeTelegram(wa) });
    expect(screen.getByText("true-light")).not.toBeNull();
  });
});

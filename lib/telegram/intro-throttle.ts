/** Stranger intro replies per Telegram user: at most one per window (in-process, lost on restart). */
export const INTRO_THROTTLE_WINDOW_MS = 10 * 60_000;

export interface IntroThrottle {
  /** True (and records the reply) when `telegramUserId` may be sent the intro now. */
  allow(telegramUserId: string): boolean;
}

export function createIntroThrottle(opts: { windowMs?: number; now?: () => number } = {}): IntroThrottle {
  const windowMs = opts.windowMs ?? INTRO_THROTTLE_WINDOW_MS;
  const now = opts.now ?? Date.now;
  const lastSent = new Map<string, number>();
  return {
    allow(telegramUserId) {
      const t = now();
      // Expired entries are dropped on every call so the map never outgrows one window of strangers.
      for (const [id, at] of lastSent) if (t - at >= windowMs) lastSent.delete(id);
      if (lastSent.has(telegramUserId)) return false;
      lastSent.set(telegramUserId, t);
      return true;
    }
  };
}

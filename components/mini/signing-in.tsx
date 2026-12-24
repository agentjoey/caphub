"use client";

import { useState } from "react";
import { getDict, type Locale } from "../../lib/i18n";
import { useTelegram } from "./telegram-webapp";

/**
 * What the `/mini` sign-in shell says. On first open it is a wait: the provider is exchanging
 * initData and the refresh that follows replaces this. If it mounts when this app has already
 * signed in, the 12h session has run out mid-use; Telegram offers no way to get fresh initData
 * without reopening, so it says that instead of waiting forever.
 */
export function SigningIn({ locale = "zh" }: { locale?: Locale }) {
  const { signedIn } = useTelegram();
  // Read once, at mount: on first open `signedIn` turns true a moment before the refresh lands,
  // and that must not flash the expired message.
  const [expired] = useState(signedIn);
  const dict = getDict(locale);
  if (expired) return <p className="inline-error mini-session-expired" role="alert">{dict.mini.sessionExpired}</p>;
  return <p className="page-subtitle mini-connecting">{dict.mini.connecting}</p>;
}

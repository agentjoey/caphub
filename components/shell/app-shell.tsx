import Link from "next/link";
import type { ReactNode } from "react";
import type { Dict, Locale } from "../../lib/i18n";
import { BrandMark } from "./brand-mark";
import { LangSwitch } from "./lang-switch";
import { PrimaryNav } from "./primary-nav";

export function AppShell({ children, locale, dict, pending = 0 }: { children: ReactNode; locale: Locale; dict: Dict; pending?: number }) {
  return (
    <div className="app-layout">
      <a href="#main" className="skip-link">{dict.shell.skipLink}</a>
      <header className="app-header">
        <Link href="/" className="brand" aria-label={dict.shell.homeAria}>
          <BrandMark />
          <span className="brand__text">Caphub <span className="brand__sub">/ {dict.shell.brandSub}</span></span>
        </Link>
        <PrimaryNav
          navAria={dict.shell.navAria}
          labels={{ "/": dict.shell.navCapture, "/review": dict.shell.navReview, "/library": dict.shell.navLibrary, "/pilot": dict.shell.navPilot }}
          counts={{ "/review": pending }}
          countAria={dict.shell.navCountAria}
        />
        <LangSwitch locale={locale} ariaLabel={dict.shell.langSwitchAria} />
      </header>
      <main id="main" className="main-content">{children}</main>
    </div>
  );
}

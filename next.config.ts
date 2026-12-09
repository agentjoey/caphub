import type { NextConfig } from "next";

/**
 * Only Telegram Web may frame the Mini App. Its session cookie is SameSite=None (Telegram Web
 * renders Mini Apps in a cross-site iframe), so without this any page could frame /mini with the
 * owner's cookie attached and trick clicks into its server actions — which pass Next's Origin
 * check, because the framed page's own Origin is this host. Cloudflare Access no longer fronts
 * /mini (AJ-1723), so this header is the clickjacking defence. Telegram's mobile and desktop apps
 * use a native WebView, not a frame, and are unaffected.
 */
export const MINI_FRAME_ANCESTORS = "frame-ancestors 'self' https://web.telegram.org";

const nextConfig: NextConfig = {
  async headers() {
    return ["/mini", "/mini/:path*"].map((source) => ({
      source,
      headers: [{ key: "Content-Security-Policy", value: MINI_FRAME_ANCESTORS }],
    }));
  },
};

export default nextConfig;

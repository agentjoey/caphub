import { describe, expect, it } from "vitest";
import nextConfig, { MINI_FRAME_ANCESTORS } from "../next.config";

describe("next.config headers", () => {
  it("only lets Telegram Web frame the Mini App", async () => {
    const rules = await nextConfig.headers!();
    for (const source of ["/mini", "/mini/:path*"]) {
      const rule = rules.find((r) => r.source === source);
      expect(rule?.headers).toContainEqual({ key: "Content-Security-Policy", value: MINI_FRAME_ANCESTORS });
    }
    expect(MINI_FRAME_ANCESTORS).toBe("frame-ancestors 'self' https://web.telegram.org");
  });
});

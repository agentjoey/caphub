import { describe, expect, it } from "vitest";
import { createIntroThrottle } from "./intro-throttle";

describe("createIntroThrottle", () => {
  it("allows once per user per window", () => {
    let t = 0;
    const throttle = createIntroThrottle({ windowMs: 1000, now: () => t });
    expect(throttle.allow("1")).toBe(true);
    expect(throttle.allow("1")).toBe(false);
    expect(throttle.allow("2")).toBe(true);
    t = 999;
    expect(throttle.allow("1")).toBe(false);
    t = 1000;
    expect(throttle.allow("1")).toBe(true);
  });
});

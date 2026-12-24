import { describe, expect, it } from "vitest";
import { decisionClass } from "./decision-class";

describe("decisionClass", () => {
  it("puts the amber primary on keep when the analysis suggests keeping", () => {
    expect(decisionClass("keep", "keep")).toBe("btn btn--primary");
    expect(decisionClass("discard", "keep")).toBe("btn btn--danger");
  });

  it("moves the amber primary to discard when the analysis suggests discarding", () => {
    expect(decisionClass("discard", "discard")).toBe("btn btn--primary");
    expect(decisionClass("keep", "discard")).toBe("btn");
  });

  it("falls back to keep as the primary when there is no suggestion", () => {
    expect(decisionClass("keep", undefined)).toBe("btn btn--primary");
    expect(decisionClass("discard", null)).toBe("btn btn--danger");
  });
});

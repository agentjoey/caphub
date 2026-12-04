import { describe, expect, it } from "vitest";
import { telegramTextLength } from "./text-length";

describe("telegramTextLength", () => {
  it("strips tags, decodes entities, counts UTF-16 units", () => {
    expect(telegramTextLength("<b>a</b>&amp;😀")).toBe(4);
  });
  it("decodes the entities the formatters emit", () => {
    expect(telegramTextLength("&lt;&gt;&quot;&amp;")).toBe(4);
    expect(telegramTextLength('<a href="https://x.y/?a=1&amp;b=2">link</a>')).toBe(4);
  });
  it("decodes numeric entities and leaves unknown ones as written", () => {
    expect(telegramTextLength("&#65;&#x42;")).toBe(2);
    expect(telegramTextLength("&nope;")).toBe(6);
  });
  it("counts CJK as one unit each", () => {
    expect(telegramTextLength("<i>你好</i>")).toBe(2);
  });
});

import { describe, expect, it } from "vitest";
import { anchorsFromFacts, normalizeAnchorUrl } from "./anchors";

describe("normalizeAnchorUrl", () => {
  it("normalises GitHub repo URLs to owner/repo", () => {
    expect(normalizeAnchorUrl("https://GitHub.com/Foo/Bar.git/")).toBe("github:foo/bar");
    expect(normalizeAnchorUrl("http://www.github.com/foo/bar/tree/main/src")).toBe("github:foo/bar");
  });

  it("normalises App Store URLs to the numeric id", () => {
    expect(normalizeAnchorUrl("https://apps.apple.com/cn/app/xxx/id1552314395")).toBe("appstore:1552314395");
  });

  it("normalises other URLs to host and path", () => {
    expect(normalizeAnchorUrl("https://www.Example.com/tools/x/?utm=1#a")).toBe("url:example.com/tools/x");
  });

  it("returns null for unparseable input", () => {
    expect(normalizeAnchorUrl("not a url")).toBeNull();
  });
});

describe("anchorsFromFacts", () => {
  it("dedupes and orders github before url", () => {
    expect(
      anchorsFromFacts({
        sourceFacts: { repo_url: "https://github.com/a/b", homepage: "https://b.dev" },
        sourceUrl: "https://github.com/A/B",
      }),
    ).toEqual(["github:a/b", "url:b.dev"]);
  });

  it("returns an empty list when there is nothing to anchor", () => {
    expect(anchorsFromFacts({ sourceFacts: null, sourceUrl: null })).toEqual([]);
  });
});

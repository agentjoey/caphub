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

  it("keeps the YouTube video id and drops other query parameters", () => {
    expect(normalizeAnchorUrl("https://www.youtube.com/watch?v=abc123&t=42s")).toBe("url:youtube.com/watch?v=abc123");
    expect(normalizeAnchorUrl("https://m.youtube.com/watch?v=abc123")).toBe("url:youtube.com/watch?v=abc123");
    expect(normalizeAnchorUrl("https://youtu.be/abc123?si=x")).toBe("url:youtube.com/watch?v=abc123");
    expect(normalizeAnchorUrl("https://www.youtube.com/watch?v=OTHER")).not.toBe(
      normalizeAnchorUrl("https://www.youtube.com/watch?v=abc123"),
    );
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

  it("drops bare platform-homepage anchors from sourceUrl", () => {
    expect(anchorsFromFacts({ sourceFacts: null, sourceUrl: "https://www.douyin.com" })).toEqual([]);
  });

  it("drops a bare platform homepage even when it comes from homepage", () => {
    expect(anchorsFromFacts({ sourceFacts: { homepage: "https://douyin.com/" }, sourceUrl: null })).toEqual([]);
  });

  it("keeps a bare non-platform homepage anchor", () => {
    expect(anchorsFromFacts({ sourceFacts: { homepage: "https://voicestudio.sh" }, sourceUrl: null })).toEqual([
      "url:voicestudio.sh",
    ]);
  });

  it("drops a bare non-platform host when it comes from sourceUrl", () => {
    expect(anchorsFromFacts({ sourceFacts: null, sourceUrl: "https://voicestudio.sh" })).toEqual([]);
  });

  it("keeps a specific platform page anchor from sourceUrl", () => {
    expect(anchorsFromFacts({ sourceFacts: null, sourceUrl: "https://www.douyin.com/video/123" })).toEqual([
      "url:douyin.com/video/123",
    ]);
  });
});

import { describe, expect, it } from "vitest";
import { anchorsFromFacts, normalizeAnchorUrl, type AnchorFacts } from "./anchors";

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

  it("returns null for non-http(s) protocols", () => {
    expect(normalizeAnchorUrl("ftp://x.com/a")).toBeNull();
    expect(normalizeAnchorUrl("javascript:alert(1)")).toBeNull();
  });

  it("maps itunes.apple.com app URLs to appstore ids", () => {
    expect(normalizeAnchorUrl("https://itunes.apple.com/us/app/x/id123")).toBe("appstore:123");
  });

  it("does not produce a github: anchor for an owner-only URL", () => {
    expect(normalizeAnchorUrl("https://github.com/anthropics")).toBe("url:github.com/anthropics");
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

  const only = (sourceUrl: string | null, sourceFacts: AnchorFacts["sourceFacts"] = null) =>
    anchorsFromFacts({ sourceFacts, sourceUrl });

  it("drops url anchors whose original URL has a content-selecting query", () => {
    expect(only("https://news.ycombinator.com/item?id=1")).toEqual([]);
    expect(only("https://mp.weixin.qq.com/s?__biz=X&mid=1")).toEqual([]);
    expect(only("https://www.douyin.com/jingxuan?modal_id=7")).toEqual([]);
  });

  it("keeps a clean mp.weixin.qq.com short link", () => {
    expect(only("https://mp.weixin.qq.com/s/AbCdEf")).toEqual(["url:mp.weixin.qq.com/s/AbCdEf"]);
  });

  it("drops single-segment profile pages on content platforms, from any source", () => {
    expect(only("https://x.com/karpathy")).toEqual([]);
    expect(only(null, { homepage: "https://x.com/karpathy" })).toEqual([]);
    expect(only(null, { repo_url: "https://x.com/karpathy" })).toEqual([]);
    expect(only("https://www.douyin.com/jingxuan")).toEqual([]);
  });

  it("keeps multi-segment content-platform URLs", () => {
    expect(only("https://x.com/karpathy/status/123")).toEqual(["url:x.com/karpathy/status/123"]);
  });

  it("drops a github owner-only URL", () => {
    expect(only("https://github.com/anthropics")).toEqual([]);
  });

  it("ignores tracking-only query parameters", () => {
    expect(only("https://example.com/tool?utm_source=tw")).toEqual(["url:example.com/tool"]);
    expect(only("https://example.com/tool?spm=1&from=x&si=2&ref=3&s=4&t=5&xsec_token=a&share_id=b")).toEqual([
      "url:example.com/tool",
    ]);
  });

  it("keeps the YouTube watch anchor even with tracking params", () => {
    expect(only("https://www.youtube.com/watch?v=abc123&t=42s")).toEqual(["url:youtube.com/watch?v=abc123"]);
  });

  it("normalises .git and trailing slash GitHub URLs to one anchor", () => {
    expect(only("https://github.com/a/b.git/")).toEqual(["github:a/b"]);
  });

  it("orders github, then appstore, then url", () => {
    expect(
      anchorsFromFacts({
        sourceFacts: { repo_url: "https://example.com/tool", homepage: "https://apps.apple.com/us/app/x/id123" },
        sourceUrl: "https://github.com/a/b",
      }),
    ).toEqual(["github:a/b", "appstore:123", "url:example.com/tool"]);
  });
});

export type AnchorFacts = {
  sourceFacts: { repo_url?: string | null; homepage?: string | null } | null;
  sourceUrl: string | null;
};

const PRIORITY: Record<string, number> = { github: 0, appstore: 1, url: 2 };

function anchorKind(anchor: string): string {
  return anchor.slice(0, anchor.indexOf(":"));
}

/**
 * Normalise any URL into a stable anchor used to dedupe "the same thing":
 * `github:<owner>/<repo>`, `appstore:<id>` or `url:<host><path>`.
 * Returns null when the input is not a parseable http(s) URL.
 */
export function normalizeAnchorUrl(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const segments = parsed.pathname.split("/").filter(Boolean);

  if (host === "github.com" && segments.length >= 2) {
    const owner = segments[0].toLowerCase();
    const repo = segments[1].replace(/\.git$/i, "").toLowerCase();
    if (owner && repo) return `github:${owner}/${repo}`;
  }

  if (host === "apps.apple.com" || host === "itunes.apple.com") {
    const id = parsed.pathname.match(/\/id(\d+)/);
    if (id) return `appstore:${id[1]}`;
  }

  // YouTube: the video id lives in the query (or in the youtu.be path), so keep it.
  if (host === "youtu.be" && segments.length >= 1) {
    return `url:youtube.com/watch?v=${segments[0]}`;
  }
  if (host === "youtube.com" || host === "m.youtube.com") {
    const v = parsed.searchParams.get("v");
    if (parsed.pathname === "/watch" && v) return `url:youtube.com/watch?v=${v}`;
  }

  const path = parsed.pathname.replace(/\/+$/, "");
  return `url:${host}${path}`;
}

/** Content/social platforms: a bare host here is a homepage, not a specific thing. */
export const CONTENT_PLATFORM_HOSTS: readonly string[] = [
  "douyin.com",
  "tiktok.com",
  "x.com",
  "twitter.com",
  "youtube.com",
  "bilibili.com",
  "xiaohongshu.com",
  "weibo.com",
  "zhihu.com",
  "mp.weixin.qq.com",
  "reddit.com",
  "instagram.com",
  "facebook.com",
  "linkedin.com",
  "github.com",
  "medium.com",
  "substack.com",
];

/**
 * Anchors for an item's source facts and source URL, deduped and ordered
 * github, then appstore, then url.
 *
 * A bare-host `url:` anchor (`url:<host>`, empty path) is too broad to dedupe on.
 * It is kept only when it comes from `sourceFacts.homepage` and the host is not a
 * content/social platform; otherwise it is dropped.
 */
export function anchorsFromFacts(input: AnchorFacts): string[] {
  const candidates: Array<{ raw: string | null | undefined; fromHomepage: boolean }> = [
    { raw: input.sourceFacts?.repo_url, fromHomepage: false },
    { raw: input.sourceFacts?.homepage, fromHomepage: true },
    { raw: input.sourceUrl, fromHomepage: false },
  ];
  const anchors = new Set<string>();
  for (const { raw, fromHomepage } of candidates) {
    if (!raw) continue;
    const anchor = normalizeAnchorUrl(raw);
    if (!anchor) continue;
    if (anchor.startsWith("url:") && !anchor.slice(4).includes("/") && !anchor.includes("?")) {
      const host = anchor.slice(4);
      if (!fromHomepage || CONTENT_PLATFORM_HOSTS.includes(host)) continue;
    }
    anchors.add(anchor);
  }
  return [...anchors].sort(
    (a, b) => PRIORITY[anchorKind(a)] - PRIORITY[anchorKind(b)],
  );
}

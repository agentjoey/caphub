/**
 * AJ-1634 · A0 backtest: did Joey capture a repo before it took off on GitHub?
 *
 * Input: docs/research/a0-input.json (a read-only export of kept cards with a GitHub repo and their
 * capture time). Output: docs/research/a0-result.json plus a Markdown summary on stdout.
 *
 * Repo metadata (creation date, current star total) comes from the GitHub REST API; the shape of
 * the star curve comes from GH Archive (see archiveCurves).
 *
 *   GITHUB_TOKEN=$(gh auth token) npx tsx scripts/research/a0-backtest.ts [--cache <dir>]
 *
 * Responses are cached, so a rerun costs no API calls. Delete the cache dir to refresh.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";

type InputRow = { serial: number; type: string; repo: string; starsAtIntake: number | null; capturedAt: string };
type Point = { t: number; n: number }; // time (ms), cumulative stars
type RepoResult = {
  repo: string;
  serials: number[];
  capturedAt: string;
  createdAt: string | null;
  starsNow: number | null;
  starsAtCapture: number | null;
  group: "new" | "established" | "unknown";
  shareAfterCapture: number | null; // stars gained after capture / stars now
  uniformShare: number | null; // same share if growth were even over the repo's life
  lift: number | null; // shareAfterCapture / uniformShare
  halfDate: string | null; // date the repo reached 50% of today's stars
  leadToHalfDays: number | null; // halfDate - capture (positive = captured earlier)
  peakWeek: string | null; // start of the week with the most new stars
  leadToPeakDays: number | null;
  excluded?: string;
};

const DAY = 86_400_000;
const NOW = Date.now();
const NEW_THRESHOLD = 1000; // stars at capture

const args = process.argv.slice(2);
const cacheDir = args.includes("--cache") ? args[args.indexOf("--cache") + 1] : join(tmpdir(), "caphub-a0-cache");
mkdirSync(cacheDir, { recursive: true });
const token = process.env.GITHUB_TOKEN;
if (!token) {
  console.error("GITHUB_TOKEN is not set (try: GITHUB_TOKEN=$(gh auth token) npx tsx ...)");
  process.exit(1);
}

let apiCalls = 0;
async function gh<T>(path: string, accept = "application/vnd.github+json"): Promise<{ status: number; body: T | null }> {
  const key = createHash("sha1").update(`${accept} ${path}`).digest("hex");
  const file = join(cacheDir, `${key}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  for (let attempt = 0; attempt < 6; attempt++) {
    apiCalls++;
    let res: Response;
    try {
      res = await fetch(`https://api.github.com/${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28" }
      });
    } catch (error) {
      // Dropped connections happen on long runs; back off and try again.
      console.error(`network error on ${path} (attempt ${attempt + 1}): ${error instanceof Error ? error.message : error}`);
      await new Promise((r) => setTimeout(r, 2_000 * (attempt + 1)));
      continue;
    }
    if (res.status === 403 || res.status === 429) {
      const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0) * 1000;
      const wait = Math.max(5_000, Math.min(reset - Date.now(), 15 * 60_000));
      console.error(`rate limited on ${path}; waiting ${Math.round(wait / 1000)}s`);
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    const out = { status: res.status, body: res.ok ? ((await res.json()) as T) : null };
    if (res.ok || res.status === 404 || res.status === 422) writeFileSync(file, JSON.stringify(out));
    return out;
  }
  throw new Error(`giving up on ${path}`);
}

type Repo = { full_name: string; created_at: string; stargazers_count: number };

/**
 * GitHub no longer serves stargazer timestamps (REST /stargazers returns 404 and GraphQL returns no
 * edges, checked 2026-12-04), so the star curve comes from GH Archive WatchEvents on the public
 * ClickHouse playground. GH Archive records far fewer events than `stargazers_count` (archify: 4,681
 * events vs 103,014 stars), so only the curve's shape is used: each event counts as an equal slice of
 * today's total. Events filed under a repo's old name before a rename are missed.
 */
async function archiveCurves(repos: string[]): Promise<Map<string, { day: string; n: number }[]>> {
  const list = repos.map((r) => `'${r.replace(/'/g, "")}'`).join(",");
  const query = `SELECT lower(repo_name) AS repo, toDate(created_at) AS day, count() AS n FROM github_events WHERE event_type = 'WatchEvent' AND lower(repo_name) IN (${list}) GROUP BY repo, day ORDER BY repo, day FORMAT JSONEachRow`;
  const key = createHash("sha1").update(query).digest("hex");
  const file = join(cacheDir, `archive-${key}.jsonl`);
  let text: string;
  if (existsSync(file)) text = readFileSync(file, "utf8");
  else {
    const res = await fetch("https://play.clickhouse.com/?user=play", { method: "POST", body: query });
    if (!res.ok) throw new Error(`ClickHouse query failed: HTTP ${res.status} ${await res.text()}`);
    text = await res.text();
    writeFileSync(file, text);
  }
  const out = new Map<string, { day: string; n: number }[]>();
  for (const line of text.split("\n").filter(Boolean)) {
    const row = JSON.parse(line) as { repo: string; day: string; n: string | number };
    out.set(row.repo, [...(out.get(row.repo) ?? []), { day: row.day, n: Number(row.n) }]);
  }
  return out;
}

/** Cumulative curve scaled so the last point equals today's star total. */
function scaledCurve(days: { day: string; n: number }[], total: number): Point[] {
  const events = days.reduce((s, d) => s + d.n, 0);
  let running = 0;
  const points: Point[] = [];
  for (const d of days) {
    const t0 = Date.parse(`${d.day}T00:00:00Z`);
    points.push({ t: t0, n: (running / events) * total });
    running += d.n;
    points.push({ t: t0 + DAY - 1, n: (running / events) * total });
  }
  points.push({ t: NOW, n: total });
  return points;
}

function starsAt(points: Point[], t: number): number {
  if (t <= points[0].t) return 0;
  for (let i = 1; i < points.length; i++) {
    const a = points.at(i - 1)!, b = points.at(i)!;
    if (t <= b.t) return a.n + ((b.n - a.n) * (t - a.t)) / Math.max(1, b.t - a.t);
  }
  return points.at(-1)!.n;
}

function timeAt(points: Point[], n: number): number {
  for (let i = 1; i < points.length; i++) {
    const a = points.at(i - 1)!, b = points.at(i)!;
    if (n <= b.n) return a.t + ((b.t - a.t) * (n - a.n)) / Math.max(1, b.n - a.n);
  }
  return points.at(-1)!.t;
}

function peakWeek(points: Point[], createdAt: number): number {
  let best = createdAt, bestGain = -1;
  for (let t = createdAt; t < NOW; t += 7 * DAY) {
    const gain = starsAt(points, Math.min(t + 7 * DAY, NOW)) - starsAt(points, t);
    if (gain > bestGain) { bestGain = gain; best = t; }
  }
  return best;
}

const iso = (t: number) => new Date(t).toISOString().slice(0, 10);
const days = (ms: number) => Math.round(ms / DAY);

async function main() {
  const input = JSON.parse(readFileSync("docs/research/a0-input.json", "utf8")) as { rows: InputRow[] };
  const byRepo = new Map<string, InputRow[]>();
  for (const row of input.rows) byRepo.set(row.repo, [...(byRepo.get(row.repo) ?? []), row]);

  const curves = await archiveCurves([...byRepo.keys()]);
  const results: RepoResult[] = [];
  for (const [repo, rows] of byRepo) {
    const first = rows.reduce((a, b) => (a.capturedAt < b.capturedAt ? a : b));
    const capturedAt = Date.parse(first.capturedAt);
    const base = { repo, serials: rows.map((r) => r.serial), capturedAt: first.capturedAt };
    const meta = await gh<Repo>(`repos/${repo}`);
    if (!meta.body) {
      results.push({ ...base, createdAt: null, starsNow: null, starsAtCapture: null, group: "unknown", shareAfterCapture: null, uniformShare: null, lift: null, halfDate: null, leadToHalfDays: null, peakWeek: null, leadToPeakDays: null, excluded: `repo not found (HTTP ${meta.status})` });
      continue;
    }
    const total = meta.body.stargazers_count;
    const created = Date.parse(meta.body.created_at);
    const daily = curves.get(repo) ?? [];
    const events = daily.reduce((s, d) => s + d.n, 0);
    if (events < 20) {
      results.push({ ...base, createdAt: meta.body.created_at, starsNow: total, starsAtCapture: null, group: "unknown", shareAfterCapture: null, uniformShare: null, lift: null, halfDate: null, leadToHalfDays: null, peakWeek: null, leadToPeakDays: null, excluded: `fewer than 20 star events in GH Archive (${events}; ${total} stars on GitHub)` });
      continue;
    }
    const points = scaledCurve(daily, total);
    const atCapture = Math.round(starsAt(points, capturedAt));
    const shareAfter = (total - atCapture) / total;
    const uniform = (NOW - capturedAt) / Math.max(DAY, NOW - created);
    const half = timeAt(points, total / 2);
    const peak = peakWeek(points, created);
    results.push({
      ...base,
      createdAt: meta.body.created_at,
      starsNow: total,
      starsAtCapture: atCapture,
      group: atCapture < NEW_THRESHOLD ? "new" : "established",
      shareAfterCapture: shareAfter,
      uniformShare: Math.min(1, uniform),
      lift: shareAfter / Math.min(1, uniform),
      halfDate: iso(half),
      leadToHalfDays: days(half - capturedAt),
      peakWeek: iso(peak),
      leadToPeakDays: days(peak - capturedAt)
    });
    console.error(`${repo}: ${total} stars, ${events} archive events, ~${atCapture} at capture (${apiCalls} GitHub API calls so far)`);
  }

  writeFileSync("docs/research/a0-result.json", JSON.stringify({ generatedAt: new Date(NOW).toISOString(), newThreshold: NEW_THRESHOLD, results }, null, 1));
  console.log(summary(results));
}

function quantiles(xs: number[]): string {
  if (!xs.length) return "n/a";
  const s = [...xs].sort((a, b) => a - b);
  const q = (p: number) => s.at(Math.min(s.length - 1, Math.floor(p * (s.length - 1))))!;
  return `P25 ${q(0.25)} · median ${q(0.5)} · P75 ${q(0.75)} (n=${s.length})`;
}

function summary(results: RepoResult[]): string {
  const kept = results.filter((r) => !r.excluded);
  const lines: string[] = [`repos: ${results.length}, analysed: ${kept.length}, excluded: ${results.length - kept.length}`];
  for (const group of ["new", "established"] as const) {
    const g = kept.filter((r) => r.group === group);
    const pct = (f: (r: RepoResult) => boolean) => `${Math.round((100 * g.filter(f).length) / Math.max(1, g.length))}%`;
    lines.push(
      `\n## ${group} (stars at capture ${group === "new" ? "<" : ">="} ${NEW_THRESHOLD}), n=${g.length}`,
      `captured before reaching half of today's stars: ${pct((r) => (r.leadToHalfDays ?? -1) > 0)}`,
      `captured before the peak week: ${pct((r) => (r.leadToPeakDays ?? -1) > 0)}`,
      `lead to half (days): ${quantiles(g.map((r) => r.leadToHalfDays!))}`,
      `lead to peak week (days): ${quantiles(g.map((r) => r.leadToPeakDays!))}`,
      `share of today's stars gained after capture (%): ${quantiles(g.map((r) => Math.round(100 * r.shareAfterCapture!)))}`,
      `lift vs even growth: ${quantiles(g.map((r) => Math.round(10 * r.lift!) / 10))}`
    );
  }
  return lines.join("\n");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});

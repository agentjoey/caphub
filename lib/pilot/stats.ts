import type { Pool } from "pg";

type Q = Pick<Pool, "query">;
type MatchMethod = "exact" | "anchor" | "vector" | "new";

export type PilotData = {
  members: Array<{ id: string; displayName: string | null; status: "active" | "blocked"; registeredAt: Date }>;
  captures: Array<{ id: string; memberId: string; createdAt: Date; matchMethod: MatchMethod | null }>;
  verifications: Array<{ memberId: string; entityId: string; entityTitle: string; at: Date }>;
  mismatches: Array<{ memberId: string; at: Date }>;
};

export type RetentionMark = "yes" | "no" | "pending";

export type PilotDashboard = {
  overview: {
    pilotCount: number;
    /** Share of pilots with ≥28 days since registration who posted in member-weeks 2, 3 and 4; null when nobody qualifies. */
    retention: { rate: number | null; eligible: number };
    /** Average over the last 4 complete calendar weeks; null when no week had a registered pilot. */
    avgWeeklySubmissions: number | null;
    hitRate: number | null;
    mismatchRate: number | null;
  };
  members: Array<{
    id: string; displayName: string | null; status: "active" | "blocked"; registeredAt: Date;
    total: number; last7: number;
    /** Member-weeks 2, 3, 4. */
    retention: [RetentionMark, RetentionMark, RetentionMark];
    hitRate: number | null;
  }>;
  /** Last 8 calendar weeks (Asia/Shanghai, Monday start), newest first. */
  weeks: Array<{ weekStart: string; submissions: number; hits: number; created: number; hitRate: number | null; mismatches: number }>;
  /** Last 4 calendar weeks (including the current one), newest first; rows follow `members` order. */
  memberWeeks: { weeks: string[]; rows: Array<{ memberId: string; displayName: string | null; counts: number[] }> };
  /** Entities verified by ≥2 distinct members (owner included); `weekly` aligns with `overlapWeeks`. */
  overlapWeeks: string[];
  overlap: Array<{ entityId: string; title: string; verifierCount: number; firstAt: Date; lastAt: Date; weekly: number[] }>;
};

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const SHANGHAI_OFFSET = 8 * 3_600_000; // UTC+8, no DST
export const OVERLAP_LIMIT = 50;

/** UTC instant of the Monday 00:00 (Asia/Shanghai) of the calendar week containing `d`. */
export function shanghaiWeekStart(d: Date): Date {
  const local = d.getTime() + SHANGHAI_OFFSET;
  const midnight = Math.floor(local / DAY) * DAY;
  const dow = new Date(midnight).getUTCDay(); // 0 = Sunday
  return new Date(midnight - ((dow + 6) % 7) * DAY - SHANGHAI_OFFSET);
}

/** YYYY-MM-DD of a week start in Shanghai time. */
export function shanghaiDateLabel(d: Date): string {
  return new Date(d.getTime() + SHANGHAI_OFFSET).toISOString().slice(0, 10);
}

export async function loadPilotData(pool: Q): Promise<PilotData> {
  const members = (await pool.query(
    `SELECT id, display_name AS "displayName", status, registered_at AS "registeredAt"
     FROM caphub_v2.members WHERE role = 'pilot' ORDER BY registered_at DESC`)).rows;
  // Latest member_item per capture (deleted or not); captures without one still count as submissions.
  const captures = (await pool.query(
    `SELECT c.id, c.member_id AS "memberId", c.created_at AS "createdAt", mi.match_method AS "matchMethod"
     FROM caphub_v2.captures c
     JOIN caphub_v2.members m ON m.id = c.member_id AND m.role = 'pilot'
     LEFT JOIN (
       SELECT DISTINCT ON (capture_id) capture_id, match_method
       FROM caphub_v2.member_items ORDER BY capture_id, created_at DESC
     ) mi ON mi.capture_id = c.id`)).rows;
  // Every member counts here (owner included): overlap is about distinct verifiers.
  const verifications = (await pool.query(
    `SELECT v.member_id AS "memberId", v.entity_id AS "entityId", e.title AS "entityTitle", v.at
     FROM caphub_v2.verification_events v JOIN caphub_v2.entities e ON e.id = v.entity_id`)).rows;
  const mismatches = (await pool.query(
    `SELECT x.member_id AS "memberId", x.at
     FROM caphub_v2.entity_mismatches x JOIN caphub_v2.members m ON m.id = x.member_id AND m.role = 'pilot'`)).rows;
  return { members, captures, verifications, mismatches };
}

const rate = (num: number, den: number): number | null => (den > 0 ? num / den : null);
const isHit = (m: MatchMethod | null) => m === "exact" || m === "anchor" || m === "vector";

export function buildPilotDashboard(data: PilotData, now: Date): PilotDashboard {
  const nowMs = now.getTime();
  const thisWeek = shanghaiWeekStart(now).getTime();
  const weekStarts = (n: number, from: number) => Array.from({ length: n }, (_, i) => from - i * WEEK);

  const capsByMember = new Map<string, PilotData["captures"]>();
  for (const c of data.captures) capsByMember.set(c.memberId, [...(capsByMember.get(c.memberId) ?? []), c]);

  const countIn = (caps: PilotData["captures"], from: number, to: number) =>
    caps.filter((c) => c.createdAt.getTime() >= from && c.createdAt.getTime() < to).length;

  const members = [...data.members]
    .sort((a, b) => b.registeredAt.getTime() - a.registeredAt.getTime())
    .map((m) => {
      const caps = capsByMember.get(m.id) ?? [];
      const reg = m.registeredAt.getTime();
      const marks = [2, 3, 4].map((k): RetentionMark => {
        const from = reg + WEEK * (k - 1);
        const to = reg + WEEK * k;
        if (countIn(caps, from, to) > 0) return "yes";
        return to <= nowMs ? "no" : "pending";
      }) as [RetentionMark, RetentionMark, RetentionMark];
      const hits = caps.filter((c) => isHit(c.matchMethod)).length;
      const created = caps.filter((c) => c.matchMethod === "new").length;
      return {
        id: m.id, displayName: m.displayName, status: m.status, registeredAt: m.registeredAt,
        total: caps.length, last7: countIn(caps, nowMs - 7 * DAY, nowMs + 1),
        retention: marks, hitRate: rate(hits, hits + created),
      };
    });

  const eligible = members.filter((m) => m.registeredAt.getTime() + 4 * WEEK <= nowMs);
  const retained = eligible.filter((m) => m.retention.every((x) => x === "yes")).length;

  // Average weekly submissions per member over the last 4 complete calendar weeks.
  const perWeek: number[] = [];
  for (const start of weekStarts(4, thisWeek - WEEK)) {
    const end = start + WEEK;
    const pilots = data.members.filter((m) => m.registeredAt.getTime() < end).length;
    if (pilots > 0) perWeek.push(countIn(data.captures, start, end) / pilots);
  }

  const totalHits = data.captures.filter((c) => isHit(c.matchMethod)).length;
  const totalNew = data.captures.filter((c) => c.matchMethod === "new").length;
  const withItem = totalHits + totalNew;

  const weeks = weekStarts(8, thisWeek).map((start) => {
    const caps = data.captures.filter((c) => c.createdAt.getTime() >= start && c.createdAt.getTime() < start + WEEK);
    const hits = caps.filter((c) => isHit(c.matchMethod)).length;
    const created = caps.filter((c) => c.matchMethod === "new").length;
    const mismatches = data.mismatches.filter((x) => x.at.getTime() >= start && x.at.getTime() < start + WEEK).length;
    return { weekStart: shanghaiDateLabel(new Date(start)), submissions: caps.length, hits, created, hitRate: rate(hits, hits + created), mismatches };
  });

  const recent4 = weekStarts(4, thisWeek);
  const memberWeeks = {
    weeks: recent4.map((s) => shanghaiDateLabel(new Date(s))),
    rows: members.map((m) => ({
      memberId: m.id, displayName: m.displayName,
      counts: recent4.map((s) => countIn(capsByMember.get(m.id) ?? [], s, s + WEEK)),
    })),
  };

  const byEntity = new Map<string, PilotData["verifications"]>();
  for (const v of data.verifications) byEntity.set(v.entityId, [...(byEntity.get(v.entityId) ?? []), v]);
  const overlap = [...byEntity.entries()]
    .map(([entityId, vs]) => {
      const times = vs.map((v) => v.at.getTime());
      return {
        entityId, title: vs[0].entityTitle,
        verifierCount: new Set(vs.map((v) => v.memberId)).size,
        firstAt: new Date(Math.min(...times)), lastAt: new Date(Math.max(...times)),
        weekly: recent4.map((s) => new Set(vs.filter((v) => v.at.getTime() >= s && v.at.getTime() < s + WEEK).map((v) => v.memberId)).size),
      };
    })
    .filter((r) => r.verifierCount >= 2)
    .sort((a, b) => b.verifierCount - a.verifierCount || b.lastAt.getTime() - a.lastAt.getTime())
    .slice(0, OVERLAP_LIMIT);

  return {
    overview: {
      pilotCount: data.members.length,
      retention: { rate: rate(retained, eligible.length), eligible: eligible.length },
      avgWeeklySubmissions: perWeek.length ? perWeek.reduce((a, b) => a + b, 0) / perWeek.length : null,
      hitRate: rate(totalHits, withItem),
      mismatchRate: rate(data.mismatches.length, withItem),
    },
    members, weeks, memberWeeks, overlapWeeks: memberWeeks.weeks, overlap,
  };
}

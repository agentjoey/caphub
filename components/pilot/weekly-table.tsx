import type { Dict } from "../../lib/i18n";
import type { PilotDashboard } from "../../lib/pilot/stats";
import { pct } from "./format";

type T = Dict["pilot"];

export function WeeklyTable({ weeks, memberWeeks, t }: { weeks: PilotDashboard["weeks"]; memberWeeks: PilotDashboard["memberWeeks"]; t: T }) {
  const anyWeekly = weeks.some((w) => w.submissions > 0 || w.mismatches > 0);
  return (
    <section className="panel" aria-labelledby="pilot-weekly">
      <h2 className="panel-title" id="pilot-weekly">{t.weeklyTitle}</h2>
      {!anyWeekly ? (
        <p className="empty">{t.weeklyEmpty}</p>
      ) : (
        <div className="pilot-table__scroll">
          <table className="pilot-table" aria-label={t.weeklyTitle}>
            <thead>
              <tr>
                <th>{t.colWeek}</th>
                <th className="num">{t.colSubmissions}</th>
                <th className="num">{t.colHits}</th>
                <th className="num">{t.colCreated}</th>
                <th className="num">{t.colHitRate}</th>
                <th className="num">{t.colMismatches}</th>
              </tr>
            </thead>
            <tbody>
              {weeks.map((w) => (
                <tr key={w.weekStart}>
                  <td className="pilot-table__date">{w.weekStart}</td>
                  <td className="num">{w.submissions}</td>
                  <td className="num">{w.hits}</td>
                  <td className="num">{w.created}</td>
                  <td className="num">{pct(w.hitRate, t.noValue)}</td>
                  <td className="num">{w.mismatches}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <h3 className="pilot-subtitle">{t.memberWeeksTitle}</h3>
      {memberWeeks.rows.length === 0 ? (
        <p className="empty">{t.memberWeeksEmpty}</p>
      ) : (
        <div className="pilot-table__scroll">
          <table className="pilot-table" aria-label={t.memberWeeksTitle}>
            <thead>
              <tr>
                <th>{t.colMember}</th>
                {memberWeeks.weeks.map((w) => <th key={w} className="num">{w}</th>)}
              </tr>
            </thead>
            <tbody>
              {memberWeeks.rows.map((r) => (
                <tr key={r.memberId}>
                  <th scope="row">{r.displayName ?? r.memberId}</th>
                  {r.counts.map((n, i) => <td key={i} className="num">{n}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

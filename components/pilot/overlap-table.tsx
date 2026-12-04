import { format, type Dict } from "../../lib/i18n";
import { OVERLAP_LIMIT, type PilotDashboard } from "../../lib/pilot/stats";
import { day } from "./format";

type T = Dict["pilot"];

export function OverlapTable({ weeks, rows, t }: { weeks: string[]; rows: PilotDashboard["overlap"]; t: T }) {
  return (
    <section className="panel" aria-labelledby="pilot-overlap">
      <h2 className="panel-title" id="pilot-overlap">{t.overlapTitle}</h2>
      <p className="pilot-note">{format(t.overlapSubtitle, { limit: OVERLAP_LIMIT })}</p>
      {rows.length === 0 ? (
        <p className="empty">{t.overlapEmpty}</p>
      ) : (
        <div className="pilot-table__scroll">
          <table className="pilot-table" aria-label={t.overlapTitle}>
            <thead>
              <tr>
                <th rowSpan={2} className="pilot-table__title">{t.colEntity}</th>
                <th rowSpan={2} className="num">{t.colVerifiers}</th>
                <th rowSpan={2} className="num">{t.colFirstAt}</th>
                <th rowSpan={2} className="num">{t.colLastAt}</th>
                <th colSpan={weeks.length} className="pilot-table__group">{t.colWeeklyVerifiers}</th>
              </tr>
              <tr>
                {weeks.map((w) => <th key={w} className="num" title={w}>{w.slice(5)}</th>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.entityId}>
                  <td className="pilot-table__title">{r.title}</td>
                  <td className="num">{r.verifierCount}</td>
                  <td className="num">{day(r.firstAt)}</td>
                  <td className="num">{day(r.lastAt)}</td>
                  {r.weekly.map((n, i) => <td key={i} className="num">{n}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

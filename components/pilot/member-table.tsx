import type { Dict } from "../../lib/i18n";
import type { PilotDashboard, RetentionMark } from "../../lib/pilot/stats";
import { day, pct } from "./format";

type T = Dict["pilot"];

function Mark({ mark, t }: { mark: RetentionMark; t: T }) {
  if (mark === "yes") return <span aria-label={t.retentionYes}>✓</span>;
  if (mark === "no") return <span aria-label={t.retentionNo}>✗</span>;
  return <span aria-label={t.retentionPending}>{t.noValue}</span>;
}

export function MemberTable({ members, t }: { members: PilotDashboard["members"]; t: T }) {
  return (
    <section className="panel" aria-labelledby="pilot-members">
      <h2 className="panel-title" id="pilot-members">{t.membersTitle}</h2>
      {members.length === 0 ? (
        <p className="empty">{t.membersEmpty}</p>
      ) : (
        <div className="pilot-table__scroll">
          <table className="pilot-table" aria-label={t.membersTitle}>
            <thead>
              <tr>
                <th>{t.colName}</th>
                <th>{t.colId}</th>
                <th>{t.colStatus}</th>
                <th>{t.colRegistered}</th>
                <th className="num">{t.colTotal}</th>
                <th className="num">{t.colLast7}</th>
                <th>{t.colWeek2}</th>
                <th>{t.colWeek3}</th>
                <th>{t.colWeek4}</th>
                <th className="num">{t.colHitRate}</th>
              </tr>
            </thead>
            <tbody>
              {members.map((m) => (
                <tr key={m.id}>
                  <td>{m.displayName ?? t.noValue}</td>
                  <td className="pilot-table__id">{m.id}</td>
                  <td>{m.status === "active" ? t.statusActive : t.statusBlocked}</td>
                  <td className="num">{day(m.registeredAt)}</td>
                  <td className="num">{m.total}</td>
                  <td className="num">{m.last7}</td>
                  {m.retention.map((mark, i) => (
                    <td key={i} className="pilot-table__mark"><Mark mark={mark} t={t} /></td>
                  ))}
                  <td className="num">{pct(m.hitRate, t.noValue)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

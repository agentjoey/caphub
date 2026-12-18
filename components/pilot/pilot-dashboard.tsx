import type { Dict } from "../../lib/i18n";
import type { PilotDashboard } from "../../lib/pilot/stats";
import { MemberTable } from "./member-table";
import { OverlapTable } from "./overlap-table";
import { PilotOverview } from "./pilot-overview";
import { WeeklyTable } from "./weekly-table";

export function PilotDashboardView({ dashboard, t }: { dashboard: PilotDashboard; t: Dict["pilot"] }) {
  return (
    <div>
      <div className="page-head">
        <div>
          <h1 className="page-title">{t.title}</h1>
          <p className="page-subtitle">{t.subtitle}</p>
        </div>
      </div>
      {dashboard.members.length === 0 ? (
        // No members means every section is empty: one empty state that says how members
        // arrive, instead of four panels of dashes (unslop review #16, AJ-1856).
        <section className="pilot-empty" aria-labelledby="pilot-empty-title">
          <h2 id="pilot-empty-title">{t.noPilotTitle}</h2>
          <p>{t.noPilotBody}</p>
        </section>
      ) : (
        <div className="pilot-sections">
          <PilotOverview overview={dashboard.overview} t={t} />
          <MemberTable members={dashboard.members} t={t} />
          <WeeklyTable weeks={dashboard.weeks} memberWeeks={dashboard.memberWeeks} t={t} />
          <OverlapTable weeks={dashboard.overlapWeeks} rows={dashboard.overlap} t={t} />
        </div>
      )}
    </div>
  );
}

import { format, type Dict } from "../../lib/i18n";
import type { PilotDashboard } from "../../lib/pilot/stats";
import { pct } from "./format";

type T = Dict["pilot"];

function Stat({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="pilot-stat">
      <dt className="pilot-stat__label">{label}</dt>
      <dd className="pilot-stat__value">{value}</dd>
      <dd className="pilot-stat__detail">{detail}</dd>
    </div>
  );
}

export function PilotOverview({ overview, t }: { overview: PilotDashboard["overview"]; t: T }) {
  const { retention, avgWeeklySubmissions } = overview;
  const avg = avgWeeklySubmissions === null || !Number.isFinite(avgWeeklySubmissions) ? t.noValue : avgWeeklySubmissions.toFixed(1);
  return (
    <section className="panel" aria-labelledby="pilot-overview">
      <h2 className="panel-title" id="pilot-overview">{t.overviewTitle}</h2>
      <dl className="pilot-stats">
        <Stat label={t.pilotCount} value={String(overview.pilotCount)} detail="" />
        <Stat
          label={t.retention}
          value={pct(retention.rate, t.noValue)}
          detail={retention.rate === null ? t.retentionNone : format(t.retentionDetail, { eligible: retention.eligible })}
        />
        <Stat label={t.avgWeekly} value={avg} detail={t.avgWeeklyDetail} />
        <Stat label={t.hitRate} value={pct(overview.hitRate, t.noValue)} detail={t.hitRateDetail} />
        <Stat label={t.mismatchRate} value={pct(overview.mismatchRate, t.noValue)} detail={t.mismatchRateDetail} />
      </dl>
    </section>
  );
}

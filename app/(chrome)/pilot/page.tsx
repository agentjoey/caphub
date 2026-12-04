import { PilotDashboardView } from "../../../components/pilot/pilot-dashboard";
import { getDict } from "../../../lib/i18n";
import { getLocale } from "../../../lib/i18n/locale";
import { buildPilotDashboard, loadPilotData } from "../../../lib/pilot/stats";
import { getRuntime } from "../../../lib/runtime";

export const dynamic = "force-dynamic";

export default async function Page() {
  const dict = getDict(await getLocale());
  const { pool } = getRuntime();
  const dashboard = buildPilotDashboard(await loadPilotData(pool), new Date());
  return <PilotDashboardView dashboard={dashboard} t={dict.pilot} />;
}

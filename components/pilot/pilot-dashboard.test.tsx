// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { dictEn } from "../../lib/i18n/dict-en";
import { dictZh } from "../../lib/i18n/dict-zh";
import type { PilotDashboard } from "../../lib/pilot/stats";
import { PilotDashboardView } from "./pilot-dashboard";

afterEach(cleanup);

const WEEKS = ["2026-12-01", "2026-11-24", "2026-11-17", "2026-11-10", "2026-11-03", "2026-10-27", "2026-10-20", "2026-10-13"];

const full: PilotDashboard = {
  overview: { pilotCount: 2, retention: { rate: 0.5, eligible: 4 }, avgWeeklySubmissions: 2.25, hitRate: 0.6667, mismatchRate: 0.1 },
  members: [
    { id: "mem-b", displayName: "Bea", status: "active", registeredAt: new Date("2026-11-30T16:30:00Z"), total: 3, last7: 3, retention: ["pending", "pending", "pending"], hitRate: null },
    { id: "mem-a", displayName: null, status: "blocked", registeredAt: new Date("2026-10-01T00:00:00Z"), total: 12, last7: 0, retention: ["yes", "no", "pending"], hitRate: 0.5 }
  ],
  weeks: WEEKS.map((weekStart, i) => ({ weekStart, submissions: i === 0 ? 5 : 0, hits: i === 0 ? 2 : 0, created: i === 0 ? 1 : 0, hitRate: i === 0 ? 2 / 3 : null, mismatches: i === 0 ? 1 : 0 })),
  memberWeeks: { weeks: WEEKS.slice(0, 4), rows: [{ memberId: "mem-b", displayName: "Bea", counts: [3, 0, 0, 0] }, { memberId: "mem-a", displayName: null, counts: [2, 4, 1, 0] }] },
  overlapWeeks: WEEKS.slice(0, 4),
  overlap: [{ entityId: "TOL-0001", title: "Shared tool", verifierCount: 3, firstAt: new Date("2026-11-20T17:00:00Z"), lastAt: new Date("2026-12-02T01:00:00Z"), weekly: [2, 1, 0, 0] }]
};

const empty: PilotDashboard = {
  overview: { pilotCount: 0, retention: { rate: null, eligible: 0 }, avgWeeklySubmissions: null, hitRate: null, mismatchRate: null },
  members: [],
  weeks: WEEKS.map((weekStart) => ({ weekStart, submissions: 0, hits: 0, created: 0, hitRate: null, mismatches: 0 })),
  memberWeeks: { weeks: WEEKS.slice(0, 4), rows: [] },
  overlapWeeks: WEEKS.slice(0, 4),
  overlap: []
};

// A member registered, nothing submitted yet: every section renders with its own empty line.
const quiet: PilotDashboard = {
  ...empty,
  overview: { ...empty.overview, pilotCount: 1 },
  members: [{ id: "mem-c", displayName: "Cy", status: "active", registeredAt: new Date("2026-12-01T00:00:00Z"), total: 0, last7: 0, retention: ["pending", "pending", "pending"], hitRate: null }]
};

const rowsOf = (name: string) => within(screen.getByRole("table", { name })).getAllByRole("row");
const cells = (row: HTMLElement) => within(row).getAllByRole("cell").map((c) => c.textContent);

describe("PilotDashboardView", () => {
  it("renders the title, subtitle and overview numbers", () => {
    render(<PilotDashboardView dashboard={full} t={dictZh.pilot} />);
    expect(screen.getByRole("heading", { level: 1, name: "试点看板" })).toBeTruthy();
    const overview = screen.getByRole("region", { name: "概览" });
    expect(overview.textContent).toContain("50%");
    expect(overview.textContent).toContain("2.3");
    expect(overview.textContent).toContain("67%");
    expect(overview.textContent).toContain("10%");
    expect(overview.textContent).toContain("2");
  });

  it("shows em dashes, never NaN, when every rate is null, plus the no-eligible note", () => {
    render(<PilotDashboardView dashboard={quiet} t={dictZh.pilot} />);
    const overview = screen.getByRole("region", { name: "概览" });
    expect(overview.textContent).toContain(dictZh.pilot.retentionNone);
    expect(overview.textContent).not.toMatch(/NaN|Infinity/);
    expect(overview.querySelectorAll(".pilot-stat__value")[1]?.textContent).toBe("—");
    expect(document.body.textContent).not.toMatch(/NaN|Infinity/);
  });

  it("renders the member table with retention marks, dates in Shanghai time and null hit rates as a dash", () => {
    render(<PilotDashboardView dashboard={full} t={dictZh.pilot} />);
    const headers = within(screen.getByRole("table", { name: "成员" })).getAllByRole("columnheader").map((h) => h.textContent);
    expect(headers).toEqual(["昵称", "成员 id", "状态", "注册日期", "累计投递", "近 7 天", "第 2 周", "第 3 周", "第 4 周", "命中率"]);
    const [first, second] = rowsOf("成员").slice(1);
    // registered 2026-11-30T16:30Z is already 2026-12-01 in Shanghai
    expect(cells(first)).toEqual(["Bea", "mem-b", "正常", "2026-12-01", "3", "3", "—", "—", "—", "—"]);
    expect(cells(second)).toEqual(["—", "mem-a", "已停用", "2026-10-01", "12", "0", "✓", "✗", "—", "50%"]);
    expect(within(second).getByLabelText("没有投递").textContent).toBe("✗");
    expect(within(second).getByLabelText("有投递").textContent).toBe("✓");
  });

  it("renders the weekly table and the member x week matrix", () => {
    render(<PilotDashboardView dashboard={full} t={dictZh.pilot} />);
    const weekly = rowsOf("每周投递量").slice(1);
    expect(weekly).toHaveLength(8);
    expect(cells(weekly[0])).toEqual(["2026-12-01", "5", "2", "1", "67%", "1"]);
    expect(cells(weekly[1])).toEqual(["2026-11-24", "0", "0", "0", "—", "0"]);
    const matrix = rowsOf("成员 × 最近 4 周投递");
    expect(within(matrix[0]).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["成员", ...WEEKS.slice(0, 4)]);
    expect(cells(matrix[2])).toEqual(["2", "4", "1", "0"]);
    expect(within(matrix[2]).getByRole("rowheader").textContent).toBe("mem-a");
  });

  it("renders the overlap table", () => {
    render(<PilotDashboardView dashboard={full} t={dictZh.pilot} />);
    const rows = rowsOf("档案重合");
    expect(within(rows[0]).getByText("每周验证人数").getAttribute("colspan")).toBe("4");
    expect(within(rows[1]).getAllByRole("columnheader").map((h) => h.textContent)).toEqual(["12-01", "11-24", "11-17", "11-10"]);
    const row = rows[2];
    expect(cells(row)).toEqual(["Shared tool", "3", "2026-11-21", "2026-12-02", "2", "1", "0", "0"]);
    expect(within(row).queryByRole("link")).toBeNull();
  });

  it("shows one empty state, and none of the sections, when there are no pilot members", () => {
    render(<PilotDashboardView dashboard={empty} t={dictZh.pilot} />);
    expect(screen.getByRole("region", { name: dictZh.pilot.noPilotTitle })).toBeTruthy();
    expect(screen.getByText(dictZh.pilot.noPilotBody)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "概览" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows an empty-state line for each section with no rows once there are members", () => {
    render(<PilotDashboardView dashboard={quiet} t={dictZh.pilot} />);
    expect(screen.getByText(dictZh.pilot.weeklyEmpty)).toBeTruthy();
    expect(screen.getByText(dictZh.pilot.memberWeeksEmpty)).toBeTruthy();
    expect(screen.getByText(dictZh.pilot.overlapEmpty)).toBeTruthy();
  });

  it("uses the english dictionary and never renders an image", () => {
    const { container } = render(<PilotDashboardView dashboard={full} t={dictEn.pilot} />);
    expect(screen.getByRole("heading", { level: 1, name: "Pilot dashboard" })).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
  });
});

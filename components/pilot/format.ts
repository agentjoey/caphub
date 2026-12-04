import { shanghaiDateLabel } from "../../lib/pilot/stats";

/** Rates are 0..1 or null; null (and anything non-finite) renders as the no-value dash. */
export function pct(rate: number | null, noValue: string): string {
  return rate === null || !Number.isFinite(rate) ? noValue : `${Math.round(rate * 100)}%`;
}

export const day = (d: Date): string => shanghaiDateLabel(d);

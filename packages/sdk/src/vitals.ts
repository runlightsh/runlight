import type { Query } from "./query.js";
import { VITAL_METRICS, type Bucket, type SqlStore, type VitalMetric } from "./store.js";

/**
 * Google's bands for each vital: good at or under the first number, poor over the second, and needing
 * improvement between. Times in milliseconds, layout shift in thousandths.
 */
export const VITAL_BANDS: Record<VitalMetric, readonly [number, number]> = {
  lcp: [2500, 4000],
  inp: [200, 500],
  cls: [100, 250],
  fcp: [1800, 3000],
  ttfb: [800, 1800],
};

/** How many pages the report lists, the most measured first. */
const PAGES = 10;
/**
 * How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads
 * of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
 */
const BIN_STEP: Record<VitalMetric, number> = { lcp: 250, inp: 25, cls: 12.5, fcp: 150, ttfb: 100 };

export interface VitalSummary {
  /** Page loads that measured it. */
  n: number;
  p50: number | null;
  p75: number | null;
  p90: number | null;
  /** The share of loads in each of Google's bands, adding up to 1 when any were measured. */
  good: number;
  improve: number;
  poor: number;
  /**
   * How page loads spread across values, in equal steps up to half again past the poor line: each bar's
   * upper bound and count. A bar holds the loads over the bar before's bound and up to its own (the first
   * from 0), so both of Google's lines are bounds. The last bar also counts every load past the end.
   */
  bins: Array<{ to: number; n: number }>;
  /** Each percentile in each bucket of the range, null where none were measured. */
  series: { p50: Array<number | null>; p75: Array<number | null>; p90: Array<number | null> };
  /** p75 over the compared range, when there is one. */
  previous?: number | null;
}

export interface VitalsReport {
  /** When each bucket of the series starts, epoch milliseconds. */
  starts: number[];
  /** Page loads measured in the range. */
  loads: number;
  /** Of the loads whose LCP and CLS were measured, how many had a good LCP, INP, and CLS at once. */
  passed: { measured: number; passed: number };
  previousPassed?: { measured: number; passed: number };
  metrics: Record<VitalMetric, VitalSummary>;
  pages: Array<{ path: string; loads: number } & Record<VitalMetric, number | null>>;
  /** The countries with the most measured loads, with each vital's p75 there. */
  countries: Array<{ country: string; loads: number } & Record<VitalMetric, number | null>>;
}

/** The value at a percentile of a histogram of values and counts, sorted or not. */
export function percentile(histogram: Array<{ value: number; n: number }>, p: number): number | null {
  const sorted = [...histogram].sort((a, b) => a.value - b.value);
  const total = sorted.reduce((sum, h) => sum + h.n, 0);
  if (!total) return null;
  // The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
  const rank = Math.max(1, Math.ceil(p * total));
  let seen = 0;
  for (const h of sorted) {
    seen += h.n;
    if (seen >= rank) return h.value;
  }
  return sorted[sorted.length - 1]!.value;
}

/** A histogram of values and counts as equal bars up to half again past the poor line (see BIN_STEP). */
export function binned(histogram: Array<{ value: number; n: number }>, metric: VitalMetric): Array<{ to: number; n: number }> {
  const step = BIN_STEP[metric];
  const count = Math.round((VITAL_BANDS[metric][1] * 1.5) / step);
  const bins = Array.from({ length: count }, (_, i) => ({ to: (i + 1) * step, n: 0 }));
  for (const h of histogram) bins[Math.min(count - 1, Math.max(0, Math.ceil(h.value / step) - 1))]!.n += h.n;
  return bins;
}

function summary(histogram: Array<{ value: number; n: number }>, metric: VitalMetric): Omit<VitalSummary, "series" | "bins"> {
  const n = histogram.reduce((sum, h) => sum + h.n, 0);
  const [good, poor] = VITAL_BANDS[metric];
  const goodN = histogram.filter((h) => h.value <= good).reduce((sum, h) => sum + h.n, 0);
  const poorN = histogram.filter((h) => h.value > poor).reduce((sum, h) => sum + h.n, 0);
  return {
    n,
    p50: percentile(histogram, 0.5),
    p75: percentile(histogram, 0.75),
    p90: percentile(histogram, 0.9),
    good: n ? goodN / n : 0,
    improve: n ? (n - goodN - poorN) / n : 0,
    poor: n ? poorN / n : 0,
  };
}

/** The Core Web Vitals report for a range, with each vital's p75 over the compared range when there is one. */
export async function vitalsReport(store: SqlStore, query: Query, buckets: Bucket[], compared: Query | null): Promise<VitalsReport> {
  const [passed, previousPassed, pages, places] = await Promise.all([
    store.vitalsPassed(query, VITAL_BANDS),
    compared ? store.vitalsPassed(compared, VITAL_BANDS) : null,
    store.vitalsPages(query, PAGES),
    store.vitalsCountries(query, PAGES),
  ]);
  const paths = pages.map((p) => p.path);
  const codes = places.map((c) => c.country);
  const byCountry = new Map(places.map((c) => [c.country, { ...c, lcp: null, inp: null, cls: null, fcp: null, ttfb: null } as VitalsReport["countries"][number]]));
  const metrics = {} as Record<VitalMetric, VitalSummary>;
  const byPage = new Map(pages.map((p) => [p.path, { ...p, lcp: null, inp: null, cls: null, fcp: null, ttfb: null } as VitalsReport["pages"][number]]));
  await Promise.all(
    VITAL_METRICS.map(async (metric) => {
      const [rows, earlier, perPage, perCountry] = await Promise.all([
        store.vitalsHistogram(query, metric, buckets),
        compared ? store.vitalsHistogram(compared, metric, null) : null,
        store.vitalsHistogram(query, metric, null, paths),
        store.vitalsCountryHistogram(query, metric, codes),
      ]);
      const at = buckets.map((_, i) => rows.filter((r) => r.i === i));
      const series = { p50: at.map((h) => percentile(h, 0.5)), p75: at.map((h) => percentile(h, 0.75)), p90: at.map((h) => percentile(h, 0.9)) };
      metrics[metric] = { ...summary(rows, metric), bins: binned(rows, metric), series, ...(earlier ? { previous: percentile(earlier, 0.75) } : {}) };
      for (const path of paths) byPage.get(path)![metric] = percentile(perPage.filter((r) => r.path === path), 0.75);
      for (const code of codes) byCountry.get(code)![metric] = percentile(perCountry.filter((r) => r.country === code), 0.75);
    }),
  );
  return {
    starts: buckets.map((b) => b.start),
    loads: passed.loads,
    passed: { measured: passed.measured, passed: passed.passed },
    ...(previousPassed ? { previousPassed: { measured: previousPassed.measured, passed: previousPassed.passed } } : {}),
    metrics,
    pages: paths.map((p) => byPage.get(p)!),
    countries: codes.map((c) => byCountry.get(c)!),
  };
}

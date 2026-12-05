//! The Core Web Vitals report: percentiles, Google's grades, and the spread of each vital (vitals.ts).

use crate::js::{Object, Value};
use crate::obj;
use crate::query::Query;
use crate::store::{DbError, SqlStore, VITAL_METRICS};
use crate::time::Bucket;

/// Google's bands for each vital: good at or under the first number, poor over the second, and needing
/// improvement between. Times in milliseconds, layout shift in thousandths.
pub const VITAL_BANDS: [(&str, i64, i64); 5] =
    [("lcp", 2500, 4000), ("inp", 200, 500), ("cls", 100, 250), ("fcp", 1800, 3000), ("ttfb", 800, 1800)];

/// A vital's band, as (good, poor).
pub fn band(metric: &str) -> (i64, i64) {
    VITAL_BANDS.iter().find(|b| b.0 == metric).map_or((0, 0), |b| (b.1, b.2))
}

/// How many pages the report lists, the most measured first.
const PAGES: i64 = 10;

/// How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads
/// of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
fn bin_step(metric: &str) -> f64 {
    match metric {
        "lcp" => 250.0,
        "inp" => 25.0,
        "cls" => 12.5,
        "fcp" => 150.0,
        _ => 100.0,
    }
}

/// The value at a percentile of a histogram of values and counts, sorted or not.
pub fn percentile(histogram: &[(f64, f64)], p: f64) -> Option<f64> {
    let mut sorted = histogram.to_vec();
    sorted.sort_by(|a, b| a.0.total_cmp(&b.0));
    let total: f64 = sorted.iter().map(|h| h.1).sum();
    if total == 0.0 {
        return None;
    }
    // The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
    let rank = (p * total).ceil().max(1.0);
    let mut seen = 0.0;
    for (value, n) in &sorted {
        seen += n;
        if seen >= rank {
            return Some(*value);
        }
    }
    sorted.last().map(|h| h.0)
}

/// A histogram of values and counts as equal bars up to half again past the poor line (see `bin_step`), each
/// bar's upper bound and count. A bar holds the loads over the bar before's bound and up to its own (the first
/// from 0), so both of Google's lines are bounds. The last bar also counts every load past the end.
pub fn binned(histogram: &[(f64, f64)], metric: &str) -> Vec<(f64, f64)> {
    let step = bin_step(metric);
    let count = crate::js::round(band(metric).1 as f64 * 1.5 / step) as usize;
    let mut bins: Vec<(f64, f64)> = (0..count).map(|i| ((i + 1) as f64 * step, 0.0)).collect();
    for (value, n) in histogram {
        let at = ((value / step).ceil() - 1.0).max(0.0).min((count - 1) as f64) as usize;
        bins[at].1 += n;
    }
    bins
}

/// A vital's loads, percentiles, and share in each of Google's bands, in the order the report lists them.
fn summary(histogram: &[(f64, f64)], metric: &str) -> Object {
    let n: f64 = histogram.iter().map(|h| h.1).sum();
    let (good, poor) = band(metric);
    let good_n: f64 = histogram.iter().filter(|h| h.0 <= good as f64).map(|h| h.1).sum();
    let poor_n: f64 = histogram.iter().filter(|h| h.0 > poor as f64).map(|h| h.1).sum();
    let share = |count: f64| if n != 0.0 { count / n } else { 0.0 };
    let mut o = Object::new();
    o.set("n", n);
    o.set("p50", percentile(histogram, 0.5));
    o.set("p75", percentile(histogram, 0.75));
    o.set("p90", percentile(histogram, 0.9));
    o.set("good", share(good_n));
    o.set("improve", share(n - good_n - poor_n));
    o.set("poor", share(poor_n));
    o
}

fn nullable(values: impl Iterator<Item = Option<f64>>) -> Value {
    Value::Array(values.map(Value::from).collect())
}

/// The Core Web Vitals report for a range, with each vital's p75 over the compared range when there is one:
/// starts, loads, passed, previousPassed, metrics, pages, and countries, in that order.
pub async fn vitals_report(
    store: &SqlStore,
    query: &Query,
    buckets: &[Bucket],
    compared: Option<&Query>,
) -> Result<Object, DbError> {
    let good = |metric: &str| band(metric).0;
    let passed = store.vitals_passed(query, good).await?;
    let previous_passed = match compared {
        Some(c) => Some(store.vitals_passed(c, good).await?),
        None => None,
    };
    let pages = store.vitals_pages(query, PAGES).await?;
    let places = store.vitals_countries(query, PAGES).await?;
    let paths: Vec<String> = pages.iter().map(|p| p.0.clone()).collect();
    let codes: Vec<String> = places.iter().map(|c| c.0.clone()).collect();
    let mut by_page: Vec<Object> =
        pages.iter().map(|(path, loads)| Object::new().with("path", path.clone()).with("loads", *loads)).collect();
    let mut by_country: Vec<Object> =
        places.iter().map(|(code, loads)| Object::new().with("country", code.clone()).with("loads", *loads)).collect();
    let mut metrics = Object::new();
    for metric in VITAL_METRICS {
        let rows = store.vitals_histogram(query, metric, Some(buckets), None).await?;
        let earlier = match compared {
            Some(c) => Some(store.vitals_histogram(c, metric, None, None).await?),
            None => None,
        };
        let per_page = store.vitals_histogram(query, metric, None, Some(&paths)).await?;
        let per_country = store.vitals_country_histogram(query, metric, &codes).await?;
        let all: Vec<(f64, f64)> = rows.iter().map(|r| (r.2, r.3)).collect();
        let at: Vec<Vec<(f64, f64)>> =
            (0..buckets.len()).map(|i| rows.iter().filter(|r| r.0 == i).map(|r| (r.2, r.3)).collect()).collect();
        let series = obj! {
            "p50" => nullable(at.iter().map(|h| percentile(h, 0.5))),
            "p75" => nullable(at.iter().map(|h| percentile(h, 0.75))),
            "p90" => nullable(at.iter().map(|h| percentile(h, 0.9))),
        };
        let mut summary = summary(&all, metric);
        summary.set(
            "bins",
            Value::Array(binned(&all, metric).into_iter().map(|(to, n)| obj! { "to" => to, "n" => n }).collect()),
        );
        summary.set("series", series);
        if let Some(earlier) = earlier {
            let earlier: Vec<(f64, f64)> = earlier.iter().map(|r| (r.2, r.3)).collect();
            summary.set("previous", percentile(&earlier, 0.75));
        }
        metrics.set(metric, summary);
        for (path, row) in paths.iter().zip(by_page.iter_mut()) {
            let loads: Vec<(f64, f64)> = per_page.iter().filter(|r| &r.1 == path).map(|r| (r.2, r.3)).collect();
            row.set(metric, percentile(&loads, 0.75));
        }
        for (code, row) in codes.iter().zip(by_country.iter_mut()) {
            let loads: Vec<(f64, f64)> = per_country.iter().filter(|r| &r.0 == code).map(|r| (r.1, r.2)).collect();
            row.set(metric, percentile(&loads, 0.75));
        }
    }
    let counts = |(_, measured, passed): (f64, f64, f64)| obj! { "measured" => measured, "passed" => passed };
    let mut out = Object::new();
    out.set("starts", Value::Array(buckets.iter().map(|b| Value::from(b.start)).collect()));
    out.set("loads", passed.0);
    out.set("passed", counts(passed));
    if let Some(previous) = previous_passed {
        out.set("previousPassed", counts(previous));
    }
    out.set("metrics", metrics);
    out.set("pages", Value::Array(by_page.into_iter().map(Value::Object).collect()));
    out.set("countries", Value::Array(by_country.into_iter().map(Value::Object).collect()));
    Ok(out)
}

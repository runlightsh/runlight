"""The Core Web Vitals report, as vitals.ts builds it: percentiles, Google's grades, the pass rate, bars, pages, and
countries, from the histograms the store reads.

A histogram is a list of {"value", "n"}: how many page loads measured each value, which are few since values are
rounded when they are stored (see payload.round_vital).
"""

from __future__ import annotations

import math
from typing import Any

from . import _js
from .store.sql_store import VITAL_METRICS

# Google's bands for each vital: good at or under the first number, poor over the second, and needing improvement
# between. Times in milliseconds, layout shift in thousandths.
VITAL_BANDS: dict[str, tuple[int, int]] = {
    "lcp": (2500, 4000),
    "inp": (200, 500),
    "cls": (100, 250),
    "fcp": (1800, 3000),
    "ttfb": (800, 1800),
}

# How many pages the report lists, the most measured first.
PAGES = 10
# How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads of two
# grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
BIN_STEP: dict[str, int | float] = {"lcp": 250, "inp": 25, "cls": 12.5, "fcp": 150, "ttfb": 100}


def percentile(histogram: list[dict[str, Any]], p: float) -> int | float | None:
    """The value at a percentile of a histogram of values and counts, sorted or not."""
    ordered = sorted(histogram, key=lambda h: h["value"])
    total = sum(h["n"] for h in ordered)
    if not total:
        return None
    # The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
    rank = max(1, math.ceil(p * total))
    seen = 0
    for h in ordered:
        seen += h["n"]
        if seen >= rank:
            return h["value"]
    return ordered[-1]["value"]


def binned(histogram: list[dict[str, Any]], metric: str) -> list[dict[str, Any]]:
    """A histogram of values and counts as equal bars up to half again past the poor line (see BIN_STEP). A bar holds
    the loads over the bar before's bound and up to its own (the first from 0), so both of Google's lines are
    bounds. The last bar also counts every load past the end."""
    step = BIN_STEP[metric]
    count = int(_js.js_round(VITAL_BANDS[metric][1] * 1.5 / step))
    bins: list[dict[str, Any]] = [{"to": (i + 1) * step, "n": 0} for i in range(count)]
    for h in histogram:
        bins[min(count - 1, max(0, math.ceil(h["value"] / step) - 1))]["n"] += h["n"]
    return bins


def _summary(histogram: list[dict[str, Any]], metric: str) -> dict[str, Any]:
    n = sum(h["n"] for h in histogram)
    good, poor = VITAL_BANDS[metric]
    good_n = sum(h["n"] for h in histogram if h["value"] <= good)
    poor_n = sum(h["n"] for h in histogram if h["value"] > poor)
    return {
        "n": n,
        "p50": percentile(histogram, 0.5),
        "p75": percentile(histogram, 0.75),
        "p90": percentile(histogram, 0.9),
        "good": good_n / n if n else 0,
        "improve": (n - good_n - poor_n) / n if n else 0,
        "poor": poor_n / n if n else 0,
    }


def vitals_report(store: Any, query: dict[str, Any], buckets: list[dict[str, Any]], compared: dict[str, Any] | None) -> dict[str, Any]:
    """The Core Web Vitals report for a range, with each vital's p75 over the compared range when there is one:
    {starts, loads, passed: {measured, passed}, previousPassed?, metrics: {lcp, inp, cls, fcp, ttfb: {n, p50, p75,
    p90, good, improve, poor, bins, series: {p50, p75, p90}, previous?}}, pages, countries}."""
    passed = store.vitals_passed(query, VITAL_BANDS)
    previous_passed = store.vitals_passed(compared, VITAL_BANDS) if compared is not None else None
    pages = store.vitals_pages(query, PAGES)
    places = store.vitals_countries(query, PAGES)
    paths = [p["path"] for p in pages]
    codes = [c["country"] for c in places]
    by_page = {p["path"]: {**p, **{metric: None for metric in VITAL_METRICS}} for p in pages}
    by_country = {c["country"]: {**c, **{metric: None for metric in VITAL_METRICS}} for c in places}
    metrics: dict[str, Any] = {}
    for metric in VITAL_METRICS:
        rows = store.vitals_histogram(query, metric, buckets)
        earlier = store.vitals_histogram(compared, metric, None) if compared is not None else None
        per_page = store.vitals_histogram(query, metric, None, paths)
        per_country = store.vitals_country_histogram(query, metric, codes)
        at = [[r for r in rows if r["i"] == i] for i in range(len(buckets))]
        series = {
            "p50": [percentile(h, 0.5) for h in at],
            "p75": [percentile(h, 0.75) for h in at],
            "p90": [percentile(h, 0.9) for h in at],
        }
        summary = {**_summary(rows, metric), "bins": binned(rows, metric), "series": series}
        if earlier is not None:
            summary["previous"] = percentile(earlier, 0.75)
        metrics[metric] = summary
        for path in paths:
            by_page[path][metric] = percentile([r for r in per_page if r["path"] == path], 0.75)
        for code in codes:
            by_country[code][metric] = percentile([r for r in per_country if r["country"] == code], 0.75)
    out: dict[str, Any] = {
        "starts": [b["start"] for b in buckets],
        "loads": passed["loads"],
        "passed": {"measured": passed["measured"], "passed": passed["passed"]},
    }
    if previous_passed is not None:
        out["previousPassed"] = {"measured": previous_passed["measured"], "passed": previous_passed["passed"]}
    out["metrics"] = metrics
    out["pages"] = [by_page[p] for p in paths]
    out["countries"] = [by_country[c] for c in codes]
    return out

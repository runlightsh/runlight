using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Runlight.Store;

namespace Runlight;

/// <summary>The Core Web Vitals report, as vitals.ts makes it.</summary>
public static class Vitals
{
    /// <summary>
    /// Google's bands for each vital: good at or under the first number, poor over the second, and needing
    /// improvement between. Times in milliseconds, layout shift in thousandths.
    /// </summary>
    public static readonly IReadOnlyDictionary<string, (long Good, long Poor)> Bands = new Dictionary<string, (long Good, long Poor)>(StringComparer.Ordinal)
    {
        ["lcp"] = (2500, 4000),
        ["inp"] = (200, 500),
        ["cls"] = (100, 250),
        ["fcp"] = (1800, 3000),
        ["ttfb"] = (800, 1800),
    };

    /// <summary>How many pages the report lists, the most measured first.</summary>
    private const int Pages = 10;

    /// <summary>
    /// How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar holds loads
    /// of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and FCP 30, and TTFB 27.
    /// </summary>
    private static readonly Dictionary<string, double> BinStep = new(StringComparer.Ordinal)
    {
        ["lcp"] = 250,
        ["inp"] = 25,
        ["cls"] = 12.5,
        ["fcp"] = 150,
        ["ttfb"] = 100,
    };

    /// <summary>The value at a percentile of a histogram of { value, n } rows, sorted or not, or null when it counts none.</summary>
    public static double? Percentile(IEnumerable<JsObject> histogram, double p)
    {
        ArgumentNullException.ThrowIfNull(histogram);
        var sorted = histogram.OrderBy(h => h.Num("value")).ToList();
        double total = sorted.Sum(h => h.Num("n"));
        if (total == 0)
        {
            return null;
        }
        // The nearest-rank percentile: the smallest value that at least p of the loads were at or under.
        double rank = Math.Max(1, Math.Ceiling(p * total));
        double seen = 0;
        foreach (var h in sorted)
        {
            seen += h.Num("n");
            if (seen >= rank)
            {
                return h.Num("value");
            }
        }
        return sorted[^1].Num("value");
    }

    /// <summary>A histogram of { value, n } rows as equal bars { to, n } up to half again past the poor line (see BinStep).</summary>
    public static List<JsObject> Binned(IEnumerable<JsObject> histogram, string metric)
    {
        ArgumentNullException.ThrowIfNull(histogram);
        double step = BinStep[metric];
        int count = (int)Js.Round(Bands[metric].Poor * 1.5 / step);
        var counts = new double[count];
        foreach (var h in histogram)
        {
            counts[(int)Math.Min(count - 1, Math.Max(0, Math.Ceiling(h.Num("value") / step) - 1))] += h.Num("n");
        }
        return counts.Select((n, i) => new JsObject { ["to"] = (i + 1) * step, ["n"] = n }).ToList();
    }

    /// <summary>{ n, p50, p75, p90, good, improve, poor } for one vital's histogram.</summary>
    private static JsObject Summary(List<JsObject> histogram, string metric)
    {
        double n = histogram.Sum(h => h.Num("n"));
        var (good, poor) = Bands[metric];
        double goodN = histogram.Where(h => h.Num("value") <= good).Sum(h => h.Num("n"));
        double poorN = histogram.Where(h => h.Num("value") > poor).Sum(h => h.Num("n"));
        return new JsObject
        {
            ["n"] = n,
            ["p50"] = Percentile(histogram, 0.5),
            ["p75"] = Percentile(histogram, 0.75),
            ["p90"] = Percentile(histogram, 0.9),
            ["good"] = n != 0 ? goodN / n : 0.0,
            ["improve"] = n != 0 ? (n - goodN - poorN) / n : 0.0,
            ["poor"] = n != 0 ? poorN / n : 0.0,
        };
    }

    private static JsObject Unmeasured(JsObject row)
    {
        var output = row.Clone();
        foreach (string metric in SqlStore.VitalMetrics)
        {
            output[metric] = null;
        }
        return output;
    }

    /// <summary>
    /// The Core Web Vitals report for a range: { starts, loads, passed, previousPassed?, metrics, pages, countries },
    /// with each vital's p75 over the compared range when there is one.
    /// </summary>
    public static async Task<JsObject> ReportAsync(SqlStore store, JsObject query, IReadOnlyList<JsObject> buckets, JsObject? compared, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(buckets);
        var passedTask = store.VitalsPassedAsync(query, Bands, cancellationToken);
        var previousPassedTask = compared != null ? store.VitalsPassedAsync(compared, Bands, cancellationToken) : null;
        var pagesTask = store.VitalsPagesAsync(query, Pages, cancellationToken);
        var placesTask = store.VitalsCountriesAsync(query, Pages, cancellationToken);
        var passed = await passedTask.ConfigureAwait(false);
        var previousPassed = previousPassedTask != null ? await previousPassedTask.ConfigureAwait(false) : null;
        var pages = await pagesTask.ConfigureAwait(false);
        var places = await placesTask.ConfigureAwait(false);
        var paths = pages.Select(p => p.Str("path")!).ToList();
        var codes = places.Select(c => c.Str("country")!).ToList();
        var byPage = new Dictionary<string, JsObject>(StringComparer.Ordinal);
        foreach (var p in pages)
        {
            byPage[p.Str("path")!] = Unmeasured(p);
        }
        var byCountry = new Dictionary<string, JsObject>(StringComparer.Ordinal);
        foreach (var c in places)
        {
            byCountry[c.Str("country")!] = Unmeasured(c);
        }
        var metrics = new JsObject();
        foreach (string metric in SqlStore.VitalMetrics)
        {
            var rowsTask = store.VitalsHistogramAsync(query, metric, buckets, null, cancellationToken);
            var earlierTask = compared != null ? store.VitalsHistogramAsync(compared, metric, null, null, cancellationToken) : null;
            var perPageTask = store.VitalsHistogramAsync(query, metric, null, paths, cancellationToken);
            var perCountryTask = store.VitalsCountryHistogramAsync(query, metric, codes, cancellationToken);
            var rows = await rowsTask.ConfigureAwait(false);
            var earlier = earlierTask != null ? await earlierTask.ConfigureAwait(false) : null;
            var perPage = await perPageTask.ConfigureAwait(false);
            var perCountry = await perCountryTask.ConfigureAwait(false);
            var at = buckets.Select((_, i) => rows.Where(r => r.Num("i") == i).ToList()).ToList();
            var summary = Summary(rows, metric);
            summary["bins"] = Binned(rows, metric).Cast<object?>().ToList();
            summary["series"] = new JsObject
            {
                ["p50"] = at.Select(h => (object?)Percentile(h, 0.5)).ToList(),
                ["p75"] = at.Select(h => (object?)Percentile(h, 0.75)).ToList(),
                ["p90"] = at.Select(h => (object?)Percentile(h, 0.9)).ToList(),
            };
            if (earlier != null)
            {
                summary["previous"] = Percentile(earlier, 0.75);
            }
            metrics[metric] = summary;
            foreach (string path in paths)
            {
                byPage[path][metric] = Percentile(perPage.Where(r => r.Str("path") == path), 0.75);
            }
            foreach (string code in codes)
            {
                byCountry[code][metric] = Percentile(perCountry.Where(r => r.Str("country") == code), 0.75);
            }
        }
        var report = new JsObject
        {
            ["starts"] = buckets.Select(b => b.Get("start")).ToList(),
            ["loads"] = passed.Get("loads"),
            ["passed"] = new JsObject { ["measured"] = passed.Get("measured"), ["passed"] = passed.Get("passed") },
        };
        if (previousPassed != null)
        {
            report["previousPassed"] = new JsObject { ["measured"] = previousPassed.Get("measured"), ["passed"] = previousPassed.Get("passed") };
        }
        report["metrics"] = metrics;
        report["pages"] = paths.Select(p => (object?)byPage[p]).ToList();
        report["countries"] = codes.Select(c => (object?)byCountry[c]).ToList();
        return report;
    }
}

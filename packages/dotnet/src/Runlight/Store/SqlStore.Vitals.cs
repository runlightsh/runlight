using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Runlight.Db;

namespace Runlight.Store;

public sealed partial class SqlStore
{
    /// <summary>The Core Web Vitals Runlight keeps, as their columns are named.</summary>
    public static readonly IReadOnlyList<string> VitalMetrics = ["lcp", "inp", "cls", "fcp", "ttfb"];

    /// <summary>A vital's name goes into SQL as a column, so it is only ever one of these.</summary>
    private static void CheckMetric(string metric)
    {
        if (!VitalMetrics.Contains(metric))
        {
            throw new ArgumentOutOfRangeException(nameof(metric), "Unknown vital \"" + metric + "\"");
        }
    }

    /// <summary>
    /// A page load's Core Web Vitals, a VitalsRow { site, ts, session, pageview, path, lcp, inp, cls, fcp, ttfb }.
    /// A later report for the same page load, sent when the page is hidden again, replaces the measurements and
    /// keeps the first's time, so a page load is one row and counts once.
    /// </summary>
    public Task InsertVitalsAsync(JsObject row, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(row);
        return Db.RunAsync(
            Sql.Upsert(Dialect, "rl_vitals", ["site", "ts", "session", "pageview", "path", "lcp", "inp", "cls", "fcp", "ttfb"], ["site", "pageview"], ["lcp", "inp", "cls", "fcp", "ttfb"]),
            A(row.Get("site"), row.Get("ts"), row.Get("session"), row.Get("pageview"), Clip(row.Get("path"), 1000), row.Get("lcp"), row.Get("inp"), row.Get("cls"), row.Get("fcp"), row.Get("ttfb")),
            cancellationToken);
    }

    /// <summary>
    /// Where a vitals report reads from: the site's rows in the range, and with filters, only those of the visits
    /// they pick (see VisitScope). A page filter narrows to that page's loads, as it narrows pageviews.
    /// </summary>
    private SqlPart VitalsScope(JsObject query)
    {
        string site = query.Str("site")!;
        string sql = "e.site = ? AND e.ts >= ? AND e.ts < ?";
        var parameters = new List<object?> { site, query.Get("from"), query.Get("to") };
        var filters = Sql.Filters(query);
        if (filters.Count == 0)
        {
            return new SqlPart(sql, parameters);
        }
        long from = query.Long("from") - Sql.EventTailMs;
        long to = query.Long("to");
        var scope = Sql.VisitScope(filters, site, from, to, Dialect);
        var rows = Sql.RowScope(filters, ["page"], Dialect);
        sql += " AND e.session IN (SELECT s.id FROM rl_sessions s WHERE s.site = ? AND s.started_at >= ? AND s.started_at < ? AND " + Sql.IsVisit + scope.Sql + ")" + rows.Sql;
        parameters.AddRange([site, from, to, .. scope.Params, .. rows.Params]);
        return new SqlPart(sql, parameters);
    }

    /// <summary>
    /// How many page loads in the range measured each value of one vital, in each bucket, as the report needs to
    /// find percentiles: the values are rounded when they are stored, so there are few. With
    /// <paramref name="paths"/>, for those pages only, by page instead of by bucket. Rows are { i, path, value, n }.
    /// </summary>
    public async Task<List<JsObject>> VitalsHistogramAsync(JsObject query, string metric, IReadOnlyList<JsObject>? buckets, IReadOnlyList<string>? paths = null, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(query);
        CheckMetric(metric);
        var w = VitalsScope(query);
        // The bucket bounds are numbers the code made, so they go into the statement, which keeps D1's 100 values for filters.
        string bucket = buckets != null && buckets.Count > 1
            ? "CASE " + string.Join(" ", buckets.Select((b, i) => "WHEN e.ts < " + ((long)Math.Truncate(b.Num("end"))).ToString(CultureInfo.InvariantCulture) + " THEN " + i.ToString(CultureInfo.InvariantCulture))) + " ELSE " + (buckets.Count - 1).ToString(CultureInfo.InvariantCulture) + " END"
            : "0";
        bool byPath = paths != null;
        if (paths is { Count: 0 })
        {
            return [];
        }
        var rows = await Db.AllAsync(
            "SELECT " + (byPath ? "e.path" : bucket) + " AS g, e." + metric + " AS value, COUNT(*) AS n FROM rl_vitals e\n       WHERE " + w.Sql + " AND e." + metric + " IS NOT NULL"
                + (byPath ? " AND e.path IN (" + string.Join(", ", paths!.Select(_ => "?")) + ")" : "")
                + "\n       GROUP BY " + (byPath ? "e.path, " : bucket == "0" ? "" : bucket + ", ") + "e." + metric,
            [.. w.Params, .. paths ?? []],
            cancellationToken).ConfigureAwait(false);
        return rows.Select(r => new JsObject
        {
            ["i"] = byPath ? 0.0 : Sql.Num(r.Get("g")),
            ["path"] = byPath ? Sql.S(r.Get("g")) : "",
            ["value"] = Sql.Num(r.Get("value")),
            ["n"] = Sql.Num(r.Get("n")),
        }).ToList();
    }

    /// <summary>
    /// Page loads measured in the range, and how many had a good LCP, INP, and CLS all at once: { loads, measured,
    /// passed }. Only loads whose LCP and CLS were both measured count, since other browsers measure neither; one
    /// nobody interacted with has no INP, and passes on it.
    /// </summary>
    public async Task<JsObject> VitalsPassedAsync(JsObject query, IReadOnlyDictionary<string, (long Good, long Poor)> bands, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(query);
        ArgumentNullException.ThrowIfNull(bands);
        var w = VitalsScope(query);
        static string N(long n) => n.ToString(CultureInfo.InvariantCulture);
        var row = await Db.FirstAsync(
            "SELECT COUNT(*) AS loads,\n         SUM(CASE WHEN e.lcp IS NOT NULL AND e.cls IS NOT NULL THEN 1 ELSE 0 END) AS measured,\n         SUM(CASE WHEN e.lcp <= " + N(bands["lcp"].Good) + " AND e.cls <= " + N(bands["cls"].Good) + " AND (e.inp IS NULL OR e.inp <= " + N(bands["inp"].Good) + ") THEN 1 ELSE 0 END) AS passed\n       FROM rl_vitals e WHERE " + w.Sql,
            w.Params,
            cancellationToken).ConfigureAwait(false);
        return new JsObject { ["loads"] = Sql.Num(row?.Get("loads")), ["measured"] = Sql.Num(row?.Get("measured")), ["passed"] = Sql.Num(row?.Get("passed")) };
    }

    /// <summary>The countries with the most measured loads in the range, most first, as { country, loads }. A load's country is its visit's.</summary>
    public async Task<List<JsObject>> VitalsCountriesAsync(JsObject query, int limit, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(query);
        var w = VitalsScope(query);
        var rows = await Db.AllAsync(
            "SELECT s.country AS country, COUNT(*) AS loads FROM rl_vitals e JOIN rl_sessions s ON s.id = e.session\n       WHERE " + w.Sql + " AND s.country <> '' GROUP BY s.country ORDER BY loads DESC, s.country" + TextOrder() + " LIMIT ?",
            [.. w.Params, limit],
            cancellationToken).ConfigureAwait(false);
        return rows.Select(r => new JsObject { ["country"] = Sql.S(r.Get("country")), ["loads"] = Sql.Num(r.Get("loads")) }).ToList();
    }

    /// <summary>How many loads in each of <paramref name="countries"/> measured each value of <paramref name="metric"/>, as { country, value, n }, for their percentiles.</summary>
    public async Task<List<JsObject>> VitalsCountryHistogramAsync(JsObject query, string metric, IReadOnlyList<string> countries, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(query);
        ArgumentNullException.ThrowIfNull(countries);
        CheckMetric(metric);
        if (countries.Count == 0)
        {
            return [];
        }
        var w = VitalsScope(query);
        var rows = await Db.AllAsync(
            "SELECT s.country AS country, e." + metric + " AS value, COUNT(*) AS n FROM rl_vitals e JOIN rl_sessions s ON s.id = e.session\n       WHERE " + w.Sql + " AND e." + metric + " IS NOT NULL AND s.country IN (" + string.Join(", ", countries.Select(_ => "?")) + ")\n       GROUP BY s.country, e." + metric,
            [.. w.Params, .. countries],
            cancellationToken).ConfigureAwait(false);
        return rows.Select(r => new JsObject { ["country"] = Sql.S(r.Get("country")), ["value"] = Sql.Num(r.Get("value")), ["n"] = Sql.Num(r.Get("n")) }).ToList();
    }

    /// <summary>The pages with the most measured loads in the range, most first, as { path, loads }.</summary>
    public async Task<List<JsObject>> VitalsPagesAsync(JsObject query, int limit, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(query);
        var w = VitalsScope(query);
        var rows = await Db.AllAsync(
            "SELECT e.path AS path, COUNT(*) AS loads FROM rl_vitals e WHERE " + w.Sql + " GROUP BY e.path ORDER BY loads DESC, e.path" + TextOrder() + " LIMIT ?",
            [.. w.Params, limit],
            cancellationToken).ConfigureAwait(false);
        return rows.Select(r => new JsObject { ["path"] = Sql.S(r.Get("path")), ["loads"] = Sql.Num(r.Get("loads")) }).ToList();
    }
}

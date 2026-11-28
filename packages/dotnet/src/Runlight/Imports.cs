using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Runlight;

/// <summary>
/// Daily totals imported from another service, such as Plausible, whose exports hold totals rather than
/// visits. The dashboard turns an export into Runlight's own daily totals; here they are checked and held
/// as an import in review, then kept (when they become built days every report reads) or thrown away.
/// A kept import can be taken back later. Only days before the site's first visit here are taken, so
/// nothing is counted twice.
/// </summary>
/// <remarks>
/// An ImportRow is { id, site, source, state, createdAt, keptAt }; an ImportedRollup is { day, dim, value,
/// visitors, visits, pageviews, bounced, duration, engaged, views, scrollSum, scrollN, events }.
/// </remarks>
public static partial class Imports
{
    /// <summary>Where imported totals can come from.</summary>
    public static readonly IReadOnlyList<string> Sources = ["plausible"];

    /// <summary>Rows one request may carry.</summary>
    public const int MaxRows = 50_000;

    /// <summary>The reports a built day keeps: its own totals (""), pages, events, and each visit dimension.</summary>
    private static readonly HashSet<string> Dims = new(["", "page", "event", .. Query.SessionDimensions.Keys], StringComparer.Ordinal);

    private static readonly string[] Metrics = ["visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scrollSum", "scrollN", "events"];

    [GeneratedRegex("^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])\\z", RegexOptions.CultureInvariant)]
    private static partial Regex Day();

    /// <summary>An import as the API shows it, with its days and totals.</summary>
    /// <returns>{ id, source, state, createdAt, keptAt, from, to, days, visitors, visits, pageviews }.</returns>
    public static async Task<JsObject> SummaryAsync(Runlight rl, JsObject row, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(rl);
        ArgumentNullException.ThrowIfNull(row);
        var totals = await rl.Store.ImportTotalsAsync(row.Str("site")!, row.Str("id")!, cancellationToken).ConfigureAwait(false);
        return new JsObject
        {
            ["id"] = row.Get("id"),
            ["source"] = row.Get("source"),
            ["state"] = row.Get("state"),
            ["createdAt"] = row.Get("createdAt"),
            ["keptAt"] = row.Get("keptAt"),
            ["from"] = totals.Get("from"),
            ["to"] = totals.Get("to"),
            ["days"] = totals.Get("days"),
            ["visitors"] = totals.Get("visitors"),
            ["visits"] = totals.Get("visits"),
            ["pageviews"] = totals.Get("pageviews"),
        };
    }

    /// <summary>Starts an import in review. One left in review before is thrown away, since only the newest is reviewed.</summary>
    /// <exception cref="ImportRowsError">For a source Runlight cannot import from.</exception>
    public static async Task<JsObject> StartAsync(Runlight rl, string site, object? source, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(rl);
        if (source is not string name || !Sources.Contains(name, StringComparer.Ordinal))
        {
            string given = source is null or Undefined ? "" : Js.String(source);
            throw new ImportRowsError("Runlight cannot import from " + given, "import_source", new JsObject { ["source"] = given });
        }
        foreach (var old in await rl.Store.ImportsAsync(site, cancellationToken).ConfigureAwait(false))
        {
            if (old.Str("state") == "review")
            {
                await rl.Store.DeleteImportAsync(site, old.Str("id")!, cancellationToken).ConfigureAwait(false);
            }
        }
        var row = new JsObject { ["id"] = Hash.RandomId(), ["site"] = site, ["source"] = name, ["state"] = "review", ["createdAt"] = rl.Now(), ["keptAt"] = null };
        await rl.Store.CreateImportAsync(row, cancellationToken).ConfigureAwait(false);
        return row;
    }

    /// <summary>A real date: the shape, and a day the month has.</summary>
    private static bool IsDay(string day)
    {
        if (!Day().IsMatch(day))
        {
            return false;
        }
        int y = int.Parse(day.AsSpan(0, 4), provider: System.Globalization.CultureInfo.InvariantCulture);
        int m = int.Parse(day.AsSpan(5, 2), provider: System.Globalization.CultureInfo.InvariantCulture);
        int d = int.Parse(day.AsSpan(8, 2), provider: System.Globalization.CultureInfo.InvariantCulture);
        // JavaScript's dates run on the Gregorian rules back past year 1, so year 0 is a leap year too.
        bool leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
        int[] lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
        return d <= lengths[m - 1];
    }

    /// <summary>A row as it was sent, checked, or null when it cannot be taken.</summary>
    private static JsObject? ReadRow(object? raw)
    {
        if (raw is not JsObject r)
        {
            return null;
        }
        if (r.Get("day") is not string day || !IsDay(day))
        {
            return null;
        }
        if (r.Get("dim") is not string dim || !Dims.Contains(dim))
        {
            return null;
        }
        object? value = r.Get("value") ?? "";
        if (value is not string text || text.Length > 1000 || (dim.Length == 0) != (text.Length == 0))
        {
            return null;
        }
        var row = new JsObject { ["day"] = day, ["dim"] = dim, ["value"] = text };
        foreach (string k in Metrics)
        {
            object? v = r.Get(k) ?? 0L;
            if (!Json.TryNumberOf(v, out double n) || !double.IsFinite(n) || Math.Floor(n) != n || n < 0 || n > 1e12)
            {
                return null;
            }
            row[k] = (long)n;
        }
        return row;
    }

    /// <summary>
    /// Adds rows to an import in review, every day sent whole. A day is taken only when it comes before the
    /// site's first visit here and before today, and no other import or built day has it; rows of other days
    /// are left out, and their days counted as skipped.
    /// </summary>
    /// <returns>{ addedDays, skippedDays, rows }.</returns>
    /// <exception cref="ImportRowsError">For a kept import, or rows that are not a day's totals.</exception>
    public static async Task<JsObject> AddRowsAsync(Runlight rl, string site, JsObject row, object? raw, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(rl);
        ArgumentNullException.ThrowIfNull(row);
        if (row.Str("state") != "review")
        {
            throw new ImportRowsError("This import is kept already", "import_kept");
        }
        if (raw is not List<object?> list || list.Count > MaxRows)
        {
            throw new ImportRowsError("Send 0 to " + Js.Str(MaxRows) + " rows at a time", "import_rows_bad", new JsObject { ["row"] = "0" });
        }
        // Two rows for one value of one day are added together, as a day's rows are one total each.
        var rows = new Dictionary<string, JsObject>(StringComparer.Ordinal);
        var order = new List<JsObject>();
        for (int i = 0; i < list.Count; i++)
        {
            var r = ReadRow(list[i]) ?? throw new ImportRowsError("Row " + Js.Str(i) + " is not a day's totals", "import_rows_bad", new JsObject { ["row"] = Js.Str(i) });
            string key = r.Str("day") + "\0" + r.Str("dim") + "\0" + r.Str("value");
            if (rows.TryGetValue(key, out var before))
            {
                foreach (string k in Metrics)
                {
                    before[k] = before.Long(k) + r.Long(k);
                }
            }
            else
            {
                rows[key] = r;
                order.Add(r);
            }
        }
        string timezone = rl.Site(site)!.Str("timezone")!;
        double? first = await rl.Store.FirstSeenAsync(site, cancellationToken).ConfigureAwait(false);
        string today = Time.LocalDate(rl.Now(), timezone);
        string until = first == null ? today : Min(Time.LocalDate((long)first.Value, timezone), today);
        var built = await rl.Store.BuiltDaysAsync(site, cancellationToken).ConfigureAwait(false);
        var taken = await rl.Store.ImportedDaysAsync(site, cancellationToken).ConfigureAwait(false);
        string id = row.Str("id")!;
        var days = order.Select(r => r.Str("day")!).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToList();
        var keep = days.Where(day => string.CompareOrdinal(day, until) < 0 && !built.Contains(day) && (taken.TryGetValue(day, out string? owner) ? owner : id) == id).ToList();
        var kept = new HashSet<string>(keep, StringComparer.Ordinal);
        var chosen = order.Where(r => kept.Contains(r.Str("day")!)).ToList();
        await rl.Store.PutImportDaysAsync(
            site,
            id,
            keep.Select(day => (day, Time.StartOf(day, timezone), Time.StartOf(Time.AddDays(day, 1), timezone))).ToList(),
            chosen,
            cancellationToken).ConfigureAwait(false);
        return new JsObject { ["addedDays"] = (long)keep.Count, ["skippedDays"] = (long)(days.Count - keep.Count), ["rows"] = (long)chosen.Count };
    }

    private static string Min(string a, string b) => string.CompareOrdinal(a, b) < 0 ? a : b;
}

using System;
using System.Collections.Generic;
using System.Linq;
using Runlight.Http;

namespace Runlight;

/// <summary>
/// What the tracker sends, after validation. Anything malformed is dropped. A null number stands
/// for TypeScript's undefined.
/// </summary>
public sealed class Payload
{
    public const int MaxBody = 8 * 1024;

    /// <summary>One engagement ping covers at most the 30 minutes a session can idle.</summary>
    private const long MaxEngagedMs = 30 * 60 * 1000;

    private const int MaxProps = 30;

    /// <summary>"pageview", "event", "engagement", or "vitals".</summary>
    public required string Kind { get; init; }

    public required string Site { get; init; }

    public required Url Url { get; init; }

    public required string Referrer { get; init; }

    public required string Title { get; init; }

    public long? ScreenWidth { get; init; }

    public long? ScreenHeight { get; init; }

    public required string Language { get; init; }

    public required string Name { get; init; }

    /// <summary>An event's properties, in JavaScript's key order, or null.</summary>
    public JsObject? Props { get; init; }

    public required string PageviewId { get; init; }

    public long EngagedMs { get; init; }

    public long? Scroll { get; init; }

    /// <summary>
    /// A page's Core Web Vitals on a "vitals" hit, as they are stored: { lcp, inp, cls, fcp, ttfb }, times in
    /// milliseconds and layout shift in thousandths, each rounded (see <see cref="RoundVital"/>), or null when the
    /// browser could not measure it. INP is null on a page nobody interacted with. Null on every other kind of hit.
    /// </summary>
    public JsObject? Vitals { get; init; }

    /// <summary>No page takes a minute to paint; anything longer is a clock that jumped, and is dropped.</summary>
    private const double MaxVitalMs = 60_000;

    /// <summary>
    /// A time as it is kept: rounded up to 10 ms, or 100 ms past ten seconds. Up, so a value never grades better
    /// than it was: Google's lines all fall on a step, and 2501 ms is kept as 2510, over the 2500 line, where
    /// rounding to the nearest would keep it as 2500, good. The steps keep the values a report sorts through few.
    /// </summary>
    public static long RoundVital(double ms)
    {
        double step = ms <= 10_000 ? 10 : 100;
        return (long)(Math.Ceiling(ms / step) * step);
    }

    /// <summary>
    /// Layout shift in thousandths, rounded up for the same reason: to one thousandth up to 1, then to ten, up
    /// to 10. Google's lines (0.1 and 0.25) fall on a step.
    /// </summary>
    public static long RoundShift(double score)
    {
        // In whole ten-thousandths first, as the tracker sends it, so 0.07 is 700 and not 70.00000000000001 thousandths.
        double tenThousandths = Js.Round(Math.Min(10, score) * 10_000);
        return tenThousandths <= 10_000 ? (long)Math.Ceiling(tenThousandths / 10) : (long)(Math.Ceiling(tenThousandths / 100) * 10);
    }

    private static JsObject? VitalsOf(object? value)
    {
        if (value is not JsObject v)
        {
            return null;
        }
        static object? Ms(object? x) => Json.TryNumberOf(x, out double n) && double.IsFinite(n) && n >= 0 && n <= MaxVitalMs ? RoundVital(n) : null;
        object? shift = Json.TryNumberOf(v.Get("c"), out double c) && double.IsFinite(c) && c >= 0 ? RoundShift(c) : null;
        var output = new JsObject { ["lcp"] = Ms(v.Get("l")), ["inp"] = Ms(v.Get("i")), ["cls"] = shift, ["fcp"] = Ms(v.Get("f")), ["ttfb"] = Ms(v.Get("t")) };
        return output.Any(pair => pair.Value != null) ? output : null;
    }

    /// <summary>A string as it came, cut to <paramref name="max"/> UTF-16 units: for a URL, which the parser then encodes.</summary>
    private static string Str(object? value, int max) => value is string s ? Js.WellFormed(Js.Slice(s, 0, max)) : "";

    /// <summary>
    /// Text as every database can keep it: without U+0000, which Postgres refuses, and with half a surrogate pair
    /// (which is no character) as U+FFFD.
    /// </summary>
    public static string Tidy(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        return Js.WellFormed(text.Contains('\0', StringComparison.Ordinal) ? text.Replace("\0", "", StringComparison.Ordinal) : text);
    }

    /// <summary>Tidied text cut to <paramref name="max"/> characters (code points), so a character such as an emoji is never cut in half.</summary>
    public static string CleanText(string text, int max)
    {
        string clean = Tidy(text);
        if (clean.Length <= max)
        {
            return clean;
        }
        // Every surrogate left is one of a pair, so a pair is one character and is kept or left whole.
        int end = 0;
        for (int count = 0; end < clean.Length && count < max; count++)
        {
            end += char.IsHighSurrogate(clean[end]) ? 2 : 1;
        }
        return clean[..end];
    }

    /// <summary>A string the tracker sent, as it is stored.</summary>
    private static string Stored(object? value, int max) => value is string s ? CleanText(s, max) : "";

    private static long? Int(object? value, long min, long max)
    {
        if (!Json.TryNumberOf(value, out double n) || !double.IsFinite(n))
        {
            return null;
        }
        return (long)Math.Min(max, Math.Max(min, Js.Round(n)));
    }

    /// <summary>The events the tracker sends on its own for a link that was followed, each with the link as <c>url</c>.</summary>
    private static readonly HashSet<string> LinkEvents = new(StringComparer.Ordinal) { "Outbound link", "File download" };

    /// <summary>
    /// An automatic link event's <c>url</c> without its query string or fragment, as page paths are kept, since tokens
    /// and email addresses ride in them. Done here rather than in the tracker, which has no bytes to spare, and so a
    /// tracker cached from before is held to it too.
    /// </summary>
    private static JsObject? LinkProps(string name, JsObject? given)
    {
        if (given == null || !LinkEvents.Contains(name) || given.Get("url") is not string url)
        {
            return given;
        }
        int cut = url.IndexOfAny(['?', '#']);
        if (cut >= 0)
        {
            given["url"] = url[..cut];
        }
        return given;
    }

    private static JsObject? PropsOf(object? value)
    {
        if (value is not JsObject o)
        {
            return null;
        }
        var output = new JsObject();
        int count = 0;
        foreach (var (key, raw) in o)
        {
            if (count >= MaxProps)
            {
                break;
            }
            string k = CleanText(Js.Trim(Tidy(key)), 60);
            if (k.Length == 0)
            {
                continue;
            }
            string text;
            if (raw is string s)
            {
                text = CleanText(s, 500);
            }
            else if (Json.TryNumberOf(raw, out double n) && double.IsFinite(n))
            {
                text = Js.String(n);
            }
            else if (raw is bool b)
            {
                text = b ? "true" : "false";
            }
            else
            {
                continue;
            }
            // A prop named __proto__ is kept like any other rather than lost.
            output.Set(k, text);
            count++;
        }
        return count == 0 ? null : output;
    }

    /// <summary>A tracker body read and checked, or null when anything about it is malformed.</summary>
    public static Payload? ParsePayload(string text)
    {
        if (text.Length > MaxBody)
        {
            return null;
        }
        if (!Json.TryParse(text, out object? parsed, Json.MaxPayloadDepth) || parsed is not JsObject body)
        {
            return null;
        }

        object? kind = body.Get("k");
        if (kind is not ("pageview" or "event" or "engagement" or "vitals"))
        {
            return null;
        }
        string k = (string)kind;

        var url = Url.Parse(Str(body.Get("u"), 2048));
        if (url == null || (url.Protocol != "http:" && url.Protocol != "https:"))
        {
            return null;
        }

        string name = Js.Trim(Stored(body.Get("n"), 120));
        if (k == "event" && name.Length == 0)
        {
            return null;
        }

        string pageviewId = Str(body.Get("i"), 32);
        foreach (char c in pageviewId)
        {
            if (!char.IsAsciiLetterOrDigit(c))
            {
                return null;
            }
        }
        if ((k == "engagement" || k == "vitals") && pageviewId.Length == 0)
        {
            return null;
        }
        var measured = k == "vitals" ? VitalsOf(body.Get("v")) : null;
        if (k == "vitals" && measured == null)
        {
            return null;
        }

        return new Payload
        {
            Kind = k,
            Site = Stored(body.Get("s"), 64),
            Url = url,
            Referrer = Str(body.Get("r"), 2048),
            Title = Stored(body.Get("t"), 500),
            ScreenWidth = Int(body.Get("w"), 0, 20000),
            ScreenHeight = Int(body.Get("h"), 0, 20000),
            Language = Stored(body.Get("l"), 35),
            Name = name,
            Props = k == "event" ? LinkProps(name, PropsOf(body.Get("p"))) : null,
            PageviewId = pageviewId,
            EngagedMs = k == "engagement" ? Int(body.Get("e"), 0, MaxEngagedMs) ?? 0 : 0,
            Scroll = Int(body.Get("d"), 0, 100),
            Vitals = measured,
        };
    }
}

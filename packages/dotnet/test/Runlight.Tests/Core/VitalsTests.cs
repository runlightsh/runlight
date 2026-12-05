using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Runlight.Http;
using Xunit;
using static Runlight.Tests.Fixtures;

namespace Runlight.Tests.Core;

/// <summary>Core Web Vitals, as vitals.test.ts tries them: the payload, the report's math, and each store.</summary>
public sealed class VitalsTests : CoreTestCase
{
    private static JsObject V(params (string Key, object? Value)[] pairs)
    {
        var output = new JsObject();
        foreach (var (key, value) in pairs)
        {
            output[key] = value;
        }
        return output;
    }

    private static JsObject Hit(string kind, string url, string id, JsObject? v = null)
    {
        var body = new JsObject { ["k"] = kind, ["u"] = url, ["i"] = id };
        if (v != null)
        {
            body["v"] = v;
        }
        return body;
    }

    private static List<JsObject> Histogram(params (double Value, double N)[] rows) => rows.Select(r => new JsObject { ["value"] = r.Value, ["n"] = r.N }).ToList();

    [Fact]
    public void A_time_is_kept_rounded_up_so_it_never_grades_better_than_it_was()
    {
        // Google's lines all fall on a step, so a value just over one stays over it.
        foreach (var (given, kept) in new (double, long)[] { (0, 0), (2500, 2500), (2501, 2510), (2509.9, 2510), (4001, 4010), (201, 210), (10_000, 10_000), (10_001, 10_100) })
        {
            Assert.Equal(kept, Payload.RoundVital(given));
        }
        // Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
        foreach (var (given, kept) in new (double, long)[] { (0, 0), (0.07, 70), (0.1, 100), (0.1001, 101), (0.25, 250), (0.2501, 251), (1.0001, 1010), (12, 10_000) })
        {
            Assert.Equal(kept, Payload.RoundShift(given));
        }
    }

    [Fact]
    public void A_vitals_hit_needs_its_pageviews_id_and_at_least_one_sane_number()
    {
        static Payload? Parse(string json) => Payload.ParsePayload(json);
        Assert.Equal(
            "{\"lcp\":2510,\"inp\":null,\"cls\":70,\"fcp\":null,\"ttfb\":300}",
            J(Parse("{\"k\":\"vitals\",\"u\":\"https://example.com/\",\"i\":\"pv1\",\"v\":{\"l\":2501,\"c\":0.07,\"t\":300}}")!.Vitals));
        Assert.Null(Parse("{\"k\":\"vitals\",\"u\":\"https://example.com/\",\"i\":\"\",\"v\":{\"l\":1000}}")); // no pageview
        Assert.Null(Parse("{\"k\":\"vitals\",\"u\":\"https://example.com/\",\"i\":\"pv1\",\"v\":{}}")); // nothing measured
        // Nothing sane: text, negative, infinite, past a minute.
        Assert.Null(Parse("{\"k\":\"vitals\",\"u\":\"https://example.com/\",\"i\":\"pv1\",\"v\":{\"l\":\"1000\",\"c\":-1,\"f\":1e400,\"t\":70000}}"));
        Assert.Null(Parse("{\"k\":\"vitals\",\"u\":\"https://example.com/\",\"i\":\"pv1\",\"v\":[1000]}")); // not an object
        // Vitals sent with another kind of hit are not read.
        Assert.Null(Parse("{\"k\":\"pageview\",\"u\":\"https://example.com/\",\"i\":\"pv1\",\"v\":{\"l\":1000}}")!.Vitals);
    }

    [Fact]
    public void Percentiles_are_the_nearest_rank_as_Googles_are_and_bars_break_on_Googles_lines()
    {
        var loads = Histogram((1000, 1), (2000, 1), (3000, 1), (4000, 1));
        Assert.Equal(2000, Vitals.Percentile(loads, 0.5));
        Assert.Equal(3000, Vitals.Percentile(loads, 0.75));
        Assert.Equal(4000, Vitals.Percentile(loads, 0.9));
        Assert.Null(Vitals.Percentile([], 0.75));
        Assert.Equal(100, Vitals.Percentile(Histogram((500, 3), (100, 1)), 0.25)); // sorted before it is read
        foreach (string metric in new[] { "lcp", "inp", "cls", "fcp", "ttfb" })
        {
            var (good, poor) = Vitals.Bands[metric];
            var bins = Vitals.Binned(Histogram((good, 1), (poor, 1)), metric);
            // A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
            Assert.Contains(bins, b => b.Num("to") == good && b.Num("n") == 1);
            Assert.Contains(bins, b => b.Num("to") == poor && b.Num("n") == 1);
            Assert.Equal(poor * 1.5, bins[^1].Num("to")); // bars run to half again past the poor line
        }
        Assert.Equal(2, Vitals.Binned(Histogram((999_999, 2)), "lcp")[^1].Num("n")); // the last bar holds everything past the end
    }

    [Fact]
    public void The_tracker_is_built_twice_and_only_the_build_with_vitals_measures_them()
    {
        Assert.DoesNotContain("layout-shift", Assets.Text("tracker.js"), System.StringComparison.Ordinal);
        Assert.Contains("layout-shift", Assets.Text("tracker-vitals.js"), System.StringComparison.Ordinal);
        Assert.Contains("largest-contentful-paint", Assets.Text("tracker-vitals.js"), System.StringComparison.Ordinal);
    }

    private sealed class Setup(Harness t)
    {
        public Harness T { get; } = t;

        public global::Runlight.Routes Routes { get; } = t.Rl.Routes(new RoutesOptions { Token = "secret" });

        public async Task PatchAsync(JsObject body)
        {
            var answer = await Routes.HandleAsync(new Request(
                "https://example.com/runlight/api/sites/default",
                "PATCH",
                new Headers { ["authorization"] = "Bearer secret", ["content-type"] = "application/json" },
                Json.Stringify(body)));
            Assert.True(answer.Status == 200, answer.Text());
        }

        public async Task<JsObject> GetAsync(string path, Headers? headers = null)
        {
            var answer = await Routes.HandleAsync(new Request("https://example.com/runlight" + path, "GET", headers ?? new Headers { ["authorization"] = "Bearer secret" }, ""));
            Assert.True(answer.Status == 200, answer.Text());
            return (JsObject)Json.Parse(answer.Text())!;
        }

        public async Task<string> ScriptAsync() => (await Routes.HandleAsync(new Request("https://example.com/runlight/s.js", "GET", new Headers(), ""))).Text();

        public async Task<List<JsObject>> RowsAsync() => await T.Store.Db.AllAsync("SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview");
    }

    private static async Task<Setup> SetupAsync(string kind) => new(await Harness.CreateAsync(kind, new SiteOptions { Hostnames = ["example.com"] }));

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task Core_Web_Vitals_are_kept_only_for_a_site_that_measures_them_once_per_page_load(string kind)
    {
        var s = await SetupAsync(kind);
        var t = s.T;
        await t.SendAsync(Hit("pageview", "https://example.com/", "pv1"));
        t.Advance(3_000);
        await t.SendAsync(Hit("vitals", "https://example.com/", "pv1", V(("l", 1200))));
        Assert.Empty(await s.RowsAsync()); // off until it is turned on
        Assert.DoesNotContain("layout-shift", await s.ScriptAsync(), System.StringComparison.Ordinal); // the plain tracker while off
        Assert.Equal("false", J((await s.GetAsync("/api/vitals?period=today")).Get("measuring")));

        await s.PatchAsync(new JsObject { ["vitals"] = true });
        Assert.Equal("true", J(((JsObject)(await s.GetAsync("/api/sites")).Arr("sites")![0]!).Get("vitals")));
        Assert.Contains("layout-shift", await s.ScriptAsync(), System.StringComparison.Ordinal); // the tracker that measures them once on

        long pageviewAt = t.Now - 3_000;
        await t.SendAsync(Hit("vitals", "https://example.com/", "pv1", V(("l", 2501), ("c", 0))));
        t.Advance(60_000);
        // Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
        await t.SendAsync(Hit("vitals", "https://example.com/", "pv1", V(("l", 2501), ("c", 0.12), ("i", 240))));
        // Not for a pageview Runlight never saw.
        await t.SendAsync(Hit("vitals", "https://example.com/", "nopv", V(("l", 900))));
        var rows = await s.RowsAsync();
        Assert.Single(rows);
        Assert.Equal(
            "{\"pageview\":\"pv1\",\"ts\":" + pageviewAt + ",\"lcp\":2510,\"inp\":240,\"cls\":120}",
            J(new JsObject { ["pageview"] = rows[0].Get("pageview"), ["ts"] = (long)Js.Number(rows[0].Get("ts")), ["lcp"] = (long)Js.Number(rows[0].Get("lcp")), ["inp"] = (long)Js.Number(rows[0].Get("inp")), ["cls"] = (long)Js.Number(rows[0].Get("cls")) }));

        await s.PatchAsync(new JsObject { ["vitals"] = false });
        Assert.DoesNotContain("layout-shift", await s.ScriptAsync(), System.StringComparison.Ordinal); // the plain tracker again once off
        Assert.Null(await t.Store.SettingAsync("vitals:default")); // off is no setting at all
    }

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task The_vitals_report_percentiles_grades_the_pass_rate_bars_pages_countries_and_devices(string kind)
    {
        var s = await SetupAsync(kind);
        var t = s.T;
        await s.PatchAsync(new JsObject { ["vitals"] = true });
        var loads = new (string Id, string Path, string Country, JsObject V)[]
        {
            ("a", "/", "GB", V(("l", 1000), ("i", 100), ("c", 0.01), ("f", 800), ("t", 200))),
            ("b", "/", "GB", V(("l", 2000), ("c", 0.05), ("f", 900), ("t", 300))),
            ("c", "/slow", "US", V(("l", 3000), ("i", 300), ("c", 0.2), ("f", 2000), ("t", 900))),
            ("d", "/slow", "US", V(("l", 5000), ("i", 600), ("c", 0.3), ("f", 3500), ("t", 2000))),
        };
        foreach (var (id, path, country, v) in loads)
        {
            string? ua = id == "d" ? Harness.SafariIphone : null;
            string ip = "203.0.113." + (int)id[0];
            await t.SendAsync(Hit("pageview", "https://example.com" + path, id), ua, ip, new Dictionary<string, string> { ["x-vercel-ip-country"] = country });
            await t.SendAsync(Hit("vitals", "https://example.com" + path, id, v), ua, ip);
            t.Advance(1_000);
        }
        var report = await s.GetAsync("/api/vitals?period=today&compare=off");
        var metrics = report.Obj("metrics")!;
        var lcp = metrics.Obj("lcp")!;
        Assert.Equal(4, report.Num("loads"));
        Assert.Equal("[2000,3000,5000,4]", J(new List<object?> { lcp.Get("p50"), lcp.Get("p75"), lcp.Get("p90"), lcp.Get("n") }));
        Assert.Equal("[0.5,0.25,0.25]", J(new List<object?> { lcp.Get("good"), lcp.Get("improve"), lcp.Get("poor") }));
        Assert.Equal(3, metrics.Obj("inp")!.Num("n")); // INP only where someone interacted
        Assert.Equal(200, metrics.Obj("cls")!.Num("p75"));
        // Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
        Assert.Equal("{\"measured\":4,\"passed\":2}", J(report.Get("passed")));
        Assert.Equal(4, lcp.Arr("bins")!.Cast<JsObject>().Sum(b => b.Num("n")));
        Assert.Equal("[[\"/\",2,2000],[\"/slow\",2,5000]]", J(report.Arr("pages")!.Cast<JsObject>().Select(p => (object?)new List<object?> { p.Get("path"), p.Get("loads"), p.Get("lcp") }).ToList()));
        Assert.Equal("[[\"GB\",2,2000],[\"US\",2,5000]]", J(report.Arr("countries")!.Cast<JsObject>().Select(c => (object?)new List<object?> { c.Get("country"), c.Get("loads"), c.Get("lcp") }).ToList()));
        var phones = await s.GetAsync("/api/vitals?period=today&compare=off&filter=device:is:mobile");
        Assert.Equal("[1,5000]", J(new List<object?> { phones.Get("loads"), phones.Obj("metrics")!.Obj("lcp")!.Get("p75") }));
        var slow = await s.GetAsync("/api/vitals?period=today&compare=off&filter=page:is:/slow");
        Assert.Equal("[2,3000]", J(new List<object?> { slow.Get("loads"), slow.Obj("metrics")!.Obj("lcp")!.Get("p50") }));
    }

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task Vitals_go_with_retention_and_with_their_site(string kind)
    {
        var s = await SetupAsync(kind);
        var t = s.T;
        await s.PatchAsync(new JsObject { ["vitals"] = true });
        await t.SendAsync(Hit("pageview", "https://example.com/", "old"));
        await t.SendAsync(Hit("vitals", "https://example.com/", "old", V(("l", 1000))));
        long cutoff = t.Now + 1;
        t.Advance(DAY);
        await t.SendAsync(Hit("pageview", "https://example.com/", "new"), ip: "198.51.100.9");
        await t.SendAsync(Hit("vitals", "https://example.com/", "new", V(("l", 1000))), ip: "198.51.100.9");
        await t.Store.DropBeforeAsync("default", cutoff);
        Assert.Equal("[\"new\"]", J((await s.RowsAsync()).Select(r => r.Get("pageview")).ToList()));
        await t.Store.DeleteSiteAsync("default");
        Assert.Empty(await s.RowsAsync());
    }

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task Realtime_names_cities_only_when_asked_and_never_to_a_share_link(string kind)
    {
        var s = await SetupAsync(kind);
        var t = s.T;
        await t.SendAsync(Hit("pageview", "https://example.com/", "rt1"), headers: new Dictionary<string, string> { ["x-vercel-ip-country"] = "CA", ["x-vercel-ip-country-region"] = "ON", ["x-vercel-ip-city"] = "Toronto" });
        Assert.False((await s.GetAsync("/api/realtime")).Has("cities"));
        var live = await s.GetAsync("/api/realtime?cities=1");
        Assert.Equal("[{\"country\":\"CA\",\"region\":\"CA-ON\",\"city\":\"Toronto\",\"visitors\":1}]", J(live.Get("cities")));
        Assert.Equal("[{\"value\":\"desktop\",\"visitors\":1}]", J(live.Get("devices")));
        Assert.Equal("Chrome", ((JsObject)live.Arr("recent")![0]!).Get("browser"));
        // A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
        var made = await s.Routes.HandleAsync(new Request("https://example.com/runlight/api/shares", "POST", new Headers { ["authorization"] = "Bearer secret", ["content-type"] = "application/json" }, "{}"));
        string share = ((JsObject)Json.Parse(made.Text())!).Obj("share")!.Str("id")!;
        var shared = await s.GetAsync("/api/realtime?cities=1", new Headers { ["x-runlight-share"] = share });
        Assert.Equal(1, shared.Num("visitors"));
        Assert.Equal("[]", J(shared.Get("recent")));
        Assert.False(shared.Has("cities"));
        // Vitals are a share link's to read, as the other reports are.
        Assert.Equal(200, (await s.Routes.HandleAsync(new Request("https://example.com/runlight/api/vitals?period=today", "GET", new Headers { ["x-runlight-share"] = share }, ""))).Status);
    }
}

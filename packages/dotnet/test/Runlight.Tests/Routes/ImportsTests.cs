using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Runlight.Tests.Core;
using Xunit;
using static Runlight.Tests.Routes.Make;

namespace Runlight.Tests.Routes;

/// <summary>Daily totals imported from another service, as imports.test.ts tests them on every store that keeps rollups.</summary>
public sealed class ImportsTests : RoutesTestCase
{
    /// <summary>A day's totals as the dashboard sends them, with the numbers not given at zero.</summary>
    private static JsObject Row(string day, string dim, string value, JsObject? numbers = null)
    {
        var row = new JsObject
        {
            ["day"] = day,
            ["dim"] = dim,
            ["value"] = value,
            ["visitors"] = 0L,
            ["visits"] = 0L,
            ["pageviews"] = 0L,
            ["bounced"] = 0L,
            ["duration"] = 0L,
            ["engaged"] = 0L,
            ["views"] = 0L,
            ["scrollSum"] = 0L,
            ["scrollN"] = 0L,
            ["events"] = 0L,
        };
        return numbers == null ? row : row.With(numbers);
    }

    /// <summary>Three days of September as Plausible would have counted them.</summary>
    private static List<object?> September() =>
    [
        Row("2026-09-01", "", "", new() { ["visitors"] = 10L, ["visits"] = 12L, ["pageviews"] = 30L, ["bounced"] = 4L, ["duration"] = 600_000L }),
        Row("2026-09-01", "source", "Google", new() { ["visitors"] = 6L, ["visits"] = 7L, ["pageviews"] = 20L, ["bounced"] = 2L, ["duration"] = 400_000L }),
        Row("2026-09-01", "page", "/", new() { ["visitors"] = 8L, ["visits"] = 9L, ["pageviews"] = 13L, ["engaged"] = 90_000L, ["views"] = 6L }),
        Row("2026-09-01", "event", "Signup", new() { ["visitors"] = 2L, ["events"] = 3L }),
        Row("2026-09-02", "", "", new() { ["visitors"] = 5L, ["visits"] = 6L, ["pageviews"] = 9L, ["bounced"] = 2L, ["duration"] = 120_000L }),
        Row("2026-09-02", "source", "Google", new() { ["visitors"] = 1L, ["visits"] = 1L, ["pageviews"] = 2L, ["bounced"] = 0L, ["duration"] = 10_000L }),
        Row("2026-10-20", "", "", new() { ["visitors"] = 99L, ["visits"] = 99L, ["pageviews"] = 99L }),
    ];

    private static JsObject Rows(IEnumerable<object?> rows) => new() { ["rows"] = rows.ToList() };

    private sealed class Api(Harness t)
    {
        private readonly global::Runlight.Routes _routes = t.Rl.Routes(new RoutesOptions { Token = "secret" });

        public async Task<(int Status, JsObject Body)> CallAsync(string method, string path, object? body = null)
        {
            var response = await _routes.HandleAsync(Owner("/runlight" + path, method, body ?? (method == "POST" || method == "PATCH" ? new JsObject() : null)));
            return (response.Status, Obj(response));
        }

        public async Task<JsObject> StatsAsync(string from, string to) =>
            (await CallAsync("GET", "/api/stats?from=" + from + "&to=" + to + "&compare=off")).Body.Obj("stats")!;

        public async Task<List<object?>> BreakdownAsync(string from, string to, string dimension) =>
            (await CallAsync("GET", "/api/breakdown?from=" + from + "&to=" + to + "&dimension=" + dimension)).Body.Arr("rows")!;
    }

    private static async Task<(Harness T, Api Api)> SetupAsync(string kind)
    {
        var t = await Harness.CreateAsync(kind, new SiteOptions { Hostnames = ["example.com"], Timezone = "UTC" });
        return (t, new Api(t));
    }

    private static string J(object? value) => Json.Stringify(value);

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task Imported_daily_totals_are_reviewed_then_kept_then_shown_then_rolled_back(string kind)
    {
        var (t, api) = await SetupAsync(kind);
        var september = September();
        // The site's first visit here, on October 6th: imported days must come before it.
        await t.SendAsync(new JsObject { ["k"] = "pageview", ["u"] = "https://example.com/", ["i"] = "own1" });

        Assert.Equal("{\"imports\":[]}", J((await api.CallAsync("GET", "/api/imports")).Body));
        Assert.Equal("import_source", (await api.CallAsync("POST", "/api/imports", new JsObject { ["source"] = "umami" })).Body.Str("code"));
        var started = await api.CallAsync("POST", "/api/imports", new JsObject { ["source"] = "plausible" });
        Assert.Equal(201, started.Status);
        var summary = started.Body.Obj("import")!;
        string id = summary.Str("id")!;
        Assert.Matches("^[a-f0-9]{24}$", id);
        Assert.Equal(
            "{\"id\":\"\",\"source\":\"plausible\",\"state\":\"review\",\"createdAt\":0,\"keptAt\":null,\"from\":\"\",\"to\":\"\",\"days\":0,\"visitors\":0,\"visits\":0,\"pageviews\":0}",
            J(summary.With(new JsObject { ["id"] = "", ["createdAt"] = 0L })));

        // A bad row refuses the whole request and says which.
        var bad = await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows([september[0], ((JsObject)september[1]!).With(new JsObject { ["visits"] = -1L })]));
        Assert.Equal((400, "import_rows_bad", "{\"row\":\"1\"}"), (bad.Status, bad.Body.Str("code"), J(bad.Body.Get("params"))));
        Assert.Equal("import_rows_bad", (await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows([Row("2026-02-30", "", "")]))).Body.Str("code"));
        Assert.Equal("import_rows_bad", (await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows([Row("2026-09-01", "page", "")]))).Body.Str("code"));
        Assert.Equal("import_rows_bad", (await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows([Row("2026-09-01", "nonsense", "x")]))).Body.Str("code"));

        // The day after the first visit here is left out, so nothing is counted twice.
        Assert.Equal("{\"addedDays\":2,\"skippedDays\":1,\"rows\":6}", J((await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows(september))).Body));
        // Sending a day again replaces it.
        Assert.Equal("{\"addedDays\":1,\"skippedDays\":0,\"rows\":2}", J((await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows(september.Skip(4).Take(2)))).Body));

        var review = (await api.CallAsync("GET", "/api/imports/" + id)).Body;
        Assert.Equal(
            "{\"id\":\"" + id + "\",\"source\":\"plausible\",\"state\":\"review\",\"createdAt\":0,\"keptAt\":null,\"from\":\"2026-09-01\",\"to\":\"2026-09-02\",\"days\":2,\"visitors\":15,\"visits\":18,\"pageviews\":39}",
            J(review.Obj("import")!.With(new JsObject { ["createdAt"] = 0L })));
        Assert.Equal("[{\"month\":\"2026-09\",\"visitors\":15,\"visits\":18,\"pageviews\":39}]", J(review.Get("months")));
        // In review, no report shows it.
        Assert.Equal(0, (await api.StatsAsync("2026-09-01", "2026-09-30")).Num("visitors"));

        var kept = (await api.CallAsync("POST", "/api/imports/" + id + "/keep")).Body.Obj("import")!;
        Assert.Equal("kept", kept.Str("state"));
        Assert.Equal(t.Now, kept.Num("keptAt"));
        Assert.Equal(409, (await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows(september.Take(1)))).Status);
        var shown = await api.StatsAsync("2026-09-01", "2026-09-30");
        Assert.Equal((15d, 18d, 39d), (shown.Num("visitors"), shown.Num("visits"), shown.Num("pageviews")));
        var sources = await api.BreakdownAsync("2026-09-01", "2026-09-30", "source");
        Assert.Equal("[[\"Google\",7]]", J(sources.Select(r => (object?)new List<object?> { ((JsObject)r!).Get("value"), ((JsObject)r!).Get("visitors") }).ToList()));
        // A range reaching past the import adds the site's own visits to it.
        Assert.Equal(16, (await api.StatsAsync("2026-09-01", "2026-10-06")).Num("visitors"));

        Assert.Equal("{\"ok\":true}", J((await api.CallAsync("DELETE", "/api/imports/" + id)).Body));
        Assert.Equal(0, (await api.StatsAsync("2026-09-01", "2026-09-30")).Num("visitors"));
        Assert.Equal("{\"imports\":[]}", J((await api.CallAsync("GET", "/api/imports")).Body));
        Assert.Equal(404, (await api.CallAsync("GET", "/api/imports/" + id)).Status);
    }

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task Kept_days_stay_through_what_builds_days_again_and_retention_takes_them_as_it_takes_visits(string kind)
    {
        var (t, api) = await SetupAsync(kind);
        var september = September();
        await t.SendAsync(new JsObject { ["k"] = "pageview", ["u"] = "https://example.com/", ["i"] = "own1" });
        string id = (await api.CallAsync("POST", "/api/imports", new JsObject { ["source"] = "plausible" })).Body.Obj("import")!.Str("id")!;
        await api.CallAsync("POST", "/api/imports/" + id + "/rows", Rows([.. september.Take(6), Row("2026-09-01", "event", "Join", new() { ["visitors"] = 1L, ["events"] = 1L })]));
        await api.CallAsync("POST", "/api/imports/" + id + "/keep");

        // A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
        await t.Store.ClearRollupsAsync("default");
        await t.Rl.BuildRollupsAsync();
        Assert.Equal(15, (await api.StatsAsync("2026-09-01", "2026-09-30")).Num("visitors"));

        // A click goal renamed takes its imported events along, added to any already under the new name.
        var goal = await api.CallAsync("POST", "/api/goals", new JsObject { ["name"] = "Signup", ["kind"] = "click", ["match"] = "#signup", ["clickBy"] = "selector", ["valueMode"] = "none" });
        Assert.Equal(201, goal.Status);
        var renamed = await api.CallAsync("PATCH", "/api/goals/" + goal.Body.Obj("goal")!.Str("id"), new JsObject { ["name"] = "Join", ["kind"] = "click", ["match"] = "#signup", ["clickBy"] = "selector", ["valueMode"] = "none" });
        Assert.Equal(200, renamed.Status);
        var events = await api.BreakdownAsync("2026-09-01", "2026-09-30", "event");
        Assert.Equal("[[\"Join\",3,4]]", J(events.Select(r => (object?)new List<object?> { ((JsObject)r!).Get("value"), ((JsObject)r!).Get("visitors"), ((JsObject)r!).Get("events") }).ToList()));

        // Keeping visits for six months deletes the September days once October 2027 comes.
        t.Advance(400 * Harness.DAY);
        await t.Rl.UpdateSiteAsync("default", new JsObject { ["retentionMonths"] = 6L });
        await t.Rl.IdleAsync();
        Assert.Equal("{\"imports\":[]}", J((await api.CallAsync("GET", "/api/imports")).Body));
        Assert.Equal(0L, await t.CountAsync("SELECT COUNT(*) AS n FROM rl_import_days"));
    }

    [Theory]
    [MemberData(nameof(Databases.KindData), MemberType = typeof(Databases))]
    public async Task A_new_import_throws_away_one_still_in_review_and_a_kept_day_belongs_to_its_import_alone(string kind)
    {
        var (t, api) = await SetupAsync(kind);
        var september = September();
        string first = (await api.CallAsync("POST", "/api/imports", new JsObject { ["source"] = "plausible" })).Body.Obj("import")!.Str("id")!;
        await api.CallAsync("POST", "/api/imports/" + first + "/rows", Rows(september.Take(2)));
        t.Advance(1000);
        string second = (await api.CallAsync("POST", "/api/imports", new JsObject { ["source"] = "plausible" })).Body.Obj("import")!.Str("id")!;
        Assert.Equal(J(new List<object?> { second }), J(Column((await api.CallAsync("GET", "/api/imports")).Body.Get("imports"), "id")));
        await api.CallAsync("POST", "/api/imports/" + second + "/rows", Rows(september.Take(2)));
        await api.CallAsync("POST", "/api/imports/" + second + "/keep");
        t.Advance(1000);
        string third = (await api.CallAsync("POST", "/api/imports", new JsObject { ["source"] = "plausible" })).Body.Obj("import")!.Str("id")!;
        Assert.Equal("{\"addedDays\":1,\"skippedDays\":1,\"rows\":2}", J((await api.CallAsync("POST", "/api/imports/" + third + "/rows", Rows(september.Take(6)))).Body));
        var imports = (await api.CallAsync("GET", "/api/imports")).Body.Arr("imports")!.Cast<JsObject>().Select(i => (object?)new List<object?> { i.Get("id"), i.Get("state"), i.Get("days") }).ToList();
        Assert.Equal("[[\"" + third + "\",\"review\",1],[\"" + second + "\",\"kept\",1]]", J(imports));
    }

    [Fact]
    public async Task The_routes_refuse_another_method_an_unknown_import_and_a_missing_source()
    {
        var (_, api) = await SetupAsync("sqlite");
        var missing = await api.CallAsync("POST", "/api/imports", new JsObject());
        Assert.Equal("{\"error\":\"Runlight cannot import from \",\"code\":\"import_source\",\"params\":{\"source\":\"\"}}", J(missing.Body));
        Assert.Equal(404, (await api.CallAsync("GET", "/api/imports/0123456789abcdef01234567")).Status);
        Assert.Equal((405, "method_not_allowed"), await Code("PUT", "/api/imports/0123456789abcdef01234567"));
        Assert.Equal((405, "method_not_allowed"), await Code("DELETE", "/api/imports"));
        Assert.Equal((405, "method_not_allowed"), await Code("GET", "/api/imports/0123456789abcdef01234567/keep"));

        async Task<(int, string?)> Code(string method, string path)
        {
            var (status, body) = await api.CallAsync(method, path, method == "PUT" ? new JsObject() : null);
            return (status, body.Str("code"));
        }
    }
}

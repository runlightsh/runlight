package sh.runlight.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import sh.runlight.Fixtures;
import sh.runlight.Js;
import sh.runlight.Json;
import sh.runlight.Routes;
import sh.runlight.Runlight;
import sh.runlight.http.Response;
import sh.runlight.routes.Make;
import sh.runlight.store.Databases;

/** Daily totals imported from another service, as imports.test.ts tests them. */
class ImportsTest {
  static List<String> kinds() {
    return Databases.kinds();
  }

  @AfterEach
  void tearDown() {
    Databases.cleanup();
  }

  /** A day's totals as the dashboard sends them, with the numbers not given at zero. */
  private static Map<String, Object> row(String day, String dim, String value, Object... numbers) {
    Map<String, Object> out = Json.object("day", day, "dim", dim, "value", value);
    for (String k :
        List.of(
            "visitors",
            "visits",
            "pageviews",
            "bounced",
            "duration",
            "engaged",
            "views",
            "scrollSum",
            "scrollN",
            "events")) {
      out.put(k, 0L);
    }
    for (int i = 0; i + 1 < numbers.length; i += 2) {
      out.put((String) numbers[i], numbers[i + 1]);
    }
    return out;
  }

  /** Three days of September as Plausible would have counted them. */
  private static final List<Map<String, Object>> SEPTEMBER =
      List.of(
          row(
              "2026-09-01",
              "",
              "",
              "visitors",
              10L,
              "visits",
              12L,
              "pageviews",
              30L,
              "bounced",
              4L,
              "duration",
              600_000L),
          row(
              "2026-09-01",
              "source",
              "Google",
              "visitors",
              6L,
              "visits",
              7L,
              "pageviews",
              20L,
              "bounced",
              2L,
              "duration",
              400_000L),
          row(
              "2026-09-01",
              "page",
              "/",
              "visitors",
              8L,
              "visits",
              9L,
              "pageviews",
              13L,
              "engaged",
              90_000L,
              "views",
              6L),
          row("2026-09-01", "event", "Signup", "visitors", 2L, "events", 3L),
          row(
              "2026-09-02",
              "",
              "",
              "visitors",
              5L,
              "visits",
              6L,
              "pageviews",
              9L,
              "bounced",
              2L,
              "duration",
              120_000L),
          row(
              "2026-09-02",
              "source",
              "Google",
              "visitors",
              1L,
              "visits",
              1L,
              "pageviews",
              2L,
              "bounced",
              0L,
              "duration",
              10_000L),
          row("2026-10-20", "", "", "visitors", 99L, "visits", 99L, "pageviews", 99L));

  private record Answer(int status, Map<String, Object> body) {}

  private static final class Api {
    final Routes routes;

    Api(Harness t) {
      this.routes = t.rl.routes(new Routes.Options().token("secret"));
    }

    Answer call(String method, String path) {
      return call(method, path, null);
    }

    Answer call(String method, String path, Object body) {
      Response response = routes.handle(Make.owner("/runlight" + path, method, body, "secret"));
      return new Answer(response.status(), Make.body(response));
    }

    Map<String, Object> stats(String from, String to) {
      return Js.map(
          call("GET", "/api/stats?from=" + from + "&to=" + to + "&compare=off")
              .body()
              .get("stats"));
    }

    List<List<Object>> breakdown(String dimension, String... keys) {
      List<List<Object>> out = new ArrayList<>();
      for (Object r :
          Js.list(
              call("GET", "/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=" + dimension)
                  .body()
                  .get("rows"))) {
        List<Object> one = new ArrayList<>();
        for (String k : keys) {
          one.add(Js.get(r, k));
        }
        out.add(one);
      }
      return out;
    }

    String start() {
      return (String)
          Make.dig(
              call("POST", "/api/imports", Json.object("source", "plausible")).body(), "import.id");
    }

    Answer rows(String id, List<Map<String, Object>> rows) {
      return call("POST", "/api/imports/" + id + "/rows", Json.object("rows", rows));
    }
  }

  private static Harness harness(String kind) {
    return new Harness(
        kind,
        new Runlight.Options()
            .site(Json.object("hostnames", List.of("example.com"), "timezone", "UTC")));
  }

  private static Map<String, Object> with(Map<String, Object> base, Object... pairs) {
    Map<String, Object> out = new LinkedHashMap<>(base);
    for (int i = 0; i + 1 < pairs.length; i += 2) {
      out.put((String) pairs[i], pairs[i + 1]);
    }
    return out;
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void importedDailyTotalsAreReviewedThenKeptThenShownThenRolledBack(String kind) {
    Harness t = harness(kind);
    Api api = new Api(t);
    // The site's first visit here, on October 6th: imported days must come before it.
    t.send(Json.object("k", "pageview", "u", "https://example.com/", "i", "own1"));

    Fixtures.assertJson(Json.object("imports", List.of()), api.call("GET", "/api/imports").body());
    assertEquals(
        "import_source",
        api.call("POST", "/api/imports", Json.object("source", "umami")).body().get("code"));
    Answer started = api.call("POST", "/api/imports", Json.object("source", "plausible"));
    assertEquals(201, started.status());
    Map<String, Object> summary = Js.map(started.body().get("import"));
    String id = (String) summary.get("id");
    assertTrue(id.matches("[a-f0-9]{24}"), id);
    Fixtures.assertJson(
        Json.object(
            "id",
            "",
            "source",
            "plausible",
            "state",
            "review",
            "createdAt",
            0L,
            "keptAt",
            null,
            "from",
            "",
            "to",
            "",
            "days",
            0L,
            "visitors",
            0L,
            "visits",
            0L,
            "pageviews",
            0L),
        with(summary, "id", "", "createdAt", 0L));

    // A bad row refuses the whole request and says which.
    Answer bad = api.rows(id, List.of(SEPTEMBER.get(0), with(SEPTEMBER.get(1), "visits", -1L)));
    assertEquals(400, bad.status());
    assertEquals("import_rows_bad", bad.body().get("code"));
    Fixtures.assertJson(Json.object("row", "1"), bad.body().get("params"));
    assertEquals(
        "import_rows_bad", api.rows(id, List.of(row("2026-02-30", "", ""))).body().get("code"));
    assertEquals(
        "import_rows_bad", api.rows(id, List.of(row("2026-09-01", "page", ""))).body().get("code"));
    assertEquals(
        "import_rows_bad",
        api.rows(id, List.of(row("2026-09-01", "nonsense", "x"))).body().get("code"));

    // The day after the first visit here is left out, so nothing is counted twice.
    Fixtures.assertJson(
        Json.object("addedDays", 2L, "skippedDays", 1L, "rows", 6L),
        api.rows(id, SEPTEMBER).body());
    // Sending a day again replaces it.
    Fixtures.assertJson(
        Json.object("addedDays", 1L, "skippedDays", 0L, "rows", 2L),
        api.rows(id, SEPTEMBER.subList(4, 6)).body());

    Map<String, Object> review = api.call("GET", "/api/imports/" + id).body();
    Fixtures.assertJson(
        Json.object(
            "id",
            id,
            "source",
            "plausible",
            "state",
            "review",
            "createdAt",
            0L,
            "keptAt",
            null,
            "from",
            "2026-09-01",
            "to",
            "2026-09-02",
            "days",
            2L,
            "visitors",
            15L,
            "visits",
            18L,
            "pageviews",
            39L),
        with(Js.map(review.get("import")), "createdAt", 0L));
    Fixtures.assertJson(
        List.of(Json.object("month", "2026-09", "visitors", 15L, "visits", 18L, "pageviews", 39L)),
        review.get("months"));
    // In review, no report shows it.
    assertEquals(0L, api.stats("2026-09-01", "2026-09-30").get("visitors"));

    Answer kept = api.call("POST", "/api/imports/" + id + "/keep");
    assertEquals("kept", Make.dig(kept.body(), "import.state"));
    assertEquals(t.now, Make.dig(kept.body(), "import.keptAt"));
    assertEquals(409, api.rows(id, SEPTEMBER.subList(0, 1)).status());
    Map<String, Object> shown = api.stats("2026-09-01", "2026-09-30");
    assertEquals(
        List.of(15L, 18L, 39L),
        List.of(shown.get("visitors"), shown.get("visits"), shown.get("pageviews")));
    assertEquals(List.of(List.of("Google", 7L)), api.breakdown("source", "value", "visitors"));
    // A range reaching past the import adds the site's own visits to it.
    assertEquals(16L, api.stats("2026-09-01", "2026-10-06").get("visitors"));

    Fixtures.assertJson(Json.object("ok", true), api.call("DELETE", "/api/imports/" + id).body());
    assertEquals(0L, api.stats("2026-09-01", "2026-09-30").get("visitors"));
    Fixtures.assertJson(Json.object("imports", List.of()), api.call("GET", "/api/imports").body());
    assertEquals(404, api.call("GET", "/api/imports/" + id).status());
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void keptDaysStayThroughWhatBuildsDaysAgainAndRetentionTakesThemAsItTakesVisits(String kind) {
    Harness t = harness(kind);
    Api api = new Api(t);
    t.send(Json.object("k", "pageview", "u", "https://example.com/", "i", "own1"));
    String id = api.start();
    List<Map<String, Object>> rows = new ArrayList<>(SEPTEMBER.subList(0, 6));
    rows.add(row("2026-09-01", "event", "Join", "visitors", 1L, "events", 1L));
    api.rows(id, rows);
    api.call("POST", "/api/imports/" + id + "/keep");

    // A new timezone and a new way of counting clear every built day, but an imported day
    // cannot be built again.
    t.store().clearRollups("default");
    t.rl.buildRollups();
    assertEquals(15L, api.stats("2026-09-01", "2026-09-30").get("visitors"));

    // A click goal renamed takes its imported events along, added to any already under the new
    // name.
    Answer goal =
        api.call(
            "POST",
            "/api/goals",
            Json.object(
                "name",
                "Signup",
                "kind",
                "click",
                "match",
                "#signup",
                "clickBy",
                "selector",
                "valueMode",
                "none"));
    assertEquals(201, goal.status(), Json.stringify(goal.body()));
    Answer renamed =
        api.call(
            "PATCH",
            "/api/goals/" + Make.dig(goal.body(), "goal.id"),
            Json.object(
                "name",
                "Join",
                "kind",
                "click",
                "match",
                "#signup",
                "clickBy",
                "selector",
                "valueMode",
                "none"));
    assertEquals(200, renamed.status(), Json.stringify(renamed.body()));
    assertEquals(
        List.of(List.of("Join", 3L, 4L)), api.breakdown("event", "value", "visitors", "events"));

    // Keeping visits for six months deletes the September days once October 2027 comes.
    t.advance(400 * Harness.DAY);
    t.rl.updateSite("default", Json.object("retentionMonths", 6L));
    t.rl.idle();
    Fixtures.assertJson(Json.object("imports", List.of()), api.call("GET", "/api/imports").body());
    assertEquals(
        0L,
        t.count(
            "SELECT COUNT(*) AS n FROM rl_rollups WHERE site = ? AND day < ?",
            "default",
            "2026-10-01"));
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void aNewImportThrowsAwayOneStillInReviewAndAKeptDayBelongsToItsImportAlone(String kind) {
    Harness t = harness(kind);
    Api api = new Api(t);
    String first = api.start();
    api.rows(first, SEPTEMBER.subList(0, 2));
    t.advance(1000);
    String second = api.start();
    assertEquals(
        List.of(second), Make.column(api.call("GET", "/api/imports").body().get("imports"), "id"));
    api.rows(second, SEPTEMBER.subList(0, 2));
    api.call("POST", "/api/imports/" + second + "/keep");
    t.advance(1000);
    String third = api.start();
    Fixtures.assertJson(
        Json.object("addedDays", 1L, "skippedDays", 1L, "rows", 2L),
        api.rows(third, SEPTEMBER.subList(0, 6)).body());
    List<Object> listed = new ArrayList<>();
    for (Object i : Js.list(api.call("GET", "/api/imports").body().get("imports"))) {
      listed.add(List.of(Js.get(i, "id"), Js.get(i, "state"), Js.get(i, "days")));
    }
    assertEquals(List.of(List.of(third, "review", 1L), List.of(second, "kept", 1L)), listed);
  }
}

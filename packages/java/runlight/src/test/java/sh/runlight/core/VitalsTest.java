package sh.runlight.core;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static sh.runlight.Fixtures.assertJson;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.function.Function;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.MethodSource;
import sh.runlight.Js;
import sh.runlight.Json;
import sh.runlight.Payload;
import sh.runlight.Routes;
import sh.runlight.Version;
import sh.runlight.Vitals;
import sh.runlight.Vitals.Count;
import sh.runlight.http.Headers;
import sh.runlight.http.Request;
import sh.runlight.http.Response;
import sh.runlight.routes.Make;
import sh.runlight.store.Databases;

/**
 * Core Web Vitals and the live map's cities: the rounding, the hits, the setting, the two trackers,
 * the report, and what realtime says, as vitals.test.ts tests them.
 */
class VitalsTest {
  static List<String> kinds() {
    return Databases.kinds();
  }

  @AfterEach
  void tearDown() {
    Databases.cleanup();
  }

  @Test
  void aTimeIsKeptRoundedUpSoItNeverGradesBetterThanItWas() {
    // Google's lines all fall on a step, so a value just over one stays over it.
    double[][] times = {
      {0, 0},
      {2500, 2500},
      {2501, 2510},
      {2509.9, 2510},
      {4001, 4010},
      {201, 210},
      {10_000, 10_000},
      {10_001, 10_100}
    };
    for (double[] c : times) {
      assertEquals((long) c[1], Payload.roundVital(c[0]), c[0] + " ms");
    }
    // Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
    double[][] shifts = {
      {0, 0},
      {0.07, 70},
      {0.1, 100},
      {0.1001, 101},
      {0.25, 250},
      {0.2501, 251},
      {1.0001, 1010},
      {12, 10_000}
    };
    for (double[] c : shifts) {
      assertEquals((long) c[1], Payload.roundShift(c[0]), "CLS " + c[0]);
    }
  }

  private static Map<String, Object> parse(Object... fields) {
    Map<String, Object> body = Json.object("k", "vitals", "u", "https://example.com/", "i", "pv1");
    body.putAll(Json.object(fields));
    return Payload.parsePayload(Json.stringify(body));
  }

  @Test
  void aVitalsHitNeedsItsPageviewsIdAndAtLeastOneSaneNumber() {
    assertJson(
        Json.object("lcp", 2510, "inp", null, "cls", 70, "fcp", null, "ttfb", 300),
        parse("v", Json.object("l", 2501L, "c", 0.07, "t", 300L)).get("vitals"));
    assertNull(parse("i", "", "v", Json.object("l", 1000L)), "no pageview");
    assertNull(parse("v", Json.object()), "nothing measured");
    assertNull(
        Payload.parsePayload(
            "{\"k\":\"vitals\",\"u\":\"https://example.com/\",\"i\":\"pv1\",\"v\":{\"l\":\"1000\",\"c\":-1,\"f\":1e400,\"t\":70000}}"),
        "nothing sane: text, negative, infinite, past a minute");
    assertNull(parse("v", List.of(1000L)), "not an object");
    // Vitals sent with another kind of hit are not read.
    assertNull(
        Payload.parsePayload(
                Json.stringify(
                    Json.object(
                        "k",
                        "pageview",
                        "u",
                        "https://example.com/",
                        "i",
                        "pv1",
                        "v",
                        Json.object("l", 1000L))))
            .get("vitals"));
  }

  private static List<Count> loads(double... values) {
    List<Count> out = new ArrayList<>();
    for (double v : values) {
      out.add(new Count(v, 1));
    }
    return out;
  }

  @Test
  void percentilesAreTheNearestRankAndBarsBreakOnGooglesLines() {
    List<Count> loads = loads(1000, 2000, 3000, 4000);
    assertEquals(2000L, Vitals.percentile(loads, 0.5));
    assertEquals(3000L, Vitals.percentile(loads, 0.75));
    assertEquals(4000L, Vitals.percentile(loads, 0.9));
    assertNull(Vitals.percentile(List.of(), 0.75));
    assertEquals(
        100L,
        Vitals.percentile(List.of(new Count(500, 3), new Count(100, 1)), 0.25),
        "sorted before it is read");
    for (String metric : List.of("lcp", "inp", "cls", "fcp", "ttfb")) {
      long good = Vitals.VITAL_BANDS.get(metric)[0];
      long poor = Vitals.VITAL_BANDS.get(metric)[1];
      List<Map<String, Object>> bins = Vitals.binned(loads(good, poor), metric);
      // A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
      assertTrue(
          bins.stream()
              .anyMatch(b -> Js.asDouble(b.get("to")) == good && Js.asLong(b.get("n")) == 1),
          metric + ": a bar ends on the good line");
      assertTrue(
          bins.stream()
              .anyMatch(b -> Js.asDouble(b.get("to")) == poor && Js.asLong(b.get("n")) == 1),
          metric + ": a bar ends on the poor line");
      assertEquals(
          poor * 1.5,
          Js.asDouble(bins.get(bins.size() - 1).get("to")),
          metric + ": bars run to half again past the poor line");
    }
    List<Map<String, Object>> far = Vitals.binned(List.of(new Count(999_999, 2)), "lcp");
    assertEquals(
        2L,
        Js.asLong(far.get(far.size() - 1).get("n")),
        "the last bar holds everything past the end");
  }

  @Test
  void theTrackerIsBuiltTwiceAndOnlyTheBuildWithVitalsMeasuresThem() {
    assertFalse(Version.asset("tracker.js").contains("layout-shift"));
    String vitals = Version.asset("tracker-vitals.js");
    assertTrue(vitals.contains("layout-shift") && vitals.contains("largest-contentful-paint"));
  }

  /** A Harness with routes on the token "secret", as helpers.ts's setup() has. */
  private record Setup(Harness t, Routes routes) {
    Setup(String kind) {
      this(new Harness(kind), null);
    }

    Setup(Harness t, Routes routes) {
      this.t = t;
      this.routes = routes != null ? routes : t.rl.routes(new Routes.Options().token("secret"));
    }

    Map<String, Object> get(String path) {
      Response answer = routes.handle(Make.owner("/runlight" + path));
      assertEquals(200, answer.status(), path + " " + answer.text());
      return Make.body(answer);
    }

    void patch(Map<String, Object> body) {
      Response answer =
          routes.handle(Make.owner("/runlight/api/sites/default", "PATCH", body, "secret"));
      assertEquals(200, answer.status(), answer.text());
    }

    String script() {
      return routes.handle(Make.req("/runlight/s.js")).text();
    }

    List<Map<String, Object>> rows() {
      return t.store()
          .db()
          .all("SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview", List.of());
    }
  }

  private static Map<String, Object> hit(String kind, String path, String id, Object... more) {
    Map<String, Object> body = Json.object("k", kind, "u", "https://example.com" + path, "i", id);
    body.putAll(Json.object(more));
    return body;
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void coreWebVitalsAreKeptOnlyForASiteThatMeasuresThemOncePerPageLoad(String kind) {
    Setup s = new Setup(kind);
    Harness t = s.t();
    t.send(hit("pageview", "/", "pv1"));
    t.advance(3_000);
    t.send(hit("vitals", "/", "pv1", "v", Json.object("l", 1200L)));
    assertEquals(List.of(), s.rows(), "off until it is turned on");
    assertFalse(s.script().contains("layout-shift"), "the plain tracker while off");
    assertEquals(false, s.get("/api/vitals?period=today").get("measuring"));

    s.patch(Json.object("vitals", true));
    assertEquals(true, Make.dig(s.get("/api/sites"), "sites.0.vitals"));
    assertTrue(s.script().contains("layout-shift"), "the tracker that measures them once on");

    long pageviewAt = t.now - 3_000;
    t.send(hit("vitals", "/", "pv1", "v", Json.object("l", 2501L, "c", 0L)));
    t.advance(60_000);
    // Reported again as the page goes on: the latest numbers replace the first, at the page load's
    // own time.
    t.send(hit("vitals", "/", "pv1", "v", Json.object("l", 2501L, "c", 0.12, "i", 240L)));
    // Not for a pageview Runlight never saw.
    t.send(hit("vitals", "/", "nopv", "v", Json.object("l", 900L)));
    List<Map<String, Object>> rows = s.rows();
    assertEquals(1, rows.size());
    Map<String, Object> row = rows.get(0);
    assertJson(
        Json.object("pageview", "pv1", "ts", pageviewAt, "lcp", 2510, "inp", 240, "cls", 120),
        Json.object(
            "pageview",
            row.get("pageview"),
            "ts",
            Js.asLong(row.get("ts")),
            "lcp",
            Js.asLong(row.get("lcp")),
            "inp",
            Js.asLong(row.get("inp")),
            "cls",
            Js.asLong(row.get("cls"))));

    s.patch(Json.object("vitals", false));
    assertFalse(s.script().contains("layout-shift"), "the plain tracker again once off");
    assertNull(t.store().setting("vitals:default"), "off is no setting at all");
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void theVitalsReportPercentilesGradesThePassRateBarsPagesCountriesAndDevices(String kind) {
    Setup s = new Setup(kind);
    Harness t = s.t();
    s.patch(Json.object("vitals", true));
    Object[][] loads = {
      {"a", "/", "GB", Json.object("l", 1000L, "i", 100L, "c", 0.01, "f", 800L, "t", 200L)},
      {"b", "/", "GB", Json.object("l", 2000L, "c", 0.05, "f", 900L, "t", 300L)},
      {"c", "/slow", "US", Json.object("l", 3000L, "i", 300L, "c", 0.2, "f", 2000L, "t", 900L)},
      {"d", "/slow", "US", Json.object("l", 5000L, "i", 600L, "c", 0.3, "f", 3500L, "t", 2000L)},
    };
    for (Object[] load : loads) {
      String id = (String) load[0];
      String ip = "203.0.113." + (int) id.charAt(0);
      String ua = id.equals("d") ? Harness.SAFARI_IPHONE : Harness.CHROME_MAC;
      t.send(
          hit("pageview", (String) load[1], id),
          Json.object("ip", ip, "ua", ua, "headers", Json.object("x-vercel-ip-country", load[2])));
      t.send(hit("vitals", (String) load[1], id, "v", load[3]), Json.object("ip", ip, "ua", ua));
      t.advance(1_000);
    }
    Map<String, Object> report = s.get("/api/vitals?period=today&compare=off");
    assertEquals(4L, report.get("loads"));
    Function<String, Object> dig = path -> Make.dig(report, path);
    assertJson(
        List.of(2000, 3000, 5000, 4),
        List.of(
            dig.apply("metrics.lcp.p50"),
            dig.apply("metrics.lcp.p75"),
            dig.apply("metrics.lcp.p90"),
            dig.apply("metrics.lcp.n")));
    assertJson(
        List.of(0.5, 0.25, 0.25),
        List.of(
            dig.apply("metrics.lcp.good"),
            dig.apply("metrics.lcp.improve"),
            dig.apply("metrics.lcp.poor")));
    assertEquals(3L, dig.apply("metrics.inp.n"), "INP only where someone interacted");
    assertEquals(200L, dig.apply("metrics.cls.p75"));
    // Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
    assertJson(Json.object("measured", 4, "passed", 2), report.get("passed"));
    long binned = 0;
    for (Object b : Js.list(dig.apply("metrics.lcp.bins"))) {
      binned += Js.asLong(Js.get(b, "n"));
    }
    assertEquals(4, binned);
    List<Object> pages = new ArrayList<>();
    for (Object p : Js.list(report.get("pages"))) {
      pages.add(List.of(Js.get(p, "path"), Js.get(p, "loads"), Js.get(p, "lcp")));
    }
    assertJson(List.of(List.of("/", 2, 2000), List.of("/slow", 2, 5000)), pages);
    List<Object> countries = new ArrayList<>();
    for (Object c : Js.list(report.get("countries"))) {
      countries.add(List.of(Js.get(c, "country"), Js.get(c, "loads"), Js.get(c, "lcp")));
    }
    assertJson(List.of(List.of("GB", 2, 2000), List.of("US", 2, 5000)), countries);
    Map<String, Object> phones =
        s.get("/api/vitals?period=today&compare=off&filter=device:is:mobile");
    assertJson(List.of(1, 5000), List.of(phones.get("loads"), Make.dig(phones, "metrics.lcp.p75")));
    Map<String, Object> slow = s.get("/api/vitals?period=today&compare=off&filter=page:is:/slow");
    assertJson(List.of(2, 3000), List.of(slow.get("loads"), Make.dig(slow, "metrics.lcp.p50")));
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void vitalsGoWithRetentionAndWithTheirSite(String kind) {
    Setup s = new Setup(kind);
    Harness t = s.t();
    s.patch(Json.object("vitals", true));
    t.send(hit("pageview", "/", "old"));
    t.send(hit("vitals", "/", "old", "v", Json.object("l", 1000L)));
    long cutoff = t.now + 1;
    t.advance(Harness.DAY);
    t.sendFrom(hit("pageview", "/", "new"), "198.51.100.9");
    t.sendFrom(hit("vitals", "/", "new", "v", Json.object("l", 1000L)), "198.51.100.9");
    t.store().dropBefore("default", cutoff);
    List<Object> left = new ArrayList<>();
    for (Map<String, Object> row : s.rows()) {
      left.add(row.get("pageview"));
    }
    assertEquals(List.of("new"), left);
    t.store().deleteSite("default");
    assertEquals(List.of(), s.rows());
  }

  @ParameterizedTest
  @MethodSource("kinds")
  void realtimeNamesCitiesOnlyWhenAskedAndNeverToAShareLink(String kind) {
    Setup s = new Setup(kind);
    Harness t = s.t();
    t.send(
        hit("pageview", "/", "rt1"),
        Json.object(
            "headers",
            Json.object(
                "x-vercel-ip-country",
                "CA",
                "x-vercel-ip-country-region",
                "ON",
                "x-vercel-ip-city",
                "Toronto")));
    assertFalse(s.get("/api/realtime").containsKey("cities"));
    Map<String, Object> live = s.get("/api/realtime?cities=1");
    assertJson(
        List.of(Json.object("country", "CA", "region", "CA-ON", "city", "Toronto", "visitors", 1)),
        live.get("cities"));
    assertJson(List.of(Json.object("value", "desktop", "visitors", 1)), live.get("devices"));
    assertEquals("Chrome", Make.dig(live, "recent.0.browser"));
    // A share link sees how many are here and from where by country, but no feed and no cities,
    // asked or not.
    Response made =
        s.routes().handle(Make.owner("/runlight/api/shares", "POST", Json.object(), "secret"));
    String share = (String) Make.dig(Make.body(made), "share.id");
    Function<String, Response> shared =
        path ->
            s.routes()
                .handle(
                    new Request(
                        "https://example.com/runlight" + path,
                        "GET",
                        Headers.of("x-runlight-share", share),
                        ""));
    Map<String, Object> seen = Make.body(shared.apply("/api/realtime?cities=1"));
    assertEquals(1L, seen.get("visitors"));
    assertEquals(List.of(), seen.get("recent"));
    assertFalse(seen.containsKey("cities"));
    // Vitals are a share link's to read, as the other reports are.
    assertEquals(200, shared.apply("/api/vitals?period=today").status());
  }
}

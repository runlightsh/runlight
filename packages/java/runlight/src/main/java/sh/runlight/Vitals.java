package sh.runlight;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import sh.runlight.store.SqlStore;

/**
 * The Core Web Vitals report for a range: starts (when each bucket of the series starts, epoch
 * milliseconds), loads (page loads measured in the range), passed (of the loads whose LCP and CLS
 * were measured, how many had a good LCP, INP, and CLS at once) and previousPassed for the compared
 * range, metrics (each vital's summary), pages (the most measured first, with each vital's p75
 * there), and countries (the countries with the most measured loads, the same way).
 *
 * <p>A vital's summary: n (page loads that measured it), p50, p75, and p90; good, improve, and poor
 * (the share of loads in each of Google's bands, adding up to 1 when any were measured); bins (how
 * page loads spread across values, see {@link #binned}); series (each percentile in each bucket of
 * the range, null where none were measured); and previous (p75 over the compared range, when there
 * is one).
 */
public final class Vitals {
  private Vitals() {}

  /**
   * Google's bands for each vital: good at or under the first number, poor over the second, and
   * needing improvement between. Times in milliseconds, layout shift in thousandths.
   */
  public static final Map<String, long[]> VITAL_BANDS =
      Map.of(
          "lcp", new long[] {2500, 4000},
          "inp", new long[] {200, 500},
          "cls", new long[] {100, 250},
          "fcp", new long[] {1800, 3000},
          "ttfb", new long[] {800, 1800});

  /** How many pages the report lists, the most measured first. */
  private static final int PAGES = 10;

  /**
   * How wide each bar of a vital's spread is: steps that both of Google's lines fall on, so no bar
   * holds loads of two grades, out to half again past the poor line. LCP has 24 bars, INP, CLS, and
   * FCP 30, and TTFB 27.
   */
  private static final Map<String, Double> BIN_STEP =
      Map.of("lcp", 250.0, "inp", 25.0, "cls", 12.5, "fcp", 150.0, "ttfb", 100.0);

  /** A value and how many loads measured it. */
  public record Count(double value, long n) {}

  /** The histogram rows a store method answers, as counts. */
  private static List<Count> counts(List<Map<String, Object>> rows) {
    List<Count> out = new ArrayList<>(rows.size());
    for (Map<String, Object> row : rows) {
      out.add(new Count(Js.asDouble(row.get("value")), Js.asLong(row.get("n"))));
    }
    return out;
  }

  /** The value at a percentile of a histogram of values and counts, sorted or not, or null. */
  public static Object percentile(List<Count> histogram, double p) {
    List<Count> sorted = new ArrayList<>(histogram);
    sorted.sort(Comparator.comparingDouble(Count::value));
    long total = 0;
    for (Count h : sorted) {
      total += h.n();
    }
    if (total == 0) {
      return null;
    }
    // The nearest-rank percentile: the smallest value that at least p of the loads were at or
    // under.
    double rank = Math.max(1, Math.ceil(p * total));
    long seen = 0;
    for (Count h : sorted) {
      seen += h.n();
      if (seen >= rank) {
        return Js.num(h.value());
      }
    }
    return Js.num(sorted.get(sorted.size() - 1).value());
  }

  /**
   * A histogram of values and counts as equal bars up to half again past the poor line (see
   * BIN_STEP): each bar's upper bound (to) and count (n). A bar holds the loads over the bar
   * before's bound and up to its own (the first from 0), so both of Google's lines are bounds. The
   * last bar also counts every load past the end.
   */
  public static List<Map<String, Object>> binned(List<Count> histogram, String metric) {
    double step = BIN_STEP.get(metric);
    int count = (int) Js.round((VITAL_BANDS.get(metric)[1] * 1.5) / step);
    long[] n = new long[count];
    for (Count h : histogram) {
      n[(int) Math.min(count - 1, Math.max(0, Math.ceil(h.value() / step) - 1))] += h.n();
    }
    List<Map<String, Object>> bins = new ArrayList<>(count);
    for (int i = 0; i < count; i++) {
      bins.add(Json.object("to", Js.num((i + 1) * step), "n", n[i]));
    }
    return bins;
  }

  private static Map<String, Object> summary(List<Count> histogram, String metric) {
    long n = 0;
    long goodN = 0;
    long poorN = 0;
    long[] band = VITAL_BANDS.get(metric);
    for (Count h : histogram) {
      n += h.n();
      if (h.value() <= band[0]) {
        goodN += h.n();
      }
      if (h.value() > band[1]) {
        poorN += h.n();
      }
    }
    return Json.object(
        "n",
        n,
        "p50",
        percentile(histogram, 0.5),
        "p75",
        percentile(histogram, 0.75),
        "p90",
        percentile(histogram, 0.9),
        "good",
        n != 0 ? Js.num((double) goodN / n) : 0L,
        "improve",
        n != 0 ? Js.num((double) (n - goodN - poorN) / n) : 0L,
        "poor",
        n != 0 ? Js.num((double) poorN / n) : 0L);
  }

  /** A page or country row with each vital's p75 yet to fill. */
  private static Map<String, Object> unmeasured(String key, Object value, Object loads) {
    Map<String, Object> row = Json.object(key, value, "loads", loads);
    for (String metric : SqlStore.VITAL_METRICS) {
      row.put(metric, null);
    }
    return row;
  }

  /**
   * The Core Web Vitals report for a range, with each vital's p75 over the compared range when
   * {@code compared} (the query over that range) is not null.
   */
  public static Map<String, Object> report(
      SqlStore store,
      Map<String, Object> query,
      List<Map<String, Object>> buckets,
      Map<String, Object> compared) {
    Map<String, Long> good = new LinkedHashMap<>();
    for (String metric : SqlStore.VITAL_METRICS) {
      good.put(metric, VITAL_BANDS.get(metric)[0]);
    }
    Map<String, Object> passed = store.vitalsPassed(query, good);
    Map<String, Object> previousPassed =
        compared != null ? store.vitalsPassed(compared, good) : null;
    List<Map<String, Object>> pages = store.vitalsPages(query, PAGES);
    List<Map<String, Object>> places = store.vitalsCountries(query, PAGES);
    List<String> paths = new ArrayList<>();
    Map<String, Map<String, Object>> byPage = new LinkedHashMap<>();
    for (Map<String, Object> p : pages) {
      String path = (String) p.get("path");
      paths.add(path);
      byPage.put(path, unmeasured("path", path, p.get("loads")));
    }
    List<String> codes = new ArrayList<>();
    Map<String, Map<String, Object>> byCountry = new LinkedHashMap<>();
    for (Map<String, Object> c : places) {
      String code = (String) c.get("country");
      codes.add(code);
      byCountry.put(code, unmeasured("country", code, c.get("loads")));
    }
    Map<String, Object> metrics = new LinkedHashMap<>();
    for (String metric : SqlStore.VITAL_METRICS) {
      List<Map<String, Object>> rows = store.vitalsHistogram(query, metric, buckets, null);
      List<Map<String, Object>> earlier =
          compared != null ? store.vitalsHistogram(compared, metric, null, null) : null;
      List<Map<String, Object>> perPage = store.vitalsHistogram(query, metric, null, paths);
      List<Map<String, Object>> perCountry = store.vitalsCountryHistogram(query, metric, codes);
      List<Object> p50 = new ArrayList<>();
      List<Object> p75 = new ArrayList<>();
      List<Object> p90 = new ArrayList<>();
      for (int i = 0; i < buckets.size(); i++) {
        List<Count> at = new ArrayList<>();
        for (Map<String, Object> r : rows) {
          if (Js.asLong(r.get("i")) == i) {
            at.add(new Count(Js.asDouble(r.get("value")), Js.asLong(r.get("n"))));
          }
        }
        p50.add(percentile(at, 0.5));
        p75.add(percentile(at, 0.75));
        p90.add(percentile(at, 0.9));
      }
      List<Count> all = counts(rows);
      Map<String, Object> summary = summary(all, metric);
      summary.put("bins", binned(all, metric));
      summary.put("series", Json.object("p50", p50, "p75", p75, "p90", p90));
      if (earlier != null) {
        summary.put("previous", percentile(counts(earlier), 0.75));
      }
      metrics.put(metric, summary);
      for (String path : paths) {
        List<Map<String, Object>> mine = new ArrayList<>();
        for (Map<String, Object> r : perPage) {
          if (path.equals(r.get("path"))) {
            mine.add(r);
          }
        }
        byPage.get(path).put(metric, percentile(counts(mine), 0.75));
      }
      for (String code : codes) {
        List<Map<String, Object>> mine = new ArrayList<>();
        for (Map<String, Object> r : perCountry) {
          if (code.equals(r.get("country"))) {
            mine.add(r);
          }
        }
        byCountry.get(code).put(metric, percentile(counts(mine), 0.75));
      }
    }
    List<Object> starts = new ArrayList<>();
    for (Map<String, Object> b : buckets) {
      starts.add(b.get("start"));
    }
    return Json.object(
        "starts",
        starts,
        "loads",
        passed.get("loads"),
        "passed",
        Json.object("measured", passed.get("measured"), "passed", passed.get("passed")),
        "previousPassed",
        previousPassed != null
            ? Json.object(
                "measured", previousPassed.get("measured"), "passed", previousPassed.get("passed"))
            : Json.UNDEFINED,
        "metrics",
        metrics,
        "pages",
        new ArrayList<Object>(byPage.values()),
        "countries",
        new ArrayList<Object>(byCountry.values()));
  }
}

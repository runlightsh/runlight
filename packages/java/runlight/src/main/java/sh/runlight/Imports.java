package sh.runlight;

import java.time.DateTimeException;
import java.time.LocalDate;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.regex.Pattern;
import sh.runlight.CodedError.ImportRowsError;
import sh.runlight.store.SqlStore;

/**
 * Daily totals imported from another service, such as Plausible, whose exports hold totals rather
 * than visits. The dashboard turns an export into Runlight's own daily totals; here they are
 * checked and held as an import in review, then kept (when they become built days every report
 * reads) or thrown away. A kept import can be taken back later. Only days before the site's first
 * visit here are taken, so nothing is counted twice.
 *
 * <p>An import is a map: {@code id}, {@code site}, {@code source}, {@code state} ("review" or
 * "kept"), {@code createdAt}, and {@code keptAt}. A row is a map of {@code day}, {@code dim},
 * {@code value}, and the metrics.
 */
public final class Imports {
  private Imports() {}

  /** Where imported totals can come from. */
  public static final List<String> IMPORT_SOURCES = List.of("plausible");

  /** Rows one request may carry. */
  public static final int MAX_IMPORT_ROWS = 50_000;

  /**
   * The reports a built day keeps: its own totals (""), pages, events, and each visit dimension.
   */
  private static final Set<String> DIMS = dims();

  private static final Pattern DAY =
      Pattern.compile("^\\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\\d|3[01])\\z");

  private static final List<String> METRICS =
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
          "events");

  private static Set<String> dims() {
    Set<String> out = new HashSet<>(List.of("", "page", "event"));
    out.addAll(Query.SESSION_DIMENSIONS.keySet());
    return Set.copyOf(out);
  }

  /** An import as the API shows it, with its days and totals. */
  public static Map<String, Object> importSummary(Runlight rl, Map<String, Object> row) {
    Map<String, Object> totals =
        rl.store().importTotals((String) row.get("site"), (String) row.get("id"));
    return Json.object(
        "id", row.get("id"),
        "source", row.get("source"),
        "state", row.get("state"),
        "createdAt", row.get("createdAt"),
        "keptAt", row.get("keptAt"),
        "from", totals.get("from"),
        "to", totals.get("to"),
        "days", totals.get("days"),
        "visitors", totals.get("visitors"),
        "visits", totals.get("visits"),
        "pageviews", totals.get("pageviews"));
  }

  /**
   * Starts an import in review. One left in review before is thrown away, since only the newest is
   * reviewed.
   */
  public static Map<String, Object> startImport(Runlight rl, String site, Object source) {
    if (!(source instanceof String s) || !IMPORT_SOURCES.contains(s)) {
      String named = source == null || source == Json.UNDEFINED ? "" : Js.string(source);
      throw new ImportRowsError(
          "Runlight cannot import from " + named, "import_source", Json.object("source", named));
    }
    SqlStore store = rl.store();
    for (Map<String, Object> old : store.imports(site)) {
      if ("review".equals(old.get("state"))) {
        store.deleteImport(site, (String) old.get("id"));
      }
    }
    Map<String, Object> row =
        Json.object(
            "id",
            Hash.randomId(),
            "site",
            site,
            "source",
            s,
            "state",
            "review",
            "createdAt",
            rl.now(),
            "keptAt",
            null);
    store.createImport(row);
    return row;
  }

  /** A whole number from 0 to 1e12, as a Long, or null for anything else. */
  private static Long count(Object v) {
    if (!(v instanceof Number n)) {
      return null;
    }
    double d = n.doubleValue();
    if (Double.isNaN(d) || Double.isInfinite(d) || d != Math.floor(d) || d < 0 || d > 1e12) {
      return null;
    }
    return (long) d;
  }

  /** A row as it was sent, checked, or null when it cannot be taken. */
  private static Map<String, Object> readRow(Object raw) {
    if (!(raw instanceof Map<?, ?>)) {
      return null;
    }
    // A real date: the shape, and a day the month has.
    if (!(Js.get(raw, "day") instanceof String day) || !DAY.matcher(day).find()) {
      return null;
    }
    try {
      LocalDate.of(
          Integer.parseInt(day.substring(0, 4)),
          Integer.parseInt(day.substring(5, 7)),
          Integer.parseInt(day.substring(8, 10)));
    } catch (DateTimeException e) {
      return null;
    }
    if (!(Js.get(raw, "dim") instanceof String dim) || !DIMS.contains(dim)) {
      return null;
    }
    Object given = Js.get(raw, "value");
    Object value = given == null || given == Json.UNDEFINED ? "" : given;
    if (!(value instanceof String v) || v.length() > 1000 || dim.isEmpty() != v.isEmpty()) {
      return null;
    }
    Map<String, Object> row = Json.object("day", day, "dim", dim, "value", v);
    for (String k : METRICS) {
      Object m = Js.get(raw, k);
      Long n = count(m == null || m == Json.UNDEFINED ? (Object) 0L : m);
      if (n == null) {
        return null;
      }
      row.put(k, n);
    }
    return row;
  }

  /**
   * Adds rows to an import in review, every day sent whole. A day is taken only when it comes
   * before the site's first visit here and before today, and no other import or built day has it;
   * rows of other days are left out, and their days counted as skipped.
   */
  public static Map<String, Object> addImportRows(
      Runlight rl, String site, Map<String, Object> row, Object raw) {
    if (!"review".equals(row.get("state"))) {
      throw new ImportRowsError("This import is kept already", "import_kept");
    }
    if (!(raw instanceof List<?> list) || list.size() > MAX_IMPORT_ROWS) {
      throw new ImportRowsError(
          "Send 0 to " + MAX_IMPORT_ROWS + " rows at a time",
          "import_rows_bad",
          Json.object("row", "0"));
    }
    // Two rows for one value of one day are added together, as a day's rows are one total each.
    Map<String, Map<String, Object>> rows = new LinkedHashMap<>();
    for (int i = 0; i < list.size(); i++) {
      Map<String, Object> r = readRow(list.get(i));
      if (r == null) {
        throw new ImportRowsError(
            "Row " + i + " is not a day's totals",
            "import_rows_bad",
            Json.object("row", String.valueOf(i)));
      }
      String key = r.get("day") + "\u0000" + r.get("dim") + "\u0000" + r.get("value");
      Map<String, Object> before = rows.get(key);
      if (before != null) {
        for (String k : METRICS) {
          before.put(k, (Long) before.get(k) + (Long) r.get(k));
        }
      } else {
        rows.put(key, r);
      }
    }
    SqlStore store = rl.store();
    String timezone = (String) rl.site(site).get("timezone");
    Object first = store.firstSeen(site);
    String today = Time.localDate(rl.now(), timezone);
    String until = today;
    if (first != null) {
      String seen = Time.localDate(Js.asLong(first), timezone);
      if (seen.compareTo(today) < 0) {
        until = seen;
      }
    }
    Set<String> built = store.builtDays(site);
    Map<String, String> taken = store.importedDays(site);
    Set<String> days = new TreeSet<>();
    for (Map<String, Object> r : rows.values()) {
      days.add((String) r.get("day"));
    }
    Set<String> kept = new LinkedHashSet<>();
    List<Map<String, Object>> spans = new ArrayList<>();
    for (String day : days) {
      if (day.compareTo(until) < 0
          && !built.contains(day)
          && taken.getOrDefault(day, (String) row.get("id")).equals(row.get("id"))) {
        kept.add(day);
        spans.add(
            Json.object(
                "day",
                day,
                "start",
                Time.startOf(day, timezone),
                "end",
                Time.startOf(Time.addDays(day, 1), timezone)));
      }
    }
    List<Map<String, Object>> chosen = new ArrayList<>();
    for (Map<String, Object> r : rows.values()) {
      if (kept.contains(r.get("day"))) {
        chosen.add(r);
      }
    }
    store.putImportDays(site, (String) row.get("id"), spans, chosen);
    return Json.object(
        "addedDays",
        (long) kept.size(),
        "skippedDays",
        (long) (days.size() - kept.size()),
        "rows",
        (long) chosen.size());
  }
}

import { attribute, parsePage, sourceForAlias } from "../../sdk/src/sources.js";
import { parseCsv } from "./csv.js";

/**
 * A day's totals for one value of one report, in the shape Runlight keeps a built day: dim "" holds the
 * day's totals, and the others hold a value each, as the site's own visits would give them.
 */
export interface ImportedRow {
  day: string;
  dim: string;
  value: string;
  visitors: number;
  visits: number;
  pageviews: number;
  bounced: number;
  /** Milliseconds, added up over the visits. */
  duration: number;
  /** For pages: milliseconds read, over the pageviews that reported it. */
  engaged: number;
  views: number;
  scrollSum: number;
  scrollN: number;
  events: number;
}

/** What a Plausible export holds, read and turned into Runlight's daily totals. */
export interface PlausibleExport {
  rows: ImportedRow[];
  /** The tables found, such as imported_visitors. */
  tables: string[];
  /** The first and last day, or "" when there are none. */
  from: string;
  to: string;
  days: number;
}

/** The files of a Plausible export, by table, whatever date range their names carry. */
const TABLE = /^(imported_[a-z_]+?)(?:_\d{8}_\d{8})?\.csv$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Plausible's names where Runlight records another for the same thing. */
const BROWSERS: Record<string, string> = {
  "Microsoft Edge": "Edge",
  "Mobile Safari": "Safari",
  "Chrome Mobile": "Chrome",
  "Chrome Mobile iOS": "Chrome",
  "Chrome Webview": "Android WebView",
  "Firefox Mobile": "Firefox",
  "Firefox iOS": "Firefox",
  "Opera Mobile": "Opera",
  "Samsung Browser": "Samsung Internet",
  "Yandex": "Yandex Browser",
  "DuckDuckGo Privacy Browser": "DuckDuckGo",
};
const SYSTEMS: Record<string, string> = { Mac: "macOS", "GNU/Linux": "Linux", "Chrome OS": "Chrome OS", ChromeOS: "Chrome OS" };
const DEVICES: Record<string, string> = { Desktop: "desktop", Laptop: "desktop", Mobile: "mobile", Tablet: "tablet" };
const EVENTS: Record<string, string> = { "Outbound Link: Click": "Outbound link", "File Download": "File download" };

const n = (value: string | undefined) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : 0;
};

/**
 * Turns the CSV files of a Plausible export (Site Settings, Imports & Exports, Export data) into daily
 * totals for each report Runlight keeps by day. `hostnames` are the site's own, so a referrer on one of
 * them is not counted as a source. Files it does not know are left out, and so are values Runlight has
 * no place for: cities, which Plausible keeps as GeoNames ids, and custom properties.
 */
export function readPlausible(files: Map<string, string>, hostnames: string[]): PlausibleExport {
  const sums = new Map<string, ImportedRow>();
  const add = (day: string, dim: string, value: string, metrics: Partial<ImportedRow>) => {
    if (!DAY.test(day) || (dim && !value)) return;
    const key = `${day}\u0000${dim}\u0000${value}`;
    let row = sums.get(key);
    if (!row) {
      row = { day, dim, value, visitors: 0, visits: 0, pageviews: 0, bounced: 0, duration: 0, engaged: 0, views: 0, scrollSum: 0, scrollN: 0, events: 0 };
      sums.set(key, row);
    }
    for (const [k, v] of Object.entries(metrics) as Array<[keyof ImportedRow, number]>) (row[k] as number) += v;
  };
  // What a visit report row counts, with durations from seconds to milliseconds.
  const visit = (r: Record<string, string>, visits = r.visits) => ({
    visitors: n(r.visitors),
    visits: n(visits),
    pageviews: n(r.pageviews),
    bounced: n(r.bounces),
    duration: n(r.visit_duration) * 1000,
  });
  const internal = hostnames.map((h) => h.toLowerCase().replace(/^www\./, ""));
  const home = internal[0] || "example.com";
  const tables: string[] = [];

  for (const [name, text] of files) {
    const table = TABLE.exec(name)?.[1];
    if (!table) continue;
    tables.push(table);
    for (const r of parseCsv(text)) {
      const day = r.date ?? "";
      switch (table) {
        case "imported_visitors":
          add(day, "", "", visit(r));
          break;
        case "imported_sources": {
          // Read as Runlight reads a visit: its tags, and a referrer, or failing that the source Plausible named.
          const url = new URL(`https://${home}/`);
          for (const tag of ["source", "medium", "campaign", "content", "term"]) if (r[`utm_${tag}`]) url.searchParams.set(`utm_${tag}`, r[`utm_${tag}`]!);
          const named = r.source && r.source !== "Direct / None" ? r.source : "";
          const referrer = r.referrer ? `https://${r.referrer}` : named ? `https://${sourceForAlias(named)?.hosts[0] ?? "unknown.invalid"}/` : "";
          const page = parsePage(url);
          const seen = attribute(page, referrer, internal);
          const source = seen.source || (named && !seen.referrerHost ? named : "");
          const metrics = visit(r);
          add(day, "channel", seen.channel, metrics);
          add(day, "source", source, metrics);
          add(day, "referrer", seen.referrerHost === "unknown.invalid" ? "" : seen.referrerHost, metrics);
          for (const tag of ["source", "medium", "campaign", "content", "term"] as const) add(day, `utm_${tag}`, page.utm[tag], metrics);
          break;
        }
        case "imported_pages":
          add(day, "page", r.page ?? "", {
            visitors: n(r.visitors),
            visits: n(r.visits),
            pageviews: n(r.pageviews),
            engaged: n(r.total_time_on_page) * 1000,
            views: n(r.total_time_on_page_visits),
            scrollSum: n(r.total_scroll_depth),
            scrollN: n(r.total_scroll_depth_visits),
          });
          break;
        case "imported_entry_pages":
          add(day, "entry", r.entry_page ?? "", visit(r, r.entrances));
          break;
        case "imported_exit_pages":
          add(day, "exit", r.exit_page ?? "", visit(r, r.exits));
          break;
        case "imported_locations": {
          const country = (r.country ?? "").toUpperCase();
          if (/^[A-Z]{2}$/.test(country) && country !== "ZZ") add(day, "country", country, visit(r));
          const region = (r.region ?? "").toUpperCase();
          if (/^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(region)) add(day, "region", region, visit(r));
          break;
        }
        case "imported_devices":
          add(day, "device", DEVICES[r.device ?? ""] ?? "", visit(r));
          break;
        case "imported_browsers": {
          const browser = BROWSERS[r.browser ?? ""] ?? r.browser ?? "";
          add(day, "browser", browser, visit(r));
          add(day, "browser_version", browser && r.browser_version ? r.browser_version : "", visit(r));
          break;
        }
        case "imported_operating_systems": {
          const os = SYSTEMS[r.operating_system ?? ""] ?? r.operating_system ?? "";
          add(day, "os", os, visit(r));
          add(day, "os_version", os && r.operating_system_version ? r.operating_system_version : "", visit(r));
          break;
        }
        case "imported_custom_events":
          add(day, "event", EVENTS[r.name ?? ""] ?? r.name ?? "", { visitors: n(r.visitors), events: n(r.events) });
          break;
      }
    }
  }
  const rows = [...sums.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const days = new Set(rows.map((r) => r.day));
  return { rows, tables: tables.sort(), from: rows[0]?.day ?? "", to: rows[rows.length - 1]?.day ?? "", days: days.size };
}

/** About this many rows a request, and never part of a day, so a day is written whole or not at all. */
const BATCH_ROWS = 4000;

/** The rows cut into batches of whole days. A day with more rows than a batch holds goes on its own. */
export function dayBatches(rows: ImportedRow[]): ImportedRow[][] {
  const out: ImportedRow[][] = [];
  let batch: ImportedRow[] = [];
  for (let i = 0; i < rows.length; ) {
    let j = i;
    while (j < rows.length && rows[j]!.day === rows[i]!.day) j++;
    const day = rows.slice(i, j);
    if (batch.length && batch.length + day.length > BATCH_ROWS) {
      out.push(batch);
      batch = [];
    }
    batch.push(...day);
    i = j;
  }
  if (batch.length) out.push(batch);
  return out;
}

/**
 * Daily totals imported from another service, such as Plausible, whose exports hold totals rather than
 * visits. The dashboard turns an export into Runlight's own daily totals; here they are checked and held
 * as an import in review, then kept (when they become built days every report reads) or thrown away.
 * A kept import can be taken back later. Only days before the site's first visit here are taken, so
 * nothing is counted twice.
 */
import { randomId } from "./hash.js";
import { SESSION_DIMENSIONS } from "./query.js";
import type { Runlight } from "./runlight.js";
import type { ImportedRollup, ImportRow } from "./store.js";
import { addDays, localDate, startOf } from "./time.js";

/** Where imported totals can come from. */
export const IMPORT_SOURCES = ["plausible"] as const;

/** Rows one request may carry. */
export const MAX_IMPORT_ROWS = 50_000;

/** The reports a built day keeps: its own totals (""), pages, events, and each visit dimension. */
const DIMS = new Set<string>(["", "page", "event", ...Object.keys(SESSION_DIMENSIONS)]);
const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const METRICS = ["visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scrollSum", "scrollN", "events"] as const;

export class ImportRowsError extends RangeError {
  constructor(
    message: string,
    readonly code: string,
    readonly params: Record<string, string> = {},
  ) {
    super(message);
  }
}

export interface ImportSummary {
  id: string;
  source: string;
  state: "review" | "kept";
  createdAt: number;
  keptAt: number | null;
  from: string;
  to: string;
  days: number;
  visitors: number;
  visits: number;
  pageviews: number;
}

/** An import as the API shows it, with its days and totals. */
export async function importSummary(rl: Runlight, row: ImportRow): Promise<ImportSummary> {
  const { from, to, days, visitors, visits, pageviews } = await rl.store.importTotals(row.site, row.id);
  return { id: row.id, source: row.source, state: row.state, createdAt: row.createdAt, keptAt: row.keptAt, from, to, days, visitors, visits, pageviews };
}

/** Starts an import in review. One left in review before is thrown away, since only the newest is reviewed. */
export async function startImport(rl: Runlight, site: string, source: unknown): Promise<ImportRow> {
  if (typeof source !== "string" || !(IMPORT_SOURCES as readonly string[]).includes(source)) {
    throw new ImportRowsError(`Runlight cannot import from ${String(source ?? "")}`, "import_source", { source: String(source ?? "") });
  }
  for (const old of await rl.store.imports(site)) if (old.state === "review") await rl.store.deleteImport(site, old.id);
  const row: ImportRow = { id: randomId(), site, source, state: "review", createdAt: rl.now(), keptAt: null };
  await rl.store.createImport(row);
  return row;
}

/** A row as it was sent, checked, or the reason it cannot be taken. */
function readRow(raw: unknown): ImportedRollup | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  // A real date: the shape, and a day the month has.
  if (typeof r.day !== "string" || !DAY.test(r.day) || new Date(`${r.day}T00:00:00Z`).toISOString().slice(0, 10) !== r.day) return null;
  if (typeof r.dim !== "string" || !DIMS.has(r.dim)) return null;
  const value = r.value ?? "";
  if (typeof value !== "string" || value.length > 1000 || (r.dim === "") !== (value === "")) return null;
  const row = { day: r.day, dim: r.dim, value } as ImportedRollup;
  for (const k of METRICS) {
    const v = r[k] ?? 0;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1e12) return null;
    row[k] = v;
  }
  return row;
}

/**
 * Adds rows to an import in review, every day sent whole. A day is taken only when it comes before the
 * site's first visit here and before today, and no other import or built day has it; rows of other days
 * are left out, and their days counted as skipped.
 */
export async function addImportRows(rl: Runlight, site: string, row: ImportRow, raw: unknown): Promise<{ addedDays: number; skippedDays: number; rows: number }> {
  if (row.state !== "review") throw new ImportRowsError("This import is kept already", "import_kept");
  if (!Array.isArray(raw) || raw.length > MAX_IMPORT_ROWS) throw new ImportRowsError(`Send 0 to ${MAX_IMPORT_ROWS} rows at a time`, "import_rows_bad", { row: "0" });
  // Two rows for one value of one day are added together, as a day's rows are one total each.
  const rows = new Map<string, ImportedRollup>();
  for (let i = 0; i < raw.length; i++) {
    const r = readRow(raw[i]);
    if (!r) throw new ImportRowsError(`Row ${i} is not a day's totals`, "import_rows_bad", { row: String(i) });
    const key = `${r.day}\u0000${r.dim}\u0000${r.value}`;
    const before = rows.get(key);
    if (before) for (const k of METRICS) before[k] += r[k];
    else rows.set(key, r);
  }
  const timezone = rl.site(site)!.timezone;
  const first = await rl.store.firstSeen(site);
  const today = localDate(rl.now(), timezone);
  const until = first === null ? today : localDate(first, timezone) < today ? localDate(first, timezone) : today;
  const built = await rl.store.builtDays(site);
  const taken = await rl.store.importedDays(site);
  const days = [...new Set([...rows.values()].map((r) => r.day))].sort();
  const keep = days.filter((day) => day < until && !built.has(day) && (taken.get(day) ?? row.id) === row.id);
  const kept = new Set(keep);
  const chosen = [...rows.values()].filter((r) => kept.has(r.day));
  await rl.store.putImportDays(
    site,
    row.id,
    keep.map((day) => ({ day, start: startOf(day, timezone), end: startOf(addDays(day, 1), timezone) })),
    chosen,
  );
  return { addedDays: keep.length, skippedDays: days.length - keep.length, rows: chosen.length };
}

import { intlLocale, t } from "./i18n.js";

const cache = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat | Intl.DisplayNames | null>();

function cached<T extends Intl.NumberFormat | Intl.DateTimeFormat | Intl.DisplayNames | null>(key: string, make: () => T): T {
  const full = `${intlLocale()}|${key}`;
  if (!cache.has(full)) {
    try {
      cache.set(full, make());
    } catch {
      cache.set(full, null);
    }
  }
  return cache.get(full) as T;
}

const numbers = (key: string, options: Intl.NumberFormatOptions) => cached(key, () => new Intl.NumberFormat(intlLocale(), options));
const dates = (key: string, options: Intl.DateTimeFormatOptions) => cached(key, () => new Intl.DateTimeFormat(intlLocale(), options));

/**
 * A path as people write it: recorded paths are percent-encoded, as browsers send them, so /café is
 * kept as /caf%C3%A9. Only letters and the like are decoded; an encoded slash or space stays as it is.
 */
export function readablePath(path: string): string {
  return path.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      const text = decodeURIComponent(run);
      return /[\s/?#%\p{C}]/u.test(text) ? run : text;
    } catch {
      return run;
    }
  });
}

export function count(n: number): string {
  return n < 10_000 ? exact(n) : numbers("compact", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

export function exact(n: number): string {
  return numbers("whole", {}).format(n);
}

export function decimal(n: number): string {
  return numbers("decimal", { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n);
}

export function percent(fraction: number): string {
  return numbers("percent", { style: "percent", maximumFractionDigits: 0 }).format(fraction);
}

/** Short and the same in every language: 42s, 1m 07s, 2h 05m. */
export function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** Change against the comparison period, or null when there is nothing to compare. */
export function change(now: number, before: number | undefined): number | null {
  if (before === undefined || before === 0) return null;
  return (now - before) / before;
}

export function countryName(code: string): string {
  try {
    return cached("regions", () => new Intl.DisplayNames([intlLocale()], { type: "region" }))?.of(code) ?? code;
  } catch {
    return code;
  }
}

export function flag(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return "";
  return String.fromCodePoint(...[...code].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

export function bucketLabel(start: number, interval: string, timezone: string): string {
  const options: Intl.DateTimeFormatOptions =
    interval === "hour"
      ? { hour: "numeric", timeZone: timezone }
      : interval === "month"
        ? { month: "short", year: "numeric", timeZone: timezone }
        : { month: "short", day: "numeric", timeZone: timezone };
  return dates(`bucket|${interval}|${timezone}`, options).format(new Date(start));
}

/** Today's date in a timezone, YYYY-MM-DD. */
export function todayIn(timezone: string, at = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

/** A YYYY-MM-DD date, written out. */
export function day(date: string, withYear = true): string {
  const options: Intl.DateTimeFormatOptions = withYear
    ? { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }
    : { month: "short", day: "numeric", timeZone: "UTC" };
  return dates(`day|${withYear}`, options).format(new Date(`${date}T00:00:00Z`));
}

export function monthTitle(y: number, m: number): string {
  return dates("month", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m, 1)));
}

/** Monday first. */
export function weekdays(style: "narrow" | "short"): string[] {
  const f = dates(`weekday|${style}`, { weekday: style, timeZone: "UTC" });
  // 2024-01-01 was a Monday.
  return Array.from({ length: 7 }, (_, i) => f.format(new Date(Date.UTC(2024, 0, 1 + i))));
}

export function hourLabel(h: number): string {
  return dates("hour", { hour: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 1, h)));
}

/** An amount in a currency, with cents only when there are some. */
export function money(n: number, currency: string): string {
  const whole = Number.isInteger(n);
  const f = numbers(`money:${currency}:${whole}`, { style: "currency", currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
  return f ? f.format(n) : `${n} ${currency}`;
}

/**
 * The hour something happened in, from its start to the next, like "Dec 8, 2:00 PM to 3:00 PM", never with a dash.
 * The minutes stay, so a 24-hour clock reads 14:00 rather than a bare 14.
 */
export function hourRange(start: number, timezone: string): string {
  const from = dates(`hour-from|${timezone}`, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: timezone }).format(new Date(start));
  const to = dates(`hour-to|${timezone}`, { hour: "numeric", minute: "2-digit", timeZone: timezone }).format(new Date(start + 3_600_000));
  return t("time.hourRange", { from, to });
}

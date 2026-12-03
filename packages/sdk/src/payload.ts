/**
 * A page's Core Web Vitals as they are stored: times in milliseconds and layout shift in thousandths, each rounded
 * (see `roundVital`), or null when the browser could not measure it. INP is null on a page nobody interacted with.
 */
export interface Vitals {
  lcp: number | null;
  inp: number | null;
  cls: number | null;
  fcp: number | null;
  ttfb: number | null;
}

/** What the tracker sends, after validation. Anything malformed is dropped. */
export interface Payload {
  kind: "pageview" | "event" | "engagement" | "vitals";
  site: string;
  url: URL;
  referrer: string;
  title: string;
  screenWidth: number | undefined;
  screenHeight: number | undefined;
  language: string;
  name: string;
  props: Record<string, string> | null;
  pageviewId: string;
  engagedMs: number;
  scroll: number | undefined;
  vitals: Vitals | null;
}

export const MAX_BODY = 8 * 1024;
/** One engagement ping covers at most the 30 minutes a session can idle. */
const MAX_ENGAGED_MS = 30 * 60 * 1000;
const MAX_PROPS = 30;

/** A string as it came, cut to `max` UTF-16 units: for a URL, which the parser then encodes. */
const str = (value: unknown, max: number): string => (typeof value === "string" ? value.slice(0, max) : "");

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Text as every database can keep it: without U+0000, which Postgres refuses, and with half a surrogate pair
 * (which is no character) as U+FFFD.
 */
export function tidy(text: string): string {
  return text.replace(/\u0000/g, "").replace(LONE_SURROGATE, "\uFFFD");
}

/** Tidied text cut to `max` characters (code points), so a character such as an emoji is never cut in half. */
export function cleanText(text: string, max: number): string {
  const clean = tidy(text);
  return clean.length <= max ? clean : Array.from(clean).slice(0, max).join("");
}

/** A string the tracker sent, as it is stored. */
const stored = (value: unknown, max: number): string => (typeof value === "string" ? cleanText(value, max) : "");

function int(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function props(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  // No prototype, so a prop named __proto__ is kept like any other rather than lost.
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let count = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (count >= MAX_PROPS) break;
    const k = cleanText(tidy(key).trim(), 60);
    if (!k) continue;
    if (typeof raw === "string") out[k] = cleanText(raw, 500);
    else if (typeof raw === "number" && Number.isFinite(raw)) out[k] = String(raw);
    else if (typeof raw === "boolean") out[k] = String(raw);
    else continue;
    count++;
  }
  return count > 0 ? out : null;
}

/** No page takes a minute to paint; anything longer is a clock that jumped, and is dropped. */
const MAX_VITAL_MS = 60_000;

/**
 * A time as it is kept: rounded up to 10 ms, or 100 ms past ten seconds. Up, so a value never grades better
 * than it was: Google's lines all fall on a step, and 2501 ms is kept as 2510, over the 2500 line, where
 * rounding to the nearest would keep it as 2500, good. The steps keep the values a report sorts through few.
 */
export function roundVital(ms: number): number {
  const step = ms <= 10_000 ? 10 : 100;
  return Math.ceil(ms / step) * step;
}

/**
 * Layout shift in thousandths, rounded up for the same reason: to one thousandth up to 1, then to ten, up
 * to 10. Google's lines (0.1 and 0.25) fall on a step.
 */
export function roundShift(score: number): number {
  // In whole ten-thousandths first, as the tracker sends it, so 0.07 is 700 and not 70.00000000000001 thousandths.
  const tenThousandths = Math.round(Math.min(10, score) * 10_000);
  return tenThousandths <= 10_000 ? Math.ceil(tenThousandths / 10) : Math.ceil(tenThousandths / 100) * 10;
}

function vitals(value: unknown): Vitals | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const time = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= MAX_VITAL_MS ? roundVital(x) : null);
  const shift = typeof v.c === "number" && Number.isFinite(v.c) && v.c >= 0 ? roundShift(v.c) : null;
  const out: Vitals = { lcp: time(v.l), inp: time(v.i), cls: shift, fcp: time(v.f), ttfb: time(v.t) };
  return Object.values(out).some((x) => x !== null) ? out : null;
}

/** The events the tracker sends on its own for a link that was followed, each with the link as `url`. */
const LINK_EVENTS = new Set(["Outbound link", "File download"]);

/**
 * An automatic link event's `url` without its query string or fragment, as page paths are kept, since tokens and
 * email addresses ride in them. Done here rather than in the tracker, which has no bytes to spare, and so a
 * tracker cached from before is held to it too.
 */
function linkProps(name: string, given: Record<string, string> | null): Record<string, string> | null {
  if (!given || !LINK_EVENTS.has(name) || given.url === undefined) return given;
  given.url = given.url.replace(/[?#].*$/s, "");
  return given;
}

export function parsePayload(text: string): Payload | null {
  if (text.length > MAX_BODY) return null;
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    body = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const kind = body.k;
  if (kind !== "pageview" && kind !== "event" && kind !== "engagement" && kind !== "vitals") return null;

  let url: URL;
  try {
    url = new URL(str(body.u, 2048));
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;

  const name = stored(body.n, 120).trim();
  if (kind === "event" && !name) return null;

  const pageviewId = str(body.i, 32);
  if (pageviewId && !/^[a-z0-9]+$/i.test(pageviewId)) return null;
  if ((kind === "engagement" || kind === "vitals") && !pageviewId) return null;
  const measured = kind === "vitals" ? vitals(body.v) : null;
  if (kind === "vitals" && !measured) return null;

  return {
    kind,
    site: stored(body.s, 64),
    url,
    referrer: str(body.r, 2048),
    title: stored(body.t, 500),
    screenWidth: int(body.w, 0, 20000),
    screenHeight: int(body.h, 0, 20000),
    language: stored(body.l, 35),
    name,
    props: kind === "event" ? linkProps(name, props(body.p)) : null,
    pageviewId,
    engagedMs: kind === "engagement" ? int(body.e, 0, MAX_ENGAGED_MS) ?? 0 : 0,
    scroll: int(body.d, 0, 100),
    vitals: measured,
  };
}

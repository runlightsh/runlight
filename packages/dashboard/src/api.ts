import { reportCache } from "./report-cache.js";
import { errorText } from "./i18n.js";

export interface Site {
  id: string;
  name: string;
  hostnames: string[];
  timezone: string;
  /** When the site last recorded a visit, epoch milliseconds. */
  lastSeen?: number | null;
  /** The address of the Runlight install this site is counted by, when it is connected rather than counted here. */
  remote?: string;
  /** The site's id on that install. */
  remoteSite?: string;
  /** True when the connected install lets this server change the site's settings. */
  manage?: boolean;
  /** For a connected site: whether its install answered, refused this server's token, or could not be reached. */
  connection?: "ok" | "refused" | "unreachable";
  /** How many months of visits the site keeps; null keeps everything. */
  retentionMonths?: number | null;
  /** Whether visits that ask not to be tracked (Do Not Track, Global Privacy Control) are dropped. */
  privacySignals?: boolean;
  /** Whether the site measures Core Web Vitals, which makes its tracker a little larger. */
  vitals?: boolean;
}

export type VitalMetric = "lcp" | "inp" | "cls" | "fcp" | "ttfb";

export interface VitalSummary {
  n: number;
  p50: number | null;
  p75: number | null;
  p90: number | null;
  good: number;
  improve: number;
  poor: number;
  bins: Array<{ to: number; n: number }>;
  series: { p50: Array<number | null>; p75: Array<number | null>; p90: Array<number | null> };
  previous?: number | null;
}

/** Core Web Vitals for a range: times in milliseconds, layout shift in thousandths. */
export interface VitalsReport {
  range: Range;
  starts: number[];
  measuring: boolean;
  loads: number;
  passed: { measured: number; passed: number };
  previousPassed?: { measured: number; passed: number };
  metrics: Record<VitalMetric, VitalSummary>;
  pages: Array<{ path: string; loads: number } & Record<VitalMetric, number | null>>;
  /** Missing from an install older than 0.7. */
  countries?: Array<{ country: string; loads: number } & Record<VitalMetric, number | null>>;
}

/** An import of daily totals from another service, such as Plausible: in review until it is kept. */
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

export interface Stats {
  visitors: number;
  visits: number;
  pageviews: number;
  viewsPerVisit: number;
  bounceRate: number;
  visitDuration: number;
}

export interface Range {
  from: string;
  to: string;
  interval: "hour" | "day" | "week" | "month";
  timezone: string;
}

export interface Point {
  start: number;
  visitors: number;
  visits: number;
  pageviews: number;
  viewsPerVisit: number;
  bounceRate: number;
  visitDuration: number;
}

export interface Row {
  value: string;
  visitors: number;
  visits?: number;
  pageviews?: number;
  events?: number;
  bounceRate?: number;
  timeOnPage?: number;
  scrollDepth?: number;
  visitDuration?: number;
  fetches?: number;
  /** An AI agent whose address was not in its company's published list, or could not be checked. */
  claimed?: boolean;
}

export interface RhythmCell {
  visits: number;
  visitors: number;
  pageviews: number;
  bounceRate: number;
}

export interface Link {
  id: string;
  site: string;
  domain: string;
  slug: string;
  name: string;
  url: string;
  createdAt: number;
  clicks?: number;
  visitors?: number;
}

export interface LinkStats {
  link: Link;
  range: Range;
  clicks: number;
  series: Array<{ start: number; clicks: number; visitors: number }>;
  sources: Row[];
  referrers: Row[];
  countries: Row[];
  devices: Row[];
  browsers: Row[];
}

export interface Realtime {
  visitors: number;
  pages: Array<{ value: string; visitors: number }>;
  sources: Array<{ value: string; visitors: number }>;
  countries: Array<{ value: string; visitors: number }>;
  /** Missing from an install older than 0.7. */
  devices?: Array<{ value: string; visitors: number }>;
  /** Where people are, to the city; missing from an older install and from a share link. */
  cities?: Array<{ country: string; region: string; city: string; visitors: number }>;
  minutes: number[];
  recent: Array<{ ts: number; kind: string; path: string; name: string; country: string; city: string; source: string; device: string; browser?: string }>;
}

export interface Filter {
  dimension: string;
  op: "is" | "not" | "contains";
  value: string;
}

export interface View {
  site: string;
  period: string;
  from: string;
  to: string;
  filters: Filter[];
  compare: "previous" | "year" | "custom" | "off";
  compareFrom: string;
  compareTo: string;
}

export const base = document.getElementById("app")?.dataset.base ?? "";
/** Set when this page is a shared, read-only dashboard; every request carries it. */
export const share = document.getElementById("app")?.dataset.share ?? "";
/**
 * Set when this page is the dashboard inside a CMS's admin pages: the admin origin that frames it. It reads what
 * a share shows, with a session held only in this page, since a frame from another site may get no cookies.
 */
export const embedOrigin = document.getElementById("app")?.dataset.embedOrigin ?? "";
/** The embedded dashboard's session, sent with every read; empty when its ticket was used already or ran out. */
const embedSession = document.getElementById("app")?.dataset.embed ?? "";
/** Whether the embedded dashboard has a session to read with. */
export const embedLive = Boolean(embedSession);
/** A read-only view of one site: a share link or the dashboard inside a CMS. */
export const shared = Boolean(share || embedOrigin);

/** The token the app checks every change against, when it gives one, as a CMS checks its own forms. */
const csrf = document.getElementById("app")?.dataset.csrf ?? "";
/** What every change sends: its JSON type, and the app's token when there is one. */
const changeHeaders = (json: boolean): Record<string, string> => ({ ...(json ? { "content-type": "application/json" } : {}), ...(csrf ? { "x-runlight-csrf": csrf } : {}) });

/** What every read sends: a share's id or an embedded dashboard's session, when there is one. */
const readHeaders = (): Record<string, string> | undefined =>
  share ? { "x-runlight-share": share } : embedOrigin ? { "x-runlight-embed": embedSession } : undefined;

const expiredListeners = new Set<() => void>();
/** Calls back once an embedded dashboard's session has run out, so the page can say so. */
export function onEmbedExpired(listener: () => void): () => void {
  expiredListeners.add(listener);
  return () => expiredListeners.delete(listener);
}
/** Whether a refused read means the embedded dashboard's session has run out, and says so to whoever listens. */
function expired(response: Response): boolean {
  if (!embedOrigin || response.status !== 401) return false;
  for (const listener of expiredListeners) listener();
  return true;
}
/** Where the standalone server signs people out; empty in library mode. */
export const signOut = document.getElementById("app")?.dataset.signOut ?? "";
/** Where the standalone server signs people in, for when a session ends; empty in library mode. */
export const signIn = document.getElementById("app")?.dataset.signIn ?? "";
/** Whether this is the standalone server, with accounts and roles. */
export const accounts = document.getElementById("app")?.dataset.accounts !== undefined;

export interface FunnelStep {
  kind: "page" | "event";
  match: string;
}

export interface Funnel {
  id: string;
  name: string;
  steps: Array<FunnelStep & { visits?: number }>;
  /** Counted over only this many visits, the newest in a range with more. */
  sampled?: number;
}

/** Someone invited to the standalone server who has not chosen a password yet. */
export interface PendingInvite {
  site?: string;
  id: string;
  email: string;
  role: "owner" | "admin" | "member" | "viewer";
  invitedBy: string;
  createdAt: number;
  expiresAt: number;
}

/** An invite just made: its link, and whether it went out by email. */
export interface InviteSent {
  invite: PendingInvite;
  link: string;
  emailed: boolean;
  mailError?: string;
  /** The mail problem as a code the dashboard can word itself, with its details. */
  mailCode?: string;
  mailParams?: Record<string, string>;
}

export interface Person {
  site?: string;
  id: string;
  email: string;
  role: "owner" | "admin" | "member" | "viewer";
  createdAt: number;
  /** Whether sign-in asks for an authenticator code. */
  twoFactor?: boolean;
  recoveryLeft?: number;
}

/** Whether locations come from DB-IP's free data, which asks to be credited. */
export const geoCredit = document.getElementById("app")?.dataset.geoCredit !== undefined;
/** The CMS that adds the script to every page, when Runlight runs inside one, such as WordPress. */
export const cms = document.getElementById("app")?.dataset.cms ?? "";
/** How this install is run, learned from the sites list: sites managed in the dashboard (the standalone server) or set in code. */
/**
 * What the install says about itself with its sites: whether it manages them, and how large its tracker is
 * gzipped, plain and with Core Web Vitals, for the setting that says what measuring them costs.
 */
export const install: { managed: boolean; tracker?: { bytes: number; vitalsBytes: number } } = { managed: false };

export interface Goal {
  id: string;
  site: string;
  name: string;
  kind: "event" | "page" | "click";
  match: string;
  clickBy: "selector" | "link" | "";
  valueMode: "none" | "fixed" | "prop";
  value: number;
  valueProp: string;
  currency: string;
  createdAt: number;
}

export interface GoalTotals {
  conversions: number;
  visitors: number;
  revenue: number;
  rate: number;
}

export type GoalInput = Omit<Goal, "id" | "site" | "createdAt">;

export interface GoalReport {
  range: Range;
  goal: Goal;
  totals: GoalTotals;
  series: Array<{ start: number; conversions: number; revenue: number }>;
  sources: Array<{ value: string } & Omit<GoalTotals, "rate">>;
  channels: Array<{ value: string } & Omit<GoalTotals, "rate">>;
  pages: Array<{ value: string } & Omit<GoalTotals, "rate">>;
}

/** One conversion, to the hour it happened in, with where its visit came from. */
export interface Conversion {
  session: string;
  hour: number;
  path: string;
  value: number;
  source: string;
  channel: string;
  country: string;
  device: string;
}

/** The way to a conversion: the visits of that day, oldest first. Times are milliseconds since the first began. */
export interface ConversionPath {
  goal: Goal;
  /** The site's local day the visitor id was made for. */
  day: string;
  hour: number;
  limit: number;
  visits: Array<{
    session: string;
    after: number;
    source: string;
    channel: string;
    referrerHost: string;
    utmCampaign: string;
    country: string;
    device: string;
    browser: string;
    skipped: number;
    skippedAt: number;
    steps: Array<{ kind: "page" | "event"; value: string; after: number; conversion?: boolean; amount?: number }>;
  }>;
}

export interface MailService {
  id: string;
  name: string;
  fields: Array<{ name: string; label: string; secret?: boolean; options?: string[]; optional?: boolean; placeholder?: string }>;
}

export interface MailState {
  source: "code" | "dashboard" | "app" | null;
  service: string;
  from: string;
  fromName: string;
  fields: Record<string, string>;
  saved: string[];
  encrypted: boolean;
  services: MailService[];
  /** The app's own mailer, such as a CMS's, when it has one; replaced while a service saved here sends instead. */
  app?: { via: string; from: string; fromName: string; replaced: boolean };
}

export interface Report {
  id: string;
  site: string;
  email: string;
  frequency: "weekly" | "monthly";
  lang: string;
  lastSentAt: number | null;
  createdAt: number;
}

export interface AssistantProvider {
  id: string;
  name: string;
  protocol: "anthropic" | "openai";
  baseUrl: string;
  model: string;
  key: "yes" | "no" | "optional";
}

/** The assistant's setup: everyone learns whether it is ready; owners also see the provider and model, never the key. */
export interface AssistantState {
  configured: boolean;
  provider?: string;
  model?: string;
  baseUrl?: string;
  keySaved?: boolean;
  encrypted?: boolean;
  providers?: AssistantProvider[];
  /** Questions each viewer may ask a day. */
  viewerDaily?: number;
}

/** The paths visits take, a column per step. "" is any other page. */
export interface JourneyAnswer {
  visits: number;
  /** Set when only the newest this many visits were read. */
  sampled?: number;
  columns: Array<{ items: Array<{ value: string; visits: number }>; visits: number; left: number }>;
  links: Array<{ step: number; from: string; to: string; visits: number }>;
  paths: Array<{ pages: string[]; visits: number }>;
}

export interface ApiToken {
  id: string;
  name: string;
  /** "" for every site. */
  site: string;
  /** "manage" also changes its site's settings, for a Runlight hub; "embed" only opens its site's dashboard inside a CMS. */
  scope?: "read" | "manage" | "embed" | "account";
  hint: string;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface Share {
  id: string;
  site: string;
  name: string;
  createdAt: number;
  path: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code = "",
  ) {
    super(message);
  }
}

/** The error a failed response carries, in the dashboard's language when its code is one the dashboard knows. */
async function failure(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => null)) as { error?: string; code?: string; params?: Record<string, string> } | null;
  // A proxy's own error page has no code: say what happened in the dashboard's language, with its status, as
  // HTTP/2 brings no reason phrase to fall back on.
  const text = (body?.code && errorText(body.code, body.params)) || body?.error || errorText("http", { status: String(response.status) })!;
  return new ApiError(response.status, text, body?.code ?? "");
}

/** fetch, with a request that never reaches the server answered in the dashboard's language rather than the browser's. */
async function reach(input: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (error) {
    if ((error as Error)?.name === "AbortError") throw error;
    throw new ApiError(0, errorText("network")!, "network");
  }
}

const reports = reportCache();
const liveReports = reportCache(1000);
const assistantReports = reportCache(30_000, 1);
const REPORT_PATHS = new Set(["stats", "series", "breakdown", "goals", "funnels", "rhythm"]);

/** Forgets reports read before, so the next asks again: once a site has its first visit, the zeros read before it are out of date. */
export function forgetReports(): void {
  reports.clear();
}

function get<T>(path: string, params: URLSearchParams): Promise<T> {
  const load = () => fetchReport<T>(path, params);
  if (path === "realtime") return liveReports.read(`${base}/${path}?${params}:${JSON.stringify(readHeaders())}`, load);
  return (REPORT_PATHS.has(path) || path === "links" || /^links\/[a-f0-9]+$/.test(path)) ? reports.read(`${base}/${path}?${params}:${JSON.stringify(readHeaders())}`, load) : load();
}

async function fetchReport<T>(path: string, params: URLSearchParams): Promise<T> {
  const response = await reach(`${base}/api/${path}?${params}`, {
    credentials: "same-origin",
    headers: readHeaders(),
  });
  if (!response.ok) {
    expired(response);
    throw await failure(response);
  }
  return response.json() as Promise<T>;
}

/** Fetches a file from the API (with a share's or an embed's header when there is one) and saves it under the server's name. */
export async function download(path: string, params: URLSearchParams): Promise<void> {
  const response = await reach(`${base}/api/${path}?${params}`, {
    credentials: "same-origin",
    headers: readHeaders(),
  });
  if (!response.ok) {
    expired(response);
    throw await failure(response);
  }
  const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "runlight-export";
  const link = document.createElement("a");
  link.href = URL.createObjectURL(await response.blob());
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

export function viewParams(view: View): URLSearchParams {
  const params = new URLSearchParams();
  if (view.site) params.set("site", view.site);
  if (view.from && view.to) {
    params.set("from", view.from);
    params.set("to", view.to);
  } else {
    params.set("period", view.period);
  }
  for (const f of view.filters) params.append("filter", `${f.dimension}:${f.op}:${f.value}`);
  // Always sent: the dashboard's default (no comparison) is not the API's.
  params.set("compare", view.compare);
  if (view.compare === "custom") {
    params.set("compare_from", view.compareFrom);
    params.set("compare_to", view.compareTo);
  }
  return params;
}

async function send<T>(method: string, path: string, body: unknown): Promise<T> {
  reports.clear();
  if (path.startsWith("assistant") || path.startsWith("account")) assistantReports.clear();
  try {
    const response = await reach(`${base}/api/${path}`, {
      method,
      credentials: "same-origin",
      headers: changeHeaders(true),
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await failure(response);
    return await response.json() as T;
  } finally {
    reports.clear();
    if (path.startsWith("assistant") || path.startsWith("account")) assistantReports.clear();
  }
}

const del = async (path: string) => {
  reports.clear();
  if (path.startsWith("assistant") || path.startsWith("account")) assistantReports.clear();
  try {
    const response = await reach(`${base}/api/${path}`, { method: "DELETE", credentials: "same-origin", headers: changeHeaders(false) });
    if (!response.ok) throw await failure(response);
  } finally {
    reports.clear();
    if (path.startsWith("assistant") || path.startsWith("account")) assistantReports.clear();
  }
};

const siteQuery = (site: string) => (site ? `?site=${encodeURIComponent(site)}` : "");

export const api = {
  links: (view: View) => get<{ prefix: string; domains: string[]; links: Link[] }>("links", viewParams(view)),
  link: (view: View, id: string) => get<LinkStats>(`links/${id}`, viewParams(view)),
  createLink: (site: string, input: { url: string; name?: string; slug?: string; domain?: string }) => send<{ link: Link }>("POST", `links${siteQuery(site)}`, input),
  updateLink: (site: string, id: string, input: { url?: string; name?: string; slug?: string; domain?: string }) => send<{ link: Link }>("PATCH", `links/${id}${siteQuery(site)}`, input),
  deleteLink: (site: string, id: string) => del(`links/${id}${siteQuery(site)}`),
  importLinks: (site: string, rows: Array<Record<string, string>>) =>
    send<{ created: number; failed: Array<{ row: number; reason: string; code?: string; params?: Record<string, string> }> }>("POST", `links/import${siteQuery(site)}`, { rows }),
  importStep: (site: string, source: string, credentials: Record<string, string>, cursor: string | null, done: number) =>
    send<{ cursor: string | null; done: number; total: number | null; links: number; clicks: number; skipped: number; failed: Array<{ slug: string; reason: string; code?: string; params?: Record<string, string> }> }>(
      "POST",
      `links/import/${source}${siteQuery(site)}`,
      { credentials, cursor, done },
    ),
  observeKey: (site: string) => get<{ key: string }>("observe-key", new URLSearchParams({ site })),
  newObserveKey: (site: string) => send<{ key: string }>("POST", `observe-key/new${siteQuery(site)}`, {}),
  goalDefinitions: (site: string) => get<{ goals: Goal[] }>("goals", new URLSearchParams({ site, definitions: "1" })),
  funnelDefinitions: (site: string) => get<{ funnels: Funnel[] }>("funnels", new URLSearchParams({ site, definitions: "1" })),
  funnels: (view: View) => get<{ funnels: Funnel[] }>("funnels", viewParams(view)),
  saveFunnel: (site: string, id: string | null, funnel: { name: string; steps: FunnelStep[] }) =>
    send<{ funnel: Funnel }>(id ? "PATCH" : "POST", `funnels${id ? `/${id}` : ""}${siteQuery(site)}`, funnel),
  deleteFunnel: (site: string, id: string) => del(`funnels/${id}${siteQuery(site)}`),
  account: () => get<{ account: Person }>("account", new URLSearchParams()),
  changePassword: (current: string, next: string, revokeTokens = false) => send<{ ok: true }>("POST", "account/password", { current, next, ...(revokeTokens ? { revokeTokens: true } : {}) }),
  signOutEverywhere: () => send<{ ok: true }>("POST", "account/sign-out-everywhere", {}),
  twoFactorStart: (password: string) => send<{ secret: string; uri: string }>("POST", "account/2fa/start", { password }),
  twoFactorConfirm: (code: string) => send<{ recovery: string[] }>("POST", "account/2fa/confirm", { code }),
  twoFactorRecovery: (password: string) => send<{ recovery: string[] }>("POST", "account/2fa/recovery", { password }),
  twoFactorDisable: (password: string) => send<{ ok: true }>("POST", "account/2fa/disable", { password }),
  pickTicket: (site: string, origin: string, back: string, nonce: string) => send<{ ticket: string }>("POST", `pick${siteQuery(site)}`, { origin, return: back, nonce }),
  resetTwoFactor: (id: string, password: string) => send<{ ok: true }>("DELETE", `people/${id}/2fa`, { password }),
  people: () => get<{ people: Person[]; invites?: PendingInvite[] }>("people", new URLSearchParams()),
  addPerson: (email: string, role: Person["role"], site?: string) => send<InviteSent>("POST", "people", { email, role, ...(site === undefined ? { allSites: true } : { site }) }),
  resendInvite: (id: string) => send<InviteSent>("POST", `invites/${id}/resend`, {}),
  cancelInvite: (id: string) => del(`invites/${id}`),
  handOver: (id: string, password: string) => send<{ people: Person[] }>("POST", `people/${id}/owner`, { password }),
  setRole: (id: string, role: Person["role"]) => send<{ person: Person }>("PATCH", `people/${id}`, { role }),
  removePerson: (id: string) => del(`people/${id}`),
  eventProps: (view: View, event: string, key: string | null) => {
    const params = viewParams(view);
    params.set("event", event);
    if (key) params.set("key", key);
    return get<{ event: string; keys: Array<{ key: string; events: number }>; key: string | null; rows: Array<{ value: string; events: number; visitors: number }> }>("event-props", params);
  },
  umamiWebsites: (credentials: Record<string, string>) => send<{ websites: Array<{ id: string; name: string; domain: string }> }>("POST", "import/umami/websites", { credentials }),
  importVisits: (site: string, credentials: Record<string, string>, website: string, cursor: string | null) =>
    send<{ cursor: string | null; done: number; total: number; pageviews: number; events: number; visits: number }>("POST", `import/umami/visits${siteQuery(site)}`, { credentials, website, cursor }),
  /** `secret` is the one the first batch's answer gave, so every batch of a file keys its visitors alike. */
  imports: (site: string) => get<{ imports: ImportSummary[] }>("imports", new URLSearchParams({ site })),
  importDetail: (site: string, id: string) =>
    get<{ import: ImportSummary; months: Array<{ month: string; visitors: number; visits: number; pageviews: number }> }>(`imports/${id}`, new URLSearchParams({ site })).then((r) => ({
      summary: r.import,
      months: r.months,
    })),
  startImport: (site: string, source: string) => send<{ import: ImportSummary }>("POST", `imports${siteQuery(site)}`, { source }),
  importRows: (site: string, id: string, rows: unknown[]) => send<{ addedDays: number; skippedDays: number; rows: number }>("POST", `imports/${id}/rows${siteQuery(site)}`, { rows }),
  keepImport: (site: string, id: string) => send<{ import: ImportSummary }>("POST", `imports/${id}/keep${siteQuery(site)}`, {}),
  deleteImport: (site: string, id: string) => del(`imports/${id}${siteQuery(site)}`),
  importCsvVisits: (site: string, rows: Array<Record<string, string>>, secret?: string) =>
    send<{ pageviews: number; events: number; visits: number; skipped: number; secret?: string }>("POST", `import/csv/visits${siteQuery(site)}`, { rows, ...(secret ? { secret } : {}) }),
  goals: (view: View) =>
    get<{ visitors: number; goals: Array<Goal & GoalTotals & { previous?: GoalTotals }> }>("goals", viewParams(view)),
  goal: (view: View, id: string) => get<GoalReport>(`goals/${id}`, viewParams(view)),
  conversions: (view: View, id: string) => get<{ limit: number; conversions: Conversion[] }>(`goals/${id}/conversions`, viewParams(view)),
  conversionPath: (view: View, id: string, session: string) => get<ConversionPath>(`goals/${id}/conversions/${encodeURIComponent(session)}`, viewParams(view)),
  createGoal: (site: string, input: GoalInput) => send<{ goal: Goal }>("POST", `goals${siteQuery(site)}`, input),
  updateGoal: (site: string, id: string, input: GoalInput) => send<{ goal: Goal }>("PATCH", `goals/${id}${siteQuery(site)}`, input),
  deleteGoal: (site: string, id: string) => del(`goals/${id}${siteQuery(site)}`),
  // A connected site's reports go out through its own install's mail service.
  mail: (site?: string) => get<MailState>("mail", new URLSearchParams(site ? { site } : {})),
  connect: (url: string, site?: string) => send<{ authorize: string }>("POST", "sites/connect", { url, ...(site ? { site } : {}) }),
  assistant: () => assistantReports.read("assistant", () => get<AssistantState>("assistant", new URLSearchParams())),
  cachedAssistant: () => assistantReports.peek<AssistantState>("assistant"),
  saveAssistant: (input: { provider: string; model: string; baseUrl: string; key: string }) => send<{ ok: true }>("PUT", "assistant", input),
  removeAssistant: () => del("assistant"),
  saveAssistantLimit: (viewerDaily: number) => send<{ viewerDaily: number }>("PUT", "assistant/limits", { viewerDaily }),
  assistantModels: (input: { provider: string; baseUrl: string; key: string }) => send<{ models: Array<{ id: string; name: string }> }>("POST", "assistant/models", input),
  ask: (site: string, messages: Array<{ role: "user" | "assistant"; content: string }>, view: string, language: string) =>
    send<{ reply: string; tools: string[]; action?: unknown; notice?: string }>("POST", "assistant/chat", { site, messages, view, language }),
  saveMail: (input: Record<string, string>) => send<{ ok: true }>("PUT", "mail", input),
  removeMail: () => del("mail"),
  testMail: (to: string, lang: string) => send<{ ok: true }>("POST", "mail/test", { to, lang }),
  reports: (site: string) => get<{ reports: Report[]; languages: string[] }>("reports", new URLSearchParams(site ? { site } : {})),
  addReport: (site: string, input: { email: string; frequency: string; lang: string }) => send<{ report: Report }>("POST", `reports${siteQuery(site)}`, input),
  deleteReport: (site: string, id: string) => del(`reports/${id}${siteQuery(site)}`),
  sendReport: (site: string, id: string) => send<{ ok: true }>("POST", `reports/${id}/send${siteQuery(site)}`, {}),
  tokens: () => get<{ tokens: ApiToken[] }>("tokens", new URLSearchParams()),
  createToken: (name: string, site: string, scope?: "embed" | "manage") => send<{ token: ApiToken; secret: string }>("POST", "tokens", { name, site, ...(scope ? { scope } : {}) }),
  deleteToken: (id: string) => del(`tokens/${id}`),
  shares: (site: string) => get<{ shares: Share[] }>("shares", new URLSearchParams(site ? { site } : {})),
  createShare: (site: string, name: string) => send<{ share: Share }>("POST", `shares${siteQuery(site)}`, { name }),
  renameShare: (site: string, id: string, name: string) => send<{ share: Share }>("PATCH", `shares/${id}${siteQuery(site)}`, { name }),
  deleteShare: (site: string, id: string) => del(`shares/${id}${siteQuery(site)}`),
  linkDomains: (site: string) => get<{ domains: string[] }>("link-domains", new URLSearchParams(site ? { site } : {})),
  addLinkDomain: (site: string, domain: string) => send<{ domain: string }>("POST", `link-domains${siteQuery(site)}`, { domain }),
  checkLinkDomain: (site: string, domain: string) =>
    get<{ domain: string; working: boolean; reason: string; code?: string; params?: Record<string, string>; target?: { host: string; addresses: string[] } }>(`link-domains/${encodeURIComponent(domain)}/check`, new URLSearchParams(site ? { site } : {})),
  removeLinkDomain: (site: string, domain: string) => del(`link-domains/${encodeURIComponent(domain)}${siteQuery(site)}`),
  updateSite: (id: string, patch: { name?: string; timezone?: string; hostnames?: string; retentionMonths?: number | null; privacySignals?: boolean; vitals?: boolean }) => send<{ site: Site }>("PATCH", `sites/${encodeURIComponent(id)}`, patch),
  /** The install's own version, as GET <base>/api reports it. */
  about: async () => {
    const response = await reach(`${base}/api`, { credentials: "same-origin" });
    if (!response.ok) throw await failure(response);
    return (await response.json()) as { name: string; version: string; api: number };
  },
  sites: () =>
    get<{ sites: Site[]; managed?: boolean; tracker?: { bytes: number; vitalsBytes: number }; moving?: { through: number } }>("sites", new URLSearchParams()).then((r) => {
      install.managed = Boolean(r.managed);
      if (r.tracker) install.tracker = r.tracker;
      return r;
    }),
  addSite: (site: { name: string; hostnames?: string; timezone?: string; remote?: { url: string; token: string } }) => send<{ site: Site }>("POST", "sites", site),
  deleteSite: (id: string, password?: string) => send<{ ok: true }>("DELETE", `sites/${encodeURIComponent(id)}`, password === undefined ? {} : { password }),
  stats: (view: View) => get<{ range: Range; compare?: { from: string; to: string }; stats: Stats; previous?: Stats }>("stats", viewParams(view)),
  hostnameSuggestions: (view: View) => {
    const params = viewParams({ ...view, compare: "off", compareFrom: "", compareTo: "" });
    params.set("dimension", "hostname");
    params.set("limit", "12");
    // Older SDKs may ignore this hint and return full rows, which work here too.
    params.set("suggestions", "1");
    return get<{ rows: Array<{ value: string }> }>("breakdown", params);
  },
  series: (view: View) => get<{ range: Range; points: Point[]; previous?: Point[] }>("series", viewParams(view)),
  breakdown: (view: View, dimension: string, limit: number) => {
    const params = viewParams({ ...view, compare: "off", compareFrom: "", compareTo: "" });
    params.set("dimension", dimension);
    params.set("limit", String(Math.max(50, limit)));
    return get<{ rows: Row[] }>("breakdown", params).then((result) => ({ ...result, rows: result.rows.slice(0, limit) }));
  },
  rhythm: (view: View) => get<{ grid: number[][]; cells: RhythmCell[][] }>("rhythm", viewParams(view)),
  journeys: (view: View, options: { steps: number; start: string; end: string; through: { step: number; value: string } | null }) => {
    const params = viewParams(view);
    params.set("steps", String(options.steps));
    if (options.start) params.set("start", options.start);
    if (options.end) params.set("end", options.end);
    if (options.through) params.set("through", `${options.through.step}:${options.through.value}`);
    return get<JourneyAnswer>("journeys", params);
  },
  // Cities for the live map, which the install sends only when asked; a share link gets none either way.
  realtime: (site: string) => get<Realtime>("realtime", new URLSearchParams(site ? { site, cities: "1" } : { cities: "1" })),
  vitals: (view: View) => get<VitalsReport>("vitals", viewParams(view)),
};

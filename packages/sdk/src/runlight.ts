import { locate, type GeoLookup } from "./geo.js";
import { randomId, randomSalt, visitorHash } from "./hash.js";
import { seal, unseal } from "./mail/secret.js";
import { MailError, SERVICES, checkConfig, send, type MailConfig, type Message } from "./mail/transports.js";
import { buildReport, lastPeriod } from "./reports.js";
import { parsePayload, MAX_BODY, type Payload, type Vitals } from "./payload.js";
import { Links } from "./links.js";
import { PROVIDERS, type AssistantSettings } from "./assistant.js";
import { readJsonCapped, readTextCapped } from "./body.js";
import { installAddress, installFetch, metadataHost, publicAddress } from "./safefetch.js";
import { RateLimit } from "./limit.js";
import { decodePart } from "./path.js";
import { createRoutes, type Routes, type RoutesOptions } from "./routes.js";
import { attribute, parsePage, stripWww, type Page } from "./sources.js";
import { EVENT_TAIL_MS, type ReportRow, type SessionRow, type SiteOverrides, type SiteRow, type SqlStore } from "./store.js";
import { addDays, isTimezone, localDate, startOf } from "./time.js";
import { aiAgent, isBot, parseClient } from "./ua.js";
import { checkAgent, downloadRangeList, readRangeList } from "./agentcheck.js";
import { AGENT_RANGES } from "./data/agent-ranges.js";
import { Waiting } from "./waiting.js";

export interface SiteOptions {
  /** Stable id, stored with every row. Default "default". */
  id?: string;
  name?: string;
  /**
   * Hostnames that belong to this site, without www. With one site, empty
   * means any hostname. With several, each site needs at least one.
   */
  hostnames?: string[];
  /** IANA timezone for reports, such as "Europe/London". Default "UTC". */
  timezone?: string;
}

export interface RunlightOptions {
  store: SqlStore;
  /** The site this install counts. Ignored when `sites` is given. */
  site?: SiteOptions;
  /** Several sites in one install, told apart by hostname. */
  sites?: SiteOptions[];
  /**
   * Sites are added, changed, and deleted in the dashboard and kept in the
   * database, as the standalone server does. `site` and `sites` are ignored.
   */
  managedSites?: boolean;
  /** Looks up a location for an IP when the platform sends no location headers. */
  geo?: GeoLookup;
  /**
   * Read the client IP from forwarding headers: the last X-Forwarded-For
   * entry, which the nearest proxy wrote, then X-Real-IP, then
   * CF-Connecting-IP. Name one of them to read only that header, such as
   * "cf-connecting-ip" behind Cloudflare and another proxy. Left out, the
   * headers count only on a connection from this computer or a private
   * network, where proxies and load balancers connect from, so a client that
   * reaches the app straight from the internet cannot choose its own address.
   * Where the app passes no connection address on (a fetch handler, as in
   * Next.js), they count on a hosting platform (Vercel, Netlify, Cloudflare,
   * and the like) and outside production; a production server of your own
   * behind a proxy needs this set, to true or to the proxy's header.
   * True reads them from anywhere, for a CDN that connects from public
   * addresses. False reads only the socket's address.
   */
  trustProxy?: boolean | "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip";
  /** Where short links on the app's own domain live, as `{linkPath}/{slug}`. Default "/go". */
  linkPath?: string;
  /**
   * How email reports, invites, and sign-in links are sent. Either a mail
   * service in code, `{ service: "resend", apiKey, from }`, which the
   * dashboard shows and cannot change, or a mailer of the app's own,
   * `{ send, from, fromName?, via }`, such as a CMS's. The app's mailer is
   * a default: a service saved in the dashboard takes its place, and
   * removing that service goes back to it. `via` names it there, such as
   * "WordPress (WP Mail SMTP)". Without either, the service is set up in
   * Settings.
   */
  mail?: MailSettings | AppMailer;
  /**
   * The ids of the mail services Settings offers and saves, such as every
   * service but "smtp" in an app that cannot keep connections of its own
   * open. Default every service. A service saved earlier that is not in the
   * list counts as none, so the app's mailer, if there is one, sends instead.
   */
  mailServices?: string[];
  /**
   * Encrypts the keys kept in the database: the mail service's, the AI
   * Assistant's, and the tokens for connected installs. Default the
   * RUNLIGHT_SECRET environment variable, then RUNLIGHT_TOKEN.
   */
  secret?: string;
  /**
   * Tracker requests allowed per visitor address per minute, counted in
   * memory by each process. Default 120, which a real visitor never reaches;
   * false turns the limit off.
   */
  rateLimit?: number | false;
  /**
   * Lets a connected install be at http://localhost or http://127.0.0.1, for
   * trying a hub and an app on one machine. Default false: otherwise anyone
   * who can add a site could have this server ask services on its own
   * machine, so other installs must be public https addresses.
   */
  localInstalls?: boolean;
  /**
   * Downloads the address lists AI companies publish, at most once a day during the scheduled check,
   * so requests that name an agent are checked against current addresses. Default false: the lists
   * that came with this version are used, and Runlight makes no requests of its own for them.
   */
  updateAgentRanges?: boolean;
  /** For tests. */
  now?: () => number;
}

/** How often the scheduled check downloads the agents' address lists, when updateAgentRanges is on. */
const AGENT_RANGES_EVERY_MS = 86_400_000;

/** A mail service and who reports come from. */
export type MailSettings = MailConfig & { from: string; fromName?: string };

/** A mailer of the app's own, such as a CMS's, that sends each message itself. */
export interface AppMailer {
  send(message: Message): Promise<void>;
  /** The address messages come from. */
  from: string;
  fromName?: string;
  /** What the dashboard calls it, such as "WordPress (WP Mail SMTP)". */
  via: string;
}

/** The mail Runlight sends with: a service from code or the dashboard, or the app's own mailer (service "app"). */
export type MailInUse = MailSettings & { source: "code" | "dashboard" | "app"; via?: string };

/** Per request facts an adapter knows and a Fetch Request does not carry. */
export interface RequestContext {
  /** The address of the connection, used when no forwarding header names the client. */
  ip?: string;
}

/** Another Runlight install a site is read from: its address, its token there, and its own id for the site. */
export interface Remote {
  url: string;
  token: string;
  site: string;
  hostnames: string[];
  /** "manage" when the token may change the site's settings there; older connections read only. */
  scope?: "read" | "manage";
}

/** What a connected install last said about its site, and whether it answered this server at all. */
export interface RemoteInfo {
  lastSeen: number | null;
  retentionMonths: number | null | undefined;
  /** Whether the install drops hits that ask not to be tracked; undefined when it does not say. */
  privacySignals: boolean | undefined;
  vitals?: boolean | undefined;
  connection: "ok" | "refused" | "unreachable";
}

/** A path on every link domain that answers when the domain reaches this Runlight. */
export const LINK_DOMAIN_CHECK = "/.well-known/runlight-link-domain";

/** Raised whenever what a rolled-up day holds changes. 2: the heatmap counts visits only. 3: a page counts the views that can report time. */
const ROLLUP_VERSION = 3;
/** Days of rollups built per site in one scheduled check, and how long after a day ends it is built. */
const ROLLUP_BATCH = 10;
/** The most a connected install's list of sites may weigh; a real one is a few kilobytes. */
const REMOTE_MAX_BYTES = 2 * 1024 * 1024;
/** On a database that caps statements per request (Cloudflare D1), fewer days a check, about 30 statements. */
const METERED_ROLLUP_BATCH = 4;
const ROLLUP_DELAY_MS = 2 * 3_600_000;
/** How soon the link domains are asked for again after the database could not give them. */
const LINK_DOMAINS_RETRY_MS = 5_000;
/** The longest a tracker hit waits for the tables while another process creates or upgrades them. */
const TRACKER_WAIT_MS = 10_000;

/** The choices for how long a site keeps its visits. */
export const RETENTION_MONTHS = [6, 12, 24, 36, 60];

/** Thirty minutes without a request ends a session. */
export const SESSION_IDLE_MS = 30 * 60 * 1000;

function siteRow(options: SiteOptions, index: number): SiteRow {
  const timezone = options.timezone ?? "UTC";
  if (!isTimezone(timezone)) throw new Error(`Runlight: unknown timezone "${timezone}"`);
  const id = options.id ?? (index === 0 ? "default" : "");
  if (!id || !/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) throw new Error(`Runlight: site id "${id}" must be letters, digits, dots, dashes, or underscores`);
  return {
    id,
    name: options.name ?? (options.hostnames?.[0] ?? "My site"),
    hostnames: (options.hostnames ?? []).map(stripWww),
    timezone,
  };
}

/** An environment variable, trimmed, or undefined when it is empty or the runtime has none. */
export const envValue = (name: string): string | undefined => {
  const value = typeof process === "undefined" ? undefined : process.env[name];
  return value?.trim() ? value.trim() : undefined;
};

/** The shortest a secret or token can be without being worth guessing. */
export const SHORTEST_SECRET = 32;
const warnedShort = new Set<string>();

/**
 * Says once, for each of the secret and the token, when one is short enough to guess. Runlight still runs, since
 * refusing would stop an install that ran before this was checked.
 */
export function warnIfShort(name: "secret" | "token", value: string | null | undefined): void {
  if (!value || value.length >= SHORTEST_SECRET || warnedShort.has(name)) return;
  warnedShort.add(name);
  const does = name === "secret" ? "It signs every session and encrypts the saved mail and assistant keys" : "Anyone who guesses it has the whole API";
  console.warn(`Runlight: the ${name} is only ${value.length} characters long. ${does}. Use ${SHORTEST_SECRET} or more random characters, such as the output of: openssl rand -hex 32`);
}

/** A setting refused, such as a site's domain or the assistant's service, as a code the dashboard says in its own words. */
/** Whether a request carries Do Not Track or Global Privacy Control, the browser's ask not to be tracked. */
export function asksNotToTrack(request: Request): boolean {
  return request.headers.get("sec-gpc")?.trim() === "1" || request.headers.get("dnt")?.trim() === "1";
}

export class SettingsError extends RangeError {
  constructor(
    message: string,
    readonly code: string,
    readonly params: Record<string, string> = {},
  ) {
    super(message);
  }
}

/** What passes for an email address: something@somewhere.tld, with no spaces, quotes, or angle brackets. */
const EMAIL_PATTERN = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
/** The longest an address is read: no real one is longer, and the pattern is slow on a very long string. */
export const EMAIL_MAX = 320;
export const EMAIL = { test: (value: string): boolean => value.length <= EMAIL_MAX && EMAIL_PATTERN.test(value) };

/** A tracker hit as it is recorded: no address and no user agent, so one can wait in the store for later. */
interface Hit {
  site: string;
  at: number;
  kind: Payload["kind"];
  pageviewId: string;
  path: string;
  hostname: string;
  title: string;
  name: string;
  props: Record<string, string> | null;
  engagedMs: number;
  scroll: number | null;
  /** A page's Core Web Vitals, on a "vitals" hit. Optional, as a hit kept for ClickHouse by an older version has none. */
  vitals?: Vitals | null;
}

/** What a new visit is attributed to: where it came from, and its place and device. */
type VisitColumns = Omit<SessionRow, "id" | "site" | "visitor" | "startedAt">;

/** Who sent a hit, worked out only when a hit needs it: the visitor's hashes (today's first), and a new visit's columns. */
interface Sender {
  visitors(): Promise<string[]>;
  visit(): Promise<VisitColumns>;
}

/** A hit waiting for the store, with its sender worked out when it came. */
interface WaitingHit {
  hit: Hit;
  visitors: string[];
  visit: VisitColumns | null;
  done?: Progress;
}

/**
 * How far recording a hit got: its visit, and which of its writes went in. A hit tried again after a write
 * failed skips the ones before it, so a visit's counts never take the same hit twice.
 */
interface Progress {
  session?: { id: string; visitor: string };
  touched?: true;
  engaged?: true;
}

/** Runs `fn` when first asked and gives every caller its answer, or runs it again after it failed. */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let result: Promise<T> | null = null;
  return () =>
    (result ??= fn().catch((error) => {
      result = null;
      throw error;
    }));
}

export class Runlight {
  readonly store: SqlStore;
  /** The sites as configured in code, or as kept in the database when they are managed. */
  private configured: SiteRow[];
  /** Whether sites are managed in the dashboard. */
  readonly managedSites: boolean;
  /** Sites counted by another Runlight install, read through its API with the token it gave, read or manage. */
  private readonly remotes = new Map<string, Remote>();
  private readonly remoteSeen = new Map<string, { at: number } & RemoteInfo>();
  private overrides = new Map<string, SiteOverrides>();
  private readonly geo: GeoLookup | undefined;
  private readonly trustProxy: boolean | "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip";
  /** True when trustProxy was left at its default, which believes forwarding headers only from a private address. */
  private readonly trustPrivate: boolean;
  /** True until a public address has sent forwarding headers that the default did not believe, and been warned about once. */
  private warnDirect: boolean;
  /**
   * Whether, with trustProxy left at its default, a request that comes with no address of its connection has
   * its forwarding headers believed: on a hosting platform, whose proxy is the only way in, and outside
   * production. A production server of its own could be reached straight from the internet.
   */
  private readonly trustUnaddressed: boolean;
  private warnUnaddressed: boolean;
  /** AI agent fetches allowed per address per minute, ten times the tracker's limit, since a crawler reads fast. */
  private readonly fetchLimit: RateLimit | null;
  private readonly limit: RateLimit | null;
  private readonly updateAgentRanges: boolean;
  /** The agents' address lists in use: downloaded ones from the database when there are any, else those that came with this version. */
  private agentRanges: Record<string, string[]> = AGENT_RANGES.lists;
  readonly now: () => number;
  /** Short links: create, change, delete, and import. */
  readonly links: Links;
  /** Where links on the app's own domain are served, such as "/go". */
  readonly linkPath: string;
  /**
   * Where routes() serves the dashboard and API, which a link domain leaves alone. Middleware often runs
   * apart from the routes, where none were made, so the default "/runlight" stands in there.
   */
  readonly routeBases = new Set<string>();
  private ready: Promise<void> | null = null;
  /** Set once init() has finished. */
  private initialized = false;
  /** The scheduled check under way, which a second caller shares, and when planner statistics were last gathered. */
  private checking: Promise<{ ok: true; reports: { sent: number; failed: number } }> | null = null;
  private optimizedAt = 0;
  /** When statistics were last checked for staleness, which reports do at most hourly. */
  private freshenedAt = 0;
  private linkDomainCache: { at: number; domains: Set<string> } | null = null;
  /** Work queued per key by oneAtATime, such as one visitor's session. */
  private readonly turns = new Map<string, Promise<void>>();
  /** Hits waiting in the store while ClickHouse cannot take them, when the store keeps them (see Waiting). */
  private readonly waiting: Waiting<WaitingHit> | null;
  /** Each timezone's salts for its current day, so a lookup is a map read until midnight there. */
  private readonly salts = new Map<string, { day: string; today: string; yesterday: string | null }>();
  private readonly mailInCode: MailSettings | undefined;
  /** The app's own mailer, used while no service is saved in the dashboard. */
  readonly appMailer: AppMailer | null;
  /** The mail services Settings offers and saves: every one, unless `mailServices` names fewer. */
  readonly mailServices: typeof SERVICES;
  /** Encrypts the keys kept in the database; null leaves them readable, and the dashboard says so. */
  readonly secret: string | null;
  /** Whether a connected install may be on this machine, at http://localhost or http://127.0.0.1. */
  readonly localInstalls: boolean;

  constructor(options: RunlightOptions) {
    if (!options?.store) throw new Error("Runlight: pass a store, such as sqlite({ path: \"./data/runlight.db\" })");
    this.store = options.store;
    this.waiting = this.store.keepsWaiting
      ? new Waiting<WaitingHit>(this.store, (w) => this.recordWaiting(w), (w) => w.visitors[0] ?? "", () => this.now())
      : null;
    this.managedSites = options.managedSites ?? false;
    const configured = this.managedSites ? [] : options.sites?.length ? options.sites : [options.site ?? {}];
    this.configured = configured.map(siteRow);
    if (this.configured.length > 1 && this.configured.some((site) => site.hostnames.length === 0)) {
      throw new Error("Runlight: with several sites, give each one its hostnames");
    }
    if (new Set(this.configured.map((site) => site.id)).size !== this.configured.length) {
      throw new Error("Runlight: two sites share an id");
    }
    this.geo = options.geo;
    this.trustProxy = options.trustProxy ?? true;
    this.trustPrivate = options.trustProxy === undefined;
    this.warnDirect = this.trustPrivate;
    this.trustUnaddressed = envValue("NODE_ENV") !== "production" || hostingPlatform();
    this.warnUnaddressed = this.trustPrivate && !this.trustUnaddressed;
    const perMinute = options.rateLimit ?? 120;
    // false, 0, or anything that is not a positive number means no limit, never a limit of nothing.
    this.limit = perMinute === false || !(Number(perMinute) > 0) ? null : new RateLimit(Number(perMinute), () => this.now());
    this.fetchLimit = this.limit ? new RateLimit(Number(perMinute) * 10, () => this.now()) : null;
    this.now = options.now ?? Date.now;
    this.updateAgentRanges = options.updateAgentRanges ?? false;
    this.links = new Links(this);
    this.linkPath = `/${(options.linkPath ?? "/go").replace(/^\/+|\/+$/g, "")}`;
    const mail = options.mail;
    if (mail && typeof (mail as AppMailer).send === "function") {
      const app = mail as AppMailer;
      if (!EMAIL.test(app.from ?? "")) throw new Error("Runlight: the app's mailer needs a from address, like reports@example.com");
      this.appMailer = app;
      this.mailInCode = undefined;
    } else {
      this.appMailer = null;
      this.mailInCode = mail as MailSettings | undefined;
    }
    const offered = options.mailServices;
    for (const id of offered ?? []) {
      if (!SERVICES.some((s) => s.id === id)) throw new Error(`Runlight: mailServices names "${id}", which is not a mail service`);
    }
    this.mailServices = offered ? SERVICES.filter((s) => offered.includes(s.id)) : SERVICES;
    this.localInstalls = options.localInstalls ?? false;
    this.secret = options.secret ?? envValue("RUNLIGHT_SECRET") ?? envValue("RUNLIGHT_TOKEN") ?? null;
    warnIfShort("secret", this.secret);
  }

  /**
   * The mail Runlight sends with: a service from code, or as saved in the
   * dashboard, or else the app's own mailer, as service "app". Null when
   * there is none.
   */
  async mailSettings(): Promise<MailInUse | null> {
    if (this.mailInCode) return { ...this.mailInCode, source: "code" };
    await this.init();
    const sealed = await this.store.setting("mail");
    const opened = sealed ? await unseal(sealed, this.secret) : null;
    const saved = opened ? (JSON.parse(opened) as MailSettings) : null;
    // A service no longer offered counts as none, so it is never sent through.
    if (saved && (this.mailServices === SERVICES || this.mailServices.some((s) => s.id === saved.service))) return { ...saved, source: "dashboard" };
    const app = this.appMailer;
    if (!app) return null;
    return { service: "app", from: app.from, ...(app.fromName ? { fromName: app.fromName } : {}), via: app.via, source: "app" };
  }

  /**
   * Saves the mail service from the dashboard. A secret field left blank
   * keeps the saved value, so the browser never needs to see it.
   */
  async saveMailSettings(input: Record<string, unknown> | null): Promise<void> {
    if (this.mailInCode) throw new MailError("The mail service is set in code", "mail_in_code", {});
    if (input === null) return this.store.setSetting("mail", null);
    const current = await this.mailSettings();
    const before = current?.source === "dashboard" ? current : null;
    const service = SERVICES.find((x) => x.id === input.service);
    if (!service) throw new MailError("Pick a mail service", "mail_service", {});
    if (!this.mailServices.includes(service)) throw new MailError(`${service.name} is not offered here. Pick another mail service`, "mail_service", { service: service.id });
    const settings: Record<string, string> = { service: service.id };
    for (const f of service.fields) if (!f.secret) settings[f.name] = String(input[f.name] ?? "").trim();
    // A blank secret keeps the saved one only while the connection is the same,
    // so changing the host cannot send a saved password somewhere new.
    const sameConnection = before?.service === service.id && service.fields.every((f) => f.secret || String(before[f.name] ?? "") === settings[f.name]);
    for (const f of service.fields) {
      if (!f.secret) continue;
      const given = String(input[f.name] ?? "").trim();
      settings[f.name] = !given && sameConnection ? String(before?.[f.name] ?? "") : given;
    }
    const from = String(input.from ?? "").trim();
    if (!EMAIL.test(from)) throw new MailError("Enter the address reports come from, like reports@example.com", "mail_from", {});
    const fromName = String(input.fromName ?? "").trim().slice(0, 80);
    const config = { ...settings, from, ...(fromName ? { fromName } : {}) } as MailSettings;
    checkConfig(config);
    if (config.service === "smtp" && config.host && (await metadataHost(config.host))) {
      throw new MailError(`${config.host} is a link-local or cloud metadata address, which Runlight never connects to`, "address_refused", { host: config.host });
    }
    await this.store.setSetting("mail", await seal(JSON.stringify(config), this.secret));
  }

  /** Sends one email through the mail service, or the app's own mailer when no service is saved. */
  async sendMail(message: Omit<Message, "from" | "fromName">): Promise<void> {
    const settings = await this.mailSettings();
    if (!settings) throw new MailError("Set up a mail service first", "mail_unset", {});
    const full: Message = { ...message, from: settings.from, ...(settings.fromName ? { fromName: settings.fromName } : {}) };
    if (settings.source !== "app") return send(settings, full);
    try {
      await this.appMailer!.send(full);
    } catch (error) {
      if (error instanceof MailError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new MailError(`${settings.via} could not send it${detail ? `: ${detail}` : ""}`, "mail_app_failed", { via: settings.via ?? "", detail });
    }
  }

  /**
   * Sends every report that is due: last week's on Monday from 8am, last
   * month's on the 1st, in each site's timezone. Safe to run often; each
   * period goes out once. Called by check().
   */
  async sendReports(): Promise<{ sent: number; failed: number }> {
    await this.init();
    const result = { sent: 0, failed: 0 };
    const reports = await this.store.reports();
    if (reports.length === 0 || !(await this.mailSettings())) return result;
    const now = this.now();
    for (const r of reports) {
      const site = this.site(r.site);
      if (!site) continue;
      const period = lastPeriod(r.frequency, now, site.timezone);
      if (now < period.dueAt || r.lastPeriod === period.key) continue;
      if (!(await this.store.claimReport(r.id, period.key, now))) continue;
      try {
        await this.deliverReport(r, site, period);
        result.sent++;
      } catch (error) {
        await this.store.releaseReport(r.id, period.key, r.lastPeriod);
        console.error(`Runlight: could not send the ${r.frequency} report for ${site.name} to ${r.email}:`, (error as Error).message);
        result.failed++;
      }
    }
    return result;
  }

  /** Builds and sends one report. Also used by "Send a sample now". */
  async deliverReport(r: ReportRow, site: SiteRow, period = lastPeriod(r.frequency, this.now(), site.timezone)): Promise<void> {
    const unsubscribe = `${r.origin}/unsubscribe/${r.token}`;
    const report = await buildReport(this, site, r.frequency, period, r.lang, { dashboard: `${r.origin}/?site=${encodeURIComponent(site.id)}`, unsubscribe, home: r.origin });
    await this.sendMail({
      to: r.email,
      subject: report.subject,
      html: report.html,
      text: report.text,
      headers: { "List-Unsubscribe": `<${unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    });
  }

  /** Whether init() finished within `ms`; false while it is still waiting, such as on another process creating the tables. Its errors are thrown. */
  private async readyWithin(ms: number): Promise<boolean> {
    if (this.initialized) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    });
    try {
      return await Promise.race([this.init().then(() => true as const), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Creates tables and records the configured sites. Runs once. */
  init(): Promise<void> {
    this.ready ??= (async () => {
      await this.store.migrate();
      // A database that never had its statistics gathered gets them now, before any report is read, rather
      // than at the first scheduled check, which an app may never run.
      await this.store.optimize(true);
      if (this.managedSites) {
        this.configured = await this.store.sites();
        await this.loadRemotes();
      }
      for (const site of this.configured) await this.store.upsertSite(site, this.now());
      this.overrides = await this.store.siteOverrides();
      // A process starting with a timezone set in code is the newest word on it: if the code changed it,
      // the days built in the old one are cleared here, once, and never by a process still running.
      for (const site of this.sites) {
        if (this.remotes.has(site.id)) continue;
        const stored = await this.store.setting(`rollup-zone:${site.id}`);
        const zone = stored ? (JSON.parse(stored) as { zone: string }).zone : null;
        if (zone === null) await this.store.setSetting(`rollup-zone:${site.id}`, JSON.stringify({ zone: site.timezone, since: 0 }));
        else if (zone !== site.timezone) await this.zoneChanged(site.id, site.timezone);
      }
      this.initialized = true;
    })().catch((error) => {
      this.ready = null;
      throw error;
    });
    return this.ready;
  }

  routes(options: RoutesOptions = {}): Routes {
    return createRoutes(this, options);
  }

  /** The sites, with any settings changed in the dashboard applied. */
  get sites(): SiteRow[] {
    return this.configured.map((site) => ({ ...site, ...this.overrides.get(site.id) }));
  }

  /** Checks a list of hostnames for a managed site: at least one, each a domain, none taken. */
  private hostnamesFor(input: unknown, except?: string): string[] {
    const list = (Array.isArray(input) ? input : String(input ?? "").split(/[\s,]+/))
      .map((h) => stripWww(String(h).trim().replace(/^https?:\/\//, "").replace(/[/:].*$/, "")))
      .filter(Boolean);
    const hostnames = [...new Set(list)];
    if (hostnames.length === 0) throw new SettingsError("Add the site's domain, like example.com", "site_domain_needed");
    for (const host of hostnames) {
      if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host) && host !== "localhost") throw new SettingsError(`"${host}" is not a domain name`, "site_domain_invalid", { host });
      const owner = this.configured.find((site) => site.id !== except && site.hostnames.includes(host));
      if (owner) throw new SettingsError(`${host} already belongs to ${owner.name}`, "site_domain_taken", { host, site: owner.name });
    }
    return hostnames;
  }

  private async loadRemotes(): Promise<void> {
    this.remotes.clear();
    for (const { key, value } of await this.store.settingsStartingWith("remote:")) {
      const opened = await unseal(value, this.secret);
      if (opened) this.remotes.set(key.slice("remote:".length), JSON.parse(opened) as Remote);
    }
  }

  /** The install a site is read from, when it is counted elsewhere. */
  remote(id: string): Remote | null {
    return this.remotes.get(id) ?? null;
  }

  /** When a connected install's site last had a visit, asked at most once a minute. */
  async remoteLastSeen(id: string): Promise<number | null> {
    return (await this.remoteInfo(id))?.lastSeen ?? null;
  }

  /**
   * What a connected install says about its site: its last visit and how long it keeps visits, asked
   * at most once a minute. Retention is undefined while the install cannot be reached, and `connection`
   * says whether it answered, refused this server's token, or could not be reached.
   */
  async remoteInfo(id: string): Promise<RemoteInfo | null> {
    const remote = this.remotes.get(id);
    if (!remote) return null;
    const cached = this.remoteSeen.get(id);
    if (cached && this.now() - cached.at < 60_000) return cached;
    let info: RemoteInfo = { lastSeen: cached?.lastSeen ?? null, retentionMonths: undefined, privacySignals: undefined, vitals: undefined, connection: "unreachable" };
    try {
      const answer = await installFetch(`${remote.url}/api/sites`, { headers: { authorization: `Bearer ${remote.token}` }, timeoutMs: 8000, local: this.localInstalls });
      if (answer.status === 401 || answer.status === 403) info = { ...info, connection: "refused" };
      const body = (await readJsonCapped(answer, REMOTE_MAX_BYTES).catch(() => null)) as { sites?: Array<{ id: string; lastSeen: number | null; retentionMonths?: number | null; privacySignals?: boolean; vitals?: boolean }> } | null;
      const there = body?.sites?.find((s) => s.id === remote.site);
      if (there) info = { lastSeen: there.lastSeen ?? null, retentionMonths: there.retentionMonths ?? null, privacySignals: there.privacySignals === undefined ? undefined : there.privacySignals === true, vitals: there.vitals === undefined ? undefined : there.vitals === true, connection: "ok" };
    } catch {}
    this.remoteSeen.set(id, { at: this.now(), ...info });
    return info;
  }

  /** Forgets what a connected install said, after a change made through it. */
  forgetRemoteInfo(id: string): void {
    this.remoteSeen.delete(id);
  }

  /** Asks a connected install to delete the token this server holds for it. A failure leaves it listed there. */
  private async revokeRemoteToken(remote: Remote): Promise<void> {
    await installFetch(`${remote.url}/api/token`, { method: "DELETE", headers: { authorization: `Bearer ${remote.token}` }, timeoutMs: 5_000, local: this.localInstalls }).catch(() => null);
  }

  /**
   * Connects a site counted by another Runlight (an app's own install) so this
   * server shows it too. Takes the install's address, as its dashboard is
   * (https://example.com/runlight), and an API token made there.
   */
  private async addRemoteSite(input: { url?: unknown; token?: unknown; site?: unknown; name?: unknown }): Promise<SiteRow> {
    const url = String(input.url ?? "").trim().replace(/\/+$/, "");
    if (!installAddress(url, this.localInstalls)) throw new SettingsError("Enter the install's address, like https://example.com/runlight", "connect_url");
    const token = String(input.token ?? "").trim();
    if (!token) throw new SettingsError("Enter an API token from that install", "install_token");
    let answer: Response;
    try {
      answer = await installFetch(`${url}/api/sites`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 10_000, local: this.localInstalls });
    } catch {
      throw new SettingsError(`Could not reach ${url}`, "unreachable", { host: new URL(url).host });
    }
    if (answer.status === 401 || answer.status === 403) throw new SettingsError("That install refused the token", "install_refused");
    const body = (await readJsonCapped(answer, REMOTE_MAX_BYTES).catch(() => null)) as { sites?: Array<{ id: string; name: string; timezone: string; hostnames: string[] }> } | null;
    if (!answer.ok || !body?.sites?.length) throw new SettingsError(`${url} did not answer like a Runlight install`, "connect_not_runlight", { url });
    // What the token may do there; an install from before manage tokens has no /api/token and reads only.
    let scope: "read" | "manage" = "read";
    let tokenSite = "";
    try {
      const about = await installFetch(`${url}/api/token`, { headers: { authorization: `Bearer ${token}` }, timeoutMs: 10_000, local: this.localInstalls });
      const info = about.ok ? ((await readJsonCapped(about, REMOTE_MAX_BYTES).catch(() => null)) as { scope?: string; site?: string } | null) : null;
      if (info?.scope === "manage") scope = "manage";
      tokenSite = String(info?.site ?? "");
    } catch {}
    const there = body.sites.find((s) => s?.id === (tokenSite || input.site)) ?? body.sites[0]!;
    // Checked before anything is saved: a site there has an id and a name, as text.
    if (!there || typeof there.id !== "string" || !there.id || there.id.length > 64 || typeof there.name !== "string") {
      throw new SettingsError(`${url} did not answer like a Runlight install`, "connect_not_runlight", { url });
    }
    // An install's answer is read as given: a site without a list of hostnames has none.
    const hostnames = Array.isArray(there.hostnames) ? there.hostnames.filter((h): h is string => typeof h === "string" && h !== "") : [];
    // Connecting the same site again (to allow changes, or with a new token) updates it in place.
    for (const [existing, known] of this.remotes) {
      if (known.url === url && known.site === there.id) {
        const updated: Remote = { ...known, token, scope, hostnames };
        if (known.token !== token) await this.revokeRemoteToken(known);
        await this.store.setSetting(`remote:${existing}`, await seal(JSON.stringify(updated), this.secret));
        this.remotes.set(existing, updated);
        this.remoteSeen.delete(existing);
        return this.site(existing)!;
      }
    }
    const host = (hostnames[0] ?? new URL(url).host).replace(/[^a-z0-9._-]/gi, "-").replace(/^[^a-z0-9]+/i, "").toLowerCase() || "site";
    let id = host.slice(0, 56);
    for (let n = 2; this.configured.some((site) => site.id === id); n++) id = `${host.slice(0, 56)}-${n}`;
    const name = String(input.name ?? "").trim().slice(0, 80) || there.name.trim().slice(0, 80) || host;
    // No hostnames: tracker hits never land on a site that is counted elsewhere.
    const site: SiteRow = { id, name, hostnames: [], timezone: isTimezone(there.timezone) ? there.timezone : "UTC" };
    const remote: Remote = { url, token, site: there.id, hostnames, scope };
    await this.store.upsertSite(site, this.now());
    await this.store.setSetting(`remote:${id}`, await seal(JSON.stringify(remote), this.secret));
    this.remotes.set(id, remote);
    this.configured = [...this.configured, site].sort((a, b) => a.name.localeCompare(b.name));
    return site;
  }

  /** Adds a site, when sites are managed in the dashboard: one counted here, or one connected from another install. */
  async addSite(input: { name?: unknown; hostnames?: unknown; timezone?: unknown; remote?: unknown }): Promise<SiteRow> {
    await this.init();
    if (!this.managedSites) throw new SettingsError("Sites are set in code", "sites_in_code");
    if (input.remote && typeof input.remote === "object") return this.addRemoteSite({ ...(input.remote as Record<string, unknown>), name: input.name });
    const hostnames = this.hostnamesFor(input.hostnames);
    const name = String(input.name ?? "").trim() || hostnames[0]!;
    if (name.length > 80) throw new SettingsError("A site name is 1 to 80 characters", "site_name");
    const timezone = String(input.timezone ?? "UTC");
    if (!isTimezone(timezone)) throw new SettingsError(`Unknown timezone "${timezone}"`, "unknown_timezone", { timezone });
    const stem = hostnames[0]!.replace(/[^a-z0-9._-]/g, "-").slice(0, 56);
    let id = stem;
    for (let n = 2; this.configured.some((site) => site.id === id); n++) id = `${stem}-${n}`;
    const site: SiteRow = { id, name, hostnames, timezone };
    await this.store.upsertSite(site, this.now());
    this.configured = [...this.configured, site].sort((a, b) => a.name.localeCompare(b.name));
    return site;
  }

  /** Deletes a site and everything recorded for it, when sites are managed in the dashboard. */
  async deleteSite(id: string): Promise<void> {
    await this.init();
    if (!this.managedSites) throw new SettingsError("Sites are set in code", "sites_in_code");
    if (!this.configured.some((site) => site.id === id)) throw new SettingsError("Unknown site", "unknown_site");
    await this.store.deleteSite(id);
    await this.store.setSetting(`retention:${id}`, null);
    await this.store.setSetting(`signals:${id}`, null);
    this.signalCache.delete(id);
    await this.store.setSetting(`vitals:${id}`, null);
    this.vitalsCache.delete(id);
    await this.store.setSetting(`observe-key:${id}`, null);
    await this.store.setSetting(`rollup-zone:${id}`, null);
    await this.store.setSetting(`orphans-swept:${id}`, null);
    // A site made again with the same id starts its Umami import from the beginning.
    for (const { key } of await this.store.settingsStartingWith(`import:umami-visits:${id}:`)) await this.store.setSetting(key, null);
    // A connected install keeps its own data; only the connection goes, and its token there with it.
    const remote = this.remotes.get(id);
    if (remote) {
      await this.revokeRemoteToken(remote);
      this.remotes.delete(id);
      await this.store.setSetting(`remote:${id}`, null);
    }
    this.configured = this.configured.filter((site) => site.id !== id);
    this.overrides.delete(id);
  }

  /**
   * Changes a site's name, timezone, or retention from the dashboard. Stored apart from
   * the settings in code, which keep being written on every start. A managed
   * site has no settings in code, so its changes, hostnames too, go to its row.
   * Every field is checked before anything changes, since a new timezone clears the
   * built days and a shorter retention deletes visits, and pruning starts only once saved.
   */
  async updateSite(id: string, patch: SiteOverrides & { hostnames?: unknown; retentionMonths?: number | null; privacySignals?: boolean; vitals?: boolean }): Promise<SiteRow> {
    await this.init();
    const current = this.configured.find((site) => site.id === id);
    if (!current) throw new SettingsError("Unknown site", "unknown_site");
    let name: string | undefined;
    if (patch.name !== undefined) {
      name = String(patch.name).trim();
      if (!name || name.length > 80) throw new SettingsError("A site name is 1 to 80 characters", "site_name");
    }
    const timezone = patch.timezone === undefined ? undefined : String(patch.timezone);
    if (timezone !== undefined && !isTimezone(timezone)) throw new SettingsError(`Unknown timezone "${patch.timezone}"`, "unknown_timezone", { timezone });
    const hostnames = this.managedSites && patch.hostnames !== undefined && !this.remotes.has(id) ? this.hostnamesFor(patch.hostnames, id) : undefined;
    if (patch.retentionMonths !== undefined) this.checkRetention(id, patch.retentionMonths);
    if (patch.privacySignals !== undefined) this.checkPrivacySignals(id, patch.privacySignals);
    if (patch.vitals !== undefined) this.checkVitals(id, patch.vitals);
    if (timezone !== undefined && timezone !== this.site(id)?.timezone) await this.zoneChanged(id, timezone);
    if (this.managedSites) {
      const next: SiteRow = { ...current, ...(name !== undefined ? { name } : {}), ...(timezone !== undefined ? { timezone } : {}), ...(hostnames ? { hostnames } : {}) };
      await this.store.upsertSite(next, this.now());
      this.configured = this.configured.map((site) => (site.id === id ? next : site));
    } else {
      const next: SiteOverrides = { ...this.overrides.get(id), ...(name !== undefined ? { name } : {}), ...(timezone !== undefined ? { timezone } : {}) };
      await this.store.setSiteOverrides(id, next);
      this.overrides.set(id, next);
    }
    if (patch.retentionMonths !== undefined) await this.setRetention(id, patch.retentionMonths);
    if (patch.privacySignals !== undefined) await this.setPrivacySignals(id, patch.privacySignals);
    if (patch.vitals !== undefined) await this.setVitals(id, patch.vitals);
    return this.site(id)!;
  }

  /**
   * Whether a site measures Core Web Vitals. Off unless it is turned on: its tracker then has the code that
   * measures them built in, which makes it a little larger (see TRACKER_VITALS_BYTES).
   */
  async vitals(site: string): Promise<boolean> {
    return (await this.store.setting(`vitals:${site}`)) === "1";
  }

  private checkVitals(site: string, on: unknown): void {
    if (!this.site(site) || this.remotes.has(site)) throw new SettingsError("Unknown site", "unknown_site");
    if (typeof on !== "boolean") throw new SettingsError("vitals is true or false", "vitals_bad");
  }

  async setVitals(site: string, on: boolean): Promise<void> {
    this.checkVitals(site, on);
    await this.store.setSetting(`vitals:${site}`, on ? "1" : null);
    this.vitalsCache.delete(site);
  }

  /** The setting as vitals hits read it, kept for half a minute so each costs no query. */
  private readonly vitalsCache = new Map<string, { at: number; on: boolean }>();
  private async measuresVitals(site: string): Promise<boolean> {
    const now = this.now();
    const cached = this.vitalsCache.get(site);
    if (cached && now - cached.at < 30_000) return cached.on;
    const on = await this.vitals(site);
    this.vitalsCache.set(site, { at: now, on });
    return on;
  }

  /**
   * Whether a site drops hits from browsers that ask not to be tracked, with Do Not Track (`DNT: 1`)
   * or Global Privacy Control (`Sec-GPC: 1`). Off unless it is turned on; the tracker's data-dnt
   * stands down in such a browser before it sends anything, and this catches every other hit.
   */
  async privacySignals(site: string): Promise<boolean> {
    return (await this.store.setting(`signals:${site}`)) === "1";
  }

  private checkPrivacySignals(site: string, on: unknown): void {
    if (!this.site(site) || this.remotes.has(site)) throw new SettingsError("Unknown site", "unknown_site");
    if (typeof on !== "boolean") throw new SettingsError("privacySignals is true or false", "privacy_signals_bad");
  }

  async setPrivacySignals(site: string, on: boolean): Promise<void> {
    this.checkPrivacySignals(site, on);
    await this.store.setSetting(`signals:${site}`, on ? "1" : null);
    this.signalCache.delete(site);
  }

  /** The setting as tracker hits read it, kept for half a minute so a hit asking not to be tracked costs no query. */
  private readonly signalCache = new Map<string, { at: number; on: boolean }>();
  private async honoursSignals(site: string): Promise<boolean> {
    const now = this.now();
    const cached = this.signalCache.get(site);
    if (cached && now - cached.at < 30_000) return cached.on;
    const on = await this.privacySignals(site);
    this.signalCache.set(site, { at: now, on });
    return on;
  }

  /** How many months of visits a site keeps, or null to keep everything (the default). */
  async retention(site: string): Promise<number | null> {
    const value = Number(await this.store.setting(`retention:${site}`));
    return RETENTION_MONTHS.includes(value) ? value : null;
  }

  private checkRetention(site: string, months: number | null): void {
    if (!this.site(site) || this.remotes.has(site)) throw new SettingsError("Unknown site", "unknown_site");
    if (months !== null && !RETENTION_MONTHS.includes(months)) throw new SettingsError(`Keep visits for ${RETENTION_MONTHS.join(", ")} months, or forever`, "retention_bad", { months: RETENTION_MONTHS.join(", ") });
  }

  async setRetention(site: string, months: number | null): Promise<void> {
    this.checkRetention(site, months);
    await this.store.setSetting(`retention:${site}`, months === null ? null : String(months));
    // Deleting a long history takes a while, so it runs in pieces after the answer, with tracking going on between them.
    this.pruning = this.pruning.then(() => this.applyRetention(site)).catch((error) => console.error("Runlight: could not apply retention", error));
  }

  /** Retention work still running; the scheduled check and tests wait for it. */
  private pruning: Promise<void> = Promise.resolve();
  async idle(): Promise<void> {
    await this.pruning;
  }

  /**
   * Days are the site's local days, so a new timezone clears the built ones. Visitor ids recorded before
   * the change were made per day of the old timezone, and could count one person twice in a new day, so
   * only days that start after the change are built; earlier ones are always counted visit by visit.
   */
  private async zoneChanged(id: string, timezone: string): Promise<number> {
    const since = this.now();
    await this.store.clearRollups(id);
    await this.store.setSetting(`rollup-zone:${id}`, JSON.stringify({ zone: timezone, since }));
    return since;
  }

  /**
   * Since when a site's days may be built: 0 for always, or when its timezone last changed. Null when
   * this process holds a different timezone than the one on record, such as an older copy still running
   * during a deploy, or one that has not yet seen a change made in the dashboard. It builds nothing for
   * that site, and reports read the visits themselves for any day not built, so nothing is wrong meanwhile.
   */
  private async rollupSince(site: SiteRow): Promise<number | null> {
    const stored = await this.store.setting(`rollup-zone:${site.id}`);
    if (!stored) {
      await this.store.setSetting(`rollup-zone:${site.id}`, JSON.stringify({ zone: site.timezone, since: 0 }));
      return 0;
    }
    const zone = JSON.parse(stored) as { zone: string; since: number };
    return zone.zone === site.timezone ? zone.since : null;
  }

  /**
   * Adds up each site's finished days, so long ranges read a row a day instead
   * of every visit. A day is built two hours after it ends in the site's
   * timezone, once late engagement has landed, and at most ROLLUP_BATCH days
   * a run, so a long history fills in over a few runs. Reports read the raw
   * visits for any day not built yet, so the numbers are the same either way.
   * Only a visit still going two hours past midnight, with no 30 minute gap,
   * could add to a day after it is built.
   */
  async buildRollups(): Promise<number> {
    if (!this.store.keepsRollups) return 0;
    // Days rolled up by an earlier way of counting are cleared once, and built again below.
    if ((await this.store.setting("rollup-version")) !== String(ROLLUP_VERSION)) {
      for (const site of this.sites) await this.store.clearRollups(site.id);
      await this.store.setSetting("rollup-version", String(ROLLUP_VERSION));
    }
    let built = 0;
    const now = this.now();
    for (const site of this.sites) {
      if (this.remotes.has(site.id)) continue;
      const first = await this.store.firstSeen(site.id);
      if (first === null) continue;
      const cutoff = (await this.retentionCutoff(site.id)) ?? 0;
      const since = await this.rollupSince(site);
      if (since === null) continue;
      const done = await this.store.rollupDays(site.id);
      const today = localDate(now, site.timezone);
      let made = 0;
      // Newest first, so recent ranges speed up before a long history is done.
      for (let day = addDays(today, -1); day >= localDate(Math.max(first, cutoff), site.timezone) && made < (this.store.db.metered ? METERED_ROLLUP_BATCH : ROLLUP_BATCH); day = addDays(day, -1)) {
        if (done.has(day)) continue;
        const start = startOf(day, site.timezone);
        const end = startOf(addDays(day, 1), site.timezone);
        if (start < since) break;
        if (now < end + ROLLUP_DELAY_MS || start < cutoff) continue;
        try {
          await this.store.buildRollupDay(site.id, day, start, end);
          made++;
        } catch (error) {
          // Another process building the same day at once loses nothing: the day is there either way.
          if (!(await this.store.rollupDays(site.id)).has(day)) console.error(`Runlight: could not add up ${day} for ${site.id}`, error);
        }
        // A pause between days, so tracker hits are written while a long history fills in.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      built += made;
    }
    return built;
  }

  /** The dashboard assistant's provider, model, and key, kept sealed like the mail keys. Null until an owner sets it up. */
  async assistantSettings(): Promise<AssistantSettings | null> {
    const stored = await this.store.setting("assistant");
    const opened = stored ? await unseal(stored, this.secret) : null;
    return opened ? (JSON.parse(opened) as AssistantSettings) : null;
  }

  /** Saves the assistant's settings; an empty key keeps the one saved for the same provider. Null removes them. */
  async saveAssistantSettings(input: Record<string, unknown> | null): Promise<void> {
    if (!input) return this.store.setSetting("assistant", null);
    const provider = PROVIDERS.find((p) => p.id === input.provider);
    if (!provider) throw new SettingsError("Choose a provider", "assistant_provider");
    const baseUrl = String(input.baseUrl ?? "").trim().replace(/\/+$/, "");
    if (baseUrl) {
      let parsed: URL | null = null;
      try {
        parsed = new URL(baseUrl);
      } catch {}
      if (!parsed || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) throw new SettingsError("Enter the service's address, starting with https://", "assistant_address_bad");
      if (await metadataHost(parsed.hostname)) {
        throw new SettingsError(`${parsed.hostname} is a link-local or cloud metadata address, which Runlight never connects to`, "address_refused", { host: parsed.hostname });
      }
    }
    if (!baseUrl && !provider.baseUrl) throw new SettingsError("Enter the service's address", "assistant_address");
    const model = String(input.model ?? "").trim().slice(0, 200);
    if (!model && !provider.model) throw new SettingsError("Enter the model to use", "assistant_model");
    const before = await this.assistantSettings();
    let key = String(input.key ?? "").trim();
    // A saved key is kept only for the same service at the same address, so it is never sent somewhere new.
    if (!key && before?.provider === provider.id && (before.baseUrl || provider.baseUrl) === (baseUrl || provider.baseUrl)) key = before.key;
    if (!key && provider.key === "yes") throw new SettingsError(`Enter your ${provider.name} key`, "assistant_key", { provider: provider.name });
    const settings: AssistantSettings = { provider: provider.id, model, baseUrl, key };
    await this.store.setSetting("assistant", await seal(JSON.stringify(settings), this.secret));
  }

  /** The oldest moment a site keeps visits from, or null when it keeps everything. */
  async retentionCutoff(site: string): Promise<number | null> {
    const months = await this.retention(site);
    if (months === null) return null;
    // Six months before August 31st is February 28th (or 29th), not March 2nd: the day is kept within its month.
    const now = new Date(this.now());
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth() - months;
    const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return Date.UTC(year, month, Math.min(now.getUTCDate(), last), now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds(), now.getUTCMilliseconds());
  }

  /** Deletes visits older than each site's retention allows. Cheap when there is nothing to delete. */
  private async applyRetention(only?: string): Promise<void> {
    for (const site of this.sites) {
      if ((only && site.id !== only) || this.remotes.has(site.id)) continue;
      const cutoff = await this.retentionCutoff(site.id);
      if (cutoff === null) continue;
      await this.store.dropBefore(site.id, cutoff);
      // Earlier versions let an event join its visit days late, so retention could leave such an event behind
      // once its visit was gone. They are swept once; events can no longer join a visit that late.
      if (!(await this.store.setting(`orphans-swept:${site.id}`))) {
        await this.store.dropOrphans(site.id, cutoff, this.now());
        await this.store.setSetting(`orphans-swept:${site.id}`, "1");
      }
    }
  }

  site(id: string | null | undefined): SiteRow | null {
    if (!id) return this.sites[0] ?? null;
    return this.sites.find((site) => site.id === id) ?? null;
  }

  /** The site a page belongs to, or null if it belongs to none. */
  siteFor(hostname: string, id?: string): SiteRow | null {
    const host = stripWww(hostname);
    // A site counted by another install never takes hits here.
    if (this.remotes.size) {
      const local = this.sites.filter((site) => !this.remotes.has(site.id));
      if (id) return this.remotes.has(id) ? null : this.siteForAmong(local, host, id);
      return this.siteForAmong(local, host);
    }
    return this.siteForAmong(this.sites, host, id);
  }

  private siteForAmong(sites: SiteRow[], host: string, id?: string): SiteRow | null {
    if (id) {
      const site = sites.find((s) => s.id === id) ?? null;
      return site && (site.hostnames.length === 0 || site.hostnames.includes(host)) ? site : null;
    }
    if (sites.length === 1) {
      const only = sites[0]!;
      return only.hostnames.length === 0 || only.hostnames.includes(host) ? only : null;
    }
    return sites.find((site) => site.hostnames.includes(host)) ?? null;
  }

  /**
   * A test from a developer's own machine while a site is being set up. A site
   * with no visits yet accepts hits from localhost and .local or .test names,
   * so the install screen confirms it works; after its first visit they are
   * ignored again, so local browsing never mixes with real traffic.
   */
  private async setupSite(hostname: string, id?: string): Promise<SiteRow | null> {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!(host === "localhost" || host === "127.0.0.1" || host === "::1" || /\.(localhost|local|test)$/.test(host))) return null;
    const site = id ? this.site(id) : this.sites.length === 1 ? this.sites[0]! : null;
    if (!site || this.remotes.has(site.id)) return null;
    return (await this.store.lastSeen(site.id)) === null ? site : null;
  }

  /**
   * The visitor's address, for the daily visitor hash and the rate limit. Behind a proxy it comes
   * from a header. By default that is the last X-Forwarded-For entry, which the nearest proxy wrote
   * and a client cannot choose (Vercel, Netlify, Cloudflare, Caddy, and nginx all append there),
   * then X-Real-IP and CF-Connecting-IP. Naming one header (after another proxy in front, such as
   * Cloudflare before nginx) reads only that one.
   */
  clientIp(request: Request, context: RequestContext = {}): string {
    if (this.trusts(request, context)) {
      const h = request.headers;
      const last = (name: string) => h.get(name)?.split(",").map((x) => x.trim()).filter(Boolean).pop();
      const forwarded =
        this.trustProxy === true ? (last("x-forwarded-for") ?? h.get("x-real-ip") ?? h.get("cf-connecting-ip")) : this.trustProxy === "x-forwarded-for" ? last("x-forwarded-for") : h.get(this.trustProxy as string);
      if (forwarded?.trim()) return bareAddress(forwarded.trim());
    }
    return context.ip ?? "";
  }

  /**
   * Whether a request's forwarding headers count. Left at its default, trustProxy believes them only on a
   * connection from this computer or a private network, or one whose address the app did not pass on (a
   * hosting platform's function), since a client reaching the server straight from the internet could write
   * them itself. With no address passed on, they count on a hosting platform and outside production.
   */
  private trusts(request: Request, context: RequestContext): boolean {
    if (!this.trustProxy) return false;
    if (!this.trustPrivate) return true;
    const h = request.headers;
    if (!context.ip) {
      if (this.trustUnaddressed) return true;
      // Said once: nothing says where this request came from, so it could have come straight from the internet.
      if (this.warnUnaddressed && (h.has("x-forwarded-for") || h.has("x-real-ip") || h.has("cf-connecting-ip"))) {
        this.warnUnaddressed = false;
        console.warn(
          "Runlight: a request came with forwarding headers and no connection address, so the headers are not believed: in production, a client that reaches this server straight from the internet could write them itself and choose its own address. Behind a proxy of your own (nginx, Caddy, a load balancer), set trustProxy to true or to the header it sets, or pass the connection's address as the context's ip. Until then every visitor with the same browser counts as one.",
        );
      }
      return false;
    }
    if (!publicAddress(context.ip)) return true;
    // Said once: a CDN that connects from public addresses needs trustProxy set, or its visitors all look alike.
    if (this.warnDirect && (h.has("x-forwarded-for") || h.has("x-real-ip") || h.has("cf-connecting-ip"))) {
      this.warnDirect = false;
      console.warn(
        "Runlight: a request came from a public address with forwarding headers, which are not believed by default, since a client could write them itself and choose its own address. Behind a CDN that connects from public addresses, such as Cloudflare in front of this server, set trustProxy to the header it sets (cf-connecting-ip) or to true.",
      );
    }
    return false;
  }

  /**
   * Today's salt in a site's timezone and, if it still exists, yesterday's.
   * Salts follow the site's own days, as its reports do, so a visitor is one
   * visitor for the whole of that site's day. Old salts go on the way.
   */
  private async currentSalts(now: number, timezone: string): Promise<{ today: string; yesterday: string | null }> {
    const day = localDate(now, timezone);
    const cached = this.salts.get(timezone);
    if (cached?.day === day) return cached;
    const today = await this.store.salt(day, randomSalt());
    const yesterday = await this.store.saltIfExists(addDays(day, -1));
    const salts = { day, today, yesterday };
    // Kept before old salts go, so dropping yesterday's from the store drops it from here too.
    this.salts.set(timezone, salts);
    try {
      await this.dropOldSalts(now);
    } catch (error) {
      this.salts.delete(timezone);
      // ClickHouse cannot say yet whether yesterday's visits are over, so a hit can still wait for it; the
      // next hit asks again, and old salts go once it answers.
      if (!this.store.waitable(error)) throw error;
    }
    return salts;
  }

  /**
   * Deletes every salt no visit can still use. A day's salt counts visitors while it is that day in a
   * site's timezone, and after midnight only while a visit that began that day there is still going, since
   * it carries on under the visitor it began with. So a salt lasts its day and the visits that run past it.
   */
  private async dropOldSalts(now: number): Promise<void> {
    const zones = new Map<string, string[]>();
    for (const site of this.sites) zones.set(site.timezone, [...(zones.get(site.timezone) ?? []), site.id]);
    if (!zones.size) return;
    const needed = new Set<string>();
    for (const [timezone, sites] of zones) {
      const today = localDate(now, timezone);
      needed.add(today);
      const yesterday = addDays(today, -1);
      if (await this.store.visitOpen(sites, startOf(yesterday, timezone), startOf(today, timezone), now - SESSION_IDLE_MS)) needed.add(yesterday);
      else {
        // Nor is it kept here: no visit is left for it to find.
        const cached = this.salts.get(timezone);
        if (cached?.day === today) cached.yesterday = null;
      }
    }
    await this.store.dropSaltsExcept([...needed]);
  }

  /** The host a proxy says the request was for, read only when proxy headers are trusted, as the client's address is. */
  forwardedHost(request: Request, context: RequestContext = {}): string | null {
    return this.trusts(request, context) ? request.headers.get("x-forwarded-host") : null;
  }

  /** Handles one tracker request. Always resolves: bad input is dropped quietly, and a hit the store could not take is logged. */
  async collect(request: Request, context: RequestContext = {}): Promise<void> {
    try {
      await this.take(request, context);
    } catch (error) {
      // Analytics must never break the app it counts for.
      console.error("Runlight: could not record an event", error);
    }
  }

  private async take(request: Request, context: RequestContext): Promise<void> {
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > MAX_BODY) return;
    // Read no more than a tracker hit can be, whatever the length header says (or when there is none).
    const text = await readCapped(request, MAX_BODY);
    if (text === null) return;
    const payload = parsePayload(text);
    if (!payload) return;

    const ua = request.headers.get("user-agent") ?? "";
    if (aiAgent(ua) || isBot(ua)) return;
    if (this.limit && !(await this.limit.allow(this.clientIp(request, context)))) return;

    // While another process creates or upgrades the tables (an index on a big table takes a while), a hit
    // waits a moment at most and is then dropped, rather than holding its request until that is done.
    if (!(await this.readyWithin(TRACKER_WAIT_MS))) return;

    // A database too busy to take the hit right now (every pooled connection held by long reports, or
    // another process writing the SQLite file) gets it a little later, at the time it arrived.
    const now = this.now();
    let ready: { site: SiteRow; hit: Hit; sender: Sender } | null = null;
    const done: Progress = {};
    for (let attempt = 1; ; attempt++) {
      try {
        ready ??= await this.prepare(payload, request, context, now);
        if (!ready) return;
        this.waiting?.start();
        // Behind hits already waiting for ClickHouse, so a visitor's hits stay in order.
        if (this.waiting?.active) return await this.keep(ready.hit, ready.sender, done);
        return await this.record(ready.site, ready.hit, ready.sender, done);
      } catch (error) {
        // A ClickHouse still down or busy after that: the hit waits in the other store until it is back.
        if (ready && this.waiting && this.store.waitable(error) && (attempt >= 3 || !busy(error))) return this.keep(ready.hit, ready.sender, done, error);
        if (attempt >= 3 || !busy(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
      }
    }
  }

  /** A hit's site, the hit as it is recorded, and its sender, or null for a site that is not counted here. */
  private async prepare(payload: Payload, request: Request, context: RequestContext, now: number): Promise<{ site: SiteRow; hit: Hit; sender: Sender } | null> {
    // Managed sites load from the database in init(), so it must come first.
    await this.init();
    const site = this.siteFor(payload.url.hostname, payload.site) ?? (await this.setupSite(payload.url.hostname, payload.site));
    if (!site) return null;
    // A browser that asks not to be tracked, on a site that honours it, is dropped like a bot.
    if (asksNotToTrack(request) && (await this.honoursSignals(site.id))) return null;
    const page = parsePage(payload.url);
    const hit: Hit = {
      site: site.id,
      at: now,
      kind: payload.kind,
      pageviewId: payload.pageviewId,
      path: page.path,
      hostname: page.hostname,
      title: payload.kind === "pageview" ? payload.title : "",
      name: payload.kind === "event" ? payload.name : "",
      props: payload.props,
      engagedMs: payload.engagedMs,
      scroll: payload.scroll ?? null,
      vitals: payload.vitals,
    };
    const sender = this.sender(site, request, context, page, payload.referrer, now, {
      screenWidth: payload.screenWidth,
      screen: payload.screenWidth && payload.screenHeight ? `${payload.screenWidth}x${payload.screenHeight}` : "",
      language: payload.language,
    });
    return { site, hit, sender };
  }

  /** Keeps a hit to send once ClickHouse can take it, or throws `error` when too many wait already. */
  private async keep(hit: Hit, sender: Sender, done: Progress, error?: unknown): Promise<void> {
    const visit = hit.kind === "engagement" || hit.kind === "vitals" || done.session ? null : await sender.visit();
    const kept = await this.waiting!.add(hit.at, { hit, visitors: await sender.visitors(), visit, ...(Object.keys(done).length ? { done } : {}) });
    if (!kept) throw error ?? new Error("Runlight: too many hits are waiting for ClickHouse, so this one was dropped");
  }

  /**
   * Sends the hits waiting for ClickHouse now, rather than within the next few seconds, as a server does on
   * its own once ClickHouse answers again. For tests, and for a script about to stop.
   */
  async flushWaiting(): Promise<void> {
    await this.waiting?.flush();
  }

  /** Records a hit that waited, as it would have been when it came. One for a site removed since is let go. */
  private async recordWaiting(w: WaitingHit): Promise<void> {
    const site = this.site(w.hit.site);
    if (!site) return;
    await this.record(
      site,
      w.hit,
      {
        visitors: async () => w.visitors,
        visit: async () => {
          if (!w.visit) throw new Error("Runlight: a waiting hit has no visit to start");
          return w.visit;
        },
      },
      (w.done ??= {}),
    );
  }

  private async record(site: SiteRow, hit: Hit, sender: Sender, done: Progress = {}): Promise<void> {
    if (hit.kind === "engagement") return this.engagement(site, hit, done);
    if (hit.kind === "vitals") return this.recordVitals(site, hit);
    const now = hit.at;
    let session: { id: string; visitor: string } | null = done.session ?? null;
    let reopen = true;
    if (hit.kind === "event" && hit.pageviewId) {
      const pageview = await this.store.pageview(site.id, hit.pageviewId, now - EVENT_TAIL_MS);
      // An event joins its page's visit unless that visit began longer ago than reports look for its rows
      // (a tab left open for days); it then starts a visit of its own, as any later activity would.
      if (pageview && now - pageview.startedAt < EVENT_TAIL_MS) {
        session ??= { id: pageview.session, visitor: pageview.visitor };
        // A visit idle past the 30 minutes stays ended: the event counts in it without reopening it.
        reopen = now - pageview.lastAt <= SESSION_IDLE_MS;
        if (now - pageview.startedAt > 3_600_000) await this.store.touchedOldVisit(site.id, pageview.startedAt, now - ROLLUP_DELAY_MS + 3_600_000);
      }
    }
    session ??= await this.sessionFor(site, sender, now);
    done.session = session;

    if (!done.touched) {
      await this.store.touchSession(session.id, now, hit.kind, hit.path, reopen);
      done.touched = true;
    }
    await this.store.insertEvent({
      site: site.id,
      ts: now,
      kind: hit.kind,
      visitor: session.visitor,
      session: session.id,
      pageview: hit.pageviewId,
      path: hit.path,
      hostname: hit.hostname,
      title: hit.title,
      name: hit.name,
      props: hit.props,
      engagedMs: 0,
      scroll: null,
      link: "",
    });
  }

  /** Who sent a request: its visitor's hashes, and what a visit it starts is attributed to, each worked out once. */
  private sender(
    site: SiteRow,
    request: Request,
    context: RequestContext,
    page: Page,
    referrer: string,
    now: number,
    client: { screenWidth?: number; screen: string; language: string },
  ): Sender {
    const ua = request.headers.get("user-agent") ?? "";
    const ip = once(async () => this.clientIp(request, context));
    return {
      visitors: once(async () => {
        const salts = await this.currentSalts(now, site.timezone);
        const candidates = [await visitorHash(salts.today, site.id, await ip(), ua)];
        if (salts.yesterday) candidates.push(await visitorHash(salts.yesterday, site.id, await ip(), ua));
        return candidates;
      }),
      visit: once(async () => {
        const parsed = parseClient(
          ua,
          {
            brands: request.headers.get("sec-ch-ua"),
            mobile: request.headers.get("sec-ch-ua-mobile"),
            platform: request.headers.get("sec-ch-ua-platform"),
          },
          client.screenWidth,
        );
        const location = await locate(request.headers, await ip(), this.geo, this.trusts(request, context));
        return {
          hostname: page.hostname,
          ...attribute(page, referrer, site.hostnames),
          utmSource: page.utm.source,
          utmMedium: page.utm.medium,
          utmCampaign: page.utm.campaign,
          utmTerm: page.utm.term,
          utmContent: page.utm.content,
          ...location,
          ...parsed,
          screen: client.screen,
          language: client.language,
        };
      }),
    };
  }

  /**
   * The visitor's open session on a site, or a new one attributed to this
   * request. Shared by tracker hits and short link clicks.
   */
  private async sessionFor(site: SiteRow, sender: Sender, now: number): Promise<{ id: string; visitor: string }> {
    const candidates = await sender.visitors();
    const today = candidates[0]!;
    // One visitor's requests often arrive together (a pageview and the event
    // right after it). Taking turns per visitor means only the first opens a
    // session and the rest find it, instead of each opening its own.
    return this.oneAtATime(`${site.id}:${today}`, async () => {
      const open = await this.store.openSession(site.id, candidates, now - SESSION_IDLE_MS);
      if (open) return open;

      const session = { id: randomId(), visitor: today };
      await this.store.insertSession({ id: session.id, site: site.id, visitor: session.visitor, startedAt: now, ...(await sender.visit()) });
      // Another process may have opened this visitor's visit at the same moment: both go on with the earlier.
      return this.store.settleOpenSession(site.id, candidates, now - SESSION_IDLE_MS, session);
    });
  }

  /**
   * The link domains, read at most every 30 seconds. Every request to a
   * standalone server asks, so this saves a query on each tracker hit; a
   * change made here clears it at once, one made by another process within
   * half a minute.
   */
  private async linkDomainSet(): Promise<Set<string>> {
    const now = this.now();
    if (this.linkDomainCache && now - this.linkDomainCache.at < 30_000) return this.linkDomainCache.domains;
    let domains: Set<string>;
    try {
      await this.init();
      domains = new Set((await this.store.linkDomains()).map((d) => d.domain));
      this.linkDomainCache = { at: now, domains };
    } catch (error) {
      // Middleware asks on every request to the app, so a database that is down must not take the app down
      // with it: the domains last read stand (none, when there were none), and it is asked again in a few seconds.
      domains = this.linkDomainCache?.domains ?? new Set();
      this.linkDomainCache = { at: now - 30_000 + LINK_DOMAINS_RETRY_MS, domains };
      console.error("Runlight: could not read the link domains", error);
    }
    return domains;
  }

  /** Clears the cached link domains after one is added or removed. */
  forgetLinkDomains(): void {
    this.linkDomainCache = null;
  }

  /** Runs `fn` after any earlier call with the same key has finished. */
  private oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.turns.get(key) ?? Promise.resolve();
    const result = previous.then(fn, fn);
    const settled = result.then(
      () => {},
      () => {},
    );
    this.turns.set(key, settled);
    void settled.then(() => {
      if (this.turns.get(key) === settled) this.turns.delete(key);
    });
    return result;
  }

  /**
   * Handles `{linkPath}/{slug}` on the app's own domain. In Next.js:
   * app/go/[slug]/route.ts with `export const GET = rl.linkHandler();`
   */
  linkHandler(): (request: Request, context?: RequestContext) => Promise<Response> {
    return async (request, context = {}) => {
      const path = new URL(request.url).pathname;
      // A slug with broken escapes is one no link has.
      const slug = path.startsWith(`${this.linkPath}/`) ? (decodePart(path.slice(this.linkPath.length + 1)) ?? "") : "";
      const found = slug && !slug.includes("/") ? await this.redirect(request, slug, "", context) : null;
      return found ?? new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
    };
  }

  /**
   * For middleware: when a request arrives on a link domain added in
   * Settings (such as t.example.com), answers `/{slug}` there with the
   * redirect, and anything else with a 404. Null for every other host, so
   * the app carries on as normal, and for the dashboard's own paths, so
   * its owner can always reach it to remove the domain.
   */
  async linkDomainResponse(request: Request, context: RequestContext = {}): Promise<Response | null> {
    const url = new URL(request.url);
    // A forwarded host only counts behind a proxy that sets it; otherwise any client could pick one.
    const given = this.forwardedHost(request, context) ?? request.headers.get("host") ?? url.host;
    const host = stripWww(given.split(",")[0]!.trim().split(":")[0] ?? "");
    if (!(await this.linkDomainSet()).has(host)) return null;
    // Lets the dashboard confirm that requests to this domain reach Runlight.
    if (url.pathname === LINK_DOMAIN_CHECK) {
      return new Response(JSON.stringify({ runlight: true, domain: host }), {
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }
    for (const base of this.routeBases.size ? this.routeBases : ["/runlight"]) {
      if (base !== "/" && (url.pathname === base || url.pathname.startsWith(`${base}/`))) return null;
    }
    const slug = decodePart(url.pathname.slice(1)) ?? "";
    const found = slug && !slug.includes("/") ? await this.redirect(request, slug, host, context) : null;
    return found ?? new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  /**
   * Answers a request for a short link: a redirect to its destination, with
   * the click recorded like a visit (source, place, device, and any campaign
   * tags on the short URL) but kept out of visitor and pageview counts.
   * Bots are redirected and not counted. `domain` is the link domain the
   * request came in on, or "" for the app's own link path, which answers for
   * every link. Null when no link fits.
   */
  async redirect(request: Request, slug: string, domain: string, context: RequestContext = {}): Promise<Response | null> {
    await this.init();
    const url = new URL(request.url);
    const host = stripWww((this.forwardedHost(request, context) ?? request.headers.get("host") ?? url.host).split(":")[0] ?? "");
    const link = await this.store.linkBySlug(slug);
    // The app's own link path answers for every link, so a link whose domain
    // was removed keeps working; a link domain answers only for its own links.
    if (!link || (domain !== "" && link.domain !== domain)) return null;
    const site = this.site(link.site) ?? this.sites[0];
    const ua = request.headers.get("user-agent") ?? "";
    // Past the tracker's limit for one address a click still redirects, and is not counted.
    if (site && !aiAgent(ua) && !isBot(ua) && request.method === "GET" && (!this.limit || (await this.limit.allow(this.clientIp(request, context))))) {
      try {
        const now = this.now();
        const language = (request.headers.get("accept-language") ?? "").split(",")[0]?.split(";")[0]?.trim().slice(0, 35) ?? "";
        const session = await this.sessionFor(site, this.sender(site, request, context, parsePage(url), request.headers.get("referer") ?? "", now, { screen: "", language }), now);
        await this.store.touchSession(session.id, now, "click", url.pathname);
        await this.store.insertEvent({
          site: site.id,
          ts: now,
          kind: "click",
          visitor: session.visitor,
          session: session.id,
          pageview: "",
          path: url.pathname.slice(0, 1000),
          hostname: host,
          title: "",
          name: link.slug,
          props: null,
          engagedMs: 0,
          scroll: null,
          link: link.id,
        });
      } catch (error) {
        // A failed count must never break the redirect.
        console.error("Runlight: could not record a link click", error);
      }
    }
    return new Response(null, { status: 302, headers: { location: link.url, "cache-control": "no-store", "referrer-policy": "no-referrer-when-downgrade" } });
  }

  private async engagement(site: SiteRow, hit: Hit, done: Progress): Promise<void> {
    if (hit.engagedMs <= 0) return;
    const now = hit.at;
    const pageview = await this.store.pageview(site.id, hit.pageviewId, now - EVENT_TAIL_MS);
    // Reports look for a visit's rows only so long after it began, so later time on it is let go.
    if (!pageview || now - pageview.startedAt >= EVENT_TAIL_MS) return;
    if (!done.engaged) {
      await this.store.addEngagement(pageview.session, hit.engagedMs);
      done.engaged = true;
    }
    // Only a visit that began more than an hour ago can belong to a day that is already added up.
    if (now - pageview.startedAt > 3_600_000) await this.store.touchedOldVisit(site.id, pageview.startedAt, now - ROLLUP_DELAY_MS + 3_600_000);
    await this.store.insertEvent({
      site: site.id,
      ts: now,
      kind: "engagement",
      visitor: pageview.visitor,
      session: pageview.session,
      pageview: hit.pageviewId,
      path: pageview.path,
      hostname: pageview.hostname,
      title: "",
      name: "",
      props: null,
      engagedMs: hit.engagedMs,
      scroll: hit.scroll,
      link: "",
    });
  }

  /**
   * Records a page's Core Web Vitals, on a site that measures them, against the pageview they were measured on.
   * One that names no pageview Runlight recorded, or one from a visit too old for reports to look at, is let go.
   */
  private async recordVitals(site: SiteRow, hit: Hit): Promise<void> {
    if (!hit.vitals || !(await this.measuresVitals(site.id))) return;
    const now = hit.at;
    const pageview = await this.store.pageview(site.id, hit.pageviewId, now - EVENT_TAIL_MS);
    if (!pageview || now - pageview.startedAt >= EVENT_TAIL_MS) return;
    // At the page load's own time, however late the report came, so a page load counts on the day it happened.
    await this.store.insertVitals({ site: site.id, ts: pageview.ts, session: pageview.session, pageview: hit.pageviewId, path: pageview.path, ...hit.vitals });
  }

  /**
   * Records a request from a known AI agent. Call it from middleware for
   * every page request; it ignores everything else and never throws.
   * Agents do not run JavaScript, so the tracker cannot see them.
   *
   * The request's address (from `context.ip` or a trusted proxy header, as
   * for tracker hits, or `agentIp` when a log reader or plugin reports it)
   * is checked against the list the agent's company publishes and then
   * dropped: only "verified", "mismatch", or "" is kept with the fetch.
   * `userAgent` stands in for the request's header when given.
   */
  async observe(request: Request, at?: number, context: RequestContext & { agentIp?: string; userAgent?: string } = {}): Promise<boolean> {
    try {
      if (request.method !== "GET") return false;
      // A log reader gives the user agent as text, since a logged one may not be fit for a header.
      const agent = aiAgent(context.userAgent ?? request.headers.get("user-agent") ?? "");
      if (!agent) return false;
      const url = new URL(request.url);
      // Pages, not their assets.
      const ext = /\.([a-z0-9]+)$/i.exec(url.pathname)?.[1]?.toLowerCase();
      if (ext && !["html", "htm", "md", "txt", "php"].includes(ext)) return false;
      const host = (this.forwardedHost(request, context) ?? request.headers.get("host") ?? url.hostname).split(",")[0]!.trim().split(":")[0] ?? "";
      await this.init();
      const site = this.siteFor(host);
      if (!site) return false;
      // A fetch seen as it happens is limited per address, as tracker hits are; a log reader's report is not.
      if (context.agentIp === undefined && this.fetchLimit && !(await this.fetchLimit.allow(this.clientIp(request, context)))) return false;
      // A log reader sends when the page was served. Older than a week is dropped, so a first run over
      // an old log does not land as one spike on today; a time ahead of now counts as now.
      const now = this.now();
      if (at !== undefined && Number.isFinite(at) && at < now - 7 * 86_400_000) return false;
      const ts = at !== undefined && Number.isFinite(at) && at <= now ? Math.floor(at) : now;
      await this.store.insertEvent({
        site: site.id,
        ts,
        kind: "fetch",
        visitor: "",
        session: "",
        pageview: "",
        path: url.pathname.slice(0, 1000),
        hostname: stripWww(host),
        name: agent.name,
        props: { company: agent.company, kind: agent.kind },
        // A fetch keeps the result of the address check in title: "verified", "mismatch", or "" when
        // there was nothing to check against. The address itself is not kept.
        title: checkAgent(agent, context.agentIp ?? this.clientIp(request, context), this.agentRanges),
        engagedMs: 0,
        scroll: null,
        link: "",
      });
      return true;
    } catch (error) {
      // Analytics must never break the page it watches, but a failure should still be seen.
      console.error("Runlight: could not record an AI agent fetch", error);
      return false;
    }
  }

  /**
   * Gathers planner statistics again if the events have outgrown them, at most once an hour, so an app
   * that never runs the scheduled check still reads its reports with statistics that fit its data.
   */
  async freshenStatistics(): Promise<void> {
    if (this.now() - this.freshenedAt < 3_600_000) return;
    this.freshenedAt = this.now();
    await this.store.optimize(true);
  }

  /**
   * Scheduled upkeep, safe to run every minute. It rotates salts, sends the email
   * reports that are due, deletes visits past each site's retention, and builds
   * daily rollups. It also rereads sites, their dashboard settings, and connected
   * installs, so a change made by another process sharing the database shows up here too.
   */
  check(): Promise<{ ok: true; reports: { sent: number; failed: number } }> {
    // A check still running when the next is due (a long retention, say) is shared, never run twice at once.
    this.checking ??= this.runCheck().finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /**
   * Uses the agents' address lists downloaded by any process sharing this database, and downloads them
   * again when updateAgentRanges is on and the last try was a day ago or more. A list that cannot be
   * fetched or read keeps the copy it replaces; a failed day is not retried until the next day.
   */
  private async refreshAgentRanges(): Promise<void> {
    try {
      const stored = await this.store.setting("agent-ranges");
      // `fetched` is when each list was downloaded; a copy saved before it was kept has only `at`, for all of them.
      let saved: { at: number; lists: Record<string, string[]>; fetched: Record<string, number> } | null = null;
      if (stored) {
        try {
          const parsed = JSON.parse(stored) as { at?: unknown; lists?: Record<string, unknown>; fetched?: Record<string, unknown> };
          const at = Number(parsed.at) || 0;
          const lists: Record<string, string[]> = {};
          const fetched: Record<string, number> = {};
          for (const [url, list] of Object.entries(parsed.lists ?? {})) {
            const prefixes = readRangeList({ prefixes: Array.isArray(list) ? list.map((p) => (String(p).includes(":") ? { ipv6Prefix: p } : { ipv4Prefix: p })) : null });
            if (!prefixes) continue;
            lists[url] = prefixes;
            fetched[url] = Number(parsed.fetched?.[url]) || (parsed.fetched ? 0 : at);
          }
          saved = { at, lists, fetched };
        } catch {}
      }
      if (this.updateAgentRanges && (!saved || this.now() - saved.at >= AGENT_RANGES_EVERY_MS)) {
        const urls = [...new Set(Object.keys(AGENT_RANGES.lists))];
        const lists: Record<string, string[]> = { ...saved?.lists };
        const fetched: Record<string, number> = { ...saved?.fetched };
        for (const url of urls) {
          const fresh = await downloadRangeList(url);
          if (!fresh) continue;
          lists[url] = fresh;
          fetched[url] = this.now();
        }
        saved = { at: this.now(), lists, fetched };
        await this.store.setSetting("agent-ranges", JSON.stringify(saved));
      }
      // A downloaded list stands in for the one that came with this version only while it is the newer of the two.
      const shipped = Date.parse(AGENT_RANGES.fetchedAt) || 0;
      const newer = Object.fromEntries(Object.entries(saved?.lists ?? {}).filter(([url]) => (saved!.fetched[url] ?? 0) >= shipped));
      this.agentRanges = { ...AGENT_RANGES.lists, ...newer };
    } catch (error) {
      console.error("Runlight: could not update the AI agents' address lists", error);
    }
  }

  private async runCheck(): Promise<{ ok: true; reports: { sent: number; failed: number } }> {
    await this.init();
    if (this.managedSites) {
      this.configured = await this.store.sites();
      await this.loadRemotes();
    }
    // A name or timezone changed in the dashboard by another process reaches this one too.
    this.overrides = await this.store.siteOverrides();
    await this.refreshAgentRanges();
    this.salts.clear();
    for (const timezone of new Set(this.sites.map((s) => s.timezone))) await this.currentSalts(this.now(), timezone);
    await this.dropOldSalts(this.now());
    const pruning = this.pruning.then(() => this.applyRetention());
    // Keep the queue usable, but let the scheduled check report this failure.
    this.pruning = pruning.catch(() => {});
    await pruning;
    if (this.now() - this.optimizedAt >= 86_400_000) {
      this.optimizedAt = this.now();
      await this.store.optimize();
    } else {
      // Between the daily runs, a large import or a busy first day still gets statistics that fit it.
      await this.store.optimize(true);
    }
    await this.buildRollups();
    return { ok: true, reports: await this.sendReports() };
  }
}

/** True for a database that could not take a statement just now and may a moment later. */
function busy(error: unknown): boolean {
  return /timeout exceeded when trying to connect|connection timeout|no MySQL connection was free|SQLITE_BUSY|database is locked|ClickHouse is busy|could not reach ClickHouse/i.test(String((error as Error)?.message ?? error));
}

/** A request body as text, or null when it is longer than `max` bytes or breaks off. */
async function readCapped(request: Request, max: number): Promise<string | null> {
  return readTextCapped(request, max).catch(() => null);
}

/** A forwarded address without its port: "203.0.113.7:51234" (as Azure App Service sends) and "[2001:db8::1]:443" are the address alone. */
function bareAddress(value: string): string {
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(value);
  if (bracketed) return bracketed[1]!;
  return /^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(value) ? value.slice(0, value.lastIndexOf(":")) : value;
}

/** Whether this runs on a hosting platform that puts its own proxy in front of every request, so forwarding headers are its own. */
function hostingPlatform(): boolean {
  const names = ["VERCEL", "NETLIFY", "CF_PAGES", "AWS_LAMBDA_FUNCTION_NAME", "K_SERVICE", "WEBSITE_SITE_NAME", "FLY_APP_NAME", "RENDER", "RAILWAY_ENVIRONMENT", "DENO_DEPLOYMENT_ID", "DYNO"];
  if (names.some((name) => envValue(name))) return true;
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

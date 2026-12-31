/**
 * Runlight: privacy friendly web analytics that lives inside your app.
 *
 *   import { runlight } from "@runlight/sdk";
 *   import { sqlite } from "@runlight/sdk/sqlite";
 *
 *   export const rl = runlight({ store: sqlite({ path: "./data/runlight.db" }) });
 *   // app/runlight/[[...path]]/route.ts
 *   export const { GET, POST, PUT, PATCH, DELETE, OPTIONS } = rl.routes();
 *
 * Then add <script defer src="/runlight/s.js"></script> to your pages.
 */
import { Runlight, type RunlightOptions } from "./runlight.js";

export function runlight(options: RunlightOptions): Runlight {
  return new Runlight(options);
}

export { Runlight, SESSION_IDLE_MS, LINK_DOMAIN_CHECK } from "./runlight.js";
export type { RunlightOptions, SiteOptions, RequestContext, AppMailer, MailSettings, MailInUse, Remote, RemoteInfo } from "./runlight.js";
export type { MailConfig, Message as MailMessage } from "./mail/transports.js";
export type { ReportPeriod } from "./reports.js";
export type { AssistantSettings } from "./assistant.js";
export type { Routes, RoutesOptions, FetchHandler } from "./routes.js";
export { RUNLIGHT_ICON, DOMAIN_NAME, coded, hostName } from "./routes.js";
export type { GeoLookup, Location } from "./geo.js";
export { SqlStore, BOUNCE_MS, LOCK_WAIT_MS, PREFIX, TABLES, TablesBusyError, prefixed } from "./store.js";
export { Links, LinkError, SLUG_PATTERN } from "./links.js";
export type { LinkInput } from "./links.js";
export type { Db, Stats, SeriesPoint, BreakdownRow, Realtime, Bucket } from "./store.js";
// What the store's methods take and return. An app that builds its own type declarations needs each by name.
export type {
  SiteRow,
  SiteOverrides,
  SessionRow,
  EventRow,
  VitalsRow,
  VitalMetric,
  GoalRow,
  GoalTotals,
  GoalConversion,
  PathVisit,
  PathStep,
  FunnelRow,
  FunnelStep,
  LinkRow,
  LinkStats,
  ReportRow,
  ShareRow,
  TokenRow,
  ImportRow,
  ImportTotals,
  ImportedRollup,
} from "./store.js";
export { DIMENSIONS } from "./query.js";
export type { Dimension, EventDimension, FetchDimension, SessionDimension, Filter, FilterOp, Query } from "./query.js";
export { VERSION, API_VERSION } from "./version.js";
export { aiAgent } from "./ua.js";
export type { AiAgent } from "./data/agents.js";
export { Accounts, AccountError, Throttle, totp, base32, otpauthUri, hashPassword, checkPassword, SESSION_COOKIE, SESSION_MS, MIN_PASSWORD, INVITE_MS } from "./accounts/auth.js";
export type { User, Role, Invite } from "./accounts/auth.js";
export { accountsWeb, setupCode } from "./accounts/web.js";
export type { AccountsWeb, AccountsWebOptions, FirstAccount } from "./accounts/web.js";

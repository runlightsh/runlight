/**
 * The standalone server: Runlight's routes at the root of their own domain,
 * behind a sign-in, with sites managed in the dashboard and short links
 * answered on any domain pointed at it.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { SHORTEST } from "./secret.js";
import { ICON_PATHS, iconResponse, withAppIcons } from "./icons.js";
import { compressor } from "./compress.js";
import { DOMAIN_NAME, LINK_DOMAIN_CHECK, Throttle, accountsWeb, coded, hostName, runlight, setupCode as newSetupCode, type Accounts, type Runlight, type RequestContext, type SqlStore, type GeoLookup } from "@runlight/sdk";

export interface ServerOptions {
  store: SqlStore;
  /** Signs sessions and encrypts saved keys, such as the mail service's and two-factor secrets. Keep it stable across restarts. */
  secret: string;
  /** Also accepted as a bearer token on the API, for scripts. */
  token?: string;
  /**
   * The dashboard's public address, such as https://stats.example.com. It can
   * never become a link domain, short links never answer on it, and emails
   * link to it whatever Host header a request carries.
   */
  url?: string;
  /**
   * Whether X-Forwarded-For and friends count, for the visitor's address and the name a request came in on. Left
   * unset they count only from a proxy on this computer or a private network; true believes them from anywhere,
   * false never, and a header's name reads that one alone.
   */
  trustProxy?: boolean | "x-forwarded-for" | "x-real-ip" | "cf-connecting-ip";
  geo?: GeoLookup;
  /** Credit DB-IP in the dashboard, when its free data supplies locations. */
  geoCredit?: boolean;
  /** Download the address lists AI companies publish once a day, to check AI agent fetches against. */
  updateAgentRanges?: boolean;
  now?: () => number;
  /** Optional operational dashboard, served only to an unrestricted owner or admin. */
  monitoring?: Handler;
}

export type Handler = (request: Request, context?: RequestContext) => Promise<Response>;

export interface RunlightServer {
  runlight: Runlight;
  accounts: Accounts;
  handler: Handler;
  /** The one-time code that unlocks /setup while no account exists. */
  setupCode: string;
  /** Runs the scheduled work: salts, and email reports that are due. */
  check(): Promise<void>;
}

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The server's own pages, which answer as the server on every name it is reached at, a link domain too. */
const SERVER_PATHS = new Set(["/login", "/logout", "/setup", "/invite", "/healthz", "/auth.css", "/auth.js", "/api", "/mcp", "/s.js", "/pick.js", "/pick-return", "/pick-return.js", "/logo.png", "/e", "/embed"]);

/**
 * The most names remembered as the server's own. The first ones stay and later ones are not learned, so
 * a server reached at more names than this needs RUNLIGHT_URL to keep the rest from becoming link domains.
 */
const MAX_OWN_HOSTS = 20;

export function createServer(options: ServerOptions): RunlightServer {
  const now = options.now ?? Date.now;
  const setupCode = newSetupCode();
  const publicUrl = options.url ? new URL(options.url) : null;
  const publicHost = publicUrl ? hostName(publicUrl.host) : null;

  // Where each request came from, as the handler was told, for the routes' callbacks, which get the request alone.
  const contexts = new WeakMap<Request, RequestContext>();
  /**
   * The name a request came in on, read as link domains read it: a proxy's X-Forwarded-Host only where the
   * library believes a proxy's headers at all, so a client that reaches the server straight from the internet
   * cannot name the host itself.
   */
  const hostOf = (request: Request) => hostName(rl.forwardedHost(request, contexts.get(request)) ?? request.headers.get("host") ?? new URL(request.url).host);

  // The names the owner and admins signed in from, kept in the database, so a link domain can never be one of them
  // even when whoever adds it picks another Host header. Only they teach them, and only one who can see every site,
  // since anyone else could fill the list with made-up names, and without RUNLIGHT_URL the first name is where
  // invitations and sign-in links point. Only real domain names. Names that are already link domains are left out.
  let ownHosts: Set<string> | null = null;
  const savedHosts = async () => {
    await rl.init();
    try {
      return JSON.parse((await options.store.setting("server-hosts")) ?? "[]") as string[];
    } catch {
      return [];
    }
  };
  const knownHosts = async () => (ownHosts ??= new Set(await savedHosts()));
  const learnHost = async (request: Request) => {
    const host = hostOf(request);
    const known = await knownHosts();
    if (!DOMAIN_NAME.test(host) || known.has(host) || known.size >= MAX_OWN_HOSTS) return;
    if ((await options.store.linkDomains()).some((d) => d.domain === host)) return;
    // Another copy of the server may have saved names since this one read them.
    for (const saved of await savedHosts()) known.add(saved);
    known.add(host);
    await options.store.setSetting("server-hosts", JSON.stringify([...known].slice(0, MAX_OWN_HOSTS)));
  };

  const rl = runlight({
    store: options.store,
    managedSites: true,
    secret: options.secret,
    ...(options.trustProxy === undefined ? {} : { trustProxy: options.trustProxy }),
    ...(options.geo ? { geo: options.geo } : {}),
    updateAgentRanges: options.updateAgentRanges ?? false,
    now,
  });

  // Accounts, shared with apps that turn them on. The first one is made with the code the server prints at start,
  // and emails link to its public address, or else the first name the owner or an admin of every site signed in from.
  const web = accountsWeb({
    runlight: rl,
    secret: options.secret,
    base: "",
    now,
    firstAccount: { code: setupCode },
    home: async () => publicUrl?.origin ?? [...(await knownHosts())].map((h) => `https://${h}`)[0] ?? null,
    forgot: "https://runlight.sh/docs/server/#forgotten-passwords",
  });

  const routes = rl.routes({
    basePath: "",
    // The cron route is never needed: the server runs the check itself.
    cronSecret: randomBytes(32).toString("hex"),
    signOut: "/logout",
    signIn: "/login",
    geoCredit: options.geoCredit ?? false,
    accounts: web,
    authorize: async (request) => {
      const auth = request.headers.get("authorization") ?? "";
      const given = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      // A token made in Settings (rl_...) is the routes' to check, never a guess at this one.
      if (options.token && given && (!given.startsWith("rl_") || options.token.startsWith("rl_"))) {
        const from = rl.clientIp(request, contexts.get(request)) || "unknown";
        if (!(guessable && (await guesses.blocked(from, now())))) {
          if (equal(given, options.token)) return true;
          if (guessable) await guesses.fail(from, now());
        }
      }
      const access = await web.access(request);
      // An admin kept to one site has full access to it, but must not choose the address every email links to.
      if (access === true && (await web.signedIn(request))?.site === undefined) await learnHost(request);
      return access;
    },
    ...(publicUrl ? { origin: publicUrl.origin } : {}),
    ownHosts: knownHosts,
  });
  const links = rl.linkHandler();
  // A token short enough to guess gets ten wrong tries per address in fifteen minutes, after which that address's
  // tries are all refused until the time is up. A long one cannot be guessed, so nothing is counted for it and
  // nobody's wrong tries can keep a script that shares their address out.
  const guessable = Boolean(options.token && options.token.length < SHORTEST);
  const guesses = new Throttle(10);
  // A link at one of the server's own paths would open at /go/<slug> and never on a link domain, where the
  // server's page answers first, so no new link takes one. /cronwatch is the server's only with monitoring on.
  rl.links.reserved = new Set([...SERVER_PATHS, ...(options.monitoring ? ["/cronwatch"] : [])].map((path) => path.slice(1)));

  // With no proxy in front, nothing else would compress the tracker and the dashboard.
  const compress = compressor();
  const handler: Handler = async (request, context = {}) => compress(request, await answer(request, context));
  const answer: Handler = async (request, context = {}) => {
    const url = new URL(request.url);
    const path = url.pathname;
    contexts.set(request, context);
    try {
      if (options.monitoring && (path === "/cronwatch" || path.startsWith("/cronwatch/"))) {
        const user = await web.signedIn(request);
        if (!user) return request.method === "GET"
          ? new Response(null, { status: 303, headers: { location: `/login?next=${encodeURIComponent(path + url.search)}`, "cache-control": "no-store" } })
          : coded("Sign in first", "sign_in", 401);
        if (user.site !== undefined || (user.role !== "owner" && user.role !== "admin")) return coded("Only owners and administrators can view monitoring", "admin_only", 403);
        return options.monitoring(request, context);
      }
      // A domain pointed at this server for short links answers at its root, with links one segment deep. The
      // server's own pages and its public address never answer as links, and "/" stays the dashboard for someone
      // signed in, so a link domain added on the dashboard's own name can always be removed again. /go/:slug is
      // the server's own link path, which a link domain answers as a path with no link (a 404), as every adapter does.
      const own = request.method === "GET" && /^\/go\/[^/]+\/?$/.test(path);
      const linkable = path === LINK_DOMAIN_CHECK || own || (/^\/[^/]*$/.test(path) && !SERVER_PATHS.has(path) && !ICON_PATHS.has(path) && !(path === "/" && (await web.signedIn(request))));
      if (linkable && !(publicHost && hostOf(request) === publicHost)) {
        const linked = await rl.linkDomainResponse(request, context);
        if (linked) return linked;
      }
      if (path === "/healthz") return new Response("ok", { headers: { "content-type": "text/plain", "cache-control": "no-store" } });
      const icon = iconResponse(request);
      if (icon) return icon;
      if (own) return await links(request, context);
      // Everything else, the sign-in pages and People included, is the routes'.
      return await withAppIcons(await routes.handler(request, context));
    } catch (error) {
      console.error("Runlight:", error);
      return coded("Internal error", "internal", 500);
    }
  };

  return {
    runlight: rl,
    accounts: web.accounts,
    handler,
    setupCode,
    async check() {
      await rl.check();
    },
  };
}

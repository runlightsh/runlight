/**
 * OAuth for the MCP server, so apps that connect only through OAuth (the
 * Claude and ChatGPT web connectors) can reach it. Runlight is both the
 * resource and the authorization server:
 *
 * - /.well-known/oauth-protected-resource names the MCP endpoint and this server.
 * - /.well-known/oauth-authorization-server lists the endpoints below.
 * - POST /oauth/register lets a client register itself (public clients, no secret).
 * - /oauth/authorize asks the signed-in owner to allow the client, every site or one.
 * - POST /oauth/token swaps the one-time code, checked with PKCE, for a token.
 *
 * The token is an ordinary API token, so it appears in Settings, API and AI,
 * beside the others, and deleting it there disconnects the app. It reads
 * stats, or with the "manage" scope (asked for by a Runlight hub) it also
 * changes one site's settings. With the "account" scope (asked for by the
 * Runlight apps for iPhone and Mac, as Sign in with Runlight) it acts as the
 * account that allowed it: whatever that person can read and change. With the "cms" scope (asked for by the
 * WordPress, Drupal, and Craft plugins) it is the site's dashboard key, which
 * only opens its read-only dashboard in the CMS, and the answer also carries
 * the site's agents key, so connecting fills in the plugin's settings.
 */
import { BodyTooLong, readJsonCapped, readTextCapped } from "./body.js";
import { MARK } from "./accounts/pages.js";
import { hmac, randomId, sha256 } from "./hash.js";
import { seal, unseal } from "./mail/secret.js";
import { RateLimit } from "./limit.js";
import { acceptedLanguage, translator } from "./messages.js";
import type { RequestContext, Runlight } from "./runlight.js";
import type { TokenRow } from "./store.js";

interface Client {
  name: string;
  redirects: string[];
  createdAt: number;
  /** When it was first given a token. Until then, a request it gets wrong ends on a page here. */
  usedAt?: number;
}

interface Code {
  client: string;
  redirect: string;
  challenge: string;
  site: string;
  scope: Scope;
  expires: number;
  /** Who allowed it, where the app has accounts, so the token goes when they do. */
  by?: string;
}

type Scope = "read" | "manage" | "cms" | "account";
const SCOPES: Scope[] = ["read", "manage", "cms", "account"];
/**
 * The scope the MCP endpoint offers. An MCP client asks for every scope it is offered, so it is offered
 * only read: manage and cms are for a hub and the CMS plugins, which ask for them by name.
 */
export const MCP_SCOPE = "read";

/**
 * The key a CMS plugin reports AI agents reading a site's pages with: made on first ask, or a new one that
 * replaces it. It is kept sealed with the server's secret, as the mail service's keys are, so a copied
 * database alone cannot report for the site; one kept before as plain text is sealed the next time it is read.
 */
export async function agentsKey(runlight: Runlight, site: string, replace = false): Promise<string> {
  const name = `observe-key:${site}`;
  if (!replace) {
    const made = await seal(`rlo_${randomId(20)}`, runlight.secret);
    const stored = await runlight.store.settingOrAdd(name, () => made);
    const key = await openAgentsKey(runlight, stored);
    if (key && stored.startsWith("rlo_")) await runlight.store.setSetting(name, await seal(key, runlight.secret));
    // One sealed under a secret the server no longer has cannot be shown or checked, so it is replaced.
    if (key) return key;
  }
  const key = `rlo_${randomId(20)}`;
  await runlight.store.setSetting(name, await seal(key, runlight.secret));
  return key;
}

/** A site's agents key as kept in its setting: sealed, or plain text from before keys were sealed. Null when it cannot be opened. */
export async function openAgentsKey(runlight: Runlight, stored: string): Promise<string | null> {
  return stored.startsWith("rlo_") ? stored : unseal(stored, runlight.secret);
}

/** A redirect address's host as a site's domains are kept: lowercase, with no port and no www. */
const siteHost = (redirect: string) => new URL(redirect).hostname.toLowerCase().replace(/\.+$/, "").replace(/^www\./, "");

const CODE_MS = 5 * 60_000;
/** An app stored before client ids were signed, which never finished connecting within a day, is removed. */
const UNUSED_CLIENT_MS = 86_400_000;
/** Registrations one address may make a minute. */
const REGISTRATIONS_PER_MINUTE = 10;
/** The longest client id, which carries the app's name and redirect addresses. */
const MAX_CLIENT_ID = 2048;

/** Per install, the per-address limit on registrations. */
const registrations = new WeakMap<Runlight, RateLimit>();

const base64url = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromBase64url = (text: string) => new TextDecoder().decode(Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

/** The key client ids are signed with, made on first use and kept in the database for every process. */
async function clientKey(runlight: Runlight): Promise<string> {
  // Written only if no other request wrote one first, so every process signs with the same key.
  return runlight.store.settingOrAdd("oauth-key", () => randomId(32));
}

/**
 * The app a client id names, and where to note that it connected. A new id
 * carries the app's name and addresses, signed, so registering stores
 * nothing and a flood of registrations fills nothing. Ids from before that
 * were stored.
 */
async function clientFor(runlight: Runlight, id: string): Promise<{ client: Client; usedKey: string } | null> {
  if (/^[a-f0-9]{32}$/.test(id)) {
    const stored = await runlight.store.setting(`oauth-client:${id}`);
    return stored ? { client: JSON.parse(stored) as Client, usedKey: `oauth-client:${id}` } : null;
  }
  const parts = /^([A-Za-z0-9_-]{1,2000})\.([a-f0-9]{64})$/.exec(id);
  if (!parts || id.length > MAX_CLIENT_ID) return null;
  if (!constantTimeEqual(parts[2]!, await hmac(await clientKey(runlight), parts[1]!))) return null;
  const meta = JSON.parse(fromBase64url(parts[1]!)) as { n: string; r: string[]; t: number };
  const usedKey = `oauth-used:${await sha256(id)}`;
  const used = await runlight.store.setting(usedKey);
  return { client: { name: meta.n, redirects: meta.r, createdAt: meta.t, ...(used ? { usedAt: Number(used) } : {}) }, usedKey };
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const esc = (value: string) => value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-allow-methods": "GET, POST, OPTIONS" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...CORS } });
}

/** A body that is not JSON reads as none; one past the cap is still refused. */
const notJson = (error: unknown): null => {
  if (error instanceof BodyTooLong) throw error;
  return null;
};

const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

/** base64url of SHA-256, as PKCE's S256 method compares. */
export async function s256(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  let text = "";
  for (const b of digest) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Redirect addresses a client may register: https, or a local app's own loopback address, and one that parses as an address at all. */
/**
 * Where an app may be sent back to: an https address, one on this computer, or a native app's own address as
 * RFC 8252 describes, a scheme named for a domain it owns such as sh.runlight.mac:/oauth. Another app could claim
 * the same scheme on a phone, so the code is only good with the PKCE verifier the real app kept.
 */
const allowedRedirect = (value: string) =>
  (/^https:\/\/[^/]+/.test(value) || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//.test(value) || /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+:\/[^/]/.test(value)) && URL.canParse(value);
/** What the consent page names as where the answer goes: the site's host, or a native app's scheme. */
const destination = (redirect: string) => {
  const to = new URL(redirect);
  return to.protocol === "https:" || to.protocol === "http:" ? to.host : to.protocol.slice(0, -1);
};

/** The most an OAuth request's body may be: a registration, a consent form, or a code swap is far smaller. */
const MAX_BODY_BYTES = 64 * 1024;

export interface OAuthContext {
  runlight: Runlight;
  base: string;
  /** Whether the request comes from the signed-in owner. */
  isOwner: (request: Request) => Promise<boolean>;
  /** Where to send someone to sign in, when there is such a page (the standalone server's). */
  signIn?: string;
  /** Whether the request comes from someone signed in who may only read, such as a viewer. */
  isReader?: (request: Request) => Promise<boolean>;
  /**
   * Whether Runlight's own accounts are on, so an app's sign-in (the account scope) acts as the person who allowed it.
   * Without them it acts as the owner, so only the owner may allow one.
   */
  personal?: boolean;
  /** Whether the request comes from an account kept to one site, which connects no apps and is told so in its own words. */
  isSiteOnly?: (request: Request) => Promise<boolean>;
  /** The account a request comes from, where the app has accounts. */
  accountOf?: (request: Request) => Promise<string | null>;
  /** Notes who made a token; false when they can no longer make one, which takes it back. */
  tokenMade?: (token: TokenRow, by: string) => Promise<boolean>;
  /** The token the consent form sends back in its csrf field, for the app's own check of where it comes from. */
  csrf?: () => string;
}

/** The URL that a 401 from the MCP endpoint points clients at, to start OAuth. */
export const resourceMetadataUrl = (origin: string, base: string) => `${origin}${base}/.well-known/oauth-protected-resource`;

/**
 * Answers the OAuth paths, or returns null for anything else. `path` is
 * relative to the routes' base; the two well-known documents are also answered
 * at the site's root (`/.well-known/...`) for clients that look there.
 */
export async function oauthResponse(ctx: OAuthContext, request: Request, path: string, url: URL, context: RequestContext = {}): Promise<Response | null> {
  try {
    return await respond(ctx, request, path, url, context);
  } catch (error) {
    // Capped here, since not every host caps a request body before it reaches the app.
    if (error instanceof BodyTooLong) return oauthError("invalid_request", "Send a smaller body", 413);
    throw error;
  }
}

async function respond(ctx: OAuthContext, request: Request, path: string, url: URL, context: RequestContext): Promise<Response | null> {
  const { runlight, base } = ctx;
  const issuer = `${url.origin}${base}`;
  const known = path;
  if (request.method === "OPTIONS" && (known.startsWith("/.well-known/oauth-") || known.startsWith("/.well-known/openid-configuration") || path.startsWith("/oauth/"))) return new Response(null, { status: 204, headers: CORS });

  if (known.startsWith("/.well-known/oauth-protected-resource")) {
    return json({ resource: `${issuer}/mcp`, authorization_servers: [issuer], scopes_supported: [MCP_SCOPE], bearer_methods_supported: ["header"] });
  }
  if (known.startsWith("/.well-known/oauth-authorization-server") || known.startsWith("/.well-known/openid-configuration")) {
    return json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SCOPES,
    });
  }

  if (path === "/oauth/register" && request.method === "POST") {
    await runlight.init();
    let limit = registrations.get(runlight);
    if (!limit) registrations.set(runlight, (limit = new RateLimit(REGISTRATIONS_PER_MINUTE, () => runlight.now())));
    if (!(await limit.allow(runlight.clientIp(request, context)))) return oauthError("invalid_client_metadata", "Too many registrations from this address. Wait a minute and try again.", 429);
    const body = (await readJsonCapped(request, MAX_BODY_BYTES).catch(notJson)) as { client_name?: unknown; redirect_uris?: unknown } | null;
    const redirects = Array.isArray(body?.redirect_uris) ? body!.redirect_uris.map(String).filter(allowedRedirect).slice(0, 10) : [];
    if (!redirects.length) return oauthError("invalid_redirect_uri", "Register at least one https redirect address, or a native app's own scheme such as com.example.app:/callback");
    return register(runlight, String(body?.client_name ?? "An app"), redirects);
  }

  if (path === "/oauth/authorize" && (request.method === "GET" || request.method === "POST")) {
    await runlight.init();
    const { html, lang } = translator(acceptedLanguage(request));
    const page = (title: string, body: string, status = 200) => pageIn(lang, title, body, status);
    const posted = request.method === "POST" ? await readTextCapped(request, MAX_BODY_BYTES) : null;
    const form = posted === null ? url.searchParams : new URLSearchParams(posted);
    // The app's own check of who is asking gets the form unread each time, so it can find the csrf field there.
    const asker = () => (posted === null ? request : new Request(request.url, { method: "POST", headers: request.headers, body: posted }));
    const clientId = form.get("client_id") ?? "";
    const client = (await clientFor(runlight, clientId))?.client ?? null;
    const redirect = form.get("redirect_uri") ?? "";
    // Without a known client and one of its own addresses there is nowhere safe to send an answer.
    // An address that does not parse, from an app registered before those were refused, is no address of its own.
    if (!client || !client.redirects.includes(redirect) || !URL.canParse(redirect)) return page(html("oauth.unregisteredTitle"), `<p>${html("oauth.startAgain")}</p>`, 400);
    const back = (params: Record<string, string>) => {
      const to = new URL(redirect);
      for (const [k, v] of Object.entries(params)) to.searchParams.set(k, v);
      const state = form.get("state");
      if (state) to.searchParams.set("state", state);
      return new Response(null, { status: 303, headers: { location: to.toString(), "cache-control": "no-store" } });
    };
    // Anyone can register an app with any address, so until an owner has allowed it once, a request
    // it got wrong ends on a page here rather than sending a visitor who is not signed in on to it.
    const refuse = (params: Record<string, string>) =>
      client.usedAt ? back(params) : page(html("oauth.unsupportedTitle"), `<p>${html("oauth.unsupported", { app: esc(client.name), error: esc(params.error_description ?? params.error!) })}</p>`, 400);
    if (form.get("response_type") !== "code") return refuse({ error: "unsupported_response_type" });
    const challenge = form.get("code_challenge") ?? "";
    if (form.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return refuse({ error: "invalid_request", error_description: "PKCE with S256 is required" });
    // A hub asks for manage and a CMS plugin for cms, each on its own. An app asking for more than one
    // is a generic client asking for everything it was offered, and gets read, the least of them.
    const scopes = [...new Set((form.get("scope") ?? "").split(/\s+/).filter((s): s is Scope => (SCOPES as string[]).includes(s)))];
    const cms = scopes.length === 1 && scopes[0] === "cms";
    const manage = scopes.length === 1 && scopes[0] === "manage";
    // An app signing in as the person, such as Runlight for iPhone, which can do what they can.
    const account = scopes.length === 1 && scopes[0] === "account";
    // A CMS plugin is for the site it runs on: one of the sites counting its admin's domain, or a new one for it.
    const host = siteHost(redirect);
    // As the tracker counts: a site that lists the domain, or the only site here when it lists none, which counts any.
    const local = runlight.sites.filter((s) => !runlight.remote(s.id));
    const counting = local.length === 1 && local[0]!.hostnames.length === 0 ? local : local.filter((s) => s.hostnames.includes(host));

    // Signing an app in as the person suits anyone signed in, a viewer too, since it can only do what they can. Where
    // there are no accounts it acts as the owner instead, so there only the owner may allow it.
    const allowed = (await ctx.isOwner(asker())) || (account && ctx.personal && ctx.isReader ? await ctx.isReader(asker()) : false);
    if (!allowed) {
      // Someone signed in who may only read would be sent to sign in again and again.
      if (ctx.isReader && (await ctx.isReader(asker()))) {
        const siteOnly = ctx.isSiteOnly ? await ctx.isSiteOnly(asker()) : false;
        return page(html("oauth.viewerTitle"), `<p>${html(siteOnly ? "oauth.siteAccount" : "oauth.viewer", { app: esc(client.name) })}</p>`, 403);
      }
      // The site stays, since on the way in it only says which one to offer first.
      const here = `${url.pathname}?${new URLSearchParams([...form.entries()].filter(([k]) => k !== "decision")).toString()}`;
      if (ctx.signIn) return new Response(null, { status: 303, headers: { location: `${ctx.signIn}?next=${encodeURIComponent(here)}`, "cache-control": "no-store" } });
      return page(html("oauth.signInTitle"), `<p>${html("oauth.signIn", { link: `<a href="${esc(base || "/")}">${esc(url.host + (base || "/"))}</a>`, app: esc(client.name) })}</p>`, 401);
    }

    if (request.method === "GET") {
      const hidden = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"]
        .map((k) => (form.get(k) !== null ? `<input type="hidden" name="${k}" value="${esc(form.get(k)!)}">` : ""))
        .join("") + (ctx.csrf ? `<input type="hidden" name="csrf" value="${esc(ctx.csrf())}">` : "");
      // The app names itself, so the page also shows where the answer goes, which it cannot fake.
      const sendsTo = `<p class="note">${html("oauth.sendsTo", { host: `<strong>${esc(destination(redirect))}</strong>` })}</p>`;
      if (cms) {
        if (!counting.length && !runlight.managedSites) {
          return page(html("oauth.addSiteTitle"), `<p>${html("oauth.addSite", { host: `<strong>${esc(host)}</strong>`, app: esc(client.name) })}</p>`, 400);
        }
        const choices = counting.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("") + (runlight.managedSites && !counting.length ? `<option value="new">${html("oauth.newSite", { host: esc(host) })}</option>` : "");
        return page(
          html("oauth.connectTitle", { app: esc(client.name) }),
          `<p>${html("oauth.cmsIntro", { app: `<strong>${esc(client.name)}</strong>`, host: `<strong>${esc(host)}</strong>` })}</p>
<p>${html("oauth.cmsDetail")}</p>
${sendsTo}
<form method="post" action="${esc(base)}/oauth/authorize">${hidden}
<label>${html("app.site")}<select name="site">${choices}</select></label>
<p class="note">${html("oauth.cmsNote", { app: esc(client.name) })}</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">${html("oauth.deny")}</button><button type="submit" name="decision" value="allow">${html("oauth.allow")}</button></div></form>`,
        );
      }
      if (account) {
        return page(
          html("oauth.connectTitle", { app: esc(client.name) }),
          `<p>${html(ctx.personal ? "oauth.accountIntro" : "oauth.ownerIntro", { app: `<strong>${esc(client.name)}</strong>` })}</p>
<p>${html(ctx.personal ? "oauth.accountDetail" : "oauth.ownerDetail")}</p>
${sendsTo}
<form method="post" action="${esc(base)}/oauth/authorize">${hidden}
<p class="note">${html("oauth.accountNote", { app: esc(client.name) })}</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">${html("oauth.deny")}</button><button type="submit" name="decision" value="allow">${html("oauth.allow")}</button></div></form>`,
        );
      }
      if (manage) {
        // Changing settings is for one site at a time, so there is no "every site" here.
        const sites = runlight.sites.filter((s) => !runlight.remote(s.id));
        const wanted = form.get("site") ?? "";
        const choices = sites.map((s) => `<option value="${esc(s.id)}"${s.id === wanted ? " selected" : ""}>${esc(s.name)}</option>`).join("");
        return page(
          html("oauth.connectTitle", { app: esc(client.name) }),
          `<p>${html("oauth.manageIntro", { app: `<strong>${esc(client.name)}</strong>` })}</p>
<p>${html("oauth.manageDetail")}</p>
${sendsTo}
<form method="post" action="${esc(base)}/oauth/authorize">${hidden}
<label>${html("app.site")}<select name="site">${choices}</select></label>
<p class="note">${html("oauth.manageNote", { app: esc(client.name) })}</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">${html("oauth.deny")}</button><button type="submit" name="decision" value="allow">${html("oauth.allow")}</button></div></form>`,
        );
      }
      const options = runlight.sites.map((s) => `<option value="${esc(s.id)}">${html("oauth.siteOnly", { site: esc(s.name) })}</option>`).join("");
      return page(
        html("oauth.connectTitle", { app: esc(client.name) }),
        `<p>${html("oauth.readIntro", { app: `<strong>${esc(client.name)}</strong>` })}</p>
${sendsTo}
<form method="post" action="${esc(base)}/oauth/authorize">${hidden}
<label>${html("oauth.readSites")}<select name="site"><option value="">${html("tokens.allSites")}</option>${runlight.sites.length > 1 ? options : ""}</select></label>
<p class="note">${html("oauth.readNote")}</p>
<div class="buttons"><button type="submit" name="decision" value="deny" class="ghost">${html("oauth.deny")}</button><button type="submit" name="decision" value="allow">${html("oauth.allow")}</button></div></form>`,
      );
    }
    // The consent form posts here from this page only; a form from another site is refused.
    const origin = request.headers.get("origin");
    if (origin && origin !== url.origin) return page(html("oauth.anotherSiteTitle"), `<p>${html("oauth.startAgain")}</p>`, 403);
    if (form.get("decision") !== "allow") return back({ error: "access_denied" });
    let site = form.get("site") ?? "";
    if (cms) {
      if (site === "new") {
        try {
          site = counting[0]?.id ?? (runlight.managedSites ? (await runlight.addSite({ hostnames: [host] })).id : "");
        } catch (error) {
          // Such as an address, which a site cannot count by: there is no new site to make.
          if (error instanceof RangeError) return back({ error: "invalid_request", error_description: error.message });
          throw error;
        }
      }
      else if (!counting.some((s) => s.id === site)) site = "";
      if (!site) return back({ error: "invalid_request", error_description: `Pick a site that counts ${host}` });
    }
    if (site && !runlight.site(site)) return back({ error: "invalid_request", error_description: "Unknown site" });
    if (manage && (!site || runlight.remote(site))) return back({ error: "invalid_request", error_description: "Pick the site to manage" });
    // The person's own sign-in reaches the sites their account does, so it names none.
    if (account) site = "";
    const code = randomId(32);
    const by = (await ctx.accountOf?.(asker())) ?? null;
    const grant: Code = { client: clientId, redirect, challenge, site, scope: cms ? "cms" : manage ? "manage" : account ? "account" : "read", expires: runlight.now() + CODE_MS, ...(by ? { by } : {}) };
    await runlight.store.setSetting(`oauth-code:${await sha256(code)}`, JSON.stringify(grant));
    return back({ code });
  }

  if (path === "/oauth/token" && request.method === "POST") {
    await runlight.init();
    const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim();
    const form = type === "application/json" ? new URLSearchParams(Object.entries(((await readJsonCapped(request, MAX_BODY_BYTES).catch(notJson)) as Record<string, string> | null) ?? {})) : new URLSearchParams(await readTextCapped(request, MAX_BODY_BYTES));
    if (form.get("grant_type") !== "authorization_code") return oauthError("unsupported_grant_type", "Only authorization_code is supported");
    const key = `oauth-code:${await sha256(form.get("code") ?? "")}`;
    // A code works once: it is gone before anything else is checked, and of two swaps at once only one gets it.
    const stored = await runlight.store.takeSetting(key);
    const grant = stored ? (JSON.parse(stored) as Code) : null;
    if (!grant || grant.expires < runlight.now()) return oauthError("invalid_grant", "The code has expired or was already used");
    if (grant.client !== form.get("client_id") || grant.redirect !== form.get("redirect_uri")) return oauthError("invalid_grant", "The code was issued to another app");
    if ((await s256(form.get("code_verifier") ?? "")) !== grant.challenge) return oauthError("invalid_grant", "The code verifier does not match");
    // The first row an app gets here: it has connected, so a request it gets wrong may go back to it.
    const found = await clientFor(runlight, grant.client);
    const client: Partial<Client> = found?.client ?? {};
    if (found && !found.client.usedAt) {
      const stored = found.usedKey.startsWith("oauth-client:");
      await runlight.store.setSetting(found.usedKey, stored ? JSON.stringify({ ...found.client, usedAt: runlight.now() }) : String(runlight.now()));
    }
    const secret = `rl_${randomId(20)}`;
    const scope = grant.scope === "cms" ? "cms" : grant.scope === "manage" ? "manage" : grant.scope === "account" ? "account" : "read";
    // Where there are accounts, an app's sign-in is a person's, so one allowed by nobody in particular cannot be made.
    if (scope === "account" && ctx.accountOf && !grant.by) return oauthError("invalid_grant", "Sign in to Runlight to allow this app");
    // A CMS plugin's token is the site's dashboard key, which only opens its read-only dashboard there.
    const row: TokenRow = { id: randomId(), name: `${client.name ?? "An app"} (OAuth)`.slice(0, 100), site: grant.site, scope: scope === "cms" ? "embed" : scope, hash: await sha256(secret), hint: secret.slice(-4), createdAt: runlight.now(), lastUsedAt: null };
    await runlight.store.insertToken(row);
    // Someone removed, or no longer an owner, between allowing the app and its swapping the code gets nothing.
    if (grant.by && ctx.tokenMade && !(await ctx.tokenMade(row, grant.by))) {
      await runlight.store.deleteToken(row.id);
      return oauthError("invalid_grant", "Whoever allowed this app can no longer connect it");
    }
    // A hub's own address, from where it asked to be sent back, so the picker only ever sends choices there.
    if (scope === "manage") await runlight.store.setSetting(`token-origin:${row.id}`, new URL(grant.redirect).origin);
    // A CMS plugin gets the site's agents key too, so connecting fills in every key its settings ask for.
    if (scope === "cms") return json({ access_token: secret, token_type: "Bearer", scope, site: grant.site, agents_key: await agentsKey(runlight, grant.site) });
    // site is not part of OAuth, but a hub needs to know which site it was given.
    return json({ access_token: secret, token_type: "Bearer", scope, ...(grant.site ? { site: grant.site } : {}) });
  }

  return null;
}

/**
 * Registers a client by signing its name and addresses into its id, so
 * nothing is stored until an owner allows it and the app swaps its code.
 */
async function register(runlight: Runlight, name: string, redirects: string[]): Promise<Response> {
  const now = runlight.now();
  // Apps stored before ids were signed, which never connected, and codes nobody exchanged are cleared away.
  for (const { key, value } of await runlight.store.settingsStartingWith("oauth-client:")) {
    const client = JSON.parse(value) as Client;
    if (!client.usedAt && now - client.createdAt >= UNUSED_CLIENT_MS) await runlight.store.setSetting(key, null);
  }
  for (const { key, value } of await runlight.store.settingsStartingWith("oauth-code:")) {
    if (((JSON.parse(value) as Partial<Code>).expires ?? 0) < now) await runlight.store.setSetting(key, null);
  }
  const client: Client = { name: name.trim().slice(0, 80) || "An app", redirects, createdAt: now };
  const payload = base64url(JSON.stringify({ n: client.name, r: redirects, t: now }));
  const id = `${payload}.${await hmac(await clientKey(runlight), payload)}`;
  if (id.length > MAX_CLIENT_ID) return oauthError("invalid_client_metadata", "Register fewer or shorter redirect addresses");
  return json({ client_id: id, client_name: client.name, redirect_uris: redirects, token_endpoint_auth_method: "none", grant_types: ["authorization_code"], response_types: ["code"] }, 201);
}

/**
 * The consent page's look, which the sign-in pages share: the Runlight mark over a card that fits any screen. On a
 * phone, where an app opens it in a sheet, the buttons stack full width with Allow on top, and fields keep to 16px
 * text so the browser does not zoom in on them.
 */
const OAUTH_CSS =
  ":root{color-scheme:light dark;--page:#f4f4f5;--card:#fff;--ink:#111827;--muted:#4b5563;--line:#e5e7eb;--field:#fff}" +
  "@media (prefers-color-scheme:dark){:root{--page:#09090b;--card:#141417;--ink:#fafafa;--muted:#a1a1aa;--line:#27272a;--field:#0c0c0e}}" +
  "*{box-sizing:border-box}" +
  'body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--page);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;-webkit-text-size-adjust:100%}' +
  "main{width:min(440px,100%);padding:28px;border:1px solid var(--line);border-radius:16px;background:var(--card)}" +
  ".brand{display:flex;align-items:center;gap:9px;margin:0 0 22px;font-weight:700;font-size:16px}.mark{width:27px;height:27px;flex:none}" +
  "h1{margin:0 0 12px;font-size:21px;line-height:1.3}p{margin:0 0 16px;color:var(--muted)}p strong{color:var(--ink)}a{color:inherit}" +
  "label{display:block;margin:0 0 16px;font-size:13px;font-weight:600}" +
  'select{display:block;width:100%;height:42px;margin-top:6px;padding:0 36px 0 12px;border:1px solid var(--line);border-radius:8px;background:var(--field) url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27%3E%3Cpath d=%27M4 6l4 4 4-4%27 fill=%27none%27 stroke=%27%238a8a93%27 stroke-width=%271.6%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27/%3E%3C/svg%3E") right 12px center/14px no-repeat;color:var(--ink);font:inherit;font-weight:400;appearance:none;cursor:pointer}' +
  ".note{font-size:13px}.buttons{display:flex;justify-content:flex-end;gap:8px;margin-top:22px}" +
  "button{height:42px;padding:0 20px;border:0;border-radius:8px;background:var(--ink);color:var(--card);font:inherit;font-weight:600;cursor:pointer}" +
  "button.ghost{background:none;color:var(--ink);border:1px solid var(--line)}" +
  "@media (max-width:480px){body{place-items:start center;padding:16px 12px}main{padding:22px}.buttons{flex-direction:column-reverse}.buttons button{width:100%;height:46px}}" +
  "@media (pointer:coarse){select,input{font-size:16px}}";

/** A page in the visitor's language, with a title already written as HTML. */
function pageIn(lang: string, title: string, body: string, status = 200): Response {
  return new Response(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${title} | Runlight</title>
<style>${OAUTH_CSS}</style></head><body><main><div class="brand">${MARK}<span>Runlight</span></div><h1>${title}</h1>${body}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // No form-action rule: browsers apply it to the redirect back to the app after Allow.
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; frame-ancestors 'none'",
        "x-frame-options": "DENY",
        // same-origin, not no-referrer: under no-referrer a form post carries Origin: null, which the consent check refuses.
        "referrer-policy": "same-origin",
      },
    },
  );
}

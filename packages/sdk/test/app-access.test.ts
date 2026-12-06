import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, test } from "node:test";
import { runlight } from "../src/index.js";
import { sqlite } from "../src/stores/sqlite.js";
import { cleanup, freshStore } from "./helpers.js";

after(cleanup);

const origin = "https://example.com";
const APP = "sh.runlight.mac:/oauth";
const b64url = (buf: Buffer) => buf.toString("base64url");
const req = (path: string, init: RequestInit = {}) => new Request(`${origin}${path}`, init);
const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});
const cookieOf = (response: Response) => (response.headers.get("set-cookie") ?? "").split(";")[0]!;

/** Signs an app in with Sign in with Runlight, as the iPhone app does, by whoever `auth` (a cookie or a bearer) is. */
async function signInApp(handler: (request: Request) => Promise<Response>, auth: Record<string, string>): Promise<{ token: string; consent: string; scope: string }> {
  const registered = await handler(req("/runlight/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Runlight for iPhone", redirect_uris: [APP] }) }));
  assert.equal(registered.status, 201, "a native app's own scheme can be registered");
  const { client_id } = (await registered.json()) as { client_id: string };
  const verifier = b64url(randomBytes(32));
  const params = new URLSearchParams({
    response_type: "code", client_id, redirect_uri: APP, scope: "account", state: "s",
    code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
  });
  const page = await handler(req(`/runlight/oauth/authorize?${params}`, { headers: auth }));
  assert.equal(page.status, 200);
  const consent = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(consent)?.[1];
  const allow = await handler(req("/runlight/oauth/authorize", {
    method: "POST",
    headers: { ...auth, origin, "content-type": "application/x-www-form-urlencoded" },
    body: `${params}&decision=allow${csrf ? `&csrf=${encodeURIComponent(csrf)}` : ""}`,
  }));
  const back = allow.headers.get("location") ?? "";
  assert.ok(back.startsWith(`${APP}?`), `sent back to the app, not ${back}`);
  const code = new URL(back).searchParams.get("code")!;
  const swapped = await handler(req("/runlight/oauth/token", form({ grant_type: "authorization_code", code, client_id, redirect_uri: APP, code_verifier: verifier })));
  const body = (await swapped.json()) as { access_token: string; scope: string };
  return { token: body.access_token, consent, scope: body.scope };
}

test("an app signed in where there are no accounts acts as the owner, and signs itself out", async () => {
  const rl = runlight({ store: sqlite({ path: ":memory:" }), managedSites: true });
  const { handler } = rl.routes({ token: "secret" });
  const site = await rl.addSite({ name: "Blog", hostnames: ["blog.example"] });
  const { token, consent, scope } = await signInApp(handler, { authorization: "Bearer secret" });
  assert.equal(scope, "account");
  assert.match(consent, /Runlight for iPhone<\/strong> wants to sign in to this Runlight as its owner/);
  assert.match(consent, /sends you back to <strong>sh\.runlight\.mac<\/strong>/, "the page names the app it goes back to");

  const as = (method: string, path: string, body?: unknown) =>
    handler(req(`/runlight${path}`, { method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  assert.deepEqual(await (await as("GET", "/api/token")).json(), { scope: "account", site: "", role: "owner" });
  assert.equal((await as("PATCH", `/api/sites/${site.id}`, { name: "The blog" })).status, 200, "it changes what the owner can");
  assert.equal((await as("POST", "/api/tokens", { name: "A script", site: "" })).status, 201, "including making tokens");
  assert.equal(rl.site(site.id)?.name, "The blog");
  const listed = ((await (await handler(req("/runlight/api/tokens", { headers: { authorization: "Bearer secret" } }))).json()) as any).tokens;
  assert.ok(listed.some((t: any) => t.scope === "account" && t.name === "Runlight for iPhone (OAuth)"), "it shows in Settings, MCP & API");

  assert.equal((await as("DELETE", "/api/token")).status, 200);
  assert.equal((await as("GET", "/api/token")).status, 401, "signed out");
  assert.equal((await as("PATCH", `/api/sites/${site.id}`, { name: "Again" })).status, 401);
});

test("an app signed in to an account does what that person can, and goes when their sessions end", async () => {
  const rl = runlight({ store: freshStore("sqlite"), managedSites: true, secret: "k".repeat(64) });
  const { handler } = rl.routes({ token: "app-token", accounts: true });
  const alpha = await rl.addSite({ name: "Alpha", hostnames: ["alpha.example"] });
  const beta = await rl.addSite({ name: "Beta", hostnames: ["beta.example"] });
  const password = "a long password";
  const json = (auth: Record<string, string>, method: string, path: string, body?: unknown) =>
    handler(req(`/runlight${path}`, { method, headers: { ...auth, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const owner = { cookie: cookieOf(await handler(req("/runlight/setup", form({ code: "app-token", email: "owner@example.com", password, again: password })))) };
  const join = async (email: string, role: string, site?: string) => {
    const link = new URL(((await (await json(owner, "POST", "/api/people", { ...(site ? { site } : { allSites: true }), email, role })).json()) as any).link);
    return { cookie: cookieOf(await handler(req("/runlight/invite", form({ code: link.searchParams.get("code")!, password, again: password })))) };
  };
  const viewer = await join("vi@example.com", "viewer");
  const member = await join("mo@example.com", "member");
  const kept = await join("al@example.com", "member", alpha.id);
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  const ownerApp = bearer((await signInApp(handler, owner)).token);
  const viewerApp = bearer((await signInApp(handler, viewer)).token);
  const memberApp = bearer((await signInApp(handler, member)).token);
  const keptApp = bearer((await signInApp(handler, kept)).token);

  assert.deepEqual(await (await json(ownerApp, "GET", "/api/token")).json(), { scope: "account", site: "", role: "owner", email: "owner@example.com" });
  assert.deepEqual(await (await json(keptApp, "GET", "/api/token")).json(), { scope: "account", site: alpha.id, role: "member", email: "al@example.com" });

  // The owner's app does what the owner does, install-wide settings too.
  assert.equal((await json(ownerApp, "GET", "/api/people")).status, 200);
  assert.equal((await json(ownerApp, "PATCH", `/api/sites/${beta.id}`, { name: "Beta two" })).status, 200);
  // A viewer's app reads every site and changes nothing.
  assert.equal((await json(viewerApp, "GET", `/api/stats?site=${beta.id}&period=today`)).status, 200);
  assert.equal((await json(viewerApp, "PATCH", `/api/sites/${beta.id}`, { name: "Nope" })).status, 403);
  // A member's app changes sites but not the install-wide controls.
  assert.equal((await json(memberApp, "POST", `/api/goals?site=${beta.id}`, { name: "Signup", kind: "event", match: "Signup" })).status, 201);
  assert.equal((await json(memberApp, "GET", "/api/people")).status, 403);
  // An account kept to one site keeps its app to that site.
  assert.equal((await json(keptApp, "GET", `/api/stats?site=${alpha.id}&period=today`)).status, 200);
  assert.equal((await json(keptApp, "GET", `/api/stats?site=${beta.id}&period=today`)).status, 404);

  // Made a viewer: the app stays signed in, and now only reads.
  const memberId = ((await (await json(member, "GET", "/api/account")).json()) as any).account.id;
  assert.equal((await json(owner, "PATCH", `/api/people/${memberId}`, { role: "viewer" })).status, 200);
  assert.equal((await json(memberApp, "GET", "/api/token")).status, 200);
  assert.equal((await json(memberApp, "POST", `/api/goals?site=${beta.id}`, { name: "Again", kind: "event", match: "x" })).status, 403);

  // A new password ends every sign-in, the app's too, as it does every other browser's.
  const changed = await json(viewer, "POST", "/api/account/password", { current: password, next: "another long password" });
  assert.equal(changed.status, 200);
  assert.equal((await json(viewerApp, "GET", "/api/token")).status, 401);
  assert.equal((await json(viewerApp, "GET", `/api/stats?site=${beta.id}&period=today`)).status, 401);

  // Removed: gone.
  assert.equal((await json(owner, "DELETE", `/api/people/${memberId}`)).status, 200);
  assert.equal((await json(memberApp, "GET", "/api/token")).status, 401);
  // The owner's app is untouched by all of that.
  assert.equal((await json(ownerApp, "GET", "/api/token")).status, 200);

  // No pasted token can be an app's sign-in.
  const made = await json(owner, "POST", "/api/tokens", { name: "Sneaky", site: "", scope: "account" });
  assert.equal(((await made.json()) as any).token.scope, "read");
});

test("a manage token for every site changes any site's settings, and only the owner or an admin makes one", async () => {
  const rl = runlight({ store: freshStore("sqlite"), managedSites: true, secret: "k".repeat(64) });
  const { handler } = rl.routes({ token: "app-token", accounts: true });
  const alpha = await rl.addSite({ name: "Alpha", hostnames: ["alpha.example"] });
  const beta = await rl.addSite({ name: "Beta", hostnames: ["beta.example"] });
  const password = "a long password";
  const json = (auth: Record<string, string>, method: string, path: string, body?: unknown) =>
    handler(req(`/runlight${path}`, { method, headers: { ...auth, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const owner = { cookie: cookieOf(await handler(req("/runlight/setup", form({ code: "app-token", email: "owner@example.com", password, again: password })))) };
  const link = new URL(((await (await json(owner, "POST", "/api/people", { allSites: true, email: "mo@example.com", role: "member" })).json()) as any).link);
  const member = { cookie: cookieOf(await handler(req("/runlight/invite", form({ code: link.searchParams.get("code")!, password, again: password })))) };

  const refused = await json(member, "POST", "/api/tokens", { name: "Everything", site: "", scope: "manage" });
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as any).code, "token_all_sites");
  assert.equal((await json(member, "POST", "/api/tokens", { name: "One", site: alpha.id, scope: "manage" })).status, 201, "a member still makes one for a site");

  const made = (await (await json(owner, "POST", "/api/tokens", { name: "Everything", site: "", scope: "manage" })).json()) as any;
  assert.equal(made.token.scope, "manage");
  assert.equal(made.token.site, "");
  const every = { authorization: `Bearer ${made.secret}` };
  assert.deepEqual(await (await json(every, "GET", "/api/token")).json(), { scope: "manage", site: "" });
  assert.equal((await json(every, "PATCH", `/api/sites/${alpha.id}`, { name: "Alpha two" })).status, 200);
  assert.equal((await json(every, "PATCH", `/api/sites/${beta.id}`, { name: "Beta two" })).status, 200);
  assert.equal((await json(every, "POST", `/api/goals?site=${beta.id}`, { name: "Signup", kind: "event", match: "Signup" })).status, 201);
  assert.equal((await json(every, "GET", `/api/stats?site=${alpha.id}&period=today`)).status, 200, "it reads every site");
  assert.equal((await json(every, "PATCH", "/api/sites/missing", { name: "x" })).status, 404);
  assert.equal((await json(every, "PATCH", `/api/sites/${alpha.id}`, { hostnames: "evil.example" })).status, 403, "never moves a site");
  assert.equal((await json(every, "DELETE", `/api/sites/${alpha.id}`)).status, 403, "never deletes one");
  assert.equal((await json(every, "POST", "/api/tokens", { name: "More", site: "" })).status, 403, "never makes tokens");
  assert.notEqual((await json(every, "GET", "/api/people")).status, 200, "never sees people");
  assert.equal(rl.site(alpha.id)?.name, "Alpha two");
});

test("inside a host app with no accounts, only the owner can sign an app in, since its sign-in acts as the owner", async () => {
  // As in a CMS: the host's own check says who may read and who owns it.
  const rl = runlight({ store: sqlite({ path: ":memory:" }), managedSites: true });
  const { handler } = rl.routes({ signIn: "/login", authorize: (request) => (request.headers.get("cookie") === "owner" ? true : request.headers.get("cookie") === "viewer" ? "read" : false) });
  await rl.addSite({ name: "Blog", hostnames: ["blog.example"] });
  const registered = await handler(req("/runlight/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Runlight for iPhone", redirect_uris: [APP] }) }));
  const { client_id } = (await registered.json()) as { client_id: string };
  const params = new URLSearchParams({ response_type: "code", client_id, redirect_uri: APP, scope: "account", code_challenge: "a".repeat(43), code_challenge_method: "S256" });

  const viewer = await handler(req(`/runlight/oauth/authorize?${params}`, { headers: { cookie: "viewer" } }));
  assert.equal(viewer.status, 403, "a viewer cannot hand an app the owner's rights");
  const forced = await handler(req("/runlight/oauth/authorize", { method: "POST", headers: { cookie: "viewer", origin, "content-type": "application/x-www-form-urlencoded" }, body: `${params}&decision=allow` }));
  assert.equal(forced.status, 403, "nor by posting the consent form itself");
  assert.equal(forced.headers.get("location"), null);

  const owner = await handler(req(`/runlight/oauth/authorize?${params}`, { headers: { cookie: "owner" } }));
  assert.equal(owner.status, 200);
  const page = await owner.text();
  assert.match(page, /wants to sign in to this Runlight as its owner/, "the owner is told it acts as the owner");
  assert.doesNotMatch(page, /Changing your password/, "and promised nothing about passwords, which the host keeps");
});

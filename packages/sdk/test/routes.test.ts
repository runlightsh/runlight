import assert from "node:assert/strict";
import { test } from "node:test";
import { DASHBOARD_HASH, LOCALES_HASH } from "../src/generated/dashboard.js";
import { TRACKER_HASH } from "../src/generated/tracker.js";
import { runlight } from "../src/index.js";
import { sqlite } from "../src/stores/sqlite.js";

const make = () => runlight({ store: sqlite({ path: ":memory:" }) });
const req = (path: string, init: RequestInit = {}) => new Request(`https://example.com${path}`, init);

test("the tracker is public, cached, and answers 304 to its etag", async () => {
  const { GET } = make().routes({ token: "secret" });
  const first = await GET(req("/runlight/s.js"));
  assert.equal(first.status, 200);
  assert.match(first.headers.get("content-type") ?? "", /javascript/);
  assert.match(await first.text(), /sendBeacon/);
  const etag = first.headers.get("etag") ?? "";
  assert.ok(etag.startsWith(`"${TRACKER_HASH}-`), "the etag covers the script and its click rules");
  const again = await GET(req("/runlight/s.js", { headers: { "if-none-match": etag } }));
  assert.equal(again.status, 304);
});

test("HEAD for the tracker gives GET's headers and no body", async () => {
  const { handler } = make().routes({ token: "secret" });
  const get = await handler(req("/runlight/s.js?site=default"));
  const head = await handler(req("/runlight/s.js?site=default", { method: "HEAD" }));
  assert.equal(head.status, 200);
  for (const name of ["content-type", "cache-control", "etag"]) assert.equal(head.headers.get(name), get.headers.get(name));
  assert.equal(head.body, null);
  const again = await handler(req("/runlight/s.js?site=default", { method: "HEAD", headers: { "if-none-match": get.headers.get("etag")! } }));
  assert.equal(again.status, 304);
});

test("stats need the token, as a bearer or through the cookie", async () => {
  const { GET } = make().routes({ token: "secret" });
  assert.equal((await GET(req("/runlight/api/stats"))).status, 401);
  assert.equal((await GET(req("/runlight/api/stats", { headers: { authorization: "Bearer wrong" } }))).status, 401);
  assert.equal((await GET(req("/runlight/api/stats", { headers: { authorization: "Bearer secret" } }))).status, 200);

  const signIn = await GET(req("/runlight/?token=secret"));
  assert.equal(signIn.status, 303);
  assert.equal(signIn.headers.get("location"), "/runlight/");
  const cookie = signIn.headers.get("set-cookie") ?? "";
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /Secure/);
  assert.ok(!cookie.includes("secret"), "the cookie holds a digest, not the token");
  const value = cookie.split(";")[0]!;
  assert.equal((await GET(req("/runlight/api/stats", { headers: { cookie: value } }))).status, 200);
  assert.equal((await GET(req("/runlight/", { headers: { cookie: value } }))).status, 200);
});

test("with no token, everything but development refuses, writes included", async () => {
  const before = process.env.NODE_ENV;
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const value of ["production", "", "staging"]) {
      if (value) process.env.NODE_ENV = value;
      else delete process.env.NODE_ENV;
      const routes = make().routes({ token: undefined });
      assert.equal((await routes.GET(req("/runlight/api/stats"))).status, 503, `NODE_ENV=${value || "(unset)"}`);
      const minted = await routes.POST(req("/runlight/api/tokens", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "x" }) }));
      assert.equal(minted.status, 503, "nobody can make a token on an install with no token");
    }
    process.env.NODE_ENV = "development";
    assert.equal((await make().routes({ token: undefined }).GET(req("/runlight/api/stats"))).status, 200);
  } finally {
    process.env.NODE_ENV = before;
    console.warn = warn;
  }
});

test("authorize replaces the token", async () => {
  const { GET } = make().routes({ authorize: (r) => r.headers.get("x-admin") === "yes" });
  assert.equal((await GET(req("/runlight/api/sites"))).status, 401);
  assert.equal((await GET(req("/runlight/api/sites", { headers: { "x-admin": "yes" } }))).status, 200);
});

test("the element picker sends its choice only to the dashboard its ticket names", async () => {
  let now = Date.UTC(2026, 9, 7, 12);
  const rl = runlight({ store: sqlite({ path: ":memory:" }), sites: [{ id: "blog", hostnames: ["blog.example.com"] }], now: () => now });
  const { GET, POST } = rl.routes({ token: "secret" });
  const ask = (body: unknown, auth = "secret") => POST(req("/runlight/api/pick?site=blog", { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const target = async (ticket: string) => /\w+="([^"]*)";if\(\/\^https/.exec(await (await GET(req(`/runlight/pick.js?runlight=pick&runlight_ticket=${encodeURIComponent(ticket)}`))).text())?.[1];

  assert.equal((await ask({ origin: "https://stats.example.com" }, "wrong")).status, 401, "only the owner gets a ticket");
  assert.equal((await ask({ origin: "javascript:alert(1)" })).status, 400);
  const { ticket } = (await (await ask({ origin: "https://stats.example.com" })).json()) as { ticket: string };
  assert.equal(await target(ticket), "https://stats.example.com");
  // A page that opens the site some other way has no ticket, or only a changed one, and the picker sends nowhere.
  assert.equal(await target(""), "");
  assert.equal(await target(ticket.replace(/\.[a-f0-9]+\./, `.${Buffer.from("https://evil.example").toString("hex")}.`)), "");
  const picker = await GET(req("/runlight/pick.js"));
  assert.equal(picker.headers.get("cache-control"), "no-store");
  now += 31 * 60_000;
  assert.equal(await target(ticket), "", "a ticket runs out after half an hour");

  // The script also learns the site the ticket is for, and does nothing on any other site's pages.
  const fresh = (await (await ask({ origin: "https://stats.example.com" })).json()) as { ticket: string };
  const script = await (await GET(req(`/runlight/pick.js?runlight_ticket=${encodeURIComponent(fresh.ticket)}`))).text();
  assert.ok(script.includes(JSON.stringify(JSON.stringify(["blog.example.com"]))));
  assert.ok(!script.includes("__RUNLIGHT_PICK_HOSTS__"));

  // A hub's manage token gets one only for the hub it connected from, recorded when it did.
  const made = (await (await POST(req("/runlight/api/tokens", { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify({ name: "Hub", scope: "manage", site: "blog" }) }))).json()) as any;
  const manage = made.secret as string;
  const refused = await ask({ origin: "https://hub.example.net" }, manage);
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as any).code, "pick_hub");
  await rl.store.setSetting(`token-origin:${made.token.id}`, "https://hub.example.net");
  assert.equal((await ask({ origin: "https://evil.example" }, manage)).status, 403, "never another origin");
  const hub = (await (await ask({ origin: "https://hub.example.net" }, manage)).json()) as { ticket: string };
  assert.equal(await target(hub.ticket), "https://hub.example.net");
});

test("the picker sends its choice to the relay page its ticket names, never through the tab that opened it", async () => {
  let now = Date.UTC(2026, 9, 7, 12);
  const rl = runlight({ store: sqlite({ path: ":memory:" }), sites: [{ id: "blog", hostnames: ["blog.example.com"] }], now: () => now });
  const { GET, POST } = rl.routes({ token: "secret" });
  const ask = (body: unknown, auth = "secret") => POST(req("/runlight/api/pick?site=blog", { method: "POST", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const script = async (ticket: string) => (await (await GET(req(`/runlight/pick.js?runlight=pick&runlight_ticket=${encodeURIComponent(ticket)}`))).text());
  const nonce = "0123456789abcdef0123456789abcdef";
  const back = "https://stats.example.com/runlight/pick-return";

  const asked = await ask({ origin: "https://stats.example.com", return: back, nonce });
  assert.equal(asked.status, 200);
  const { ticket } = (await asked.json()) as { ticket: string };
  assert.equal(ticket.split(".").length, 6, "the return address and nonce are signed into the ticket");
  const picker = await script(ticket);
  assert.ok(picker.includes(JSON.stringify(back)) && picker.includes(JSON.stringify(nonce)));
  assert.ok(!picker.includes("__RUNLIGHT_PICK_RETURN__") && !picker.includes("__RUNLIGHT_PICK_NONCE__"));

  // Neither can be changed: a ticket with another return address or nonce is no ticket, and the picker sends nowhere.
  const parts = ticket.split(".");
  const other = Buffer.from("https://stats.example.com/elsewhere/pick-return").toString("hex");
  for (const changed of [[...parts.slice(0, 3), other, ...parts.slice(4)], [...parts.slice(0, 4), "f".repeat(32), parts[5]]]) {
    const sent = await script(changed.join("."));
    assert.ok(!sent.includes("stats.example.com") && !sent.includes(nonce));
  }

  // The return address is the relay page on the dashboard's own origin, and the nonce is 32 hex digits.
  for (const body of [
    { origin: "https://stats.example.com", return: "https://evil.example/pick-return", nonce },
    { origin: "https://stats.example.com", return: "https://stats.example.com.evil.example/pick-return", nonce },
    { origin: "https://stats.example.com", return: "https://stats.example.com/runlight/", nonce },
    { origin: "https://stats.example.com", return: "https://stats.example.com/pick-return?x=1", nonce },
    { origin: "https://stats.example.com", return: "https://stats.example.com/pick-return#x", nonce },
    { origin: "https://stats.example.com", return: back },
    { origin: "https://stats.example.com", return: back, nonce: "short" },
    { origin: "https://stats.example.com", nonce },
  ]) {
    const refused = await ask(body);
    assert.equal(refused.status, 400, JSON.stringify(body));
    assert.equal(((await refused.json()) as any).code, "pick_return");
  }
  assert.equal((await ask({ origin: "https://stats.example.com", return: "https://stats.example.com/pick-return", nonce })).status, 200, "a dashboard at the root");

  // A hub's ticket names a relay page on the hub it connected from, and no other origin.
  const made = (await (await POST(req("/runlight/api/tokens", { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify({ name: "Hub", scope: "manage", site: "blog" }) }))).json()) as any;
  await rl.store.setSetting(`token-origin:${made.token.id}`, "https://hub.example.net");
  assert.equal((await ask({ origin: "https://hub.example.net", return: "https://hub.example.net/pick-return", nonce }, made.secret)).status, 200);
  assert.equal((await ask({ origin: "https://hub.example.net", return: "https://evil.example/pick-return", nonce }, made.secret)).status, 400);

  now += 31 * 60_000;
  assert.ok(!(await script(ticket)).includes(nonce), "a ticket runs out after half an hour");
});

test("the relay page is static, runs only its own script, and keeps its address to itself", async () => {
  const { GET } = make().routes({ token: "secret" });
  const page = await GET(req("/runlight/pick-return", { headers: { "accept-language": "de-DE,de;q=0.9" } }));
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const csp = page.headers.get("content-security-policy") ?? "";
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.ok(!/script-src[^;]*unsafe/.test(csp), "no inline script");
  const html = await page.text();
  assert.match(html, /lang="de"/);
  assert.match(html, /<script src="\/runlight\/pick-return\.js"><\/script>/);
  assert.ok(!/<script>/.test(html), "no inline script");
  const script = await GET(req("/runlight/pick-return.js"));
  assert.match(script.headers.get("content-type") ?? "", /javascript/);
  assert.match(await script.text(), /BroadcastChannel/);
  // Signed out, it answers the same: it holds nothing.
  const { GET: open } = runlight({ store: sqlite({ path: ":memory:" }), secret: "a".repeat(32) }).routes({ token: "secret", accounts: true });
  assert.equal((await open(req("/runlight/pick-return"))).status, 200);
});

test("broken percent escapes in a path answer as a name nobody has, never an error", async () => {
  const rl = runlight({ store: sqlite({ path: ":memory:" }), sites: [{ id: "blog", hostnames: ["blog.example.com"] }] });
  const { handler } = rl.routes({ token: "secret" });
  const call = (method: string, path: string, body?: unknown, auth = "Bearer secret") =>
    handler(req(path, { method, headers: { authorization: auth, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
  const cases: Array<[string, string, string, unknown?]> = [
    ["PATCH", "/runlight/api/goals/%E0?site=blog", "unknown_goal", { name: "X", kind: "event", match: "X" }],
    ["DELETE", "/runlight/api/goals/%zz?site=blog", "unknown_goal"],
    ["PATCH", "/runlight/api/shares/%E0%A4?site=blog", "unknown_share", { name: "X" }],
    ["DELETE", "/runlight/api/shares/%?site=blog", "unknown_share"],
    ["PATCH", "/runlight/api/sites/%E0", "unknown_site", { name: "X" }],
    ["DELETE", "/runlight/api/sites/%zz", "unknown_site"],
    ["GET", "/runlight/api/link-domains/%E0/check?site=blog", "unknown_domain"],
    ["DELETE", "/runlight/api/link-domains/%zz?site=blog", "unknown_domain"],
  ];
  for (const [method, path, code, body] of cases) {
    const answer = await call(method, path, body);
    assert.equal(answer.status, 404, `${method} ${path}`);
    assert.equal(((await answer.json()) as any).code, code, `${method} ${path}`);
  }
  // A hub's manage token, checked against its one site before anything else.
  const made = (await (await call("POST", "/runlight/api/tokens", { name: "Hub", scope: "manage", site: "blog" })).json()) as any;
  const hub = await call("PATCH", "/runlight/api/sites/%E0", { name: "X" }, `Bearer ${made.secret}`);
  assert.equal(hub.status, 404);
  // Public pages and short links: the share page, unsubscribing, the app's link path, and a link domain.
  assert.equal((await handler(req("/runlight/share/%E0"))).status, 404);
  assert.equal((await handler(req("/runlight/unsubscribe/%E0"))).status, 404);
  assert.equal((await handler(req("/runlight/assets/app.%E0.js"))).status, 404);
  assert.equal((await rl.linkHandler()(req("/go/%E0"))).status, 404);
  await rl.store.addLinkDomain("go.example.net", "blog", Date.now());
  rl.forgetLinkDomains();
  const linked = await rl.linkDomainResponse(new Request("https://go.example.net/%E0"));
  assert.equal(linked?.status, 404);
});

test("the check endpoint takes the cron secret", async () => {
  const { POST } = make().routes({ token: "secret", cronSecret: "cron" });
  assert.equal((await POST(req("/runlight/api/check", { method: "POST", headers: { "content-type": "application/json" } }))).status, 401);
  assert.equal((await POST(req("/runlight/api/check", { method: "POST", headers: { authorization: "Bearer cron" } }))).status, 200);
  assert.equal((await POST(req("/runlight/api/check", { method: "POST", headers: { authorization: "Bearer secret" } }))).status, 200);
  const { GET } = make().routes({ token: "secret", cronSecret: "cron" });
  assert.equal((await GET(req("/runlight/api/check", { headers: { authorization: "Bearer cron" } }))).status, 200, "Vercel Cron sends GET");
  assert.equal((await GET(req("/runlight/api/check"))).status, 401);
});

test("basePath moves everything", async () => {
  const { GET } = make().routes({ token: "secret", basePath: "/admin/runlight/" });
  assert.equal((await GET(req("/admin/runlight/s.js"))).status, 200);
  assert.equal((await GET(req("/runlight/s.js"))).status, 404);
  const info = await (await GET(req("/admin/runlight/api"))).json();
  assert.equal(info.name, "runlight");
  assert.equal(info.library, "@runlight/sdk");
});

test("bad queries are 400s with a reason", async () => {
  const { GET } = make().routes({ token: null });
  const bad = async (path: string) => {
    const response = await GET(req(path));
    assert.equal(response.status, 400, path);
    assert.ok((await response.json()).error);
  };
  await bad("/runlight/api/stats?period=forever");
  await bad("/runlight/api/stats?filter=nope");
  await bad("/runlight/api/stats?filter=page:like:x");
  await bad("/runlight/api/breakdown?dimension=shoe_size");
});

test("the dashboard page loads its hashed assets under a strict CSP", async () => {
  const { GET } = make().routes({ token: "secret", basePath: "/admin/runlight" });
  const page = await GET(req("/admin/runlight/"));
  assert.equal(page.status, 200, "the shell holds no data, so it loads signed out");
  assert.match(page.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  const html = await page.text();
  assert.ok(html.includes(`/admin/runlight/assets/app.${DASHBOARD_HASH}.js`));
  assert.ok(html.includes('data-base="/admin/runlight"'));
  const js = await GET(req(`/admin/runlight/assets/app.${DASHBOARD_HASH}.js`));
  assert.equal(js.status, 200);
  assert.match(js.headers.get("cache-control") ?? "", /immutable/);
  assert.equal((await GET(req(`/admin/runlight/assets/app.${DASHBOARD_HASH}.css`))).status, 200);
  assert.equal((await GET(req("/admin/runlight/assets/app.old.js"))).status, 404);
  assert.ok(html.includes(`/admin/runlight/assets/locale.fr.${LOCALES_HASH}.json`), "the page lists its languages");
  const french = await GET(req(`/admin/runlight/assets/locale.fr.${LOCALES_HASH}.json`));
  assert.equal(french.status, 200);
  assert.equal((await french.json())["filter.button"], "Filtrer");
  assert.equal((await GET(req(`/admin/runlight/assets/locale.xx.${LOCALES_HASH}.json`))).status, 404);
  assert.equal((await GET(req("/admin/runlight/api/stats"))).status, 401, "the data stays behind the token");
});

test("icon links are ranked: touch icon, then SVG, then PNG, then anything", async () => {
  const { iconLinks } = await import("../src/icon.js");
  const html = `<link rel="icon" href="/favicon.ico"><link rel=icon type="image/png" href="/i.png">
    <link href='/i.svg' rel="icon" type="image/svg+xml"><link rel="apple-touch-icon" href="https://cdn.example.com/t.png">
    <link rel="stylesheet" href="/s.css"><link rel="icon" href="javascript:alert(1)">`;
  assert.deepEqual(iconLinks(html, "https://example.com/"), [
    "https://cdn.example.com/t.png",
    "https://example.com/i.svg",
    "https://example.com/i.png",
    "https://example.com/favicon.ico",
  ]);
});

test("a site's name and timezone can be changed, and survive a restart", async () => {
  const store = sqlite({ path: ":memory:" });
  const first = runlight({ store, site: { name: "From code", timezone: "UTC" } });
  const { PATCH, GET } = first.routes({ token: null });
  const patch = (body: unknown, type = "application/json") =>
    PATCH(req("/runlight/api/sites/default", { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": type } }));
  assert.equal((await patch({ name: "Jon's site", timezone: "America/Toronto" })).status, 200);
  assert.equal((await patch({ timezone: "Mars/Olympus" })).status, 400);
  assert.equal((await patch({ name: "" })).status, 400);
  assert.equal((await patch({ name: "x" }, "text/plain")).status, 415);
  assert.equal((await PATCH(req("/runlight/api/sites/nope", { method: "PATCH", body: "{}", headers: { "content-type": "application/json" } }))).status, 404);
  const listed = await (await GET(req("/runlight/api/sites"))).json();
  assert.equal(listed.sites[0].name, "Jon's site");
  assert.equal(listed.sites[0].lastSeen, null);

  // Code still says "From code"; the dashboard's change wins after a restart.
  const again = runlight({ store, site: { name: "From code", timezone: "UTC" } });
  await again.init();
  assert.equal(again.site("default")!.name, "Jon's site");
  assert.equal(again.site("default")!.timezone, "America/Toronto");
});

test("a version 1 database upgrades to the current schema", async () => {
  const store = sqlite({ path: ":memory:" });
  await store.db.run("CREATE TABLE rl_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  await store.db.run("INSERT INTO rl_meta (key, value) VALUES ('schema', '1')");
  await store.db.run("CREATE TABLE rl_sites (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', hostnames TEXT NOT NULL DEFAULT '[]', timezone TEXT NOT NULL DEFAULT 'UTC', created_at BIGINT NOT NULL)");
  const rl = runlight({ store });
  await rl.updateSite("default", { name: "Upgraded" });
  assert.equal(rl.site("default")!.name, "Upgraded");
  const [meta] = await store.db.all<{ value: string }>("SELECT value FROM rl_meta WHERE key = 'schema'");
  assert.equal(meta!.value, "13");
});

test("a share reads one site's reports and nothing else, until it is deleted", async () => {
  const rl = runlight({
    store: sqlite({ path: ":memory:" }),
    sites: [
      { id: "a", name: "Site A", hostnames: ["a.com"], timezone: "UTC" },
      { id: "b", name: "Site B", hostnames: ["b.com"], timezone: "UTC" },
    ],
  });
  const { GET, POST, PATCH, DELETE } = rl.routes({ token: "secret" });
  const auth = { authorization: "Bearer secret", "content-type": "application/json" };

  assert.equal((await POST(req("/runlight/api/shares?site=a", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))).status, 401);
  const made = await POST(req("/runlight/api/shares?site=a", { method: "POST", headers: auth, body: JSON.stringify({ name: "Client" }) }));
  assert.equal(made.status, 201);
  const { share } = (await made.json()) as { share: { id: string; path: string; name: string } };
  assert.match(share.id, /^[a-f0-9]{32}$/);
  assert.equal(share.path, `/runlight/share/${share.id}`);

  const page = await GET(req(share.path));
  assert.equal(page.status, 200);
  assert.match(await page.text(), new RegExp(`data-share="${share.id}"`));
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");

  const as = { "x-runlight-share": share.id };
  assert.equal((await GET(req("/runlight/api/stats?site=b", { headers: as }))).status, 200);
  const stats = (await (await GET(req("/runlight/api/stats?site=b", { headers: as }))).json()) as { site: string };
  assert.equal(stats.site, "a", "a share is pinned to its own site whatever is asked");
  const sites = (await (await GET(req("/runlight/api/sites", { headers: as }))).json()) as { sites: Array<{ id: string; hostnames: string[] }> };
  assert.deepEqual(sites.sites.map((s) => [s.id, s.hostnames]), [["a", []]]);
  assert.equal((await GET(req("/runlight/api/links?site=a", { headers: as }))).status, 401, "links need the token");
  assert.equal((await GET(req("/runlight/api/shares?site=a", { headers: as }))).status, 401, "a share cannot list shares");
  assert.equal((await GET(req("/runlight/api/stats", { headers: { "x-runlight-share": "0".repeat(32) } }))).status, 404);

  const renamed = await PATCH(req(`/runlight/api/shares/${share.id}?site=a`, { method: "PATCH", headers: auth, body: JSON.stringify({ name: "Board" }) }));
  assert.equal(((await renamed.json()) as { share: { name: string } }).share.name, "Board");
  assert.equal((await DELETE(req(`/runlight/api/shares/${share.id}?site=b`, { method: "DELETE", headers: auth }))).status, 404, "only from its own site");
  assert.equal((await DELETE(req(`/runlight/api/shares/${share.id}?site=a`, { method: "DELETE", headers: auth }))).status, 200);
  assert.equal((await GET(req("/runlight/api/stats", { headers: as }))).status, 404);
  assert.equal((await GET(req(share.path))).status, 404);
});

test("the dashboard inside a CMS: a ticket opens one framed page once, whose session reads one site", async () => {
  const rl = runlight({
    store: sqlite({ path: ":memory:" }),
    sites: [
      { id: "a", name: "Site A", hostnames: ["a.com"], timezone: "UTC" },
      { id: "b", name: "Site B", hostnames: ["b.com"], timezone: "UTC" },
    ],
  });
  const { GET, POST, DELETE } = rl.routes({ token: "secret" });
  const owner = { authorization: "Bearer secret", "content-type": "application/json" };
  const made = (await (await POST(req("/runlight/api/tokens", { method: "POST", headers: owner, body: JSON.stringify({ name: "CMS", site: "a", scope: "embed" }) }))).json()) as {
    secret: string;
    token: { id: string };
  };
  const mint = async (origin: string) =>
    POST(req("/runlight/api/embed", { method: "POST", headers: { authorization: `Bearer ${made.secret}`, "content-type": "application/json" }, body: JSON.stringify({ origin }) }));
  assert.equal((await mint("https://b.com")).status, 400, "only an origin on the site's own domains");
  assert.equal((await mint("http://a.com")).status, 400, "only over https");
  assert.equal((await mint("https://a.com:8443")).status, 400, "and on the default port");
  assert.equal((await mint("https://b.a.com")).status, 400, "the name itself, not one under it");
  assert.equal((await mint("http://localhost:8080")).status, 400, "localhost is not the site's own name either");
  const minted = await mint("https://www.a.com");
  assert.equal(minted.status, 201);
  const { ticket, path, site } = (await minted.json()) as { ticket: string; path: string; site: string };
  assert.equal(site, "a");
  assert.equal(path, `/runlight/embed?ticket=${ticket}`);
  assert.ok(!ticket.includes(made.token.id), "a ticket never names its token");

  // Two loads at once: the ticket opens a session for one of them only.
  const pages = await Promise.all([GET(req(path)), GET(req(path)), GET(req(path))]);
  assert.deepEqual(pages.map((p) => p.status).sort(), [200, 410, 410]);
  const page = pages.find((p) => p.status === 200)!;
  assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors https:\/\/www\.a\.com$/);
  assert.equal(page.headers.get("x-frame-options"), null);
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const session = /data-embed="([^"]+)"/.exec(await page.text())?.[1] ?? "";
  assert.match(session, /^\d+\.[a-f0-9]{24}\.[a-f0-9]{64}$/);
  assert.equal(pages.find((p) => p.status === 410)!.headers.get("content-security-policy")?.endsWith("frame-ancestors https://www.a.com"), true, "a used ticket still says so inside its frame");

  const as = { "x-runlight-embed": session };
  const stats = (await (await GET(req("/runlight/api/stats?site=b", { headers: as }))).json()) as { site: string };
  assert.equal(stats.site, "a", "pinned to its token's site whatever is asked");
  assert.equal((await GET(req("/runlight/api/links?site=a", { headers: { ...as, authorization: "Bearer secret" } }))).status, 403, "nothing a share cannot read, even beside the owner's token");
  // Every other page still refuses to be framed.
  assert.equal((await GET(req("/runlight/"))).headers.get("x-frame-options"), "DENY");

  assert.equal((await DELETE(req(`/runlight/api/tokens/${made.token.id}`, { method: "DELETE", headers: owner }))).status, 200);
  assert.equal((await GET(req("/runlight/api/stats", { headers: as }))).status, 401, "deleting the token ends its sessions at once");
});

test("a setting can be taken once", async () => {
  const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["a.com"] } });
  await rl.init();
  await rl.store.setSetting("x", "1");
  const taken = await Promise.all([rl.store.takeSetting("x"), rl.store.takeSetting("x")]);
  assert.deepEqual(taken.sort(), ["1", null].sort());
  assert.equal(await rl.store.takeSetting("x"), null);
  assert.equal(await rl.store.setting("x"), null);
});

test("a CMS plugin reports AI agent fetches with its own key, which reads nothing", async () => {
  const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["blog.example.com"] } });
  const { GET, POST } = rl.routes({ token: "secret", observeKey: "agents" });
  const send = (key: string, body: unknown) =>
    POST(req("/runlight/api/observe", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const gpt = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot";
  assert.equal((await send("wrong", { url: "https://blog.example.com/post", userAgent: gpt })).status, 401);
  assert.equal((await send("agents", { url: "not a url", userAgent: gpt })).status, 400);
  assert.equal((await send("agents", { url: "https://blog.example.com/post", userAgent: gpt })).status, 204);
  assert.equal((await send("agents", { url: "https://blog.example.com/style.css", userAgent: gpt })).status, 204, "assets are ignored, quietly");
  assert.equal((await send("agents", { url: "https://elsewhere.example/post", userAgent: gpt })).status, 204, "other sites are ignored, quietly");
  assert.equal((await GET(req("/runlight/api/stats", { headers: { authorization: "Bearer agents" } }))).status, 401, "the observe key reads nothing");
  const rows = await (await GET(req("/runlight/api/breakdown?period=today&dimension=ai_page", { headers: { authorization: "Bearer secret" } }))).json();
  assert.deepEqual(rows.rows.map((r: { value: string }) => r.value), ["/post"]);
});

test("a gone share link says so in the visitor's language, and a read token's write is refused with a code", async () => {
  const rl = runlight({ store: sqlite({ path: ":memory:" }), sites: [{ id: "blog", hostnames: ["blog.example.com"] }] });
  const { GET, POST } = rl.routes({ token: "secret" });
  const gone = await GET(req(`/runlight/share/${"a".repeat(32)}`, { headers: { "accept-language": "fr-CA,fr;q=0.9,en;q=0.8" } }));
  assert.equal(gone.status, 404);
  assert.match(gone.headers.get("content-type")!, /^text\/html/);
  const page = await gone.text();
  assert.match(page, /<html lang="fr">/);
  assert.match(page, /Ce lien de partage ne fonctionne plus/);
  assert.match(await (await GET(req(`/runlight/share/${"a".repeat(32)}`))).text(), /This share link no longer works/);

  const read = ((await (await POST(req("/runlight/api/tokens", { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify({ name: "Script" }) }))).json()) as any).secret as string;
  const write = await POST(req("/runlight/api/goals?site=blog", { method: "POST", headers: { authorization: `Bearer ${read}`, "content-type": "application/json" }, body: JSON.stringify({ name: "X", kind: "event", match: "X" }) }));
  assert.equal(write.status, 403);
  assert.equal(((await write.json()) as any).code, "token_read_only");
});

test("goal, funnel, site, and assistant refusals carry their own codes and params", async () => {
  const rl = runlight({ store: sqlite({ path: ":memory:" }), managedSites: true });
  const { POST, PUT } = rl.routes({ token: "secret" });
  const send = async (method: "POST" | "PUT", path: string, body: unknown) => {
    const answer = await (method === "POST" ? POST : PUT)(req(`/runlight${path}`, { method, headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) }));
    const json = (await answer.json()) as any;
    return { code: json.code, params: json.params };
  };
  assert.deepEqual(await send("POST", "/api/sites", { name: "Blog", hostnames: "nope" }), { code: "site_domain_invalid", params: { host: "nope" } });
  await send("POST", "/api/sites", { name: "Blog", hostnames: "blog.example.com" });
  assert.deepEqual(await send("POST", "/api/sites", { name: "Again", hostnames: "blog.example.com" }), { code: "site_domain_taken", params: { host: "blog.example.com", site: "Blog" } });
  await send("POST", "/api/goals?site=blog.example.com", { name: "Signup", kind: "event", match: "Signup" });
  assert.deepEqual(await send("POST", "/api/goals?site=blog.example.com", { name: "signup", kind: "event", match: "x" }), { code: "goal_exists", params: { name: "signup" } });
  assert.deepEqual(await send("POST", "/api/funnels?site=blog.example.com", { name: "F", steps: [{ kind: "page", match: "/" }] }), { code: "funnel_short", params: {} });
  assert.deepEqual(await send("PUT", "/api/assistant", { provider: "nope" }), { code: "assistant_provider", params: {} });
});

test("inside a CMS, the dashboard names it and its own admin may frame the whole dashboard; otherwise nothing may", async () => {
  const page = async (cms?: string) => {
    const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["example.com"] } });
    const { GET } = rl.routes({ token: null, ...(cms ? { cms } : {}) });
    return GET(new Request("https://example.com/runlight/"));
  };
  const inside = await page("WordPress");
  assert.match(await inside.text(), /data-cms="WordPress"/);
  assert.match(inside.headers.get("content-security-policy") ?? "", /frame-ancestors 'self'/);
  assert.equal(inside.headers.get("x-frame-options"), "SAMEORIGIN");
  const alone = await page();
  assert.doesNotMatch(await alone.text(), /data-cms/);
  assert.match(alone.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.equal(alone.headers.get("x-frame-options"), "DENY");
});

test("an app's csrf token is printed in the dashboard and the OAuth consent form, asked for each time, and only when given", async () => {
  let made = 0;
  const pages = async (csrf?: () => string) => {
    const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["example.com"] } });
    const { GET, POST } = rl.routes({ authorize: () => true, ...(csrf ? { csrf } : {}) });
    const dashboard = await (await GET(new Request("https://example.com/runlight/"))).text();
    const registered = await POST(new Request("https://example.com/runlight/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "App", redirect_uris: ["https://app.example/cb"] }) }));
    const { client_id } = (await registered.json()) as { client_id: string };
    const params = new URLSearchParams({ response_type: "code", client_id, redirect_uri: "https://app.example/cb", code_challenge: "a".repeat(43), code_challenge_method: "S256" });
    const consent = await (await GET(new Request(`https://example.com/runlight/oauth/authorize?${params}`))).text();
    return { dashboard, consent };
  };
  const given = await pages(() => `tok-${++made}`);
  assert.match(given.dashboard, /data-csrf="tok-1"/);
  assert.match(given.consent, /<input type="hidden" name="csrf" value="tok-2">/);
  const none = await pages();
  assert.doesNotMatch(none.dashboard, /data-csrf/);
  assert.doesNotMatch(none.consent, /name="csrf"/);
});

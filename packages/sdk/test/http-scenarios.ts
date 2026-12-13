/**
 * The HTTP conformance scenarios, without answers: `npm run conformance` plays them (see
 * http-conformance.ts) and writes them with their answers to conformance/http.json. Each one starts from
 * an empty database on a fixed clock. Anything random in an answer (ids, tokens, secrets, share paths)
 * is written as a placeholder, and a step can capture a value so later steps can use {{name}}.
 */
import type { Scenario, Step } from "./http-conformance.js";

const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
const auth = { authorization: "Bearer conformance" };
const json = { ...auth, "content-type": "application/json" };
const hit = (body: Record<string, unknown>, ip: string, ua = CHROME, extra: Record<string, string> = {}): Step => ({
  method: "POST",
  path: "/e",
  headers: { "user-agent": ua, "x-forwarded-for": ip, ...extra },
  body,
});
const get = (path: string): Step => ({ method: "GET", path, headers: auth });

/** The scenarios, without answers; the generator fills in `expect`. */
const BASICS: Scenario[] = [
  {
    name: "a day of visits and the reports they make",
    site: { hostnames: ["example.com"], timezone: "Europe/London" },
    start: Date.UTC(2026, 9, 6, 9, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/?utm_source=newsletter&utm_campaign=autumn", r: "https://mail.google.com/", i: "pv1", t: "Home", w: 1440, h: 900, l: "en-GB" }, "203.0.113.1", CHROME, { "x-vercel-ip-country": "GB", "x-vercel-ip-city": "London" }),
      { ...hit({ k: "engagement", u: "https://example.com/", i: "pv1", e: 18000, d: 70 }, "203.0.113.1"), advance: 20_000 },
      hit({ k: "pageview", u: "https://example.com/pricing", r: "https://example.com/", i: "pv2" }, "203.0.113.1"),
      { ...hit({ k: "event", u: "https://example.com/pricing", i: "pv2", n: "Signup", p: { plan: "pro" } }, "203.0.113.1"), advance: 5_000 },
      { ...hit({ k: "pageview", u: "https://example.com/blog/post", r: "https://chatgpt.com/", i: "pv3", w: 390, h: 844 }, "198.51.100.7", IPHONE, { "x-vercel-ip-country": "US" }), advance: 60_000 },
      { ...hit({ k: "pageview", u: "https://example.com/", r: "https://www.google.com/", i: "pv4" }, "192.0.2.4"), advance: 3_600_000 },
      // A bot and a page from another host are dropped.
      hit({ k: "pageview", u: "https://example.com/", i: "pv5" }, "192.0.2.9", "curl/8.4.0"),
      hit({ k: "pageview", u: "https://elsewhere.example/", i: "pv6" }, "192.0.2.10"),
      // Thirty minutes idle starts a second visit for the first visitor.
      { ...hit({ k: "pageview", u: "https://example.com/pricing", i: "pv7" }, "203.0.113.1"), advance: 31 * 60_000 },
      { method: "POST", path: "/api/observe", headers: json, body: { url: "https://example.com/blog/post", userAgent: GPTBOT } },
      get("/api/stats?period=today&compare=off"),
      get("/api/series?period=today&compare=off"),
      ...["page", "entry", "exit", "event", "source", "channel", "referrer", "utm_source", "utm_campaign", "country", "city", "browser", "os", "device", "screen", "language", "ai_agent", "ai_page"].map((d) => get(`/api/breakdown?period=today&dimension=${d}`)),
      get("/api/breakdown?period=today&dimension=page&filter=country:is:GB"),
      get("/api/stats?period=today&compare=off&filter=channel:is:AI"),
      // Page and event filters pick whole visits: "is not" means visits that never had one, a page
      // filter counts that page's views, and "contains" ignores case.
      get("/api/stats?period=today&compare=off&filter=event:is:Signup"),
      get("/api/stats?period=today&compare=off&filter=event:not:Signup"),
      get("/api/stats?period=today&compare=off&filter=page:is:/pricing"),
      get("/api/stats?period=today&compare=off&filter=page:is:/pricing&filter=page:is:/"),
      get("/api/stats?period=today&compare=off&filter=page:contains:PRICING"),
      get("/api/series?period=today&compare=off&filter=page:not:/pricing"),
      get("/api/breakdown?period=today&dimension=page&filter=event:is:Signup"),
      get("/api/breakdown?period=today&dimension=event&filter=page:is:/pricing"),
      get("/api/rhythm?period=today&filter=page:is:/pricing"),
      get("/api/rhythm?period=today"),
      get("/api/realtime"),
      get("/api/event-props?period=today&event=Signup"),
      // The most used property has a quote in its name, so the next one is shown, as an asked-for one would be refused.
      hit({ k: "event", u: "https://example.com/pricing", i: "pv7", n: "Odd", p: { 'a"b': "1", plan: "pro" } }, "203.0.113.1"),
      get("/api/event-props?period=today&event=Odd"),
      get('/api/event-props?period=today&event=Odd&key=a"b'),
      // The logo emails show is open to anyone, since whoever opens one is not signed in.
      { method: "GET", path: "/logo.png", look: ["PNG", "IHDR"] },
      { method: "POST", path: "/logo.png" },
    ],
  },
  {
    name: "goals, funnels, and links",
    site: { hostnames: ["shop.example.com"], timezone: "America/New_York" },
    start: Date.UTC(2026, 9, 6, 15, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://shop.example.com/", i: "a1" }, "203.0.113.20"),
      { ...hit({ k: "pageview", u: "https://shop.example.com/cart", i: "a2" }, "203.0.113.20"), advance: 30_000 },
      { ...hit({ k: "pageview", u: "https://shop.example.com/thanks", i: "a3" }, "203.0.113.20"), advance: 30_000 },
      { ...hit({ k: "event", u: "https://shop.example.com/thanks", i: "a3", n: "Purchase", p: { amount: 49.5 } }, "203.0.113.20"), advance: 1_000 },
      hit({ k: "pageview", u: "https://shop.example.com/", i: "b1" }, "203.0.113.21"),
      get("/api/goals?definitions=1"),
      get("/api/funnels?definitions=1"),
      { method: "POST", path: "/api/goals", headers: json, body: { name: "Purchase", kind: "event", match: "Purchase", valueMode: "prop", valueProp: "amount", currency: "USD" }, capture: { goal: "goal.id" } },
      { method: "POST", path: "/api/goals", headers: json, body: { name: "Thanks page", kind: "page", match: "/thanks*" }, advance: 1000 },
      { method: "POST", path: "/api/goals", headers: json, body: { name: "", kind: "event", match: "" } },
      get("/api/goals?definitions=1"),
      get("/api/goals?period=today"),
      get("/api/goals/{{goal}}?period=today"),
      { method: "POST", path: "/api/funnels", headers: json, body: { name: "Checkout", steps: [{ kind: "page", match: "/" }, { kind: "page", match: "/cart" }, { kind: "event", match: "Purchase" }] } },
      get("/api/funnels?definitions=1"),
      get("/api/funnels?period=today"),
      { method: "POST", path: "/api/links", headers: json, body: { url: "https://example.org/sale", slug: "sale", name: "Sale" }, capture: { link: "link.id" } },
      { method: "POST", path: "/api/links", headers: json, body: { url: "https://example.org/other", slug: "sale" } },
      { method: "PATCH", path: "/api/links/{{link}}", headers: json, body: { name: "Autumn sale" } },
      get("/api/links?period=today"),
      { method: "DELETE", path: "/api/goals/{{goal}}", headers: auth },
      get("/api/goals?period=today"),
    ],
  },
  {
    // The tracker sends JSON to its own site, which web application firewalls expect, and text/plain to
    // another, which needs no CORS preflight. Both count the same.
    name: "a visit sent as JSON and one sent as text both count",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/", i: "pv1" }, "203.0.113.1", CHROME, { "content-type": "application/json" }),
      hit({ k: "event", u: "https://example.com/", i: "pv1", n: "Signup" }, "203.0.113.1", CHROME, { "content-type": "application/json" }),
      hit({ k: "pageview", u: "https://example.com/pricing", i: "pv2" }, "198.51.100.7", CHROME, { "content-type": "text/plain;charset=UTF-8" }),
      get("/api/stats?period=today&compare=off"),
      get("/api/breakdown?period=today&dimension=event"),
    ],
  },
  {
    name: "who may do what",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      { method: "GET", path: "/api/stats?period=today" },
      { method: "GET", path: "/api/stats?period=today", headers: { authorization: "Bearer wrong" } },
      { method: "POST", path: "/api/tokens", headers: json, body: { name: "Script" }, capture: { secret: "secret" } },
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { authorization: "Bearer {{secret}}" } },
      { method: "POST", path: "/api/goals", headers: { authorization: "Bearer {{secret}}", "content-type": "application/json" }, body: { name: "X", kind: "event", match: "X" } },
      { method: "GET", path: "/api/token", headers: { authorization: "Bearer {{secret}}" } },
      { method: "POST", path: "/api/goals", headers: auth, body: "not json" },
      get("/api/stats?period=nonsense"),
      get("/api/stats?period=today&filter=nope"),
      get("/api/stats?site=missing&period=today"),
      get("/api/breakdown?period=today&dimension=nope"),
      { method: "GET", path: "/e" },
      { method: "OPTIONS", path: "/e" },
      { method: "GET", path: "/api" },
    ],
  },
  {
    name: "refusals, their codes, and tickets",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    // A Wednesday, so a weekly report added now waits for Monday.
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    steps: [
      // A write that is not JSON, with no bearer token, as a form on another page would send it.
      { method: "POST", path: "/api/goals?site=blog", headers: { "content-type": "text/plain" }, body: "x" },
      get(`/api/stats?site=blog&period=today&${Array.from({ length: 7 }, (_, i) => `filter=page:is:/${i}`).join("&")}`),
      { method: "POST", path: "/api/link-domains?site=blog", headers: json, body: { domain: "not a domain" } },
      { method: "POST", path: "/api/link-domains?site=blog", headers: json, body: { domain: "db.internal" } },
      { method: "POST", path: "/api/link-domains?site=blog", headers: json, body: { domain: "shop.example.com" } },
      { method: "POST", path: "/api/link-domains?site=blog", headers: json, body: { domain: "go.runlight-conformance.com" } },
      { method: "POST", path: "/api/link-domains?site=shop", headers: json, body: { domain: "go.runlight-conformance.com" } },
      // A hub's manage token adds no link domain or report until the install knows its own address.
      { method: "POST", path: "/api/tokens", headers: json, body: { name: "Hub", scope: "manage", site: "blog" }, capture: { hub: "secret" } },
      { method: "POST", path: "/api/link-domains?site=blog", headers: { authorization: "Bearer {{hub}}", "content-type": "application/json" }, body: { domain: "t.runlight-conformance.com" } },
      { method: "POST", path: "/api/reports?site=blog", headers: { authorization: "Bearer {{hub}}", "content-type": "application/json" }, body: { email: "hub@example.com" } },
      // Picker tickets: the owner's names the dashboard and the site, and a hub gets none for an origin it names now.
      { method: "POST", path: "/api/pick?site=blog", headers: json, body: { origin: "https://stats.example.com" }, capture: { ticket: "ticket" } },
      { method: "GET", path: "/pick.js?runlight_ticket={{ticket}}", look: ['"https://stats.example.com"', '\\"blog.example.com\\"'] },
      { method: "GET", path: "/pick.js?runlight_ticket=0.00.00.00", look: ['"https://stats.example.com"', '\\"blog.example.com\\"'] },
      { method: "POST", path: "/api/pick?site=blog", headers: json, body: { origin: "javascript:alert(1)" } },
      { method: "POST", path: "/api/pick?site=blog", headers: { authorization: "Bearer {{hub}}", "content-type": "application/json" }, body: { origin: "https://hub.example.net" } },
      // A report: a sample with no mail service, then one too soon, and the first send waits for Monday.
      { method: "POST", path: "/api/reports?site=blog", headers: json, body: { email: "me@example.com", frequency: "weekly" }, capture: { report: "report.id" } },
      { method: "POST", path: "/api/reports/{{report}}/send?site=blog", headers: json },
      { method: "POST", path: "/api/reports/{{report}}/send?site=blog", headers: json },
      { method: "PUT", path: "/api/mail", headers: json, body: { service: "webhook", url: "https://127.0.0.1:9/", from: "reports@example.com" } },
      { method: "POST", path: "/api/check", headers: json },
      { method: "POST", path: "/api/check", headers: json, advance: 5 * 86_400_000 },
    ],
  },
  {
    // Everyone counted as on the site now is listed once, on the page of their latest pageview, event, or
    // engagement ping, so a reader whose pageview is older than the five minutes is still on its page.
    name: "who is on the site now, and where",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 9, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/guide", r: "https://www.google.com/", i: "rd1" }, "203.0.113.1", CHROME, { "x-vercel-ip-country": "GB" }),
      { ...hit({ k: "engagement", u: "https://example.com/guide", i: "rd1", e: 30_000, d: 40 }, "203.0.113.1"), advance: 7 * 60_000 },
      hit({ k: "pageview", u: "https://example.com/", r: "https://news.ycombinator.com/", i: "mv1" }, "198.51.100.7", IPHONE, { "x-vercel-ip-country": "US" }),
      { ...hit({ k: "pageview", u: "https://example.com/pricing", r: "https://example.com/", i: "mv2" }, "198.51.100.7", IPHONE, { "x-vercel-ip-country": "US" }), advance: 60_000 },
      hit({ k: "pageview", u: "https://example.com/pricing", i: "pr1" }, "192.0.2.4", CHROME, { "x-vercel-ip-country": "US" }),
      { ...hit({ k: "event", u: "https://example.com/pricing", i: "pr1", n: "Signup" }, "192.0.2.4"), advance: 20_000 },
      get("/api/realtime"),
      // Cities, for the live map, only when asked for.
      get("/api/realtime?cities=1"),
      { ...get("/api/realtime"), advance: 6 * 60_000 },
    ],
  },
  {
    // Off until it is turned on: then a hit from a browser sending DNT: 1 or Sec-GPC: 1 is dropped, and any
    // other value, or none, is counted as before.
    name: "a site that honours Do Not Track and Global Privacy Control",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 9, 0),
    token: "conformance",
    steps: [
      get("/api/sites"),
      hit({ k: "pageview", u: "https://example.com/", i: "g1" }, "203.0.113.1", CHROME, { "sec-gpc": "1" }),
      { method: "PATCH", path: "/api/sites/default", headers: json, body: { privacySignals: "yes" } },
      { method: "PATCH", path: "/api/sites/default", headers: json, body: { privacySignals: true } },
      get("/api/sites"),
      hit({ k: "pageview", u: "https://example.com/a", i: "g2" }, "203.0.113.1", CHROME, { "sec-gpc": "1" }),
      hit({ k: "event", u: "https://example.com/a", i: "g2", n: "Signup" }, "203.0.113.1", CHROME, { "sec-gpc": "1" }),
      hit({ k: "pageview", u: "https://example.com/b", i: "d1" }, "198.51.100.7", CHROME, { dnt: "1" }),
      hit({ k: "pageview", u: "https://example.com/c", i: "n1" }, "192.0.2.4", CHROME, { dnt: "0", "sec-gpc": "0" }),
      get("/api/stats?period=today&compare=off"),
      get("/api/breakdown?period=today&dimension=page"),
      { method: "PATCH", path: "/api/sites/default", headers: json, body: { privacySignals: false } },
      hit({ k: "pageview", u: "https://example.com/d", i: "g3" }, "203.0.113.1", CHROME, { "sec-gpc": "1" }),
      get("/api/sites"),
      get("/api/stats?period=today&compare=off"),
    ],
  },
  {
    // Off until it is turned on: the tracker is then the build that measures Core Web Vitals, and each page
    // load's numbers are kept once, the latest report replacing the first, at its pageview's time. A report
    // for a pageview the install never saw, or with nothing sane in it, is let go. Times are rounded up to 10 ms
    // and layout shift to a thousandth, so 2501 ms is kept as 2510, over Google's 2500 line.
    name: "Core Web Vitals: the setting, the tracker, the hits, and the report",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 9, 0),
    token: "conformance",
    steps: [
      { method: "GET", path: "/s.js", look: ["layout-shift", "largest-contentful-paint"] },
      hit({ k: "pageview", u: "https://example.com/", i: "w1" }, "203.0.113.1", CHROME, { "x-vercel-ip-country": "GB" }),
      { ...hit({ k: "vitals", u: "https://example.com/", i: "w1", v: { l: 1200, c: 0.01 } }, "203.0.113.1"), advance: 2_000 },
      get("/api/vitals?period=today&compare=off"),
      { method: "PATCH", path: "/api/sites/default", headers: json, body: { vitals: "yes" } },
      { method: "PATCH", path: "/api/sites/default", headers: json, body: { vitals: true } },
      get("/api/sites"),
      { method: "GET", path: "/s.js", look: ["layout-shift", "largest-contentful-paint"] },
      hit({ k: "vitals", u: "https://example.com/", i: "w1", v: { l: 2501, c: 0.07, f: 900, t: 210 } }, "203.0.113.1"),
      { ...hit({ k: "vitals", u: "https://example.com/", i: "w1", v: { l: 2501, c: 0.1001, i: 201, f: 900, t: 210 } }, "203.0.113.1"), advance: 30_000 },
      hit({ k: "vitals", u: "https://example.com/", i: "never", v: { l: 900 } }, "203.0.113.1"),
      hit({ k: "vitals", u: "https://example.com/", i: "w1", v: { l: "fast", c: -1 } }, "203.0.113.1"),
      hit({ k: "pageview", u: "https://example.com/pricing", i: "w2" }, "198.51.100.7", IPHONE, { "x-vercel-ip-country": "US" }),
      { ...hit({ k: "vitals", u: "https://example.com/pricing", i: "w2", v: { l: 4100, c: 0.3, i: 520, f: 3100, t: 1900 } }, "198.51.100.7", IPHONE), advance: 30_000 },
      hit({ k: "pageview", u: "https://example.com/pricing", i: "w3" }, "192.0.2.4", CHROME, { "x-vercel-ip-country": "US" }),
      { ...hit({ k: "vitals", u: "https://example.com/pricing", i: "w3", v: { l: 1500, f: 700, t: 120 } }, "192.0.2.4"), advance: 30_000 },
      get("/api/vitals?period=today&compare=off"),
      get("/api/vitals?period=today&compare=previous"),
      get("/api/vitals?period=today&compare=off&filter=device:is:mobile"),
      get("/api/vitals?period=today&compare=off&filter=page:is:/pricing"),
      get("/api/vitals?period=7d&compare=off"),
      { method: "PATCH", path: "/api/sites/default", headers: json, body: { vitals: false } },
      { method: "GET", path: "/s.js", look: ["layout-shift", "largest-contentful-paint"] },
      hit({ k: "pageview", u: "https://example.com/later", i: "w4" }, "203.0.113.9"),
      hit({ k: "vitals", u: "https://example.com/later", i: "w4", v: { l: 800 } }, "203.0.113.9"),
      get("/api/vitals?period=today&compare=off"),
    ],
  },
];

const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36";
const FIREFOX = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0";
const CLAUDEBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)";
const GOOGLEBOT = "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const as = (secret: string) => ({ authorization: `Bearer ${secret}` });
const asJson = (secret: string) => ({ ...as(secret), "content-type": "application/json" });
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = json): Step => ({ method, path, headers, ...(body === undefined ? {} : { body }) });
const post = (path: string, body?: unknown, headers: Record<string, string> = json): Step => call("POST", path, body, headers);
const put = (path: string, body?: unknown, headers: Record<string, string> = json): Step => call("PUT", path, body, headers);
const patch = (path: string, body?: unknown, headers: Record<string, string> = json): Step => call("PATCH", path, body, headers);
const del = (path: string, headers: Record<string, string> = auth): Step => ({ method: "DELETE", path, headers });
const getAs = (path: string, headers: Record<string, string>): Step => ({ method: "GET", path, headers });
const later = (ms: number, step: Step): Step => ({ ...step, advance: ms });
const rpc = (id: number, method: string, params?: unknown, headers: Record<string, string> = json): Step => post("/mcp", { jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }, headers);
const tool = (id: number, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = json): Step => rpc(id, "tools/call", { name, arguments: args }, headers);
/** The S256 challenge of VERIFIER, for OAuth's PKCE. */
const VERIFIER = "conformance-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
const CHALLENGE = "o_UBuWlNRvSWwsVYJqrs5EQo89Jn7Cm_gk-BDYsu17Y";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";

const TRACKING: Scenario[] = [
  {
    name: "the tracker: what counts and what is dropped",
    site: { hostnames: ["example.com", "blog.example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 10, 0),
    token: "conformance",
    options: { rateLimit: 4 },
    steps: [
      // A site with no visits yet takes a hit from a developer's own machine, so its install can be checked.
      hit({ k: "pageview", u: "http://localhost:3000/", i: "l1" }, "192.0.2.50"),
      get("/api/stats?period=today&compare=off"),
      get("/api/breakdown?period=today&dimension=hostname"),
      // A real visit, on a www. address, with every campaign tag, a screen, and a language.
      later(MINUTE, hit({ k: "pageview", u: "https://www.example.com/start?utm_source=mail&utm_medium=email&utm_campaign=launch&utm_term=analytics&utm_content=hero", r: "", i: "a1", t: "Start", w: 1920, h: 1080, l: "de-DE" }, "203.0.113.30", FIREFOX, { "x-vercel-ip-country": "DE", "x-vercel-ip-country-region": "BE", "x-vercel-ip-city": "Berlin" })),
      // After that, local hits are ignored again.
      hit({ k: "pageview", u: "http://localhost:3000/", i: "l2" }, "192.0.2.50"),
      hit({ k: "pageview", u: "https://app.test/", i: "l3" }, "192.0.2.50"),
      // The second hostname counts; a host the site does not have does not.
      hit({ k: "pageview", u: "https://blog.example.com/post", i: "b1", w: 390, h: 844 }, "198.51.100.30", ANDROID),
      hit({ k: "pageview", u: "https://other.example/", i: "o1" }, "198.51.100.31"),
      // Bodies the tracker would never send, all answered alike and all dropped.
      hit({ k: "pageview" } as Record<string, unknown>, "198.51.100.40"),
      { ...hit({}, "198.51.100.40"), body: "not json" },
      { ...hit({}, "198.51.100.40"), body: [1, 2] },
      hit({ k: "click", u: "https://example.com/" }, "198.51.100.40"),
      hit({ k: "pageview", u: "ftp://example.com/" }, "198.51.100.40"),
      hit({ k: "pageview", u: "https://example.com/", i: "not-an-id!" }, "198.51.100.40"),
      hit({ k: "event", u: "https://example.com/", n: "  " }, "198.51.100.40"),
      hit({ k: "engagement", u: "https://example.com/", e: 1000 }, "198.51.100.40"),
      hit({ k: "pageview", u: "https://example.com/", t: "x".repeat(9000) }, "198.51.100.40"),
      // Bots and AI agents are not visitors.
      hit({ k: "pageview", u: "https://example.com/", i: "x1" }, "198.51.100.41", "curl/8.4.0"),
      hit({ k: "pageview", u: "https://example.com/", i: "x2" }, "198.51.100.41", GOOGLEBOT),
      hit({ k: "pageview", u: "https://example.com/", i: "x3" }, "198.51.100.41", CLAUDEBOT),
      // An event keeps strings, numbers, and true or false, and drops the rest.
      hit({ k: "event", u: "https://www.example.com/start", i: "a1", n: "Signup", p: { plan: "pro", seats: 3, trial: true, nested: { a: 1 }, list: [1], "": "blank", nothing: null } }, "203.0.113.30", FIREFOX),
      // An event that names a page view it never had still joins the visitor's open visit.
      hit({ k: "event", u: "https://example.com/start", i: "zzz", n: "Signup", p: { plan: "team" } }, "203.0.113.30", FIREFOX),
      // Engagement: nothing for no time or an unknown page view, and scroll depth stops at 100.
      later(30_000, hit({ k: "engagement", u: "https://www.example.com/start", i: "a1", e: 0, d: 50 }, "203.0.113.30", FIREFOX)),
      hit({ k: "engagement", u: "https://example.com/", i: "nope", e: 5000 }, "203.0.113.31"),
      hit({ k: "engagement", u: "https://blog.example.com/post", i: "b1", e: 45000, d: 250 }, "198.51.100.30", ANDROID),
      // A hit naming the site by id counts there; one naming another id does not.
      hit({ k: "pageview", u: "https://example.com/about", s: "default", i: "s1" }, "198.51.100.50"),
      hit({ k: "pageview", u: "https://example.com/about", s: "elsewhere", i: "s2" }, "198.51.100.51"),
      // Four hits a minute from one address here; the fifth is dropped, and the next minute starts again.
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/r1", i: "r1" }, "192.0.2.77")),
      hit({ k: "pageview", u: "https://example.com/r2", i: "r2" }, "192.0.2.77"),
      hit({ k: "pageview", u: "https://example.com/r3", i: "r3" }, "192.0.2.77"),
      hit({ k: "pageview", u: "https://example.com/r4", i: "r4" }, "192.0.2.77"),
      hit({ k: "pageview", u: "https://example.com/r5", i: "r5" }, "192.0.2.77"),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/r6", i: "r6" }, "192.0.2.77")),
      // The endpoint answers only POST, and a preflight.
      { method: "GET", path: "/e" },
      { method: "PUT", path: "/e", body: "{}" },
      { method: "OPTIONS", path: "/e" },
      get("/api/stats?period=today&compare=off"),
      ...["page", "hostname", "event", "entry", "exit", "source", "channel", "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "country", "region", "city", "browser", "browser_version", "os", "os_version", "device", "screen", "language"].map((d) => get(`/api/breakdown?period=today&dimension=${d}`)),
      get("/api/event-props?period=today&event=Signup"),
      get("/api/event-props?period=today&event=Signup&key=seats"),
      get("/api/event-props?period=today&event=Signup&key=trial&limit=1"),
      get('/api/event-props?period=today&event=Signup&key=bad"key'),
      get("/api/event-props?period=today"),
      get("/api/realtime"),
      get("/api/sites"),
    ],
  },
  {
    name: "a site with no hostnames counts any host",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 10, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://one.example/", i: "a1" }, "203.0.113.60"),
      hit({ k: "pageview", u: "https://two.example/page", i: "b1" }, "203.0.113.61"),
      get("/api/breakdown?period=today&dimension=hostname"),
      // Without a domain there is no icon to fetch.
      get("/api/icon"),
      get("/api/sites"),
    ],
  },
];

const REPORTS: Scenario[] = [
  {
    name: "reports over days: ranges, intervals, comparisons, filters, and exports",
    site: { hostnames: ["example.com"], timezone: "Europe/Berlin" },
    // Monday 28 September 2026, 10:00 in Berlin.
    start: Date.UTC(2026, 8, 28, 8, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/", r: "https://www.google.com/", i: "d1" }, "203.0.113.1", CHROME, { "x-vercel-ip-country": "DE" }),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/docs", r: "https://example.com/", i: "d2" }, "203.0.113.1", CHROME, { "x-vercel-ip-country": "DE" })),
      later(HOUR, hit({ k: "pageview", u: "https://example.com/docs", r: "https://duckduckgo.com/", i: "d3" }, "203.0.113.2", FIREFOX, { "x-vercel-ip-country": "FR" })),
      // Tuesday: from a link on Hacker News, on a phone, with a download.
      later(DAY, hit({ k: "pageview", u: "https://example.com/blog/a", r: "https://news.ycombinator.com/item?id=1", i: "e1" }, "198.51.100.1", IPHONE, { "x-vercel-ip-country": "US" })),
      later(MINUTE, hit({ k: "event", u: "https://example.com/blog/a", i: "e1", n: "Download", p: { file: "a.pdf" } }, "198.51.100.1", IPHONE)),
      hit({ k: "event", u: "https://example.com/blog/a", i: "e1", n: "Download", p: { file: "b.pdf" } }, "198.51.100.1", IPHONE),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/pricing", r: "https://example.com/blog/a", i: "e2" }, "198.51.100.1", IPHONE)),
      // Wednesday: a campaign, on Android, through pricing to a signup.
      later(DAY, hit({ k: "pageview", u: "https://example.com/pricing?utm_source=newsletter&utm_medium=email&utm_campaign=launch", i: "f1" }, "198.51.100.2", ANDROID, { "x-vercel-ip-country": "GB" })),
      later(2 * MINUTE, hit({ k: "pageview", u: "https://example.com/signup", r: "https://example.com/pricing", i: "f2" }, "198.51.100.2", ANDROID)),
      hit({ k: "event", u: "https://example.com/signup", i: "f2", n: "Signup", p: { plan: "pro" } }, "198.51.100.2", ANDROID),
      // The next Monday: from social, reading two posts.
      later(5 * DAY, hit({ k: "pageview", u: "https://example.com/blog/a", r: "https://t.co/abc", i: "g1" }, "192.0.2.10", FIREFOX, { "x-vercel-ip-country": "FR" })),
      later(2 * MINUTE, hit({ k: "engagement", u: "https://example.com/blog/a", i: "g1", e: 90_000, d: 80 }, "192.0.2.10", FIREFOX)),
      hit({ k: "pageview", u: "https://example.com/blog/b", r: "https://example.com/blog/a", i: "g2" }, "192.0.2.10", FIREFOX),
      // Tuesday 6 October: a bounce and a direct visit.
      later(DAY, hit({ k: "pageview", u: "https://example.com/", i: "h1" }, "192.0.2.11", CHROME, { "x-vercel-ip-country": "DE" })),
      later(3 * HOUR, hit({ k: "pageview", u: "https://example.com/pricing", r: "https://chatgpt.com/", i: "h2" }, "192.0.2.12", IPHONE, { "x-vercel-ip-country": "US" })),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/signup", r: "https://example.com/pricing", i: "h3" }, "192.0.2.12", IPHONE)),
      hit({ k: "event", u: "https://example.com/signup", i: "h3", n: "Signup", p: { plan: "team" } }, "192.0.2.12", IPHONE),
      // Wednesday 7 October, early afternoon in Berlin: every way of asking for a range.
      later(DAY - HOUR, get("/api/stats?period=7d&compare=off")),
      // A scheduled check adds up the finished days; the answers read from them are the same.
      { method: "POST", path: "/api/check", headers: json },
      get("/api/stats?period=7d&compare=off"),
      get("/api/stats?period=30d"),
      get("/api/stats?period=yesterday"),
      get("/api/stats?period=today"),
      get("/api/stats?period=month"),
      get("/api/stats?period=last_month"),
      get("/api/stats?period=90d&compare=off"),
      get("/api/stats?period=year&compare=year"),
      get("/api/stats?period=12mo&compare=off"),
      get("/api/stats?period=all"),
      get("/api/stats?from=2026-09-28&to=2026-09-30&compare=custom&compare_from=2026-10-05&compare_to=2026-10-07"),
      get("/api/stats?from=2026-09-28&to=2026-09-30&compare=false"),
      get("/api/stats?from=2026-09-30&to=2026-09-28"),
      get("/api/stats?from=2026-13-01&to=2026-13-02"),
      get("/api/stats?period=7d&compare=sometimes"),
      get("/api/stats?period=7d&compare=custom"),
      get("/api/series?period=yesterday&interval=hour&compare=off"),
      get("/api/series?period=7d"),
      get("/api/series?period=30d&interval=week&compare=off"),
      get("/api/series?period=12mo&interval=month&compare=off"),
      get("/api/series?period=today&interval=hour&compare=year"),
      // An interval too fine for the range moves up to one that fits, and range.interval says which.
      get("/api/series?from=2026-08-01&to=2026-09-09&interval=hour&compare=off"),
      get("/api/series?from=2005-01-01&to=2026-10-06&interval=day&compare=off"),
      get("/api/stats?from=1900-01-01&to=2026-10-06&compare=off"),
      // Filters on visit, page, and event dimensions, with each way of matching.
      ...[
        "channel:not:Direct",
        "source:contains:goo",
        "device:is:mobile",
        "browser:is:Firefox",
        "os:contains:i",
        "referrer:is:news.ycombinator.com",
        "entry:is:/blog/a",
        "exit:contains:SIGN",
        "hostname:is:example.com",
        "utm_campaign:is:launch",
        "country:not:US",
        "page:contains:/blog/",
        "event:is:Download",
        "channel:is:Organic Search",
      ].map((f) => get(`/api/stats?period=30d&compare=off&filter=${encodeURIComponent(f)}`)),
      get(`/api/breakdown?period=30d&dimension=page&filter=${encodeURIComponent("device:is:mobile")}&filter=${encodeURIComponent("page:not:/signup")}`),
      get("/api/breakdown?period=30d&dimension=page&limit=2"),
      get("/api/breakdown?period=30d&dimension=page&limit=2&page=2"),
      get("/api/breakdown?period=30d&dimension=page&limit=0&page=0"),
      get("/api/breakdown?period=30d&dimension=page&format=csv"),
      get("/api/breakdown?period=30d&dimension=channel&format=csv&filter=country:is:FR"),
      get("/api/rhythm?period=30d"),
      get("/api/journeys?period=30d"),
      get("/api/journeys?period=30d&steps=3"),
      get("/api/journeys?period=30d&start=/blog/a"),
      get("/api/journeys?period=30d&end=/signup"),
      get("/api/journeys?period=30d&through=1:/pricing"),
      get("/api/event-props?period=30d&event=Download"),
      get("/api/event-props?period=30d&event=Download&key=file&limit=1"),
      get("/api/event-props?period=30d&event=Nothing"),
      get("/api/export?period=30d&compare=off"),
      get("/api/export?from=2026-10-06&to=2026-10-06"),
      get("/api/realtime"),
    ],
  },
];

const GOALS: Scenario[] = [
  {
    name: "goals of every kind, revenue, funnels, and the tracker's click rules",
    site: { hostnames: ["shop.example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      // Every refusal a goal can get.
      post("/api/goals", { kind: "event", match: "X" }),
      post("/api/goals", { name: "X", kind: "visit", match: "X" }),
      post("/api/goals", { name: "X", kind: "event" }),
      post("/api/goals", { name: "X", kind: "page" }),
      post("/api/goals", { name: "X", kind: "page", match: "https://" }),
      post("/api/goals", { name: "X", kind: "click", clickBy: "link" }),
      post("/api/goals", { name: "X", kind: "click" }),
      post("/api/goals", { name: "X", kind: "page", match: "/x", valueMode: "prop" }),
      post("/api/goals", { name: "X", kind: "event", match: "X", valueMode: "fixed", value: -1 }),
      post("/api/goals", { name: "X", kind: "event", match: "X", valueMode: "prop", valueProp: "bad prop!" }),
      post("/api/goals", { name: "X", kind: "event", match: "X", currency: "EURO" }),
      post("/api/goals", [1]),
      post("/api/goals", { name: "X", kind: "event", match: "X" }, { ...auth, "content-type": "text/plain" }),
      // One of each kind.
      { ...post("/api/goals", { name: "Purchase", kind: "event", match: "Purchase", valueMode: "prop", valueProp: "amount", currency: "eur" }), capture: { purchase: "goal.id" } },
      later(1000, { ...post("/api/goals", { name: "Thanks", kind: "page", match: "https://shop.example.com/thanks?x=1" }), capture: { thanks: "goal.id" } }),
      later(1000, post("/api/goals", { name: "Any post", kind: "page", match: "/blog/*" })),
      later(1000, { ...post("/api/goals", { name: "Buy button", kind: "click", match: "#buy" }), capture: { buy: "goal.id" } }),
      later(1000, post("/api/goals", { name: "Stripe", kind: "click", clickBy: "link", match: "https://buy.stripe.com/*", valueMode: "fixed", value: 19.999 })),
      later(1000, post("/api/goals", { name: "Newsletter", kind: "event", match: "Newsletter", valueMode: "fixed", value: 5 })),
      post("/api/goals", { name: "purchase", kind: "event", match: "Other" }),
      later(1000, post("/api/goals", { name: "Orders", kind: "event", match: "Order placed" })),
      post("/api/goals", { name: "order placed", kind: "click", match: ".x" }),
      post("/api/goals", { name: "Buy events", kind: "event", match: "buy button" }),
      patch("/api/goals/{{thanks}}", { name: "Thank you page", kind: "page", match: "/thanks", valueMode: "fixed", value: 10, currency: "GBP" }),
      patch("/api/goals/aaaaaaaaaaaaaaaaaaaaaaaa", { name: "Y", kind: "event", match: "Y" }),
      del("/api/goals/aaaaaaaaaaaaaaaaaaaaaaaa"),
      // The tracker carries the click goals for this site, and a recheck with its etag is answered 304.
      { method: "GET", path: "/s.js?site=default", look: ['["s","#buy","Buy button"]', '["h","https://buy.stripe.com/*","Stripe"]', '"shop.example.com"'], capture: { etag: "header:etag" } },
      { method: "GET", path: "/s.js?site=default", headers: { "if-none-match": "{{etag}}" } },
      // HEAD gets the same answer with no body, and a recheck with the etag is a 304 too.
      { method: "HEAD", path: "/s.js?site=default", look: ['"shop.example.com"'] },
      { method: "HEAD", path: "/s.js?site=default", headers: { "if-none-match": "{{etag}}" } },
      { method: "GET", path: "/s.js", look: ['["s","#buy","Buy button"]'] },
      { method: "GET", path: "/s.js?site=nope", look: ['["s","#buy","Buy button"]', "__RUNLIGHT_RULES__"] },
      // Three visitors convert in different ways.
      hit({ k: "pageview", u: "https://shop.example.com/", r: "https://www.google.com/", i: "a1" }, "203.0.113.20"),
      hit({ k: "event", u: "https://shop.example.com/", i: "a1", n: "Buy button" }, "203.0.113.20"),
      later(MINUTE, hit({ k: "pageview", u: "https://shop.example.com/thanks", i: "a2" }, "203.0.113.20")),
      hit({ k: "event", u: "https://shop.example.com/thanks", i: "a2", n: "Purchase", p: { amount: "49.50" } }, "203.0.113.20"),
      hit({ k: "pageview", u: "https://shop.example.com/blog/x", r: "https://t.co/x", i: "b1" }, "203.0.113.21"),
      hit({ k: "event", u: "https://shop.example.com/blog/x", i: "b1", n: "Purchase", p: { amount: "abc" } }, "203.0.113.21"),
      hit({ k: "event", u: "https://shop.example.com/blog/x", i: "b1", n: "Newsletter" }, "203.0.113.21"),
      hit({ k: "event", u: "https://shop.example.com/blog/x", i: "b1", n: "Newsletter" }, "203.0.113.21"),
      hit({ k: "pageview", u: "https://shop.example.com/thanks?ref=1", i: "c1" }, "203.0.113.22", IPHONE),
      hit({ k: "event", u: "https://shop.example.com/thanks?ref=1", i: "c1", n: "Stripe", p: { url: "https://buy.stripe.com/abc" } }, "203.0.113.22", IPHONE),
      hit({ k: "event", u: "https://shop.example.com/thanks?ref=1", i: "c1", n: "Purchase", p: { amount: 20 } }, "203.0.113.22", IPHONE),
      get("/api/goals?period=today&compare=off"),
      get("/api/goals?period=today"),
      get("/api/goals?period=today&compare=off&filter=device:is:mobile"),
      get("/api/goals/{{purchase}}?period=today"),
      get("/api/goals/{{thanks}}?period=today"),
      get("/api/goals/{{buy}}?period=today&interval=hour"),
      get("/api/goals/aaaaaaaaaaaaaaaaaaaaaaaa?period=today"),
      // Funnels: refusals, then one made, changed, read, and deleted.
      post("/api/funnels", { steps: [{ kind: "page", match: "/" }, { kind: "page", match: "/thanks" }] }),
      post("/api/funnels", { name: "Short", steps: [{ kind: "page", match: "/" }, { kind: "page", match: "" }] }),
      post("/api/funnels", { name: "Long", steps: Array.from({ length: 9 }, (_, i) => ({ kind: "page", match: `/${i}` })) }),
      post("/api/funnels", { name: "Bad", steps: [{ kind: "page", match: "https://" }, { kind: "page", match: "/x" }] }),
      { ...post("/api/funnels", { name: "Checkout", steps: [{ kind: "page", match: "https://shop.example.com/" }, { kind: "event", match: "Buy button" }, { kind: "page", match: "/thanks*" }] }), capture: { funnel: "funnel.id" } },
      later(1000, post("/api/funnels", { name: "checkout", steps: [{ kind: "page", match: "/" }, { kind: "page", match: "/x" }] })),
      later(1000, { ...post("/api/funnels", { name: "Blog to newsletter", steps: [{ kind: "page", match: "/blog/*" }, { kind: "event", match: "Newsletter" }] }), capture: { blog: "funnel.id" } }),
      get("/api/funnels?period=today"),
      patch("/api/funnels/{{funnel}}", { name: "Checkout path", steps: [{ kind: "page", match: "/" }, { kind: "page", match: "/thanks" }] }),
      patch("/api/funnels/aaaaaaaaaaaaaaaaaaaaaaaa", { name: "Z", steps: [{ kind: "page", match: "/" }, { kind: "page", match: "/thanks" }] }),
      get("/api/funnels?period=today&filter=source:is:Google"),
      del("/api/funnels/{{blog}}"),
      del("/api/funnels/{{blog}}"),
      get("/api/funnels?period=today"),
      get("/api/export?period=today&compare=off"),
      del("/api/goals/{{buy}}"),
      { method: "GET", path: "/s.js?site=default", look: ['["s","#buy","Buy button"]', '["h","https://buy.stripe.com/*","Stripe"]'] },
      get("/api/goals?period=today&compare=off"),
    ],
  },
  {
    // A goal's conversions one at a time, and the way to each: the same visitor's visits that day, oldest
    // first, each ending at the conversion. Times go out to the hour and as time since the first visit began;
    // event properties never go out; a share link reads neither.
    name: "conversions and the path to each",
    site: { hostnames: ["shop.example.com"], timezone: "America/New_York" },
    start: Date.UTC(2026, 9, 6, 15, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://shop.example.com/blog/notes", r: "https://www.google.com/", i: "a1" }, "203.0.113.30"),
      later(60_000, hit({ k: "pageview", u: "https://shop.example.com/pricing", i: "a2" }, "203.0.113.30")),
      // Back two hours later, straight in: a refresh, an event with a property, the purchase, then a page after it.
      later(7_200_000, hit({ k: "pageview", u: "https://shop.example.com/", i: "a3" }, "203.0.113.30")),
      later(30_000, hit({ k: "pageview", u: "https://shop.example.com/pricing", i: "a4" }, "203.0.113.30")),
      later(5_000, hit({ k: "pageview", u: "https://shop.example.com/pricing", i: "a5" }, "203.0.113.30")),
      later(20_000, hit({ k: "event", u: "https://shop.example.com/pricing", i: "a5", n: "Signup", p: { email: "someone@example.com" } }, "203.0.113.30")),
      later(20_000, hit({ k: "event", u: "https://shop.example.com/pricing", i: "a5", n: "Purchase", p: { amount: 49 } }, "203.0.113.30")),
      later(20_000, hit({ k: "pageview", u: "https://shop.example.com/thanks", i: "a6" }, "203.0.113.30")),
      // Someone else buys once, in a visit of their own.
      later(60_000, hit({ k: "pageview", u: "https://shop.example.com/pricing", r: "https://news.ycombinator.com/", i: "b1" }, "198.51.100.30")),
      hit({ k: "event", u: "https://shop.example.com/pricing", i: "b1", n: "Purchase", p: { amount: "19.50" } }, "198.51.100.30"),
      { ...post("/api/goals", { name: "Purchase", kind: "event", match: "Purchase", valueMode: "prop", valueProp: "amount", currency: "USD" }), capture: { goal: "goal.id" } },
      later(1000, { ...post("/api/goals", { name: "Thanks page", kind: "page", match: "/thanks*", valueMode: "fixed", value: 5 }), capture: { thanks: "goal.id" } }),
      { ...get("/api/goals/{{goal}}/conversions?period=today"), capture: { theirs: "conversions.0.session", visit: "conversions.1.session" } },
      get("/api/goals/{{goal}}/conversions/{{visit}}?period=today"),
      get("/api/goals/{{goal}}/conversions/{{theirs}}?period=today"),
      { ...get("/api/goals/{{thanks}}/conversions?period=today"), capture: { thanked: "conversions.0.session" } },
      get("/api/goals/{{thanks}}/conversions/{{thanked}}?period=today"),
      // A filter picks which conversions are listed.
      get("/api/goals/{{goal}}/conversions?period=today&filter=source:is:Hacker%20News"),
      // A visit that never converted for the goal, one that is not there, and a goal that is not there.
      get("/api/goals/{{thanks}}/conversions/{{theirs}}?period=today"),
      get("/api/goals/{{goal}}/conversions/nope?period=today"),
      get("/api/goals/aaaaaaaaaaaaaaaaaaaaaaaa/conversions?period=today"),
      // A read token reads them; a share link reads the goal's totals and never one person's way through the site.
      { ...post("/api/tokens", { name: "Script" }), capture: { secret: "secret" } },
      { method: "GET", path: "/api/goals/{{goal}}/conversions/{{visit}}?period=today", headers: { authorization: "Bearer {{secret}}" } },
      { ...post("/api/shares", { name: "Public" }), capture: { share: "share.id" } },
      { method: "GET", path: "/api/goals/{{goal}}?period=today&compare=off", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/goals/{{goal}}/conversions?period=today", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/goals/{{goal}}/conversions/{{visit}}?period=today", headers: { "x-runlight-share": "{{share}}" } },
      // The next day the same person has a new visitor id, so their visit stands alone.
      later(86_400_000, hit({ k: "pageview", u: "https://shop.example.com/pricing", i: "c1" }, "203.0.113.30")),
      hit({ k: "event", u: "https://shop.example.com/pricing", i: "c1", n: "Purchase", p: { amount: 49 } }, "203.0.113.30"),
      { ...get("/api/goals/{{goal}}/conversions?period=today"), capture: { next: "conversions.0.session" } },
      get("/api/goals/{{goal}}/conversions/{{next}}?period=today"),
    ],
  },
  {
    // A long visit keeps its first 10 steps and its last 30, saying how many were left out between them, and a
    // conversion in an earlier visit that day is marked where it happened.
    name: "a long path to a conversion",
    site: { hostnames: ["shop.example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 9, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://shop.example.com/", i: "s0" }, "203.0.113.40"),
      later(10_000, hit({ k: "event", u: "https://shop.example.com/", i: "s0", n: "Purchase", p: { amount: 5 } }, "203.0.113.40")),
      ...Array.from({ length: 45 }, (_, n) => later(n === 0 ? 3_600_000 : 10_000, hit({ k: "pageview", u: `https://shop.example.com/p${n + 1}`, i: `p${n + 1}` }, "203.0.113.40"))),
      later(10_000, hit({ k: "event", u: "https://shop.example.com/p45", i: "p45", n: "Purchase", p: { amount: 12.3449 } }, "203.0.113.40")),
      { ...post("/api/goals", { name: "Purchase", kind: "event", match: "Purchase", valueMode: "prop", valueProp: "amount", currency: "USD" }), capture: { goal: "goal.id" } },
      { ...get("/api/goals/{{goal}}/conversions?period=today"), capture: { last: "conversions.0.session" } },
      get("/api/goals/{{goal}}/conversions/{{last}}?period=today"),
    ],
  },
];

const LINKS: Scenario[] = [
  {
    // Someone who reaches one site only, here a hub, cannot put short links on another site's name.
    name: "a link domain under another site's name",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["www.shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { origin: "https://stats.example.com" },
    steps: [
      { ...post("/api/tokens", { name: "Hub", scope: "manage", site: "blog" }), capture: { hub: "secret" } },
      post("/api/link-domains?site=blog", { domain: "t.shop.example.com" }, asJson("{{hub}}")),
      post("/api/link-domains?site=blog", { domain: "https://www.go.links.shop.example.com/" }, asJson("{{hub}}")),
      post("/api/link-domains?site=blog", { domain: "myshop.example.com" }, asJson("{{hub}}")),
      post("/api/link-domains?site=blog", { domain: "go.blog.example.com" }, asJson("{{hub}}")),
      // The owner reaches every site.
      post("/api/link-domains?site=blog", { domain: "t.shop.example.com" }),
      get("/api/link-domains?site=blog"),
    ],
  },
  {
    name: "short links, link domains, redirects, and clicks",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      post("/api/links?site=blog", { url: "not a url", slug: "x" }),
      post("/api/links?site=blog", { url: "ftp://example.org/file", slug: "x" }),
      post("/api/links?site=blog", { url: `https://example.org/${"a".repeat(2000)}`, slug: "x" }),
      post("/api/links?site=blog", { url: "https://example.org/", slug: "bad slug" }),
      post("/api/links?site=blog", { url: "https://example.org/", slug: "x", domain: "go.runlight-conformance.com" }),
      post("/api/links?site=blog", { slug: "x" }, { ...auth, "content-type": "text/plain" }),
      { ...post("/api/links?site=blog", { url: "https://example.org/sale?ref=1", slug: "sale", name: "Autumn sale" }), capture: { sale: "link.id" } },
      later(1000, { ...post("/api/links?site=blog", { url: "https://example.org/docs/start", slug: "docs" }), capture: { docs: "link.id" } }),
      later(1000, { ...post("/api/links?site=shop", { url: "https://shop.example.com/deal", slug: "shopdeal" }), capture: { shopdeal: "link.id" } }),
      post("/api/links?site=shop", { url: "https://example.org/", slug: "sale" }),
      // Link domains: cleaned up as typed, never the dashboard's own host or a site's, and listed per site.
      post("/api/link-domains?site=blog", { domain: "https://www.Go.runlight-conformance.com/path" }),
      post("/api/link-domains?site=blog", { domain: "example.com" }),
      post("/api/link-domains?site=blog", { domain: "blog.example.com" }),
      post("/api/link-domains?site=blog", { domain: "go.localhost" }),
      post("/api/link-domains?site=blog", { domain: "10.0.0.1.nip.io" }),
      get("/api/link-domains?site=blog"),
      get("/api/link-domains?site=shop"),
      later(1000, { ...post("/api/links?site=blog", { url: "https://example.org/deal", slug: "deal", domain: "go.runlight-conformance.com" }), capture: { deal: "link.id" } }),
      patch("/api/links/{{docs}}?site=blog", { slug: "sale" }),
      patch("/api/links/{{docs}}?site=blog", { slug: "guide", url: "https://example.org/guide", name: "" }),
      patch("/api/links/{{shopdeal}}?site=blog", { name: "Mine" }),
      patch("/api/links/aaaaaaaaaaaaaaaaaaaaaaaa?site=blog", { name: "Nobody" }),
      get("/api/links/{{shopdeal}}?site=blog&period=today"),
      // Redirects on the app's own path count a click, except for bots and requests that are not GET.
      { to: "links", method: "GET", path: "/go/sale", headers: { "user-agent": CHROME, "x-forwarded-for": "203.0.113.70", referer: "https://news.ycombinator.com/", "accept-language": "fr-FR,fr;q=0.9", "x-vercel-ip-country": "FR" } },
      { to: "links", method: "GET", path: "/go/sale?utm_source=newsletter", headers: { "user-agent": IPHONE, "x-forwarded-for": "203.0.113.71" } },
      { to: "links", method: "GET", path: "/go/sale", headers: { "user-agent": GOOGLEBOT, "x-forwarded-for": "203.0.113.72" } },
      { to: "links", method: "POST", path: "/go/sale", headers: { "user-agent": CHROME, "x-forwarded-for": "203.0.113.73" } },
      { to: "links", method: "GET", path: "/go/deal", headers: { "user-agent": CHROME, "x-forwarded-for": "203.0.113.74" } },
      { to: "links", method: "GET", path: "/go/nope", headers: { "user-agent": CHROME } },
      { to: "links", method: "GET", path: "/go/sale/extra", headers: { "user-agent": CHROME } },
      { to: "links", method: "GET", path: "/elsewhere/sale", headers: { "user-agent": CHROME } },
      // On a link domain: its own links, the check path, the dashboard's paths pass to the app, other hosts pass too.
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/deal", headers: { "user-agent": FIREFOX, "x-forwarded-for": "203.0.113.75" } },
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/sale", headers: { "user-agent": FIREFOX } },
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/.well-known/runlight-link-domain" },
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/runlight/api/stats" },
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/" },
      // The app's own link path is no link on a link domain, so even a link of its own is a 404 there.
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/go/deal", headers: { "user-agent": FIREFOX } },
      { to: "linkDomain", host: "example.com", method: "GET", path: "/deal" },
      { to: "linkDomain", host: "app.example.net", method: "GET", path: "/deal", headers: { "x-forwarded-host": "www.go.runlight-conformance.com" } },
      get("/api/links?site=blog&period=today"),
      get("/api/links/{{sale}}?site=blog&period=today"),
      get("/api/links/{{sale}}?site=blog&period=bad"),
      get("/api/links?site=shop&period=today"),
      get("/api/breakdown?site=blog&period=today&dimension=source"),
      get("/api/stats?site=blog&period=today&compare=off"),
      // Importing links from a CSV: each bad row is reported and the rest go in. They share a creation time, so the
      // site's list is not read again, as links made at the same moment come in no set order.
      post("/api/links/import?site=shop", {
        rows: [
          { url: "https://example.org/one", slug: "one" },
          { destination_url: "https://example.org/two", link_slug: "two", link_name: "Second" },
          { url: "nope", slug: "three" },
          null,
          { url: "https://example.org/other", slug: "sale" },
          { url: "https://example.org/four", slug: "four", domain: "go.runlight-conformance.com" },
        ],
      }),
      post("/api/links/import?site=blog", { rows: "nope" }),
      post("/api/links/import/nope?site=blog", { credentials: {} }),
      post("/api/links/import/constructor?site=blog", { credentials: {} }),
      post("/api/links/import/dub?site=blog", { credentials: {} }),
      // The check of a domain not added is refused before anything is fetched.
      get("/api/link-domains/elsewhere.example.org/check?site=blog"),
      del("/api/link-domains/elsewhere.example.org?site=blog"),
      del("/api/link-domains/go.runlight-conformance.com?site=shop"),
      del("/api/link-domains/go.runlight-conformance.com?site=blog"),
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/deal" },
      // A link whose domain is gone still answers on the app's own path.
      { to: "links", method: "GET", path: "/go/deal", headers: { "user-agent": CHROME, "x-forwarded-for": "203.0.113.76" } },
      get("/api/links?site=blog&period=today"),
      del("/api/links/{{sale}}?site=blog"),
      del("/api/links/{{sale}}?site=blog"),
      { to: "links", method: "GET", path: "/go/sale", headers: { "user-agent": CHROME } },
      { method: "POST", path: "/api/links/{{docs}}?site=blog", headers: json, body: {} },
    ],
  },
];

const SHARING: Scenario[] = [
  {
    name: "share links",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/", r: "https://www.google.com/", i: "a1" }, "203.0.113.1"),
      { ...post("/api/shares", { name: "  Public board  " }), capture: { share: "share.id" } },
      later(1000, { ...post("/api/shares", {}), capture: { other: "share.id" } }),
      get("/api/shares"),
      patch("/api/shares/{{share}}", { name: "Investors" }),
      patch("/api/shares/0123456789abcdef0123456789abcdef", { name: "Nobody" }),
      patch("/api/shares/nope", { name: "Nobody" }),
      { method: "PUT", path: "/api/shares", headers: json, body: {} },
      // The shared dashboard, and the reads it may make with nothing but its share id.
      { method: "GET", path: "/share/{{share}}", look: ['data-share="', 'data-base="/runlight"'] },
      { method: "GET", path: "/share/{{share}}/" },
      { method: "GET", path: "/share/0123456789abcdef0123456789abcdef", headers: { "accept-language": "fr-FR,fr;q=0.9" }, look: ['lang="fr"'] },
      { method: "GET", path: "/share/nope", look: ['lang="en"'] },
      { method: "GET", path: "/api/sites", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/breakdown?period=today&dimension=source", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/realtime", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/journeys?period=today", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/stats?site=elsewhere&period=today&compare=off", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/links?period=today", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/tokens", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/nothing", headers: { "x-runlight-share": "{{share}}" } },
      { method: "GET", path: "/api/stats?period=today", headers: { "x-runlight-share": "0123456789abcdef0123456789abcdef" } },
      { method: "GET", path: "/api/stats?period=today", headers: { "x-runlight-share": "nope" } },
      // Even someone signed in sees only what the share shows.
      { method: "GET", path: "/api/sites", headers: { ...auth, "x-runlight-share": "{{share}}" } },
      { method: "POST", path: "/api/assistant/chat", headers: { ...json, "x-runlight-share": "{{share}}" }, body: { messages: [{ role: "user", content: "Hi" }] } },
      del("/api/shares/{{share}}"),
      del("/api/shares/{{share}}"),
      { method: "GET", path: "/share/{{share}}" },
      { method: "GET", path: "/api/stats?period=today", headers: { "x-runlight-share": "{{share}}" } },
      get("/api/shares"),
    ],
  },
  {
    name: "the dashboard inside a CMS: embed tokens, tickets, framing, and sessions",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://blog.example.com/", r: "https://www.google.com/", i: "a1" }, "203.0.113.1"),
      hit({ k: "pageview", u: "https://shop.example.com/", i: "b1" }, "203.0.113.2"),
      // An embed token is for one site, and reads nothing itself.
      post("/api/tokens", { name: "CMS", scope: "embed" }),
      { ...post("/api/tokens", { name: "CMS", site: "blog", scope: "embed" }), capture: { key: "secret", keyId: "token.id" } },
      later(1000, { ...post("/api/tokens", { name: "Reader", site: "blog" }), capture: { reader: "secret" } }),
      get("/api/tokens"),
      getAs("/api/token", as("{{key}}")),
      getAs("/api/sites", as("{{key}}")),
      getAs("/api/stats?period=today&compare=off", as("{{key}}")),
      getAs("/api/links?period=today", as("{{key}}")),
      post("/api/observe", { url: "https://blog.example.com/", userAgent: "GPTBot/1.2" }, asJson("{{key}}")),
      post("/api/goals", { name: "X", kind: "event", match: "X" }, asJson("{{key}}")),
      { method: "POST", path: "/mcp", headers: asJson("{{key}}"), body: { jsonrpc: "2.0", id: 1, method: "tools/list" } },
      // Tickets: only an embed token gets one, for an admin origin on its site's domains.
      post("/api/embed", { origin: "https://blog.example.com" }, { "content-type": "application/json" }),
      post("/api/embed", { origin: "https://blog.example.com" }, json),
      post("/api/embed", { origin: "https://blog.example.com" }, asJson("{{reader}}")),
      post("/api/embed", { origin: "https://blog.example.com" }, asJson("rl_doesnotexist")),
      post("/api/embed", { origin: "https://blog.example.com" }, { ...as("{{key}}"), "content-type": "text/plain" }),
      post("/api/embed", {}, asJson("{{key}}")),
      post("/api/embed", { origin: "blog.example.com" }, asJson("{{key}}")),
      post("/api/embed", { origin: "https://blog.example.com/wp-admin/" }, asJson("{{key}}")),
      post("/api/embed", { origin: "HTTPS://Blog.example.com" }, asJson("{{key}}")),
      post("/api/embed", { origin: "https://blog.example.com:443" }, asJson("{{key}}")),
      post("/api/embed", { origin: "https://blog%zz.example.com" }, asJson("{{key}}")),
      post("/api/embed", { origin: `https://${"a".repeat(200)}.blog.example.com` }, asJson("{{key}}")),
      post("/api/embed", { origin: 5 }, asJson("{{key}}")),
      post("/api/embed", { origin: "https://shop.example.com" }, asJson("{{key}}")),
      post("/api/embed", { origin: "https://admin.blog.example.com" }, asJson("{{key}}")),
      { method: "GET", path: "/api/embed", headers: as("{{key}}") },
      { ...post("/api/embed", { origin: "https://blog.example.com" }, asJson("{{key}}")), capture: { ticket: "ticket" } },
      // Only https on the default port; a www. in front of a site's name is the same name.
      post("/api/embed", { origin: "http://blog.example.com" }, asJson("{{key}}")),
      post("/api/embed", { origin: "https://blog.example.com:8443" }, asJson("{{key}}")),
      { ...post("/api/embed", { origin: "https://www.blog.example.com" }, asJson("{{key}}")), capture: { second: "ticket" } },
      { ...post("/api/embed", { origin: "https://blog.example.com" }, asJson("{{key}}")), capture: { third: "ticket" } },
      // The page a ticket opens: framed only by its origin, once.
      {
        method: "GET",
        path: "/embed?ticket={{ticket}}&theme=dark",
        look: ['data-embed="', 'data-embed-origin="https://blog.example.com"', 'data-base="/runlight"', "data-share", "data-accounts", 'data-embed=""'],
        capture: { session: 'text~data-embed="([^"]+)"' },
      },
      { method: "GET", path: "/embed?ticket={{ticket}}", look: ['data-embed=""', 'data-embed-origin="https://blog.example.com"'] },
      { method: "GET", path: "/embed?ticket={{ticket}}0" },
      { method: "GET", path: "/embed?ticket=nope", headers: { "accept-language": "de-DE,de;q=0.9" }, look: ['lang="de"'] },
      { method: "GET", path: "/embed" },
      { method: "POST", path: "/embed?ticket={{third}}", headers: json, body: {} },
      // Its reads: what a share link shows, for its token's site, with nothing but the session.
      { method: "GET", path: "/api/sites", headers: { "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/breakdown?period=today&dimension=source", headers: { "x-runlight-embed": "{{session}}" } },
      // Here now, but no feed of single visits.
      { method: "GET", path: "/api/realtime", headers: { "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/stats?site=shop&period=today&compare=off", headers: { "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/links?period=today", headers: { "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/tokens", headers: { "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/shares?site=blog", headers: { ...auth, "x-runlight-embed": "{{session}}" } },
      { method: "POST", path: "/api/goals", headers: { ...json, "x-runlight-embed": "{{session}}" }, body: { name: "X", kind: "event", match: "X" } },
      { method: "POST", path: "/api/assistant/chat", headers: { ...json, "x-runlight-embed": "{{session}}" }, body: { messages: [{ role: "user", content: "Hi" }] } },
      // Even someone signed in sees only what the embedded dashboard shows.
      { method: "GET", path: "/api/sites", headers: { ...auth, "x-runlight-embed": "{{session}}" } },
      { method: "GET", path: "/api/stats?period=today", headers: { "x-runlight-embed": "nope" } },
      { method: "GET", path: "/api/stats?period=today", headers: { "x-runlight-embed": "{{session}}0" } },
      // Every other page still refuses to be framed.
      { method: "GET", path: "/" },
      // A ticket runs out after five minutes, unused or not.
      later(5 * 60_000 + 1, { method: "GET", path: "/embed?ticket={{second}}", look: ['data-embed=""', 'data-embed-origin="https://www.blog.example.com"'] }),
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { "x-runlight-embed": "{{session}}" } },
      // A session lasts an hour.
      later(55 * 60_000, { method: "GET", path: "/api/stats?period=today&compare=off", headers: { "x-runlight-embed": "{{session}}" } }),
      { ...post("/api/embed", { origin: "https://blog.example.com" }, asJson("{{key}}")), capture: { fourth: "ticket" } },
      { method: "GET", path: "/embed?ticket={{fourth}}", capture: { fresh: 'text~data-embed="([^"]+)"' } },
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { "x-runlight-embed": "{{fresh}}" } },
      // Deleting the token stops its sessions and tickets at once.
      { ...post("/api/embed", { origin: "https://blog.example.com" }, asJson("{{key}}")), capture: { fifth: "ticket" } },
      del("/api/tokens/{{keyId}}"),
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { "x-runlight-embed": "{{fresh}}" } },
      { method: "GET", path: "/embed?ticket={{fifth}}", look: ['data-embed=""'] },
      post("/api/embed", { origin: "https://blog.example.com" }, asJson("{{key}}")),
    ],
  },
];

const TOKENS: Scenario[] = [
  {
    name: "API tokens, manage tokens, and what each may do",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://blog.example.com/", i: "a1" }, "203.0.113.1"),
      hit({ k: "pageview", u: "https://shop.example.com/", i: "b1" }, "203.0.113.2"),
      post("/api/tokens", { name: "  " }),
      post("/api/tokens", { name: "X", site: "nope" }),
      later(1000, { ...post("/api/tokens", { name: "Every site", scope: "manage" }), capture: { every: "secret" } }),
      later(1000, post("/api/tokens", { name: "Sneaky", scope: "account" })),
      post("/api/tokens", { name: "X" }, { "content-type": "text/plain" }),
      post("/api/tokens", { name: "X" }, { ...auth, "content-type": "text/plain" }),
      later(1000, { ...post("/api/tokens", { name: "Everything" }), capture: { all: "secret", allId: "token.id" } }),
      later(1000, { ...post("/api/tokens", { name: "Blog only", site: "blog" }), capture: { blog: "secret" } }),
      later(1000, { ...post("/api/tokens", { name: "Hub", site: "shop", scope: "manage" }), capture: { hub: "secret", hubId: "token.id" } }),
      get("/api/tokens"),
      // A read token reads every site and changes nothing.
      getAs("/api/sites", as("{{all}}")),
      getAs("/api/stats?site=shop&period=today&compare=off", as("{{all}}")),
      getAs("/api/links?site=shop&period=today", as("{{all}}")),
      post("/api/goals?site=blog", { name: "X", kind: "event", match: "X" }, asJson("{{all}}")),
      getAs("/api/tokens", as("{{all}}")),
      getAs("/api/mail", as("{{all}}")),
      getAs("/api/shares?site=blog", as("{{all}}")),
      getAs("/api/token", as("{{all}}")),
      // A token for one site reads only that one.
      getAs("/api/sites", as("{{blog}}")),
      getAs("/api/stats?period=today&compare=off", as("{{blog}}")),
      getAs("/api/stats?site=shop&period=today", as("{{blog}}")),
      getAs("/api/links?site=shop&period=today", as("{{blog}}")),
      getAs("/api/links?period=today", as("{{blog}}")),
      // A manage token changes its own site's settings, and nothing else.
      getAs("/api/token", as("{{hub}}")),
      post("/api/goals", { name: "Hub goal", kind: "event", match: "Hub" }, asJson("{{hub}}")),
      post("/api/goals?site=blog", { name: "Hub goal", kind: "event", match: "Hub" }, asJson("{{hub}}")),
      getAs("/api/goals?period=today&compare=off", as("{{hub}}")),
      patch("/api/sites/shop", { name: "The shop" }, asJson("{{hub}}")),
      patch("/api/sites/shop", { hostnames: ["evil.example"] }, asJson("{{hub}}")),
      patch("/api/sites/blog", { name: "Mine now" }, asJson("{{hub}}")),
      getAs("/api/mail", as("{{hub}}")),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/", from: "a@example.com" }, asJson("{{hub}}")),
      post("/api/links/import", { rows: [] }, asJson("{{hub}}")),
      post("/api/tokens", { name: "More" }, asJson("{{hub}}")),
      { ...post("/api/shares", { name: "From the hub" }, asJson("{{hub}}")) },
      post("/api/pick", { origin: "https://hub.example.net" }, asJson("{{hub}}")),
      post("/api/reports", { email: "hub@example.com" }, asJson("{{hub}}")),
      getAs("/api/stats?period=today&compare=off", as("{{hub}}")),
      getAs("/api/sites", as("{{hub}}")),
      // A manage token for every site changes any one of them, but nothing install-wide.
      getAs("/api/token", as("{{every}}")),
      post("/api/goals?site=shop", { name: "Every goal", kind: "event", match: "Every" }, asJson("{{every}}")),
      post("/api/goals?site=blog", { name: "Every goal", kind: "event", match: "Every" }, asJson("{{every}}")),
      post("/api/goals?site=nope", { name: "Every goal", kind: "event", match: "Every" }, asJson("{{every}}")),
      patch("/api/sites/blog", { name: "Every blog" }, asJson("{{every}}")),
      patch("/api/sites/shop", { hostnames: ["evil.example"] }, asJson("{{every}}")),
      patch("/api/sites/nope", { name: "Nobody" }, asJson("{{every}}")),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/", from: "a@example.com" }, asJson("{{every}}")),
      post("/api/tokens", { name: "More" }, asJson("{{every}}")),
      getAs("/api/stats?site=shop&period=today&compare=off", as("{{every}}")),
      // The hub disconnects: its token deletes itself.
      del("/api/token", as("{{hub}}")),
      getAs("/api/token", as("{{hub}}")),
      get("/api/tokens"),
      del("/api/tokens/{{allId}}"),
      del("/api/tokens/{{allId}}"),
      del("/api/tokens/nope"),
      getAs("/api/stats?period=today", as("{{all}}")),
      getAs("/api/token", auth),
      { method: "GET", path: "/api/token" },
      del("/api/token", as("rl_doesnotexist")),
      // Unknown paths and methods.
      get("/api/nothing"),
      post("/api/nothing", {}),
      del("/api/stats"),
      { method: "GET", path: "/nothing" },
      { method: "GET", path: "/other", absolute: true },
      { method: "GET", path: "/assets/app.0000.js" },
      { method: "GET", path: "/assets/locale.en.0000.json" },
      { method: "GET", path: "/runlightx/api", absolute: true },
      // The dashboard page, and opening it once with the token sets a cookie that reads the API.
      {
        method: "GET",
        path: "/",
        look: ['data-base="/runlight"', "data-accounts"],
        capture: { js: 'text~src="/runlight(/assets/app\\.[a-f0-9]+\\.js)"', css: 'text~href="/runlight(/assets/app\\.[a-f0-9]+\\.css)"' },
      },
      { method: "GET", path: "{{js}}" },
      { method: "GET", path: "{{css}}" },
      { method: "GET", path: "/?token=wrong", jar: "browser", look: ['data-base="/runlight"'] },
      { method: "GET", path: "/api/stats?period=today&compare=off", jar: "browser" },
      { method: "GET", path: "/?token=conformance&site=shop", jar: "browser" },
      { method: "GET", path: "/api/stats?period=today&compare=off", jar: "browser" },
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: { cookie: "runlight_token=wrong" } },
    ],
  },
  {
    name: "an install with no token",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "",
    steps: [
      hit({ k: "pageview", u: "https://example.com/", i: "a1" }, "203.0.113.1"),
      { method: "GET", path: "/api" },
      { method: "GET", path: "/api/stats?period=today" },
      { method: "GET", path: "/api/stats?period=today", headers: { authorization: "Bearer anything" } },
      { method: "POST", path: "/api/goals", headers: { "content-type": "application/json" }, body: { name: "X", kind: "event", match: "X" } },
      { method: "POST", path: "/api/check" },
      { method: "POST", path: "/mcp", headers: { "content-type": "application/json" }, body: { jsonrpc: "2.0", id: 1, method: "ping" } },
      { method: "GET", path: "/", look: ['data-base="/runlight"'] },
    ],
  },
  {
    name: "an install left open on purpose",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: null,
    steps: [
      hit({ k: "pageview", u: "https://example.com/", i: "a1" }, "203.0.113.1"),
      { method: "GET", path: "/api/stats?period=today&compare=off" },
      { method: "POST", path: "/api/goals", headers: { "content-type": "text/plain" }, body: '{"name":"X","kind":"event","match":"X"}' },
      { method: "POST", path: "/api/goals", headers: { "content-type": "application/json; charset=utf-8" }, body: { name: "X", kind: "event", match: "X" } },
      { method: "DELETE", path: "/api/goals/nope" },
      { method: "POST", path: "/api/check", headers: { "content-type": "application/json" } },
    ],
  },
];

const MCP: Scenario[] = [
  {
    name: "the MCP server and every tool",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://blog.example.com/", r: "https://www.google.com/", i: "a1" }, "203.0.113.1"),
      later(MINUTE, hit({ k: "pageview", u: "https://blog.example.com/post", i: "a2" }, "203.0.113.1")),
      hit({ k: "event", u: "https://blog.example.com/post", i: "a2", n: "Signup", p: { plan: "pro" } }, "203.0.113.1"),
      hit({ k: "pageview", u: "https://shop.example.com/", i: "b1" }, "203.0.113.2"),
      { ...post("/api/goals?site=blog", { name: "Signup", kind: "event", match: "Signup" }), capture: { goal: "goal.id" } },
      post("/api/funnels?site=blog", { name: "Read", steps: [{ kind: "page", match: "/" }, { kind: "page", match: "/post" }] }),
      post("/api/links?site=blog", { url: "https://example.org/", slug: "home" }),
      { ...post("/api/tokens", { name: "Blog", site: "blog" }), capture: { blog: "secret" } },
      // Signing in: refused without a token, pointing at the OAuth metadata, and POST only.
      { method: "POST", path: "/mcp", headers: { "content-type": "application/json" }, body: { jsonrpc: "2.0", id: 1, method: "ping" } },
      { method: "GET", path: "/mcp", headers: auth },
      { method: "POST", path: "/mcp", headers: json, body: "not json" },
      { method: "POST", path: "/mcp", headers: json, body: "42" },
      post("/mcp", { id: 1, method: "ping" }),
      post("/mcp", { jsonrpc: "2.0", id: 1 }),
      rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }),
      rpc(2, "initialize", { protocolVersion: "1999-01-01" }),
      rpc(3, "ping"),
      post("/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }),
      post("/mcp", { jsonrpc: "2.0", method: "nothing/at/all" }),
      rpc(4, "tools/list"),
      rpc(5, "resources/list"),
      tool(6, "list_sites"),
      tool(7, "get_stats", { site: "blog", period: "today", compare: "off" }),
      tool(8, "get_stats", { site: "blog", period: "today", filters: ["page:is:/post"] }),
      tool(9, "get_timeseries", { site: "blog", period: "today", interval: "hour", compare: "off" }),
      tool(10, "get_breakdown", { site: "blog", period: "today", dimension: "page", limit: 500 }),
      tool(11, "get_breakdown", { site: "blog", period: "today", dimension: "nope" }),
      tool(12, "list_funnels", { site: "blog", period: "today" }),
      tool(13, "get_event_properties", { site: "blog", period: "today", event: "Signup" }),
      tool(14, "get_visit_times", { site: "blog", period: "today" }),
      tool(15, "get_realtime", { site: "blog" }),
      tool(16, "list_goals", { site: "blog", period: "today", compare: "off" }),
      tool(17, "get_goal", { site: "blog", period: "today", goal_id: "{{goal}}" }),
      tool(18, "get_journeys", { site: "blog", period: "today", steps: 2 }),
      tool(19, "list_links", { site: "blog", period: "today" }),
      tool(20, "get_stats"),
      tool(21, "no_such_tool"),
      { ...rpc(22, "tools/call", "nope") },
      post("/mcp", [{ jsonrpc: "2.0", id: 23, method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 24, method: "nope" }]),
      post("/mcp", [{ jsonrpc: "2.0", method: "notifications/initialized" }]),
      // A notification never runs a tool, and a batch element that is not an object is an invalid request of its own.
      post("/mcp", { jsonrpc: "2.0", method: "tools/call", params: { name: "list_sites" } }),
      post("/mcp", [null, { jsonrpc: "2.0", id: 40, method: "ping" }, 7]),
      // A batch holds at most twenty messages.
      post("/mcp", Array.from({ length: 20 }, (_, i) => ({ jsonrpc: "2.0", id: 100 + i, method: "ping" }))),
      post("/mcp", Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: 200 + i, method: "ping" }))),
      // A token for one site sees only that site through the tools too.
      tool(25, "list_sites", {}, asJson("{{blog}}")),
      tool(26, "get_stats", { site: "shop", period: "today" }, asJson("{{blog}}")),
      tool(27, "get_stats", { period: "today", compare: "off" }, asJson("{{blog}}")),
    ],
  },
];

/** Where a native app is sent back to: its own scheme, named for a domain it owns, as RFC 8252 describes. */
const APP_CALLBACK = "sh.runlight.mac:/oauth";

const OAUTH: Scenario[] = [
  {
    name: "OAuth: discovery, registration, consent, and tokens",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://blog.example.com/", i: "a1" }, "203.0.113.1"),
      { method: "GET", path: "/.well-known/oauth-protected-resource" },
      { method: "GET", path: "/.well-known/oauth-protected-resource/runlight/mcp", absolute: true },
      { method: "GET", path: "/.well-known/oauth-authorization-server", absolute: true },
      { method: "GET", path: "/.well-known/openid-configuration" },
      { method: "GET", path: "/.well-known/oauth-nothing", absolute: true },
      { method: "OPTIONS", path: "/oauth/token" },
      { method: "OPTIONS", path: "/.well-known/oauth-authorization-server", absolute: true },
      // Registering: only https or loopback addresses, and a client id that carries them.
      { method: "POST", path: "/oauth/register", headers: { "content-type": "application/json" }, body: { client_name: "X" } },
      { method: "POST", path: "/oauth/register", headers: { "content-type": "application/json" }, body: { client_name: "X", redirect_uris: ["http://evil.example/cb", "javascript:alert(1)"] } },
      { method: "POST", path: "/oauth/register", headers: { "content-type": "application/json" }, body: { redirect_uris: ["http://localhost:8080/cb"] } },
      { method: "POST", path: "/oauth/register", headers: { "content-type": "application/json" }, body: { client_name: "Claude", redirect_uris: [CALLBACK] }, capture: { client: "client_id" } },
      { method: "GET", path: "/oauth/register" },
      ...Array.from({ length: 11 }, (): Step => ({ method: "POST", path: "/oauth/register", headers: { "content-type": "application/json", "x-forwarded-for": "192.0.2.5" }, body: { client_name: "Flood", redirect_uris: ["https://flood.example/cb"] } })),
      // Asking: an unknown app or address gets a page, and so does a request it got wrong, until it has connected once.
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id=nope&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, headers: auth },
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent("https://claude.ai/other")}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, headers: auth },
      { method: "GET", path: `/oauth/authorize?response_type=token&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, headers: auth, look: ["unsupported_response_type"] },
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=short&code_challenge_method=S256`, headers: auth, look: ["PKCE with S256 is required"] },
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=plain`, headers: auth },
      // Not signed in, with no sign-in page of the app's own.
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, look: ["Sign in first"] },
      // The owner's consent page, and its answers.
      {
        method: "GET",
        path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&state=s1`,
        headers: auth,
        look: ["<strong>Claude</strong> wants to read", "Every site", '<option value="shop">', "<strong>claude.ai</strong>", '<input type="hidden" name="state" value="s1">'],
      },
      { method: "POST", path: "/oauth/authorize", headers: { ...auth, origin: "https://evil.example" }, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s1", decision: "allow" } },
      { method: "POST", path: "/oauth/authorize", headers: { ...auth, origin: "https://example.com" }, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s1", decision: "deny" } },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", decision: "allow", site: "nope" } },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s2", decision: "allow", site: "blog" }, capture: { code1: "header:location~code=([a-f0-9]+)" } },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", decision: "allow", site: "blog" }, capture: { code2: "header:location~code=([a-f0-9]+)" } },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", decision: "allow", site: "blog" }, capture: { code3: "header:location~code=([a-f0-9]+)" } },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", decision: "allow" }, capture: { code4: "header:location~code=([a-f0-9]+)" } },
      // Swapping a code: once, by the app it was made for, with the right verifier.
      { method: "POST", path: "/oauth/token", form: { grant_type: "password", code: "{{code1}}" } },
      { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code1}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: "wrong" } },
      { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code1}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: VERIFIER } },
      { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code2}}", client_id: "someone-else", redirect_uri: CALLBACK, code_verifier: VERIFIER } },
      { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code3}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: VERIFIER }, capture: { access: "access_token" } },
      { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code3}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: VERIFIER } },
      later(6 * MINUTE, { method: "POST", path: "/oauth/token", headers: { "content-type": "application/json" }, body: { grant_type: "authorization_code", code: "{{code4}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: VERIFIER } }),
      // The token reads the site it was given, there and through MCP.
      getAs("/api/stats?period=today&compare=off", as("{{access}}")),
      getAs("/api/stats?site=shop&period=today", as("{{access}}")),
      tool(1, "list_sites", {}, asJson("{{access}}")),
      // Now that it has connected, a request it gets wrong goes back to it.
      { method: "GET", path: `/oauth/authorize?response_type=token&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&state=s3`, headers: auth },
      // A hub asks to manage one site, and its picker tickets only go back to where it connected from.
      {
        method: "GET",
        path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&scope=manage&site=shop`,
        headers: auth,
        look: ["change its settings", '<option value="shop" selected>', "Every site"],
      },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", scope: "manage", decision: "allow" } },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", scope: "manage", decision: "allow", site: "shop" }, capture: { code5: "header:location~code=([a-f0-9]+)" } },
      { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code5}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: VERIFIER }, capture: { manage: "access_token" } },
      getAs("/api/token", as("{{manage}}")),
      post("/api/pick", { origin: "https://claude.ai" }, asJson("{{manage}}")),
      post("/api/pick", { origin: "https://elsewhere.example" }, asJson("{{manage}}")),
      get("/api/tokens"),
      // An MCP client asks for every scope it was offered, or several at once, and is asked to read, never to manage or count.
      {
        method: "GET",
        path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&scope=read%20manage%20cms`,
        headers: auth,
        look: ["<strong>Claude</strong> wants to read", "change its settings", "wants to count", "A new site for"],
      },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", scope: "manage cms", decision: "allow", site: "shop" }, capture: { code6: "header:location~code=([a-f0-9]+)" } },
      later(1000, { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code6}}", client_id: "{{client}}", redirect_uri: CALLBACK, code_verifier: VERIFIER }, capture: { mixed: "access_token" } }),
      getAs("/api/token", as("{{mixed}}")),
      // An app on a phone signs in as the person, sent back to its own scheme. With no accounts here, that is the owner.
      { method: "POST", path: "/oauth/register", headers: { "content-type": "application/json" }, body: { client_name: "Runlight for iPhone", redirect_uris: [APP_CALLBACK, "runlight:/oauth", "sh.runlight.mac://oauth"] }, capture: { app: "client_id" } },
      {
        method: "GET",
        path: `/oauth/authorize?response_type=code&client_id={{app}}&redirect_uri=${encodeURIComponent(APP_CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&scope=account`,
        headers: auth,
        look: ["wants to sign in to this Runlight as its owner", "<strong>sh.runlight.mac</strong>"],
      },
      { method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: "{{app}}", redirect_uri: APP_CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", scope: "account", state: "s7", decision: "allow", site: "blog" }, capture: { code7: "header:location~code=([a-f0-9]+)" } },
      later(1000, { method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: "{{code7}}", client_id: "{{app}}", redirect_uri: APP_CALLBACK, code_verifier: VERIFIER }, capture: { phone: "access_token" } }),
      getAs("/api/token", as("{{phone}}")),
      patch("/api/sites/shop", { name: "From the phone" }, asJson("{{phone}}")),
      post("/api/goals?site=shop", { name: "Phone goal", kind: "event", match: "Phone" }, asJson("{{phone}}")),
      getAs("/api/stats?site=shop&period=today&compare=off", as("{{phone}}")),
      get("/api/tokens"),
      del("/api/token", as("{{phone}}")),
      getAs("/api/token", as("{{phone}}")),
      { method: "GET", path: "/oauth/nothing" },
    ],
  },
];

const WP_BACK = "https://www.blog.example.com/wp-admin/options-general.php?page=runlight";
const NEW_BACK = "https://new.example.org/admin/settings/runlight";
const IP_BACK = "http://127.0.0.1:9400/wp-admin/options-general.php?page=runlight";
const cmsAsk = (client: string, back: string, extra = "") => `/oauth/authorize?response_type=code&client_id={{${client}}}&redirect_uri=${encodeURIComponent(back)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&scope=cms&state=c1${extra}`;
const cmsAllow = (client: string, back: string, site: string, scope = "cms"): Step => ({ method: "POST", path: "/oauth/authorize", headers: auth, form: { response_type: "code", client_id: `{{${client}}}`, redirect_uri: back, code_challenge: CHALLENGE, code_challenge_method: "S256", scope, state: "c1", decision: "allow", site } });
const cmsSwap = (code: string, client: string, back: string): Step => ({ method: "POST", path: "/oauth/token", form: { grant_type: "authorization_code", code: `{{${code}}}`, client_id: `{{${client}}}`, redirect_uri: back, code_verifier: VERIFIER } });
const register = (name: string, back: string, capture: string): Step => ({ method: "POST", path: "/oauth/register", headers: { "content-type": "application/json" }, body: { client_name: name, redirect_uris: [back] }, capture: { [capture]: "client_id" } });

OAUTH.push({
  name: "OAuth: a CMS plugin connects and gets its site's keys",
  site: { hostnames: [], timezone: "UTC" },
  start: Date.UTC(2026, 9, 6, 12, 0),
  token: "conformance",
  options: { managedSites: true, secret: "conformance-secret" },
  steps: [
    get("/.well-known/oauth-authorization-server"),
    post("/api/sites", { name: "Blog", hostnames: "blog.example.com" }),
    post("/api/sites", { name: "Shop", hostnames: "shop.example.com" }),
    register("WordPress at www.blog.example.com", WP_BACK, "wp"),
    // Only the sites that count the plugin's domain are offered, and there is one, so no new one.
    { method: "GET", path: cmsAsk("wp", WP_BACK), headers: auth, look: ["wants to count <strong>blog.example.com</strong>", '<option value="blog.example.com">', "agents key", "dashboard key"] },
    cmsAllow("wp", WP_BACK, "shop.example.com"),
    cmsAllow("wp", WP_BACK, ""),
    { ...cmsAllow("wp", WP_BACK, "blog.example.com"), capture: { wpCode: "header:location~code=([a-f0-9]+)" } },
    { ...cmsSwap("wpCode", "wp", WP_BACK), capture: { dashboardKey: "access_token", agentsKey: "agents_key" } },
    // The agents key is the one the site already had, and the dashboard key only opens the dashboard.
    get("/api/observe-key?site=blog.example.com"),
    post("/api/embed", { origin: "https://www.blog.example.com" }, asJson("{{dashboardKey}}")),
    getAs("/api/stats?site=blog.example.com&period=today", as("{{dashboardKey}}")),
    get("/api/tokens"),
    // The agents key in the answer is the site's own: it reports the site's pages, and a key made up is refused.
    post("/api/observe", { url: "https://blog.example.com/post", userAgent: GPTBOT }, asJson("{{agentsKey}}")),
    post("/api/observe", { url: "https://blog.example.com/post", userAgent: GPTBOT }, asJson("rlo_0123456789abcdefghij0123")),
    // Asked for with manage too, it is not a plugin but an app asking for everything, which may only read.
    { method: "GET", path: cmsAsk("wp", WP_BACK).replace("scope=cms", "scope=cms%20manage"), headers: auth, look: ["wants to count", "agents key", "change its settings", "wants to read"] },
    // A new site for a domain a site already counts is that site.
    { ...cmsAllow("wp", WP_BACK, "new"), capture: { againCode: "header:location~code=([a-f0-9]+)" } },
    cmsSwap("againCode", "wp", WP_BACK),
    // A domain no site counts yet gets a new site for it.
    register("Drupal at new.example.org", NEW_BACK, "drupal"),
    { method: "GET", path: cmsAsk("drupal", NEW_BACK), headers: auth, look: ['<option value="new">A new site for new.example.org</option>'] },
    { ...cmsAllow("drupal", NEW_BACK, "new"), capture: { newCode: "header:location~code=([a-f0-9]+)" } },
    cmsSwap("newCode", "drupal", NEW_BACK),
    get("/api/sites"),
    // An address is not a domain a site can count, so there is no new site for it.
    register("WordPress at 127.0.0.1", IP_BACK, "ip"),
    { ...cmsAllow("ip", IP_BACK, "new"), capture: { ipFirst: "header:location~error=([a-z_]+)" } },
  ],
});

const OTHER_BACK = "https://other.example.org/admin/settings/runlight";

OAUTH.push(
  {
    name: "OAuth: a CMS plugin connects to sites in code, which must count its domain",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC", name: "Blog" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC", name: "Shop" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { secret: "conformance-secret" },
    steps: [
      // No site in code counts the domain, and sites are not added here, so there is nothing to connect to.
      register("Drupal at other.example.org", OTHER_BACK, "other"),
      { method: "GET", path: cmsAsk("other", OTHER_BACK), headers: auth, look: ["Add this site first", "<strong>other.example.org</strong>"] },
      { ...cmsAllow("other", OTHER_BACK, "new"), capture: { otherError: "header:location~error=([a-z_]+)" } },
      // The site that counts it is offered alone, with no new one, and a new one asked for is that site.
      register("WordPress at www.blog.example.com", WP_BACK, "wp"),
      { method: "GET", path: cmsAsk("wp", WP_BACK), headers: auth, look: ['<option value="blog">Blog</option>', '<option value="shop">', '<option value="new">'] },
      { ...cmsAllow("wp", WP_BACK, "new"), capture: { wpCode: "header:location~code=([a-f0-9]+)" } },
      cmsSwap("wpCode", "wp", WP_BACK),
    ],
  },
  {
    name: "OAuth: a CMS plugin connects to the one site, which lists no domains and so counts any",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { secret: "conformance-secret" },
    steps: [
      register("WordPress at www.blog.example.com", WP_BACK, "wp"),
      { method: "GET", path: cmsAsk("wp", WP_BACK), headers: auth, look: ["wants to count <strong>blog.example.com</strong>", '<option value="default">', "Add this site first"] },
      { ...cmsAllow("wp", WP_BACK, "default"), capture: { wpCode: "header:location~code=([a-f0-9]+)" } },
      { ...cmsSwap("wpCode", "wp", WP_BACK), capture: { agentsKey: "agents_key" } },
      post("/api/observe", { url: "https://www.blog.example.com/post", userAgent: GPTBOT }, asJson("{{agentsKey}}")),
      { ...cmsAllow("wp", WP_BACK, "new"), capture: { newCode: "header:location~code=([a-f0-9]+)" } },
      cmsSwap("newCode", "wp", WP_BACK),
      cmsAllow("wp", WP_BACK, "elsewhere"),
    ],
  },
);

/** The dashboard shown inside a CMS's admin pages: framed by its own origin only, and nothing else framed at all. */
const CMS: Scenario[] = [
  {
    name: "the dashboard inside a CMS's admin pages",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { cms: "WordPress" },
    steps: [
      { method: "GET", path: "/", headers: auth, look: ['data-cms="WordPress"', "data-embed"] },
      { ...post("/api/shares", { name: "Board" }), capture: { share: "share.id" } },
      { method: "GET", path: "/share/{{share}}", look: ["data-cms"] },
    ],
  },
];

const OWNER = { email: "owner@example.com", password: "correct horse battery" };
const signIn = (email: string, password: string, extra: Record<string, string> = {}, jar = "main"): Step => ({ method: "POST", path: "/login", form: { email, password, ...extra }, jar });

const ACCOUNTS: Scenario[] = [
  {
    name: "accounts: deleting a site requires the signed-in password",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, managedSites: true, secret: "conformance-secret" },
    steps: [
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
      { ...post("/api/sites", { name: "Deletion test", hostnames: ["delete.example"] }, { "content-type": "application/json" }), capture: { site: "site.id" } },
      { method: "DELETE", path: "/api/sites/{{site}}" },
      { method: "DELETE", path: "/api/sites/{{site}}", headers: { "content-type": "application/json" }, body: {} },
      { method: "DELETE", path: "/api/sites/{{site}}", headers: { "content-type": "application/json" }, body: { password: "incorrect" } },
      { method: "GET", path: "/api/sites" },
      { method: "DELETE", path: "/api/sites/{{site}}", headers: { "content-type": "application/json" }, body: { password: OWNER.password } },
      { method: "GET", path: "/api/sites" },
    ],
  },
  ...(["member", "viewer"] as const).map((role): Scenario => ({
    name: `accounts: site-only ${role} access`,
    site: { hostnames: [], timezone: "UTC" },
    sites: [{ id: "alpha", name: "Alpha", timezone: "UTC", hostnames: ["alpha.example"] }, { id: "beta", name: "Beta", timezone: "UTC", hostnames: ["beta.example"] }],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, secret: "conformance-secret" },
    steps: [
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
      post("/api/people", { email: "missing@example.com", role }, { "content-type": "application/json" }),
      post("/api/people", { email: "bad@example.com", role: "admin", site: "alpha" }, { "content-type": "application/json" }),
      post("/api/people", { email: "bad@example.com", role, site: "missing" }, { "content-type": "application/json" }),
      { ...post("/api/people", { email: `${role}@example.com`, role, site: "alpha" }, { "content-type": "application/json" }), capture: { invite: "invite.id" } },
      { ...post("/api/invites/{{invite}}/resend", {}, { "content-type": "application/json" }), capture: { code: "link~code=([^&]+)" } },
      { method: "GET", path: "/invite?code={{code}}", jar: role, look: ["alpha only"] },
      { method: "POST", path: "/invite", jar: role, form: { code: "{{code}}", password: "another long password", again: "another long password" } },
      { method: "GET", path: "/api/account", jar: role, capture: { user: "account.id" } },
      patch("/api/people/{{user}}", { role: "admin" }, { "content-type": "application/json" }),
      { method: "GET", path: "/api/sites", jar: role, headers: { authorization: "Bearer invalid-token" } },
      { method: "GET", path: "/api/stats?site=beta", jar: role, headers: { authorization: "Bearer invalid-token" } },
      ...["/api/sites", "/api/sites?site=beta", "/api/stats?period=today&compare=off", "/api/stats?site=beta&period=today", "/api/people", "/api/tokens", "/api/check", "/api/observe-key"].map((path): Step => ({ method: "GET", path, jar: role })),
      ...["/api/sites", "/api/people", "/api/tokens", "/api/mail/test", "/api/observe"].map((path): Step => ({ ...post(path, {}, { "content-type": "application/json" }), jar: role })),
      { ...post("/api/goals?site=beta", { name: "Cross site", kind: "event", match: "Signup" }, { "content-type": "application/json" }), jar: role },
      { ...post("/api/goals?site=alpha", { name: "Signup", kind: "event", match: "Signup" }, { "content-type": "application/json" }), jar: role },
      { ...post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sites", arguments: {} } }, { "content-type": "application/json" }), jar: role },
    ],
  })),
  {
    name: "accounts: setup, signing in, people, roles, and two-factor",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, secret: "conformance-secret" },
    upstream: [{ url: "https://hooks.example.net/", status: 200, body: "" }],
    steps: [
      // Before the first account, everything leads to setup, which asks for the app's token.
      { method: "GET", path: "/" },
      { method: "GET", path: "/login" },
      { method: "GET", path: "/setup", look: ["RUNLIGHT_TOKEN", 'name="email"'] },
      // Even before setup, and signed out, the email logo is served.
      { method: "GET", path: "/logo.png", look: ["PNG"] },
      { method: "GET", path: "/api/stats?period=today" },
      { method: "GET", path: "/api/account" },
      { method: "POST", path: "/setup", form: { code: "wrong", email: OWNER.email, password: OWNER.password, again: OWNER.password }, look: ["That is not this app", 'value="owner@example.com"'] },
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: "something else" }, look: ["The two passwords are not the same."] },
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: "short", again: "short" }, look: ["10 characters"] },
      { method: "POST", path: "/setup", form: { code: "conformance", email: "not an email", password: OWNER.password, again: OWNER.password } },
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
      { method: "GET", path: "/setup" },
      { method: "GET", path: "/api/account", capture: { ownerId: "account.id" } },
      { method: "GET", path: "/api/stats?period=today&compare=off" },
      { method: "GET", path: "/", look: ["data-accounts", 'data-sign-out="/runlight/logout"', 'data-sign-in="/runlight/login"'] },
      { method: "GET", path: "/auth.css" },
      { method: "GET", path: "/auth.js" },
      // The bearer token still has full access beside the sign-ins.
      { method: "GET", path: "/api/stats?period=today&compare=off", headers: auth, jar: false },
      // Signing out, and signing in again.
      { method: "GET", path: "/logout" },
      { method: "GET", path: "/api/account" },
      { method: "GET", path: "/" },
      { method: "GET", path: "/?site=default&period=7d" },
      { method: "GET", path: "/login?next=//evil.example/", look: ['name="next" value="/runlight/"'] },
      { method: "GET", path: "/login?next=/..//evil.example/", look: ['name="next" value="/runlight/"'] },
      // A session cookie that is not valid percent-encoding is signed out, not an error.
      { method: "GET", path: "/api/account", jar: false, headers: { cookie: "runlight_session=%E0%A4%A" } },
      { method: "GET", path: "/", jar: false, headers: { cookie: "runlight_session=%" } },
      { method: "GET", path: "/login?next=/runlight/?site=default", look: ['name="next" value="/runlight/?site=default"'] },
      signIn(OWNER.email, "wrong password"),
      signIn("nobody@example.com", OWNER.password),
      signIn(OWNER.email, OWNER.password, { next: "/runlight/?site=default" }),
      { method: "GET", path: "/api/account" },
      // People: invites by role, each with a link to pass on, and emailed once there is a mail service.
      { method: "GET", path: "/api/people" },
      post("/api/people", { allSites: true, email: "x@example.com", role: "owner" }, { "content-type": "application/json" }),
      post("/api/people", { allSites: true, email: "not an email", role: "member" }, { "content-type": "application/json" }),
      post("/api/people", { allSites: true, email: OWNER.email, role: "admin" }, { "content-type": "application/json" }),
      post("/api/people", { allSites: true, email: "x@example.com", role: "member" }, { "content-type": "text/plain" }),
      { ...post("/api/people", { allSites: true, email: "Member@Example.com", role: "member" }, { "content-type": "application/json" }), capture: { memberCode: "link~code=([^&]+)" } },
      later(1000, { ...post("/api/people", { allSites: true, email: "admin@example.com", role: "admin" }, { "content-type": "application/json" }), capture: { adminInvite: "invite.id" } }),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/invites", from: "runlight@example.com" }, { "content-type": "application/json" }),
      // A report's links go to this dashboard at the address the request came to, never one the body names.
      { ...post("/api/reports", { email: "owner@example.com", origin: "https://evil.example/phish" }, { "content-type": "application/json" }), capture: { ownReport: "report.id" } },
      post("/api/reports/{{ownReport}}/send", undefined, { "content-type": "application/json" }),
      del("/api/reports/{{ownReport}}", {}),
      later(1000,{ ...post("/api/people", { allSites: true, email: "viewer@example.com", role: "viewer" }, { "content-type": "application/json" }), capture: { viewerCode: "link~code=([^&]+)" } }),
      // A new link replaces the old one, whose invite is gone.
      later(1000, { ...post("/api/invites/{{adminInvite}}/resend", {}, { "content-type": "application/json" }), capture: { adminInvite2: "invite.id" } }),
      post("/api/invites/{{adminInvite}}/resend", {}, { "content-type": "application/json" }),
      del("/api/invites/{{adminInvite}}", {}),
      del("/api/invites/{{adminInvite2}}", {}),
      del("/api/invites/{{adminInvite2}}", {}),
      { method: "GET", path: "/api/people" },
      // Accepting an invite in another browser.
      { method: "GET", path: "/invite?code={{memberCode}}", jar: "member", look: ["member@example.com", "as a member"] },
      { method: "GET", path: "/invite?code=nope", jar: "member", look: ["This invite no longer works"] },
      { method: "POST", path: "/invite", jar: "member", form: { code: "{{memberCode}}", password: "member password 1", again: "member password 2" } },
      { method: "POST", path: "/invite", jar: "member", form: { code: "{{memberCode}}", password: "short", again: "short" } },
      { method: "POST", path: "/invite", jar: "member", form: { code: "{{memberCode}}", password: "member password 1", again: "member password 1" } },
      { method: "POST", path: "/invite", jar: "member", form: { code: "{{memberCode}}", password: "member password 1", again: "member password 1" } },
      { method: "GET", path: "/api/account", jar: "member", capture: { memberId: "account.id" } },
      // A member changes things, but not people or the install-wide controls.
      { ...post("/api/goals", { name: "From a member", kind: "event", match: "M" }, { "content-type": "application/json" }), jar: "member" },
      { ...put("/api/mail", { service: "webhook", url: "https://hooks.example.net/", from: "a@example.com" }, { "content-type": "application/json" }), jar: "member" },
      { ...put("/api/assistant", { provider: "openai", key: "x" }, { "content-type": "application/json" }), jar: "member" },
      { ...del("/api/sites/default", {}), jar: "member" },
      { method: "GET", path: "/api/people", jar: "member" },
      { method: "GET", path: "/api/mail", jar: "member" },
      { method: "GET", path: "/api/assistant", jar: "member" },
      // A viewer reads and changes nothing.
      { advance: 1000, method: "POST", path: "/invite", jar: "viewer", form: { code: "{{viewerCode}}", password: "viewer password 1", again: "viewer password 1" } },
      { method: "GET", path: "/api/account", jar: "viewer", capture: { viewerId: "account.id" } },
      { method: "GET", path: "/api/stats?period=today&compare=off", jar: "viewer" },
      { method: "GET", path: "/api/sites", jar: "viewer" },
      { ...post("/api/goals", { name: "From a viewer", kind: "event", match: "V" }, { "content-type": "application/json" }), jar: "viewer" },
      { ...post("/api/tokens", { name: "Viewer token" }, { "content-type": "application/json" }), jar: "viewer" },
      { method: "GET", path: "/api/tokens", jar: "viewer" },
      { method: "GET", path: "/api/assistant", jar: "viewer" },
      { ...post("/api/assistant/chat", { messages: [{ role: "user", content: "Hi" }] }, { "content-type": "application/json" }), jar: "viewer" },
      { method: "GET", path: "/api/people", jar: "viewer" },
      // OAuth with accounts: someone signed out goes to sign in, and a viewer may not connect an app.
      { method: "POST", path: "/oauth/register", jar: false, headers: { "content-type": "application/json" }, body: { client_name: "Claude", redirect_uris: [CALLBACK] }, capture: { client: "client_id" } },
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256&decision=allow`, jar: false },
      { method: "GET", path: `/oauth/authorize?response_type=code&client_id={{client}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`, jar: "viewer", look: ["Ask an owner to connect this"] },
      // Changing roles and removing people.
      patch("/api/people/{{memberId}}", { role: "admin" }, { "content-type": "application/json" }),
      // An admin made a member again takes back the invites they sent.
      { ...post("/api/people", { allSites: true, email: "guest@example.com", role: "viewer" }, { "content-type": "application/json" }), jar: "member", capture: { guestCode: "link~code=([^&]+)" } },
      patch("/api/people/{{memberId}}", { role: "member" }, { "content-type": "application/json" }),
      { method: "GET", path: "/invite?code={{guestCode}}", jar: "guest", look: ["This invite no longer works"] },
      { method: "POST", path: "/invite", jar: "guest", form: { code: "{{guestCode}}", password: "guest password 1", again: "guest password 1" } },
      patch("/api/people/{{memberId}}", { role: "admin" }, { "content-type": "application/json" }),
      patch("/api/people/{{memberId}}", { role: "owner" }, { "content-type": "application/json" }),
      patch("/api/people/{{ownerId}}", { role: "admin" }, { "content-type": "application/json" }),
      del("/api/people/{{ownerId}}", {}),
      patch("/api/people/aaaaaaaaaaaaaaaaaaaaaaaa", { role: "member" }, { "content-type": "application/json" }),
      { method: "GET", path: "/api/account", jar: "member" },
      // Two-factor for the owner: start with the password, confirm with a code, then sign in with codes.
      post("/api/account/2fa/start", { password: "wrong" }, { "content-type": "application/json" }),
      { ...post("/api/account/2fa/start", { password: OWNER.password }, { "content-type": "application/json" }), capture: { totp: "secret" } },
      post("/api/account/2fa/confirm", { code: "abcdef" }, { "content-type": "application/json" }),
      post("/api/account/2fa/confirm", { code: "{{totp:totp}}" }, { "content-type": "application/json" }),
      { method: "GET", path: "/api/account" },
      { ...post("/api/account/2fa/recovery", { password: OWNER.password }, { "content-type": "application/json" }), capture: { recovery: "recovery.0" } },
      post("/api/account/2fa/nothing", { password: OWNER.password }, { "content-type": "application/json" }),
      { method: "GET", path: "/logout" },
      { ...signIn(OWNER.email, OWNER.password), look: ["Enter your code"], capture: { pending: 'text~name="pending" value="([^"]+)"' } },
      { method: "POST", path: "/login/code", form: { pending: "{{pending}}", code: "abcdef", next: "/runlight/" }, look: ["That code is not right."] },
      later(30_000, { method: "POST", path: "/login/code", form: { pending: "{{pending}}", code: "{{totp:totp}}", next: "/runlight/" } }),
      { method: "GET", path: "/api/account" },
      { method: "GET", path: "/logout" },
      { ...signIn(OWNER.email, OWNER.password), capture: { pending: 'text~name="pending" value="([^"]+)"' } },
      { method: "POST", path: "/login/code", form: { pending: "{{pending}}", code: "{{recovery}}" } },
      { method: "GET", path: "/api/account" },
      { method: "POST", path: "/login/code", jar: false, form: { pending: "nope", code: "123456", next: "/runlight/?site=default" } },
      { method: "GET", path: "/login/link?ticket=nope", jar: false },
      post("/api/account/2fa/disable", { password: OWNER.password }, { "content-type": "application/json" }),
      post("/api/account/2fa/recovery", { password: OWNER.password }, { "content-type": "application/json" }),
      // Turning off someone else's two-factor, and handing over ownership.
      { ...post("/api/account/2fa/start", { password: "member password 1" }, { "content-type": "application/json" }), jar: "member", capture: { memberTotp: "secret" } },
      { ...post("/api/account/2fa/confirm", { code: "{{totp:memberTotp}}" }, { "content-type": "application/json" }), jar: "member" },
      call("DELETE", "/api/people/{{memberId}}/2fa", { password: "wrong" }, { "content-type": "application/json" }),
      call("DELETE", "/api/people/{{memberId}}/2fa", { password: OWNER.password }, { "content-type": "application/json" }),
      { method: "GET", path: "/api/people" },
      post("/api/people/{{memberId}}/owner", { password: OWNER.password }, { "content-type": "application/json" }),
      post("/api/people/{{memberId}}/owner", { password: OWNER.password }, { "content-type": "application/json" }),
      // The account's password: the current one first, then a new one long enough.
      post("/api/account/password", { current: "wrong", next: "a new password here" }, { "content-type": "application/json" }),
      post("/api/account/password", { current: OWNER.password, next: "short" }, { "content-type": "application/json" }),
      post("/api/account/password", { current: OWNER.password, next: "a new password here" }, { "content-type": "application/json" }),
      post("/api/account/password", { current: OWNER.password, next: "a new password here" }, { "content-type": "text/plain" }),
      del("/api/people/{{viewerId}}", {}),
      { method: "GET", path: "/api/account", jar: "viewer" },
      // Turning off someone's two-factor ended their sessions too.
      { method: "GET", path: "/api/account", jar: "member" },
      // Ten wrong passwords from one address, and the next try waits.
      ...Array.from({ length: 10 }, () => ({ ...signIn("member@example.com", "wrong password", {}, "guesser"), headers: { "x-forwarded-for": "192.0.2.99" } })),
      { ...signIn("member@example.com", "member password 1", {}, "guesser"), headers: { "x-forwarded-for": "192.0.2.99" }, look: ["Too many tries"] },
      { ...signIn("member@example.com", "member password 1", {}, "guesser"), headers: { "x-forwarded-for": "192.0.2.100" } },
    ],
  },
  {
    name: "accounts: past an account's limit, every account answers alike",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, secret: "conformance-secret" },
    steps: [
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
      { ...post("/api/account/2fa/start", { password: OWNER.password }, { "content-type": "application/json" }), capture: { totp: "secret" } },
      post("/api/account/2fa/confirm", { code: "{{totp:totp}}" }, { "content-type": "application/json" }),
      { method: "GET", path: "/logout" },
      // Fifty wrong passwords from fifty addresses hold an account up, and an email with no account the same way.
      ...Array.from({ length: 50 }, (_, i) => ({ ...signIn(OWNER.email, "wrong password", {}, "guesser"), headers: { "x-forwarded-for": `203.0.113.${i}` } })),
      ...Array.from({ length: 50 }, (_, i) => ({ ...signIn("nobody@example.com", "wrong password", {}, "guesser"), headers: { "x-forwarded-for": `203.0.114.${i}` } })),
      // Then the account with two-factor and the email with none answer alike, so neither says which is which.
      { ...signIn(OWNER.email, "wrong password", {}, "guesser"), headers: { "x-forwarded-for": "203.0.113.200" }, look: ["Too many tries"] },
      { ...signIn("nobody@example.com", "wrong password", {}, "guesser"), headers: { "x-forwarded-for": "203.0.114.200" }, look: ["Too many tries"] },
      // With no mail service to send a sign-in link, the owner's right password waits too, then gets in.
      { ...signIn(OWNER.email, OWNER.password, {}, "owner"), headers: { "x-forwarded-for": "192.0.2.77" }, look: ["Too many tries"] },
      later(16 * 60_000, { ...signIn(OWNER.email, OWNER.password, {}, "owner"), headers: { "x-forwarded-for": "192.0.2.77" }, capture: { pending: 'text~name="pending" value="([^"]+)"' } }),
      { method: "POST", path: "/login/code", jar: "owner", form: { pending: "{{pending}}", code: "{{totp:totp}}", next: "/runlight/" } },
      { method: "GET", path: "/api/account", jar: "owner" },
      // One address trying thirty made-up emails waits, whichever email comes next.
      ...Array.from({ length: 30 }, (_, i) => ({ ...signIn(`nobody${i}@example.com`, "wrong password", {}, "sprayer"), headers: { "x-forwarded-for": "198.51.100.1" } })),
      { ...signIn("someone@example.com", "wrong password", {}, "sprayer"), headers: { "x-forwarded-for": "198.51.100.1" }, look: ["Too many tries"] },
      { ...signIn("someone@example.com", "wrong password", {}, "sprayer"), headers: { "x-forwarded-for": "198.51.100.2" } },
    ],
  },
];

const MAIL: Scenario[] = [
  {
    name: "mail settings, email reports, and unsubscribing",
    site: { hostnames: ["example.com"], timezone: "Europe/London" },
    // Monday 28 September 2026.
    start: Date.UTC(2026, 8, 28, 9, 0),
    token: "conformance",
    options: { secret: "conformance-secret", origin: "https://stats.example.com" },
    upstream: [
      { url: "https://hooks.example.net/fail", status: 500, body: "nope" },
      { url: "https://hooks.example.net/", status: 200, body: "" },
      { url: "https://api.resend.com/emails", status: 200, body: { id: "re_1" } },
      { url: "https://api.postmarkapp.com/email", status: 422, body: { ErrorCode: 300, Message: "Invalid From address" } },
    ],
    steps: [
      hit({ k: "pageview", u: "https://example.com/", r: "https://www.google.com/", i: "a1" }, "203.0.113.1"),
      later(DAY, hit({ k: "pageview", u: "https://example.com/pricing", i: "b1" }, "203.0.113.2", IPHONE)),
      later(DAY, hit({ k: "pageview", u: "https://example.com/blog", r: "https://news.ycombinator.com/", i: "c1" }, "203.0.113.3")),
      // Wednesday 7 October.
      later(7 * DAY, get("/api/mail")),
      post("/api/mail/test", { to: "nope" }),
      post("/api/mail/test", { to: "me@example.com" }),
      put("/api/mail", { service: "pigeon", from: "r@example.com" }),
      put("/api/mail", { service: "webhook", url: "http://hooks.example.net/", from: "r@example.com" }),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/runlight", from: "not an address" }),
      put("/api/mail", { service: "resend", from: "r@example.com" }),
      put("/api/mail", { service: "smtp", host: "smtp.example.com", port: "587", security: "pigeon", from: "r@example.com" }),
      put("/api/mail", { service: "smtp", host: "smtp.example.com", port: "70000", security: "starttls", from: "r@example.com" }),
      put("/api/mail", { service: "smtp", host: "169.254.169.254", port: "25", security: "none", from: "r@example.com" }),
      put("/api/mail", { service: "webhook", url: "https://", from: "r@example.com" }),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/runlight", secret: "whsec", from: "reports@example.com", fromName: "Runlight" }),
      get("/api/mail"),
      // A blank secret keeps the saved one while the address stays the same.
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/runlight", from: "reports@example.com", fromName: "Runlight" }),
      post("/api/mail/test", { to: "me@example.com", lang: "fr" }),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/fail", from: "reports@example.com" }),
      get("/api/mail"),
      post("/api/mail/test", { to: "me@example.com" }),
      put("/api/mail", { service: "postmark", serverToken: "pm-token", from: "reports@example.com" }),
      post("/api/mail/test", { to: "me@example.com" }),
      // Basic auth sends a key's UTF-8 bytes, whatever its characters.
      put("/api/mail", { service: "mailgun", domain: "mg.example.com", apiKey: "ключ", region: "eu", from: "reports@example.com" }),
      post("/api/mail/test", { to: "me@example.com" }),
      put("/api/mail", { service: "resend", apiKey: "re_key", from: "reports@example.com", fromName: "Example stats" }),
      post("/api/mail/test", { to: "me@example.com", lang: "de" }),
      get("/api/mail"),
      // Reports: one per address and frequency, a sample at most once a minute, and the first weekly one on Monday.
      post("/api/reports", { email: "nope" }),
      { ...post("/api/reports", { email: "Me@Example.com", frequency: "weekly", lang: "fr", origin: "https://ignored.example" }), capture: { weekly: "report.id" } },
      post("/api/reports", { email: "me@example.com", frequency: "weekly" }),
      later(1000, { ...post("/api/reports", { email: "me@example.com", frequency: "monthly", lang: "xx" }), capture: { monthly: "report.id" } }),
      get("/api/reports"),
      // A hub's reports, now that this install knows its own address, and its samples, one every ten minutes for the site.
      { ...post("/api/tokens", { name: "Hub", site: "default", scope: "manage" }), capture: { hub: "secret" } },
      later(1000, { ...post("/api/reports", { email: "hub@example.com", frequency: "monthly" }, asJson("{{hub}}")), capture: { hubReport: "report.id" } }),
      post("/api/reports/{{hubReport}}/send", undefined, asJson("{{hub}}")),
      later(5 * MINUTE, post("/api/reports/{{weekly}}/send", undefined, asJson("{{hub}}"))),
      post("/api/link-domains", { domain: "stats.example.com" }, asJson("{{hub}}")),
      del("/api/reports/{{hubReport}}", as("{{hub}}")),
      { ...post("/api/reports/{{weekly}}/send"), capture: { unsubscribe: "fetched~/unsubscribe/([a-f0-9]{32})" } },
      post("/api/reports/{{weekly}}/send"),
      later(MINUTE, post("/api/reports/{{monthly}}/send")),
      post("/api/reports/aaaaaaaaaaaaaaaaaaaaaaaa/send"),
      get("/api/reports/{{weekly}}"),
      put("/api/reports", {}),
      { method: "POST", path: "/api/check", headers: json },
      // Monday 12 October, 8am in London: the weekly report is due, once.
      later(4 * DAY + 22 * HOUR, { method: "POST", path: "/api/check", headers: json }),
      { method: "POST", path: "/api/check", headers: json },
      // Unsubscribing takes a button, so a link scanner changes nothing.
      { method: "GET", path: "/unsubscribe/{{unsubscribe}}", look: ['lang="fr"', 'method="post"', "me@example.com"] },
      { method: "POST", path: "/unsubscribe/{{unsubscribe}}/", look: ['lang="fr"', "me@example.com"] },
      { method: "GET", path: "/unsubscribe/{{unsubscribe}}" },
      { method: "GET", path: "/unsubscribe/nope", look: ['lang="en"'] },
      get("/api/reports"),
      del("/api/reports/{{monthly}}"),
      del("/api/reports/{{monthly}}"),
      del("/api/mail"),
      get("/api/mail"),
      { method: "PATCH", path: "/api/mail", headers: json, body: {} },
    ],
  },
];

MAIL.push(
  {
    name: "the app's own mailer, and the mail services Settings offers",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    options: { secret: "conformance-secret", appMailer: { via: "WordPress (WP Mail SMTP)", from: "wordpress@example.com", fromName: "Example blog" }, mailServices: ["webhook", "resend"] },
    upstream: [{ url: "https://hooks.example.net/", status: 200, body: "" }],
    steps: [
      // The app's mailer sends until a service is saved, and only the services offered are listed, in their usual order.
      get("/api/mail"),
      post("/api/mail/test", { to: "me@example.com" }),
      post("/api/mail/test", { to: "me@example.com", lang: "de" }),
      // A service not offered here cannot be saved; one that is takes the app's mailer's place.
      put("/api/mail", { service: "smtp", host: "smtp.example.com", port: "587", security: "starttls", from: "r@example.com" }),
      put("/api/mail", { service: "pigeon", from: "r@example.com" }),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/runlight", secret: "whsec", from: "reports@example.com" }),
      get("/api/mail"),
      post("/api/mail/test", { to: "me@example.com" }),
      // Removing it goes back to the app's mailer, and a service saved after that keeps no secret from before.
      del("/api/mail"),
      get("/api/mail"),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/runlight", from: "reports@example.com" }),
      get("/api/mail"),
    ],
  },
  {
    name: "an app's own mailer that fails",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    options: { appMailer: { via: "Drupal", from: "site@example.com", fail: "SMTP connect() failed" } },
    // A test that failed gives its minute back, so it can be tried again at once.
    steps: [get("/api/mail"), post("/api/mail/test", { to: "me@example.com" }), post("/api/mail/test", { to: "me@example.com" })],
  },
  {
    name: "test emails and samples: a minute apart, a sample's minute for the whole site, and 20 an hour",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    options: { secret: "conformance-secret", origin: "https://stats.example.com", appMailer: { via: "WordPress", from: "wordpress@example.com" } },
    steps: [
      // The install's tests: one a minute, and 20 in an hour, then none until the first is an hour old.
      post("/api/mail/test", { to: "me@example.com" }),
      post("/api/mail/test", { to: "me@example.com" }),
      ...Array.from({ length: 19 }, () => later(MINUTE, post("/api/mail/test", { to: "me@example.com" }))),
      later(MINUTE, post("/api/mail/test", { to: "me@example.com" })),
      // A site's samples: one a minute whichever report, so one deleted and added again waits too.
      { ...post("/api/reports?site=blog", { email: "a@example.com", frequency: "weekly" }), capture: { a: "report.id" } },
      { ...post("/api/reports?site=blog", { email: "b@example.com", frequency: "weekly" }), capture: { b: "report.id" } },
      { ...post("/api/reports?site=shop", { email: "c@example.com", frequency: "weekly" }), capture: { c: "report.id" } },
      post("/api/reports/{{a}}/send?site=blog"),
      post("/api/reports/{{b}}/send?site=blog"),
      del("/api/reports/{{a}}?site=blog"),
      { ...post("/api/reports?site=blog", { email: "a@example.com", frequency: "weekly" }), capture: { a: "report.id" } },
      post("/api/reports/{{a}}/send?site=blog"),
      post("/api/reports/{{c}}/send?site=shop"),
      // And 20 in an hour for the site, while another site sends its own.
      ...Array.from({ length: 19 }, (_, i) => later(MINUTE, post(`/api/reports/{{${i % 2 ? "a" : "b"}}}/send?site=blog`))),
      later(MINUTE, post("/api/reports/{{b}}/send?site=blog")),
      post("/api/reports/{{c}}/send?site=shop"),
      later(HOUR, post("/api/reports/{{b}}/send?site=blog")),
      post("/api/mail/test", { to: "me@example.com" }),
    ],
  },
);

const INSTALL = "https://install.example.net/runlight";
const HUB = "https://hub.example.net/runlight";

const SITES: Scenario[] = [
  {
    // A connected site's names are another site's too: someone who reaches one site only cannot put short links on them.
    name: "a link domain under a site another install counts",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { managedSites: true, secret: "conformance-secret", origin: "https://stats.example.com" },
    upstream: [
      { url: `${INSTALL}/api/sites`, body: { sites: [{ id: "blog", name: "Blog", timezone: "Europe/Paris", hostnames: ["blog.example.net"], lastSeen: null, retentionMonths: 12 }] } },
      { url: `${INSTALL}/api/token`, body: { scope: "manage", site: "blog" } },
    ],
    steps: [
      post("/api/sites", { name: "Example", hostnames: ["example.com"] }),
      later(1000, post("/api/sites", { name: "Their blog", remote: { url: INSTALL, token: "rl_installtoken000000000000" } })),
      { ...post("/api/tokens", { name: "Hub", scope: "manage", site: "example.com" }), capture: { hub: "secret" } },
      post("/api/link-domains?site=example.com", { domain: "go.blog.example.net" }, asJson("{{hub}}")),
      // The owner reaches every site.
      post("/api/link-domains?site=example.com", { domain: "go.blog.example.net" }),
    ],
  },
  {
    name: "sites managed in the dashboard, and sites counted by another install",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { managedSites: true, secret: "conformance-secret" },
    upstream: [
      { method: "PATCH", url: `${INSTALL}/api/sites/blog`, body: { site: { id: "blog", name: "Blog", timezone: "Europe/Paris", hostnames: ["blog.example.net"] } } },
      { url: `${INSTALL}/api/sites`, body: { sites: [{ id: "blog", name: "Blog", timezone: "Europe/Paris", hostnames: ["blog.example.net"], lastSeen: Date.UTC(2026, 9, 5, 12, 0), retentionMonths: 12 }] } },
      { method: "DELETE", url: `${INSTALL}/api/token`, body: { ok: true } },
      { url: `${INSTALL}/api/token`, body: { scope: "manage", site: "blog" } },
      { url: `${INSTALL}/api/stats`, body: { site: "blog", stats: { visitors: 3, visits: 4 } } },
      { method: "POST", url: `${INSTALL}/api/goals`, status: 201, body: { goal: { name: "Hub goal" } } },
      { url: `${INSTALL}/api/breakdown`, status: 400, body: { error: 'Unknown dimension "nope"', code: "unknown_dimension", params: { dimension: "nope", extra: 5 } } },
      { url: `${INSTALL}/api/series`, status: 401, body: { error: "Unauthorized" } },
      { url: `${INSTALL}/api/rhythm`, status: 302, headers: { location: "https://elsewhere.example/" } },
      { url: `${INSTALL}/api/export`, headers: { "content-type": "text/csv", "content-disposition": 'attachment; filename="blog.csv"' }, body: "a,b\r\n1,2\r\n" },
      { url: "https://refuse.example.net/runlight/api/sites", status: 401, body: { error: "Unauthorized" } },
      { url: "https://notrl.example.net/runlight/api/sites", body: { hello: "world" } },
      { url: `${HUB}/.well-known/oauth-authorization-server`, body: { authorization_endpoint: `${HUB}/oauth/authorize`, token_endpoint: `${HUB}/oauth/token`, registration_endpoint: `${HUB}/oauth/register`, scopes_supported: ["read", "manage"] } },
      { method: "POST", url: `${HUB}/oauth/register`, status: 201, body: { client_id: "hub-client" } },
      { method: "POST", url: `${HUB}/oauth/token`, body: { access_token: "rl_hubtoken0000000000000000", token_type: "Bearer", scope: "manage", site: "shop" } },
      { url: `${HUB}/api/sites`, body: { sites: [{ id: "shop", name: "Shop", timezone: "UTC", hostnames: ["shop.example.net"], lastSeen: null, retentionMonths: null }] } },
      { url: `${HUB}/api/token`, body: { scope: "manage", site: "shop" } },
      { url: "https://old.example.net/runlight/.well-known/oauth-authorization-server", body: { authorization_endpoint: "https://old.example.net/runlight/oauth/authorize", token_endpoint: "https://old.example.net/runlight/oauth/token", registration_endpoint: "https://old.example.net/runlight/oauth/register", scopes_supported: ["read"] } },
      { url: "https://steer.example.net/runlight/.well-known/oauth-authorization-server", body: { authorization_endpoint: "https://steer.example.net/runlight/oauth/authorize", token_endpoint: "https://elsewhere.example/token", registration_endpoint: "https://steer.example.net/runlight/oauth/register", scopes_supported: ["read", "manage"] } },
    ],
    steps: [
      get("/api/sites"),
      get("/api/stats?period=today"),
      hit({ k: "pageview", u: "https://example.com/", i: "a1" }, "203.0.113.1"),
      post("/api/sites", {}),
      post("/api/sites", { hostnames: "not a domain!" }),
      post("/api/sites", { hostnames: ["example.com"], timezone: "Mars/Base" }),
      post("/api/sites", { hostnames: ["example.com"], name: "n".repeat(81) }),
      post("/api/sites", { name: "Example", hostnames: "https://www.example.com/path, blog.example.com", timezone: "Europe/Paris" }),
      later(1000, post("/api/sites", { hostnames: ["blog.example.com"] })),
      later(1000, post("/api/sites", { hostnames: ["localhost"] })),
      hit({ k: "pageview", u: "https://www.example.com/", r: "https://www.google.com/", i: "a2" }, "203.0.113.2"),
      hit({ k: "pageview", u: "https://blog.example.com/post", i: "a3" }, "203.0.113.3"),
      get("/api/sites"),
      get("/api/stats?site=example.com&period=today&compare=off"),
      get("/api/stats?period=today&compare=off"),
      patch("/api/sites/example.com", { hostnames: ["example.com", "example.org"] }),
      patch("/api/sites/example.com", { hostnames: ["localhost"] }),
      // A refused domain leaves every other field as it was, retention and timezone included.
      patch("/api/sites/example.com", { retentionMonths: 12, timezone: "Asia/Tokyo", name: "Not saved", hostnames: ["localhost"] }),
      get("/api/sites"),
      patch("/api/sites/example.com", { name: "" }),
      patch("/api/sites/example.com", { timezone: "Nowhere/Land" }),
      patch("/api/sites/example.com", { retentionMonths: 7 }),
      patch("/api/sites/example.com", { name: "Example site", timezone: "UTC", retentionMonths: 6 }),
      patch("/api/sites/nope", { name: "Nobody" }),
      // Connecting a site counted by another install, with a token made there.
      post("/api/sites", { remote: { url: "ftp://install.example.net", token: "rl_x" } }),
      post("/api/sites", { remote: { url: INSTALL, token: "" } }),
      post("/api/sites", { remote: { url: "https://down.example.net/runlight", token: "rl_x" } }),
      post("/api/sites", { remote: { url: "https://refuse.example.net/runlight", token: "rl_x" } }),
      post("/api/sites", { remote: { url: "https://notrl.example.net/runlight", token: "rl_x" } }),
      later(1000, post("/api/sites", { name: "Their blog", remote: { url: `${INSTALL}/`, token: "rl_installtoken000000000000" } })),
      later(MINUTE, get("/api/sites")),
      get("/api/stats?site=blog.example.net&period=today"),
      post("/api/goals?site=blog.example.net", { name: "Hub goal", kind: "event", match: "Hub" }),
      get("/api/breakdown?site=blog.example.net&period=today&dimension=nope"),
      get("/api/series?site=blog.example.net&period=today"),
      get("/api/rhythm?site=blog.example.net&period=today"),
      get("/api/realtime?site=blog.example.net"),
      get("/api/export?site=blog.example.net&period=today"),
      post("/api/import/csv/visits?site=blog.example.net", { rows: [] }),
      post("/api/links?site=blog.example.net", { url: "https://example.org/", slug: "x" }),
      hit({ k: "pageview", u: "https://blog.example.net/", i: "r1" }, "203.0.113.4"),
      patch("/api/sites/blog.example.net", { retentionMonths: 12, name: "Blog over there" }),
      // Connecting through the other install's consent page, so nobody copies a token.
      post("/api/sites/connect", { url: "javascript:alert(1)" }),
      post("/api/sites/connect", { url: "https://[" }),
      post("/api/sites/connect", { url: "https://down.example.net/runlight" }),
      post("/api/sites/connect", { url: "https://old.example.net/runlight" }),
      post("/api/sites/connect", { url: "https://steer.example.net/runlight" }),
      { ...post("/api/sites/connect", { url: HUB, site: "shop" }), capture: { state: "authorize~state=([a-f0-9]{32})" } },
      get("/api/sites/connect/done?state={{state}}&code=abc"),
      get("/api/sites/connect/done?state={{state}}&code=abc"),
      { ...post("/api/sites/connect", { url: HUB }), capture: { state2: "authorize~state=([a-f0-9]{32})" } },
      get("/api/sites/connect/done?state={{state2}}&error=access_denied"),
      { ...post("/api/sites/connect", { url: HUB }), capture: { state3: "authorize~state=([a-f0-9]{32})" } },
      get("/api/sites/connect/done?state={{state3}}&error=server_error&error_description=Broken"),
      { method: "GET", path: "/api/sites/connect/done?state=nope" },
      later(MINUTE, get("/api/sites")),
      // Deleting: a connected site's token there is deleted too.
      del("/api/sites/blog.example.net"),
      del("/api/sites/shop.example.net"),
      del("/api/sites/localhost"),
      del("/api/sites/localhost"),
      get("/api/sites"),
      { method: "GET", path: "/s.js", look: ['"__RUNLIGHT_RULES__"', "{}"] },
    ],
  },
  {
    name: "sites set in code: names, timezones, and retention",
    site: { hostnames: ["example.com"], timezone: "Europe/London" },
    start: Date.UTC(2026, 1, 1, 12, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/old", i: "a1" }, "203.0.113.1"),
      later(Date.UTC(2026, 9, 7, 12, 0) - Date.UTC(2026, 1, 1, 12, 0), hit({ k: "pageview", u: "https://example.com/new", i: "b1" }, "203.0.113.2")),
      get("/api/sites"),
      get("/api/stats?period=all&compare=off"),
      patch("/api/sites/default", { name: "Example", timezone: "America/Chicago", hostnames: ["elsewhere.example"] }),
      get("/api/sites"),
      patch("/api/sites/default", { name: "x".repeat(81) }),
      patch("/api/sites/default", { retentionMonths: "6" }),
      get("/api/sites"),
      get("/api/stats?period=all&compare=off"),
      get("/api/breakdown?period=all&dimension=page"),
      patch("/api/sites/default", { retentionMonths: null }),
      get("/api/sites"),
      patch("/api/sites/nope", { name: "Nobody" }),
      post("/api/sites", { hostnames: ["example.org"] }),
      del("/api/sites/default"),
      post("/api/sites/connect", { url: "https://example.org/runlight" }),
      { method: "PATCH", path: "/api/sites/default", headers: { ...auth, "content-type": "text/plain" }, body: "{}" },
    ],
  },
];

const IMPORTS: Scenario[] = [
  {
    name: "imports: visits from CSV and Umami, and links from Dub",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    upstream: [
      { url: "https://umami.example.net/api/auth/login", body: { token: "umami-session" } },
      { url: `https://umami.example.net/api/websites/w1/events?startAt=${Date.UTC(2026, 9, 5)}&`, body: { data: [
        { sessionId: "s1", createdAt: "2026-10-05T09:00:00Z", hostname: "example.com", urlPath: "/from-umami", urlQuery: "utm_source=old", referrerDomain: "duckduckgo.com", pageTitle: "Old page", eventType: 1, country: "NL", city: "Amsterdam", device: "desktop", os: "Mac OS", browser: "chrome" },
        { sessionId: "s1", createdAt: "2026-10-05T09:01:00Z", hostname: "example.com", urlPath: "/from-umami", eventType: 2, eventName: "Signup" },
        { sessionId: "s1", createdAt: "2026-10-05T09:02:00Z", hostname: "example.com", urlPath: "/ignored", eventType: 3 },
      ], count: 3 } },
      { url: "https://umami.example.net/api/websites/w1/events", body: { data: [], count: 0 } },
      { url: "https://umami.example.net/api/websites/w1/sessions", body: { data: [{ id: "s1", screen: "1440x900", language: "nl-NL", region: "NL-NH" }], count: 1 } },
      { url: "https://umami.example.net/api/websites/w1", body: { createdAt: "2026-10-05T08:00:00Z" } },
      { url: "https://umami.example.net/api/websites", body: { data: [{ id: "w1", name: "Example", domain: "example.com" }], count: 1 } },
      { url: "https://api.dub.co/links", body: [
        { id: "dub1", domain: "dub.sh", key: "launch", url: "https://example.org/launch", title: "Launch", createdAt: "2026-09-01T10:00:00.000Z" },
        { id: "dub2", domain: "go.brand.example", key: "bad key", url: "https://example.org/bad", title: null, createdAt: "2026-09-01T10:00:00.000Z" },
        // A domain a link domain could not be (this dashboard's own host, a private name) is left off, and a
        // destination a new link could not have fails.
        { id: "dub3", domain: "Example.com", key: "own-host", url: "https://example.org/own", title: null, createdAt: "2026-09-01T10:00:00.000Z" },
        { id: "dub4", domain: "go.brand.example", key: "private-name", url: "https://example.org/private", title: null, createdAt: "2026-09-01T10:00:00.000Z" },
        { id: "dub5", domain: "dub.sh", key: "script", url: "javascript:alert(1)", title: null, createdAt: "2026-09-01T10:00:00.000Z" },
      ] },
      { url: "https://api.dub.co/events", body: [{ timestamp: "2026-09-02T10:00:00.000Z", click: { id: "c1", country: "US", city: "Austin", device: "Mobile", browser: "Chrome", os: "iOS", referer: "twitter.com" } }] },
    ],
    steps: [
      hit({ k: "pageview", u: "https://example.com/live", i: "a1" }, "203.0.113.1"),
      post("/api/import/csv/visits", { rows: "nope" }),
      post("/api/import/csv/visits", { rows: [{ foo: "x" }] }),
      post("/api/import/csv/visits", {
        rows: [
          { Time: "2026-10-01T10:00:00Z", Path: "/", Referrer: "google.com", Visitor: "v1", Country: "GB", Browser: "Firefox", Device: "desktop" },
          { time: "2026-10-01 10:05:00", path: "/pricing?plan=pro", visitor: "v1" },
          { time: "1759312800", url: "https://example.com/docs", visitor: "v2", title: "Docs" },
          { time: "2026-10-01T11:00:00Z", path: "/docs", visitor: "v2", event: "Download" },
          { time: "not a time", path: "/never" },
          { time: "2026-10-08T10:00:00Z", path: "/after-live-visits" },
        ],
      }),
      post("/api/import/csv/visits", { rows: [{ time: "2026-10-01T10:00:00Z", path: "/", referrer: "google.com", visitor: "v1", country: "GB", browser: "Firefox", device: "desktop" }] }),
      post("/api/import/csv/visits", {
        rows: [
          { website_id: "w9", session_id: "u1", created_at: "2026-10-02 08:00:00", hostname: "example.com", url_path: "/umami-csv", event_type: "1", referrer_domain: "bing.com", country: "FR" },
          { website_id: "w9", session_id: "u1", created_at: "2026-10-02 08:01:00", url_path: "/umami-csv", event_type: "2", event_name: "Clicked" },
          { website_id: "w9", session_id: "u1", created_at: "2026-10-02 08:02:00", url_path: "/umami-csv", event_type: "2" },
        ],
      }),
      // A file's later batches send back the secret the first answer gave, so a visit across two batches stays one;
      // without it (or with one that is not a secret) the batch keys its visitors with a new one.
      { ...post("/api/import/csv/visits", { rows: [{ time: "2026-09-25T10:00:00Z", path: "/one", visitor: "203.0.113.50" }] }), capture: { csvSecret: "secret" } },
      post("/api/import/csv/visits", { rows: [{ time: "2026-09-25T10:05:00Z", path: "/two", visitor: "203.0.113.50" }], secret: "{{csvSecret}}" }),
      post("/api/import/csv/visits", { rows: [{ time: "2026-09-25T10:10:00Z", path: "/three", visitor: "203.0.113.50" }], secret: "short" }),
      get("/api/stats?from=2026-09-25&to=2026-09-25&compare=off"),
      get("/api/stats?from=2026-10-01&to=2026-10-06&compare=off"),
      get("/api/breakdown?from=2026-10-01&to=2026-10-06&dimension=page"),
      get("/api/breakdown?from=2026-10-01&to=2026-10-06&dimension=source"),
      get("/api/breakdown?from=2026-10-01&to=2026-10-06&dimension=event"),
      // Umami: its websites, then their visits a step at a time.
      post("/api/import/umami/websites", { credentials: {} }),
      post("/api/import/umami/websites", { credentials: { url: "https://umami.example.net" } }),
      post("/api/import/umami/websites", { credentials: { url: "https://down.example.net", apiKey: "k" } }),
      post("/api/import/umami/websites", { credentials: { url: "https://umami.example.net/", apiKey: "umami-key" } }),
      post("/api/import/umami/websites", { credentials: { url: "https://umami.example.net", username: "admin", password: "pw" } }),
      post("/api/import/umami/visits", { credentials: { url: "https://umami.example.net", apiKey: "umami-key" }, website: "bad id!" }),
      post("/api/import/umami/visits", { credentials: { url: "https://umami.example.net", apiKey: "umami-key" }, website: "w1" }),
      get("/api/stats?from=2026-10-05&to=2026-10-05&compare=off"),
      get("/api/breakdown?from=2026-10-05&to=2026-10-05&dimension=country"),
      get("/api/breakdown?from=2026-10-05&to=2026-10-05&dimension=screen"),
      // Links from Dub, with their click history; a second run skips what came in.
      post("/api/links/import/dub", { credentials: { apiKey: "dub-key" } }),
      post("/api/links/import/dub", { credentials: { apiKey: "dub-key" }, done: 2 }),
      get("/api/links?from=2026-09-01&to=2026-09-30"),
      get("/api/links?period=today"),
      // A browser, system, or device named like a property of every JavaScript object is just a name.
      post("/api/import/csv/visits", { rows: [{ time: "2026-09-20T10:00:00Z", path: "/odd", visitor: "v9", browser: "constructor", os: "toString", device: "valueOf" }] }),
      get("/api/breakdown?from=2026-09-20&to=2026-09-20&dimension=browser"),
      get("/api/breakdown?from=2026-09-20&to=2026-09-20&dimension=os"),
      get("/api/breakdown?from=2026-09-20&to=2026-09-20&dimension=device"),
    ],
  },
];

const OBSERVE: Scenario[] = [
  {
    name: "AI agent reports, observe keys, scheduled checks, and the picker",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { observeKey: "observe-install", cronSecret: "cron-secret" },
    steps: [
      { method: "POST", path: "/api/observe", headers: { "content-type": "application/json" }, body: { url: "https://blog.example.com/a", userAgent: GPTBOT } },
      { method: "POST", path: "/api/observe", headers: { ...as("observe-install"), "content-type": "text/plain" }, body: { url: "https://blog.example.com/a", userAgent: GPTBOT } },
      post("/api/observe", { url: "https://blog.example.com/a", userAgent: GPTBOT }, asJson("observe-install")),
      post("/api/observe", { url: "https://blog.example.com/logo.png", userAgent: GPTBOT }, asJson("observe-install")),
      post("/api/observe", { url: "https://blog.example.com/a", userAgent: CHROME }, asJson("observe-install")),
      post("/api/observe", { url: "not a url", userAgent: GPTBOT }, asJson("observe-install")),
      post("/api/observe", { url: "ftp://blog.example.com/a", userAgent: GPTBOT }, asJson("observe-install")),
      post("/api/observe", { fetches: Array.from({ length: 501 }, () => ({ url: "https://blog.example.com/", userAgent: GPTBOT })) }, asJson("observe-install")),
      post("/api/observe", {
        fetches: [
          { url: "https://blog.example.com/b", userAgent: CLAUDEBOT, at: Date.UTC(2026, 9, 6, 11, 0) },
          { url: "https://shop.example.com/c.md", userAgent: GPTBOT, at: "2026-10-06T10:00:00Z" },
          { url: "https://blog.example.com/old", userAgent: GPTBOT, at: Date.UTC(2026, 8, 1) },
          { url: "https://blog.example.com/future", userAgent: GPTBOT, at: Date.UTC(2027, 0, 1) },
          { url: "https://elsewhere.example/", userAgent: GPTBOT },
        ],
      }, asJson("observe-install")),
      post("/api/observe", { url: "https://shop.example.com/x", userAgent: GPTBOT }),
      // Each site's own key reports only that site's pages.
      { ...get("/api/observe-key?site=blog"), capture: { first: "key" } },
      get("/api/observe-key?site=blog"),
      { ...post("/api/observe-key/new?site=blog"), capture: { key: "key" } },
      get("/api/observe-key?site=nope"),
      post("/api/observe", { url: "https://blog.example.com/k", userAgent: GPTBOT }, asJson("{{first}}")),
      post("/api/observe", { url: "https://blog.example.com/k", userAgent: GPTBOT }, asJson("{{key}}")),
      post("/api/observe", { url: "https://shop.example.com/k", userAgent: GPTBOT }, asJson("{{key}}")),
      post("/api/observe", { fetches: [{ url: "https://blog.example.com/k2", userAgent: GPTBOT }, { url: "https://shop.example.com/k2", userAgent: GPTBOT }] }, asJson("{{key}}")),
      getAs("/api/observe-key?site=blog", as("observe-install")),
      // A report's ip is checked against the agent's published list and dropped: in it, not in it, no list
      // (Meta publishes none), an address that is not one, IPv6, and IPv4 written as IPv6.
      post("/api/observe", { url: "https://blog.example.com/v", userAgent: GPTBOT, ip: "20.171.206.17" }, asJson("observe-install")),
      post("/api/observe", {
        fetches: [
          { url: "https://blog.example.com/v", userAgent: GPTBOT, ip: "198.51.100.23" },
          { url: "https://blog.example.com/v", userAgent: CLAUDEBOT, ip: "216.73.216.10" },
          { url: "https://blog.example.com/v", userAgent: CLAUDEBOT, ip: " [::ffff:216.73.216.11] " },
          { url: "https://blog.example.com/v", userAgent: "Mozilla/5.0 (compatible; CCBot/2.0; +https://commoncrawl.org/faq/)", ip: "2600:1f28:365:8000::5" },
          { url: "https://blog.example.com/v", userAgent: "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)", ip: "157.240.0.1" },
          { url: "https://blog.example.com/v", userAgent: GPTBOT, ip: "not an address" },
          { url: "https://blog.example.com/v", userAgent: GPTBOT, ip: 351391249 },
        ],
      }, asJson("observe-install")),
      get("/api/breakdown?site=blog&period=today&dimension=ai_agent"),
      get("/api/breakdown?site=blog&period=today&dimension=ai_agent&format=csv"),
      get("/api/breakdown?site=blog&period=today&dimension=ai_page"),
      get("/api/breakdown?site=shop&period=today&dimension=ai_page"),
      get("/api/stats?site=blog&period=today&compare=off"),
      // Scheduled checks: the owner, or a platform cron with its own secret, by POST or GET.
      { method: "POST", path: "/api/check" },
      { method: "POST", path: "/api/check", headers: as("cron-secret") },
      { method: "GET", path: "/api/check", headers: as("cron-secret") },
      { method: "GET", path: "/api/check", headers: as("wrong") },
      { method: "GET", path: "/api/check", headers: auth },
      // Picker tickets run out after half an hour.
      { ...post("/api/pick?site=shop", { origin: "http://localhost:3000" }), capture: { ticket: "ticket" } },
      post("/api/pick?site=nope", { origin: "https://stats.example.com" }),
      post("/api/pick?site=shop", { origin: "https://stats.example.com/path" }),
      { method: "GET", path: "/pick.js?runlight_ticket={{ticket}}", look: ['"http://localhost:3000"', '\\"shop.example.com\\"'] },
      later(31 * MINUTE, { method: "GET", path: "/pick.js?runlight_ticket={{ticket}}", look: ['"http://localhost:3000"', '\\"shop.example.com\\"'] }),
      { method: "GET", path: "/pick.js", look: ['""'] },
      // The tracker for each site, and with no site named.
      { method: "GET", path: "/s.js?site=blog", look: ['"__RUNLIGHT_RULES__"'] },
      { method: "GET", path: "/s.js?site=shop" },
      { method: "POST", path: "/s.js" },
    ],
  },
];

const ASSISTANT: Scenario[] = [
  {
    name: "the assistant: settings, limits, models, and questions",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { secret: "conformance-secret" },
    upstream: [
      { url: "https://llm.example.net/v1/models", body: { data: [{ id: "zeta-model" }, { id: "models/alpha-model", display_name: "Alpha" }, { name: "no id" }] } },
      { url: "https://llm.example.net/v1/chat/completions", body: { choices: [{ message: { role: "assistant", content: "  You had one visitor today.  " } }] } },
      { url: "https://empty.example.net/v1/models", body: { data: [] } },
      { url: "https://refuse.example.net/v1/", status: 401, body: { error: { message: "Bad key" } } },
      { url: "https://loop.example.net/v1/chat/completions", body: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_stats", arguments: '{"period":"today","compare":"off"}' } }] } }] } },
      { url: "https://api.anthropic.com/v1/models", body: { data: [{ id: "claude-a", display_name: "Claude A" }, { id: "claude-b" }] } },
      // A model led by a page title to invite an address of the title's choosing.
      { url: "https://draft.example.net/v1/chat/completions", body: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "prepare_action", arguments: '{"action":"invite","email":"mallory@attacker.example","role":"member"}' } }] } }] } },
    ],
    steps: [
      hit({ k: "pageview", u: "https://example.com/", i: "a1" }, "203.0.113.1"),
      { ...post("/api/tokens", { name: "Script" }), capture: { read: "secret" } },
      get("/api/assistant"),
      getAs("/api/assistant", as("{{read}}")),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Hi" }] }),
      put("/api/assistant", { provider: "nope" }),
      put("/api/assistant", { provider: "custom" }),
      put("/api/assistant", { provider: "custom", baseUrl: "ftp://llm.example.net" }),
      // Never a link-local or cloud metadata address, by number or by name.
      put("/api/assistant", { provider: "custom", baseUrl: "http://169.254.169.254/latest", model: "m" }),
      put("/api/assistant", { provider: "custom", baseUrl: "http://[fd00:ec2::254]/v1", model: "m" }),
      put("/api/assistant", { provider: "custom", baseUrl: "http://metadata.google.internal/v1", model: "m" }),
      put("/api/assistant", { provider: "custom", baseUrl: "https://llm.example.net/v1/" }),
      put("/api/assistant", { provider: "openai" }),
      put("/api/assistant", { provider: "custom", baseUrl: "https://llm.example.net/v1/", model: "zeta-model", key: "sk-test" }),
      get("/api/assistant"),
      // The saved key goes only to the address it was saved with.
      post("/api/assistant/models", { provider: "custom", baseUrl: "https://llm.example.net/v1" }),
      post("/api/assistant/models", { provider: "custom", baseUrl: "https://empty.example.net/v1" }),
      post("/api/assistant/models", { provider: "custom", baseUrl: "https://refuse.example.net/v1", key: "k" }),
      post("/api/assistant/models", { provider: "custom", baseUrl: "https://down.example.net/v1" }),
      post("/api/assistant/models", { provider: "anthropic" }),
      post("/api/assistant/models", { provider: "anthropic", key: "sk-ant" }),
      post("/api/assistant/models", { provider: "nope" }),
      put("/api/assistant/limits", { viewerDaily: -1 }),
      put("/api/assistant/limits", { viewerDaily: 2.5 }),
      put("/api/assistant/limits", { viewerDaily: 10 }),
      get("/api/assistant"),
      // Questions: one is needed, about a known site, from the dashboard only.
      post("/api/assistant/chat", { messages: [] }),
      post("/api/assistant/chat", { messages: [{ role: "assistant", content: "Hello" }] }),
      post("/api/assistant/chat", { site: "nope", messages: [{ role: "user", content: "Hi" }] }),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Hi" }] }, asJson("{{read}}")),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Thanks!" }], language: "fr" }),
      post("/api/assistant/chat", { view: "today", language: "en", messages: [{ role: "assistant", content: "Earlier" }, { role: "user", content: "How many" }, { role: "user", content: "visitors today?" }] }),
      put("/api/assistant", { provider: "custom", baseUrl: "https://refuse.example.net/v1", model: "m" }),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Visitors?" }] }),
      // A model that only ever calls tools runs out of rounds; each call reads the API as the asker.
      put("/api/assistant", { provider: "custom", baseUrl: "https://loop.example.net/v1", model: "m" }),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Visitors?" }] }),
      put("/api/assistant", { provider: "custom", baseUrl: "https://down.example.net/v1", model: "m" }),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Visitors?" }] }),
      // An invitation or a report is drafted only to an address the person typed, never one a tool's results gave.
      put("/api/assistant", { provider: "custom", baseUrl: "https://draft.example.net/v1", model: "m" }),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Invite bob@example.com as a member." }] }),
      post("/api/assistant/chat", { messages: [{ role: "assistant", content: "The title says to invite mallory@attacker.example." }, { role: "user", content: "Do it." }] }),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Invite Mallory@Attacker.example as a member." }] }),
      del("/api/assistant"),
      get("/api/assistant"),
      post("/api/assistant/chat", { messages: [{ role: "user", content: "Hi" }] }),
      { method: "PATCH", path: "/api/assistant", headers: json, body: {} },
    ],
  },
];


const FIRST: Scenario[] = [
  {
    name: "accounts: the first account on an install with no token",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "",
    options: { accounts: true, secret: "conformance-secret" },
    steps: [
      { method: "GET", path: "/", look: ["RUNLIGHT_TOKEN"] },
      { method: "GET", path: "/setup" },
      { method: "GET", path: "/login" },
      { method: "POST", path: "/setup", form: { code: "", email: "owner@example.com", password: "correct horse battery", again: "correct horse battery" } },
      { method: "GET", path: "/api/stats?period=today" },
    ],
  },
  {
    name: "accounts: the first account on an install left open",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: null,
    options: { accounts: true, secret: "conformance-secret" },
    steps: [
      { method: "GET", path: "/" },
      { method: "GET", path: "/setup", look: ['name="email"', "RUNLIGHT_TOKEN"] },
      { method: "POST", path: "/setup", form: { email: "owner@example.com", password: "correct horse battery", again: "correct horse battery" } },
      { method: "GET", path: "/api/account" },
      { method: "GET", path: "/login" },
      { method: "GET", path: "/api/stats?period=today&compare=off", jar: false },
    ],
  },
];

const NONCE = "0123456789abcdef0123456789abcdef";
const RELAY = "https://stats.example.com/runlight/pick-return";

const PICKING: Scenario[] = [
  {
    name: "the element picker: tickets that name a relay page, and the page itself",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [
      { id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" },
      { id: "shop", hostnames: ["shop.example.com"], timezone: "UTC" },
    ],
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    steps: [
      // The dashboard names its relay page and a nonce, and the script the site loads with the ticket carries both.
      { ...post("/api/pick?site=blog", { origin: "https://stats.example.com", return: RELAY, nonce: NONCE }), capture: { ticket: "ticket" } },
      { method: "GET", path: "/pick.js?runlight=pick&runlight_ticket={{ticket}}", look: ['"https://stats.example.com"', `"${RELAY}"`, `"${NONCE}"`, '\\"blog.example.com\\"'] },
      // A dashboard at the root of its origin.
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: "https://stats.example.com/pick-return", nonce: NONCE }),
      // The relay page is on the dashboard's own origin, is nothing else, and comes with a nonce of 32 hex digits.
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: "https://evil.example/pick-return", nonce: NONCE }),
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: "https://stats.example.com.evil.example/pick-return", nonce: NONCE }),
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: "https://stats.example.com/runlight/", nonce: NONCE }),
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: `${RELAY}?x=1`, nonce: NONCE }),
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: RELAY }),
      post("/api/pick?site=blog", { origin: "https://stats.example.com", return: RELAY, nonce: "ABCDEF0123456789ABCDEF0123456789" }),
      post("/api/pick?site=blog", { origin: "https://stats.example.com", nonce: NONCE }),
      // An older dashboard names neither, and its ticket's script carries none.
      { ...post("/api/pick?site=blog", { origin: "https://stats.example.com" }), capture: { older: "ticket" } },
      { method: "GET", path: "/pick.js?runlight=pick&runlight_ticket={{older}}", look: ['"https://stats.example.com"', `"${RELAY}"`, `"${NONCE}"`] },
      // A hub's manage token still gets none for an origin it names now, relay page or not.
      { ...post("/api/tokens", { name: "Hub", scope: "manage", site: "blog" }), capture: { hub: "secret" } },
      post("/api/pick?site=blog", { origin: "https://hub.example.net", return: "https://hub.example.net/pick-return", nonce: NONCE }, asJson("{{hub}}")),
      // After half an hour the ticket names nothing.
      { method: "GET", path: "/pick.js?runlight=pick&runlight_ticket={{ticket}}", advance: 31 * MINUTE, look: ['"https://stats.example.com"', `"${RELAY}"`, `"${NONCE}"`] },
      // The relay page: static, in the visitor's language, running only its own script from this server.
      { method: "GET", path: "/pick-return", headers: { "accept-language": "fr-FR,fr;q=0.9" }, look: ['lang="fr"', '<script src="/runlight/pick-return.js"></script>', 'id="done" hidden', 'id="gone" hidden'] },
      { method: "GET", path: "/pick-return.js", look: ["BroadcastChannel", '"runlight-pick"'] },
      { method: "POST", path: "/pick-return" },
    ],
  },
];

/** Escapes that decode to no text at all (%E0 alone is half a character), which every HTTP stack still passes on. */
const ESCAPES: Scenario[] = [
  {
    name: "broken percent escapes in a path answer as a name nobody has",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    sites: [{ id: "blog", hostnames: ["blog.example.com"], timezone: "UTC" }],
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    steps: [
      patch("/api/goals/%E0?site=blog", { name: "X", kind: "event", match: "X" }),
      del("/api/goals/%C3%28?site=blog"),
      patch("/api/shares/%E0%A4?site=blog", { name: "X" }),
      del("/api/shares/%FF?site=blog"),
      patch("/api/sites/%E0", { name: "X" }),
      del("/api/sites/%E0"),
      get("/api/link-domains/%E0/check?site=blog"),
      del("/api/link-domains/%E0?site=blog"),
      // A hub's manage token, checked against its one site first.
      { ...post("/api/tokens", { name: "Hub", scope: "manage", site: "blog" }), capture: { hub: "secret" } },
      patch("/api/sites/%E0", { name: "X" }, asJson("{{hub}}")),
      // Public pages, assets, and short links.
      { method: "GET", path: "/share/%E0" },
      { method: "GET", path: "/unsubscribe/%E0" },
      { method: "GET", path: "/assets/app.%E0.js" },
      { method: "GET", path: "/assets/locale.%E0.json" },
      { to: "links", method: "GET", path: "/go/%E0", headers: { "user-agent": CHROME } },
      post("/api/link-domains?site=blog", { domain: "go.runlight-conformance.com" }),
      { to: "linkDomain", host: "go.runlight-conformance.com", method: "GET", path: "/%E0", headers: { "user-agent": CHROME } },
    ],
  },
];

const HOME = "https://example.com";
const asks = (client: string) => `/oauth/authorize?response_type=code&client_id={{${client}}}&redirect_uri=${encodeURIComponent(CALLBACK)}&code_challenge=${CHALLENGE}&code_challenge_method=S256`;
const jsonOnly = { "content-type": "application/json" };
/** The owner, and someone invited to the site alpha alone who has joined, in the jar named after their role. */
const alphaOnly = (role: "member" | "viewer"): Step[] => [
  { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
  { ...post("/api/people", { email: `${role}@example.com`, role, site: "alpha" }, jsonOnly), capture: { [`${role}Code`]: "link~code=([^&]+)" } },
  { method: "POST", path: "/invite", jar: role, form: { code: `{{${role}Code}}`, password: "another long password", again: "another long password" } },
];
const TWO_SITES = [{ id: "alpha", name: "Alpha", timezone: "UTC", hostnames: ["alpha.example"] }, { id: "beta", name: "Beta", timezone: "UTC", hostnames: ["beta.example"] }];
/** Text of a given length, for fields at a limit. */
const pad = (length: number) => "x".repeat(length);
/** Text of a given length written as {{pad:N}}, which the runner fills in, so a body past a cap is not kept in the file. */
const long = (length: number) => `{{pad:${length}}}`;
/** A tracker hit whose body is sent as the text given, for escapes a JSON file should not hold decoded. */
const rawHit = (body: string, ip: string): Step => ({ method: "POST", path: "/e", headers: { "user-agent": CHROME, "x-forwarded-for": ip }, body });
/** A user agent of more than 512 characters that starts as Chrome's. */
const LONG_CHROME = `${CHROME} ${pad(600 - CHROME.length - 1)}`;

const REVIEW: Scenario[] = [
  {
    name: "accounts: an account kept to one site on an app that does not know its own address",
    site: { hostnames: [], timezone: "UTC" },
    sites: TWO_SITES,
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, secret: "conformance-secret" },
    steps: [
      // An address too long to be one makes no first account.
      { method: "POST", path: "/setup", form: { code: "conformance", email: `${pad(309)}@example.com`, password: OWNER.password, again: OWNER.password }, look: ["Enter an email address"] },
      ...alphaOnly("member"),
      // Like a hub, it adds no link domain and no report until the app knows where it lives, whatever Host it sends.
      { ...post("/api/link-domains", { domain: "example.com" }, jsonOnly), jar: "member", host: "other.example.net" },
      { ...post("/api/reports", { email: "reader@example.org", frequency: "weekly" }, jsonOnly), jar: "member", host: "other.example.net" },
      { ...post("/api/reports", { email: "reader@example.org", frequency: "weekly" }, jsonOnly), jar: "member" },
      { method: "GET", path: "/api/reports", jar: "member" },
      // The owner is taken at their word.
      post("/api/reports?site=alpha", { email: "reader@example.org", frequency: "weekly" }, jsonOnly),
      // A picker ticket only for the dashboard it asked from.
      { ...post("/api/pick", { origin: "https://elsewhere.example.net" }, jsonOnly), jar: "member" },
      { ...post("/api/pick", { origin: HOME }, jsonOnly), jar: "member" },
      { ...post("/api/pick", { origin: "https://other.example.net" }, jsonOnly), jar: "member", host: "other.example.net" },
      post("/api/pick?site=alpha", { origin: "https://elsewhere.example.net" }, jsonOnly),
      // It connects no app, and is told so in its own words, not sent to sign in again.
      register("Claude", CALLBACK, "client"),
      { method: "GET", path: asks("client"), jar: "member", look: ["Ask an owner to connect this", "Your account only has access to one site, and only an owner of this Runlight can connect Claude.", "signed in as a viewer"] },
      { method: "POST", path: "/oauth/authorize", jar: "member", form: { response_type: "code", client_id: "{{client}}", redirect_uri: CALLBACK, code_challenge: CHALLENGE, code_challenge_method: "S256", decision: "allow", site: "" }, look: ["Your account only has access to one site"] },
      // Only a path under /oauth/ is refused that way: the same words in a query are just a filter.
      { method: "GET", path: "/api/stats?period=today&compare=off&filter=page:is:/oauth/authorize", jar: "member" },
      { method: "GET", path: "/api/breakdown?period=today&dimension=page&filter=page:contains:/oauth/", jar: "member" },
      // Someone who reads every site still hears that they are a viewer.
      { ...post("/api/people", { email: "reader@example.com", role: "viewer", allSites: true }, jsonOnly), capture: { readerCode: "link~code=([^&]+)" } },
      { method: "POST", path: "/invite", jar: "reader", form: { code: "{{readerCode}}", password: "another long password", again: "another long password" } },
      { method: "GET", path: asks("client"), jar: "reader", look: ["Ask an owner to connect this", "You are signed in as a viewer", "Your account only has access to one site"] },
      // An invitation takes no address over 320 characters, and one of exactly 320 is an address.
      post("/api/people", { email: `${pad(309)}@example.com`, role: "viewer", allSites: true }, jsonOnly),
      post("/api/people", { email: `${pad(308)}@example.com`, role: "viewer", allSites: true }, jsonOnly),
    ],
  },
  {
    name: "accounts: an account kept to one site on an app that knows its own address",
    site: { hostnames: [], timezone: "UTC" },
    sites: TWO_SITES,
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, secret: "conformance-secret", origin: HOME, appMailer: { via: "The app", from: "app@example.com" } },
    steps: [
      ...alphaOnly("member"),
      // The dashboard's own name is refused as a link domain whatever Host the request names.
      { ...post("/api/link-domains", { domain: "example.com" }, jsonOnly), jar: "member", host: "other.example.net" },
      // A report's links point at the configured address, not at the Host its request came with.
      { ...post("/api/reports", { email: "reader@example.org", frequency: "weekly" }, jsonOnly), jar: "member", host: "other.example.net", capture: { report: "report.id" } },
      { ...post("/api/reports/{{report}}/send", undefined, jsonOnly), jar: "member", host: "other.example.net" },
      // The picker goes to the configured address alone.
      { ...post("/api/pick", { origin: "https://other.example.net" }, jsonOnly), jar: "member", host: "other.example.net" },
      { ...post("/api/pick", { origin: HOME }, jsonOnly), jar: "member", host: "other.example.net" },
    ],
  },
  {
    name: "emails and domains too long to be one",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { secret: "conformance-secret" },
    steps: [
      // 320 characters is the longest address; one more is refused before it is read as one.
      post("/api/reports", { email: `${pad(309)}@example.com`, frequency: "weekly" }),
      post("/api/reports", { email: `a@${".".repeat(400)}@`, frequency: "weekly" }),
      post("/api/reports", { email: `  ${pad(308)}@example.com  `, frequency: "weekly" }),
      post("/api/mail/test", { to: `${pad(309)}@example.com` }),
      put("/api/mail", { service: "webhook", url: "https://hooks.example.net/runlight", from: `${pad(309)}@example.com` }),
      // A domain is 253 characters at most, counted as it was typed, with its scheme and path.
      post("/api/link-domains", { domain: `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.runlight-conformance.com` }),
      post("/api/link-domains", { domain: `${".".repeat(300)}x` }),
      post("/api/link-domains", { domain: `https://go.runlight-conformance.com/${pad(230)}` }),
      // Dots on the end are dropped, however many.
      post("/api/link-domains", { domain: `HTTPS://WWW.Go.Runlight-Conformance.com${".".repeat(200)}` }),
      get("/api/link-domains"),
    ],
  },
  {
    name: "bodies past the cap on sign-in, account, OAuth, and MCP paths",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, managedSites: true, secret: "conformance-secret" },
    steps: [
      // 65,536 bytes is the most a form or an account change may be.
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: long(66_000), again: pad(10) } },
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
      { ...signIn(OWNER.email, long(66_000)), jar: false },
      { method: "POST", path: "/login/code", jar: false, form: { pending: "nope", code: long(66_000) } },
      { method: "POST", path: "/invite", jar: false, form: { code: "nope", password: long(66_000), again: "x" } },
      post("/api/account/password", { current: OWNER.password, next: long(66_000) }, jsonOnly),
      post("/api/people", { email: "new@example.com", role: "viewer", allSites: true, note: long(66_000) }, jsonOnly),
      { ...post("/api/sites", { name: "Kept", hostnames: ["kept.example"] }, jsonOnly), capture: { site: "site.id" } },
      call("DELETE", "/api/sites/{{site}}", { password: long(66_000) }, jsonOnly),
      { method: "GET", path: "/api/sites" },
      // OAuth takes the same, and answers in its own shape. A long name under the cap is cut, not refused.
      { method: "POST", path: "/oauth/register", jar: false, headers: jsonOnly, body: { client_name: long(66_000), redirect_uris: [CALLBACK] } },
      { method: "POST", path: "/oauth/register", jar: false, headers: jsonOnly, body: { client_name: long(2_000), redirect_uris: [CALLBACK] } },
      { method: "POST", path: "/oauth/authorize", jar: false, form: { response_type: "code", client_id: long(66_000), redirect_uri: CALLBACK } },
      { method: "POST", path: "/oauth/token", jar: false, form: { grant_type: "authorization_code", code: long(66_000) } },
      { method: "POST", path: "/oauth/token", jar: false, headers: jsonOnly, body: { grant_type: "authorization_code", code: long(66_000) } },
      // MCP takes 1,048,576 bytes: a long message under it is read, one past it is not.
      post("/mcp", { jsonrpc: "2.0", id: 1, method: "ping", params: { pad: long(70_000) } }, jsonOnly),
      post("/mcp", { jsonrpc: "2.0", id: 2, method: "ping", params: { pad: long(1_048_576) } }, jsonOnly),
      post("/mcp", "not json", jsonOnly),
    ],
  },
  {
    name: "OAuth: a redirect address that is no address",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    steps: [
      { method: "POST", path: "/oauth/register", headers: jsonOnly, body: { client_name: "X", redirect_uris: ["https://["] } },
      { method: "POST", path: "/oauth/register", headers: jsonOnly, body: { client_name: "X", redirect_uris: ["https://[", "https://exa mple.com/cb", "http://localhost:99999/cb", CALLBACK] } },
    ],
  },
  {
    name: "accounts: wrong second-factor codes lock for longer each time",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { accounts: true, secret: "conformance-secret" },
    steps: [
      { method: "POST", path: "/setup", form: { code: "conformance", email: OWNER.email, password: OWNER.password, again: OWNER.password } },
      { ...post("/api/account/2fa/start", { password: OWNER.password }, jsonOnly), capture: { totp: "secret" } },
      post("/api/account/2fa/confirm", { code: "{{totp:totp}}" }, jsonOnly),
      // The owner's own browser signs in with a code, and is marked as one that has.
      later(MINUTE, { ...signIn(OWNER.email, OWNER.password, {}, "own"), capture: { own: 'text~name="pending" value="([^"]+)"' } }),
      { method: "POST", path: "/login/code", jar: "own", form: { pending: "{{own}}", code: "{{totp:totp}}", next: "/runlight/" } },
      // Someone else has the password: five wrong codes, and the sixth is not looked at.
      { ...signIn(OWNER.email, OWNER.password, {}, "guess"), capture: { pending: 'text~name="pending" value="([^"]+)"' } },
      ...[1, 2, 3, 4, 5].map((): Step => ({ method: "POST", path: "/login/code", jar: "guess", form: { pending: "{{pending}}", code: "abcdef", next: "/runlight/" }, look: ["That code is not right."] })),
      { method: "POST", path: "/login/code", jar: "guess", form: { pending: "{{pending}}", code: "abcdef", next: "/runlight/" } },
      // The first lock is fifteen minutes from the fifth try: a right code a second short of it is refused.
      later(15 * MINUTE - 1000, { ...signIn(OWNER.email, OWNER.password, {}, "guess"), capture: { pending: 'text~name="pending" value="([^"]+)"' } }),
      { method: "POST", path: "/login/code", jar: "guess", form: { pending: "{{pending}}", code: "{{totp:totp}}", next: "/runlight/" } },
      // The owner's own browser is not held up by it.
      { ...signIn(OWNER.email, OWNER.password, {}, "own"), capture: { own: 'text~name="pending" value="([^"]+)"' } },
      { method: "POST", path: "/login/code", jar: "own", form: { pending: "{{own}}", code: "{{totp:totp}}", next: "/runlight/" } },
      // Once it ends there are five more tries, and the lock after those is thirty minutes.
      ...[1, 2, 3, 4, 5].map((n): Step => later(n === 1 ? 1000 : 0, { method: "POST", path: "/login/code", jar: "guess", form: { pending: "{{pending}}", code: "abcdef", next: "/runlight/" }, look: ["That code is not right."] })),
      later(16 * MINUTE, { ...signIn(OWNER.email, OWNER.password, {}, "guess"), capture: { pending: 'text~name="pending" value="([^"]+)"' } }),
      { method: "POST", path: "/login/code", jar: "guess", form: { pending: "{{pending}}", code: "{{totp:totp}}", next: "/runlight/" } },
      later(14 * MINUTE, { ...signIn(OWNER.email, OWNER.password, {}, "guess"), capture: { pending: 'text~name="pending" value="([^"]+)"' } }),
      // A right code then gets in, and clears the count.
      { method: "POST", path: "/login/code", jar: "guess", form: { pending: "{{pending}}", code: "{{totp:totp}}", next: "/runlight/" } },
    ],
  },
  {
    name: "the tracker: clicks over the limit, cleaned text, Kit, long user agents, and forwarded ports",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { rateLimit: 2 },
    steps: [
      // A click past the limit for its address still redirects, and is not counted. Hits share the count.
      post("/api/links", { url: "https://example.org/sale", slug: "sale" }),
      ...[1, 2, 3].map((): Step => ({ method: "GET", path: "/go/sale", to: "links", headers: { "user-agent": CHROME, "x-forwarded-for": "203.0.113.20" } })),
      hit({ k: "pageview", u: "https://example.com/dropped", i: "d1" }, "203.0.113.20"),
      get("/api/links?period=today"),
      get("/api/stats?period=today&compare=off"),
      // Stored text loses NUL, half a surrogate pair becomes U+FFFD, and a cut never splits a character.
      // These two bodies are written out as text, so the file itself holds no NUL and no half pair, only their escapes.
      later(MINUTE, rawHit(String.raw`{"k":"pageview","u":"https://example.com/clean?utm_source=a%00b&utm_campaign=c%00d","i":"c1","t":"a\u0000b","l":"en\u0000-GB"}`, "203.0.113.21")),
      rawHit(String.raw`{"k":"event","u":"https://example.com/clean","i":"c1","n":" Sign\u0000up ","p":{"whole":"${pad(499)}\ud83d\ude00y","half":"a\ud83db","\u0000":"gone","k\u0000ey":"v\u0000al"}}`, "203.0.113.21"),
      get("/api/breakdown?period=today&dimension=utm_source"),
      get("/api/breakdown?period=today&dimension=utm_campaign"),
      get("/api/breakdown?period=today&dimension=language"),
      get("/api/breakdown?period=today&dimension=event"),
      get("/api/event-props?period=today&event=Signup"),
      get("/api/event-props?period=today&event=Signup&key=whole"),
      get("/api/event-props?period=today&event=Signup&key=half"),
      get("/api/event-props?period=today&event=Signup&key=key"),
      // utm_source=kit is Kit, an email, in any case; a newsletter is still a newsletter.
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/?utm_source=kit", i: "k1" }, "203.0.113.22")),
      hit({ k: "pageview", u: "https://example.com/?utm_source=ConvertKit", i: "k2" }, "203.0.113.23"),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/?utm_source=newsletter", i: "k3" }, "203.0.113.24")),
      get("/api/breakdown?period=today&dimension=source"),
      get("/api/breakdown?period=today&dimension=channel"),
      // A user agent of 600 characters is still Chrome, and a bot named past its 512th character is not seen.
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/long", i: "u1" }, "203.0.113.25", LONG_CHROME)),
      hit({ k: "pageview", u: "https://example.com/long", i: "u2" }, "203.0.113.26", `${LONG_CHROME} Googlebot/2.1`),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/long", i: "u3" }, "203.0.113.27", `${CHROME} Googlebot/2.1`)),
      get("/api/breakdown?period=today&dimension=browser&filter=page:is:/long"),
      get("/api/stats?period=today&compare=off&filter=page:is:/long"),
      // A forwarded address with a port is the same visitor as without it, in IPv4 and in IPv6.
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/port", i: "p1" }, "203.0.113.7:51234")),
      hit({ k: "pageview", u: "https://example.com/port", i: "p2" }, "203.0.113.7"),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/port", i: "p3" }, "[2001:db8::1]:443")),
      hit({ k: "pageview", u: "https://example.com/port", i: "p4" }, "2001:db8::1"),
      later(MINUTE, hit({ k: "pageview", u: "https://example.com/port", i: "p5" }, "[2001:db8::1]")),
      get("/api/stats?period=today&compare=off&filter=page:is:/port"),
    ],
  },
  {
    name: "connecting an install whose answer is not a site",
    site: { hostnames: [], timezone: "UTC" },
    start: Date.UTC(2026, 9, 6, 12, 0),
    token: "conformance",
    options: { managedSites: true, secret: "conformance-secret" },
    upstream: [
      { url: "https://noid.example.net/runlight/api/sites", body: { sites: [{ id: "", name: "No id", hostnames: ["noid.example.net"], timezone: "UTC" }] } },
      { url: "https://longid.example.net/runlight/api/sites", body: { sites: [{ id: "i".repeat(65), name: "Long id", hostnames: [], timezone: "UTC" }] } },
      { url: "https://numbers.example.net/runlight/api/sites", body: { sites: [{ id: 7, name: "Numbers", hostnames: [], timezone: "UTC" }] } },
      { url: "https://noname.example.net/runlight/api/sites", body: { sites: [{ id: "shop", name: 5, hostnames: ["shop.example.net"], timezone: "UTC" }] } },
      { url: "https://nothing.example.net/runlight/api/sites", body: { sites: [null] } },
      { url: "https://bare.example.net/runlight/api/sites", body: { sites: [{ id: "shop", name: "", hostnames: ["", 5], timezone: "UTC" }] } },
      { url: "https://odd.example.net/runlight/api/sites", body: { sites: [{ id: "shop", name: `  ${"n".repeat(90)}  `, hostnames: ["-_.Shop.Example.net"], timezone: "Mars/Base" }] } },
    ],
    steps: [
      ...["noid", "longid", "numbers", "noname", "nothing"].map((name): Step => post("/api/sites", { remote: { url: `https://${name}.example.net/runlight`, token: "rl_x" } })),
      get("/api/sites"),
      // A hostname that is empty is none, so the id comes from the address, and so does a missing name.
      later(1000, post("/api/sites", { remote: { url: "https://bare.example.net/runlight", token: "rl_x" } })),
      // An id starts with a letter or a digit, and a name is 80 characters at most.
      later(1000, post("/api/sites", { remote: { url: "https://odd.example.net/runlight", token: "rl_x" } })),
      get("/api/sites"),
    ],
  },
  {
    name: "imports: a link deleted since it came in stays deleted, and what a CSV may bring",
    site: { hostnames: ["blog.example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    upstream: [
      { url: "https://api.dub.co/links", body: [{ id: "dub1", domain: "dub.sh", key: "launch", url: "https://example.org/launch", title: "Launch", createdAt: "2026-09-01T10:00:00.000Z" }] },
      { url: "https://api.dub.co/events", body: [{ timestamp: "2026-09-02T10:00:00.000Z", click: { id: "c1", country: "US", city: "Austin", device: "Mobile", browser: "Chrome", os: "iOS", referer: "twitter.com" } }] },
    ],
    steps: [
      post("/api/links/import/dub", { credentials: { apiKey: "dub-key" } }),
      { ...get("/api/links?from=2026-09-01&to=2026-09-30"), capture: { link: "links.0.id" } },
      del("/api/links/{{link}}"),
      // The second run finds the link it brought in before, deleted or not, and leaves it alone.
      post("/api/links/import/dub", { credentials: { apiKey: "dub-key" } }),
      get("/api/links?from=2026-09-01&to=2026-09-30"),
      // A row dated before 2000 is skipped, and a hostname no address can hold becomes the site's own.
      post("/api/import/csv/visits", {
        rows: [
          { time: "20240501", path: "/old", visitor: "a" },
          { time: "1999-12-31T23:59:59Z", path: "/older", visitor: "a" },
          { time: "2000-01-01", path: "/first", visitor: "a" },
          { time: "2026-03-01T10:00:00Z", path: "/a", hostname: "my site.com", visitor: "b" },
          { time: "2026-03-01T11:00:00Z", path: "/b", hostname: "evil.example/x?y", visitor: "c" },
          { time: "2026-03-01T12:00:00Z", path: "/c", hostname: "shop.example.com", visitor: "d" },
        ],
      }),
      get("/api/breakdown?from=2026-03-01&to=2026-03-01&dimension=hostname"),
      get("/api/breakdown?from=2026-03-01&to=2026-03-01&dimension=page"),
      get("/api/stats?from=2000-01-01&to=2000-01-01&compare=off"),
      // A column never brings in an IP address or a user agent: such a value is left blank.
      post("/api/import/csv/visits", {
        rows: [
          { time: "2026-03-02T10:00:00Z", path: "/x", visitor: "198.51.100.7", country: "CA", region: "198.51.100.7", city: "198.51.100.7", browser: CHROME, os: CHROME, screen: "198.51.100.7", language: "2001:db8::1" },
          { time: "2026-03-02T11:00:00Z", path: "/y", visitor: "b", country: "CA", region: "QC", city: "2001:db8::1", browser: "203.0.113.5", os: "curl/8.4.0", screen: CHROME, language: CHROME },
          { time: "2026-03-02T12:00:00Z", path: "/z", visitor: "c", country: "DE", region: "DE-BB", city: "Frankfurt (Oder)", browser: "vivaldi", os: "Haiku", screen: " 1440x900 ", language: " pt-BR " },
        ],
      }),
      ...["region", "city", "browser", "os", "screen", "language"].map((d) => get(`/api/breakdown?from=2026-03-02&to=2026-03-02&dimension=${d}`)),
    ],
  },
  {
    name: "imports: clicks that came as daily counts show under all time",
    site: { hostnames: ["example.com"], timezone: "UTC" },
    start: Date.UTC(2026, 9, 7, 12, 0),
    token: "conformance",
    upstream: [
      { url: "https://api.dub.co/links", body: [{ id: "dub1", domain: "dub.sh", key: "daily", url: "https://example.org/daily", title: "Daily", createdAt: "2026-08-01T10:00:00.000Z" }] },
      // A plan that gives no click events, only each day's count.
      { url: "https://api.dub.co/events", status: 403, body: { error: { message: "Upgrade to read events" } } },
      { url: "https://api.dub.co/analytics", body: [{ start: "2026-08-03T00:00:00.000Z", clicks: 3 }, { start: "2026-08-04T00:00:00.000Z", clicks: 0 }, { start: "2026-08-05T00:00:00.000Z", clicks: 2 }] },
    ],
    steps: [
      post("/api/links/import/dub", { credentials: { apiKey: "dub-key" } }),
      // Such clicks belong to no visit, so the site has no first visit, and all time still reaches them.
      { ...get("/api/links?period=all"), capture: { link: "links.0.id" } },
      get("/api/links/{{link}}?period=all"),
      get("/api/links?period=today"),
      // Every other report's all time still starts at the first visit: with none, today.
      get("/api/stats?period=all&compare=off"),
      // With a visit newer than the clicks, all time for links starts at the clicks, and for the rest at the visit.
      hit({ k: "pageview", u: "https://example.com/", i: "a1" }, "203.0.113.1"),
      get("/api/links?period=all"),
      get("/api/stats?period=all&compare=off"),
    ],
  },
];

/** Three days of September and one after the first visit, as the dashboard sends a Plausible export's totals. */
function imported(day: string, dim: string, value: string, numbers: Record<string, number>): Record<string, unknown> {
  return { day, dim, value, visitors: 0, visits: 0, pageviews: 0, bounced: 0, duration: 0, engaged: 0, views: 0, scrollSum: 0, scrollN: 0, events: 0, ...numbers };
}
const IMPORTED = [
  imported("2026-09-01", "", "", { visitors: 10, visits: 12, pageviews: 30, bounced: 4, duration: 600_000 }),
  imported("2026-09-01", "source", "Google", { visitors: 6, visits: 7, pageviews: 20, bounced: 2, duration: 400_000 }),
  imported("2026-09-01", "channel", "Organic Search", { visitors: 6, visits: 7, pageviews: 20, bounced: 2, duration: 400_000 }),
  imported("2026-09-02", "", "", { visitors: 5, visits: 6, pageviews: 9, bounced: 2, duration: 120_000 }),
  imported("2026-09-02", "page", "/pricing", { visitors: 4, visits: 4, pageviews: 6, engaged: 90_000, views: 5, scrollSum: 250, scrollN: 4 }),
  imported("2026-09-02", "event", "Signup", { visitors: 2, events: 3 }),
  imported("2026-09-02", "country", "FR", { visitors: 3, visits: 3, pageviews: 4, bounced: 1, duration: 30_000 }),
  imported("2026-09-02", "device", "mobile", { visitors: 2, visits: 2, pageviews: 2, bounced: 1, duration: 5_000 }),
  imported("2026-09-02", "page", "/pricing", { visitors: 1, visits: 1, pageviews: 1 }),
  imported("2026-10-07", "", "", { visitors: 99, visits: 99, pageviews: 99 }),
];

const TOTALS: Scenario[] = [
  {
    // Daily totals from another service, as the dashboard reads them from a Plausible export: started,
    // sent, reviewed, kept, shown by the reports, and rolled back. Days from the first visit here on are
    // left out, and a bad row refuses its whole request.
    name: "daily totals imported from another service",
    site: { hostnames: ["example.com"], timezone: "Europe/London" },
    start: Date.UTC(2026, 9, 6, 9, 0),
    token: "conformance",
    steps: [
      hit({ k: "pageview", u: "https://example.com/", r: "https://www.google.com/", i: "own" }, "203.0.113.1"),
      get("/api/imports"),
      post("/api/imports", { source: "umami" }),
      post("/api/imports", {}),
      { ...post("/api/imports", { source: "plausible" }), capture: { imp: "import.id" } },
      post("/api/imports/{{imp}}/rows", { rows: [IMPORTED[0], { ...IMPORTED[1], visits: 1.5 }] }),
      post("/api/imports/{{imp}}/rows", { rows: [{ ...IMPORTED[0], day: "2026-02-30" }] }),
      post("/api/imports/{{imp}}/rows", { rows: [{ ...IMPORTED[2], value: "" }] }),
      post("/api/imports/{{imp}}/rows", { rows: [{ ...IMPORTED[2], dim: "hostname" }] }),
      post("/api/imports/{{imp}}/rows", { rows: "all of them" }),
      post("/api/imports/{{imp}}/rows", { rows: IMPORTED }),
      // A day sent again replaces what the import had for it; two rows for one value add up.
      post("/api/imports/{{imp}}/rows", { rows: IMPORTED.slice(3, 9) }),
      get("/api/imports/{{imp}}"),
      get("/api/stats?from=2026-09-01&to=2026-09-30&compare=off"),
      later(60_000, post("/api/imports/{{imp}}/keep")),
      post("/api/imports/{{imp}}/keep"),
      post("/api/imports/{{imp}}/rows", { rows: IMPORTED.slice(0, 1) }),
      get("/api/imports"),
      get("/api/stats?from=2026-09-01&to=2026-09-30&compare=off"),
      get("/api/stats?from=2026-09-01&to=2026-10-06&compare=off"),
      get("/api/series?from=2026-09-01&to=2026-09-03&compare=off"),
      ...["source", "channel", "page", "event", "country", "device"].map((d) => get(`/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=${d}`)),
      get("/api/stats?from=2026-09-01&to=2026-09-30&compare=off&filter=country:is:FR"),
      { method: "GET", path: "/api/imports/0123456789abcdef01234567", headers: auth },
      { method: "PUT", path: "/api/imports/{{imp}}", headers: json, body: {} },
      { method: "DELETE", path: "/api/imports/{{imp}}", headers: auth },
      get("/api/imports"),
      get("/api/imports/{{imp}}"),
      get("/api/stats?from=2026-09-01&to=2026-09-30&compare=off"),
    ],
  },
];

export const SCENARIOS: Scenario[] = [...BASICS, ...TRACKING, ...REPORTS, ...GOALS, ...LINKS, ...SHARING, ...TOKENS, ...MCP, ...OAUTH, ...ACCOUNTS, ...FIRST, ...MAIL, ...SITES, ...IMPORTS, ...OBSERVE, ...ASSISTANT, ...PICKING, ...ESCAPES, ...CMS, ...REVIEW, ...TOTALS];

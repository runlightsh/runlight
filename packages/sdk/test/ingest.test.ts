import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { runlight } from "../src/index.js";
import { ClickHouseStore } from "../src/stores/clickhouse.js";
import { SAFARI_IPHONE, STORES, cleanup, setup as setupFor, type StoreKind } from "./helpers.js";

after(cleanup);

for (const kind of STORES) describe(kind, () => suite(kind));

function suite(kind: StoreKind) {
const setup = (options?: Parameters<typeof setupFor>[1]) => setupFor(kind, options);
/** Rows as stored, read from ClickHouse when the store keeps visits there, since its SQL side then holds none. */
const stored = <T = Record<string, unknown>>(t: ReturnType<typeof setup>, sql: string): Promise<T[]> =>
  t.rl.store instanceof ClickHouseStore ? t.rl.store.clickhouse.all<T>(sql) : t.rl.store.db.all<T>(sql);

const MIN = 60_000;

test("a visit: pageviews, an event, engagement, and the reports that follow", async () => {
  const t = setup();
  await t.send({ k: "pageview", u: "https://example.com/?utm_source=chatgpt.com", r: "https://chatgpt.com/", i: "pv1", t: "Home", w: 1440, h: 900, l: "en-GB" }, {
    headers: { "x-vercel-ip-country": "GB", "x-vercel-ip-country-region": "ENG", "x-vercel-ip-city": "London" },
  });
  t.advance(20_000);
  await t.send({ k: "engagement", u: "https://example.com/", i: "pv1", e: 18_000, d: 75 });
  await t.send({ k: "pageview", u: "https://example.com/pricing", r: "https://example.com/", i: "pv2", w: 1440, h: 900 });
  t.advance(5_000);
  await t.send({ k: "event", u: "https://example.com/pricing", i: "pv2", n: "Signup", p: { plan: "pro" } });

  // A second visitor on a phone who bounces.
  await t.send({ k: "pageview", u: "https://example.com/blog/post", r: "https://news.ycombinator.com/", i: "pv3", w: 390, h: 844 }, { ua: SAFARI_IPHONE, ip: "198.51.100.7" });
  await t.send({ k: "engagement", u: "https://example.com/blog/post", i: "pv3", e: 4_000 }, { ua: SAFARI_IPHONE, ip: "198.51.100.7" });

  const { stats, range } = await t.get("/api/stats?period=today");
  assert.equal(range.from, "2026-10-06");
  assert.deepEqual(stats, {
    visitors: 2,
    visits: 2,
    pageviews: 3,
    viewsPerVisit: 1.5,
    bounceRate: 0.5,
    visitDuration: 11_000,
  });

  const rows = async (dimension: string, extra = "") => (await t.get(`/api/breakdown?period=today&dimension=${dimension}${extra}`)).rows;
  assert.deepEqual(await rows("channel"), [
    { value: "AI", visitors: 1, visits: 1, pageviews: 2, bounceRate: 0, visitDuration: 18_000 },
    { value: "Social", visitors: 1, visits: 1, pageviews: 1, bounceRate: 1, visitDuration: 4_000 },
  ]);
  assert.deepEqual((await rows("source")).map((r: any) => r.value), ["ChatGPT", "Hacker News"]);
  assert.deepEqual((await rows("country")).map((r: any) => r.value), ["GB"]);
  assert.deepEqual((await rows("region")).map((r: any) => r.value), ["GB-ENG"]);
  assert.deepEqual((await rows("device")).map((r: any) => r.value).sort(), ["desktop", "mobile"]);
  assert.deepEqual((await rows("screen")).map((r: any) => r.value).sort(), ["1440x900", "390x844"]);
  assert.deepEqual(await rows("event"), [{ value: "Signup", visitors: 1, events: 1 }]);
  assert.deepEqual((await rows("exit")).map((r: any) => [r.value, r.visits]), [["/blog/post", 1], ["/pricing", 1]]);

  const pages = await rows("page");
  const home = pages.find((p: any) => p.value === "/");
  assert.deepEqual(home, { value: "/", visitors: 1, pageviews: 1, timeOnPage: 18_000, scrollDepth: 75 });

  const entry = await rows("entry");
  assert.equal(entry.find((r: any) => r.value === "/blog/post").bounceRate, 1);
  assert.equal(entry.find((r: any) => r.value === "/").bounceRate, 0);

  // Filters narrow everything to matching visits.
  const fromHn = await t.get("/api/stats?period=today&filter=source:is:Hacker%20News&compare=false");
  assert.equal(fromHn.stats.visitors, 1);
  assert.equal(fromHn.stats.pageviews, 1);
  assert.equal(fromHn.previous, undefined);
  const pricing = await t.get("/api/stats?period=today&filter=page:contains:pric");
  assert.equal(pricing.stats.pageviews, 1);

  const series = await t.get("/api/series?period=today");
  assert.equal(series.points.length, 24);
  assert.equal(series.points[12].pageviews, 3);
  assert.equal(series.points[12].bounceRate, 0.5);
  assert.equal(series.points[12].visitDuration, 11_000);
  assert.equal(series.points[12].viewsPerVisit, 1.5);
  assert.equal(series.points[11].bounceRate, 0);

  const rhythm = await t.get("/api/rhythm?period=today");
  assert.equal(rhythm.grid.length, 7);
  assert.equal(rhythm.grid[1][12], 2, "two visits on Tuesday at noon UTC");
  assert.equal(rhythm.grid.flat().reduce((a: number, b: number) => a + b, 0), 2);
  assert.deepEqual(rhythm.cells[1][12], { visits: 2, visitors: 2, pageviews: 3, bounceRate: 0.5 });

  const lastYear = await t.get("/api/stats?period=today&compare=year");
  assert.deepEqual(lastYear.compare, { from: "2025-10-06", to: "2025-10-06" });
  assert.equal(lastYear.previous.visitors, 0);
  const off = await t.get("/api/series?period=today&compare=off");
  assert.equal(off.previous, undefined);
  const withPrevious = await t.get("/api/series?period=today");
  assert.equal(withPrevious.previous.length, 24);
  await assert.rejects(t.get("/api/stats?period=today&compare=custom"));
  await assert.rejects(t.get("/api/stats?period=today&compare=sideways"));

  const live = await t.get("/api/realtime");
  assert.equal(live.visitors, 2);
  assert.equal(live.minutes.length, 30);
  assert.equal(live.minutes.reduce((a: number, b: number) => a + b, 0), 3);
  assert.ok(Array.isArray(live.countries));
  assert.equal(live.recent.length, 4, "three pageviews and an event");
  assert.ok(live.recent[0].ts >= live.recent[3].ts, "newest first");
  for (const r of live.recent) {
    // The browser's name ("Safari") is as coarse as the device beside it, and the Devices box already shows it.
    assert.deepEqual(Object.keys(r).sort(), ["browser", "city", "country", "device", "kind", "name", "path", "source", "ts"], "what happened, never who");
  }
});

test("realtime sources include direct visitors once across pageviews", async () => {
  const t = setup();
  await t.send({ k: "pageview", u: "https://example.com/", i: "direct1" });
  await t.send({ k: "pageview", u: "https://example.com/about", i: "direct2" });
  const live = await t.get("/api/realtime");
  assert.deepEqual(live.sources, [{ value: "", visitors: 1 }]);
  t.advance(6 * MIN);
  assert.deepEqual((await t.get("/api/realtime")).sources, []);
});

test("realtime lists every visitor on the site once, on the page they are on now", async () => {
  const t = setup();
  await t.send({ k: "pageview", u: "https://example.com/guide", i: "reader" });
  t.advance(6 * MIN);
  // Still reading: no pageview in the last five minutes, only the open tab's ping.
  await t.send({ k: "engagement", u: "https://example.com/guide", i: "reader", e: 30_000 });
  await t.send({ k: "pageview", u: "https://example.com/", i: "mover1" }, { ip: "198.51.100.7" });
  await t.send({ k: "pageview", u: "https://example.com/pricing", i: "mover2" }, { ip: "198.51.100.7" });
  const live = await t.get("/api/realtime");
  assert.equal(live.visitors, 2);
  assert.deepEqual(live.pages, [
    { value: "/guide", visitors: 1 },
    { value: "/pricing", visitors: 1 },
  ]);
  assert.deepEqual(live.sources, [{ value: "", visitors: 2 }]);
  t.advance(6 * MIN);
  const later = await t.get("/api/realtime");
  assert.equal(later.visitors, 0);
  assert.deepEqual(later.pages, []);
  assert.deepEqual(later.sources, []);
});

test("a site can drop hits from browsers that ask not to be tracked, with Do Not Track or Global Privacy Control", async () => {
  const t = setup();
  const patch = (body: unknown) =>
    t.routes.PATCH(new Request("https://example.com/runlight/api/sites/default", { method: "PATCH", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) }));
  const site = async () => (await t.get("/api/sites")).sites.find((s: { id: string }) => s.id === "default");
  const pageviews = async () => (await t.get("/api/stats?period=today&compare=off")).stats.pageviews;

  // Off by default: Runlight keeps nothing that identifies anyone, so a browser's ask is the site's to honour.
  assert.equal((await site()).privacySignals, false);
  await t.send({ k: "pageview", u: "https://example.com/", i: "g1" }, { headers: { "sec-gpc": "1" } });
  assert.equal(await pageviews(), 1);

  assert.equal((await patch({ privacySignals: "yes" })).status, 400);
  assert.equal((await (await patch({ privacySignals: "yes" })).json()).code, "privacy_signals_bad");
  assert.equal((await patch({ privacySignals: true })).status, 200);
  assert.equal((await site()).privacySignals, true);
  await t.send({ k: "pageview", u: "https://example.com/a", i: "g2" }, { headers: { "sec-gpc": "1" } });
  await t.send({ k: "pageview", u: "https://example.com/b", i: "d1" }, { ip: "198.51.100.7", headers: { dnt: "1" } });
  await t.send({ k: "event", u: "https://example.com/a", i: "g2", n: "Signup" }, { headers: { "sec-gpc": "1" } });
  // A browser that says no, or says nothing, is counted as before.
  await t.send({ k: "pageview", u: "https://example.com/c", i: "n1" }, { ip: "192.0.2.4", headers: { dnt: "0", "sec-gpc": "0" } });
  assert.equal(await pageviews(), 2);

  assert.equal((await patch({ privacySignals: false })).status, 200);
  await t.send({ k: "pageview", u: "https://example.com/d", i: "g3" }, { headers: { "sec-gpc": "1" } });
  assert.equal(await pageviews(), 3);
});

test("thirty idle minutes start a new session; a new day is a new visitor", async () => {
  const t = setup();
  await t.send({ k: "pageview", u: "https://example.com/", i: "a1" });
  t.advance(29 * MIN);
  await t.send({ k: "pageview", u: "https://example.com/a", i: "a2" });
  t.advance(31 * MIN);
  await t.send({ k: "pageview", u: "https://example.com/b", i: "a3" });
  let { stats } = await t.get("/api/stats?period=today");
  assert.equal(stats.visits, 2);
  assert.equal(stats.visitors, 1);

  t.advance(24 * 60 * MIN);
  await t.send({ k: "pageview", u: "https://example.com/", i: "a4" });
  ({ stats } = await t.get("/api/stats?period=7d"));
  assert.equal(stats.visitors, 2, "the same person on another day is counted again");
});

test("a session that runs past midnight UTC stays one session", async () => {
  const t = setup();
  t.advance(11 * 60 * MIN + 50 * MIN); // 23:50 UTC
  await t.send({ k: "pageview", u: "https://example.com/", i: "m1" });
  t.advance(20 * MIN); // 00:10 the next day
  await t.send({ k: "pageview", u: "https://example.com/next", i: "m2" });
  const { stats } = await t.get("/api/stats?period=7d");
  assert.equal(stats.visits, 1);
  assert.equal(stats.pageviews, 2);
});

test("a salt lasts its day, and past midnight only while a visit that began that day goes on", async () => {
  const t = setup();
  const days = async () => (await t.rl.store.db.all<{ day: string }>("SELECT day FROM rl_salts ORDER BY day")).map((s) => s.day);
  await t.send({ k: "pageview", u: "https://example.com/", i: "s1" });
  for (let i = 0; i < 3; i++) {
    t.advance(24 * 60 * MIN);
    await t.send({ k: "pageview", u: "https://example.com/", i: `s${i + 2}` });
  }
  await t.rl.check();
  // October 9th at noon UTC: no visit from the 8th is still going, so only today's salt is left.
  assert.deepEqual(await days(), ["2026-10-09"]);

  // A visit that runs past midnight keeps its day's salt until it ends, and stays one visit.
  t.advance(11 * 60 * MIN + 50 * MIN); // 23:50 on the 9th
  await t.send({ k: "pageview", u: "https://example.com/late", i: "m1" });
  t.advance(20 * MIN); // 00:10 on the 10th
  await t.send({ k: "pageview", u: "https://example.com/later", i: "m2" });
  await t.rl.check();
  assert.deepEqual(await days(), ["2026-10-09", "2026-10-10"], "the visit is still going");
  t.advance(31 * MIN); // idle for half an hour: the visit has ended
  await t.rl.check();
  assert.deepEqual(await days(), ["2026-10-10"]);
  // Noon on the 9th, and the one across midnight, which belongs to the 9th where it began.
  const { stats } = await t.get("/api/stats?from=2026-10-09&to=2026-10-10&compare=off");
  assert.deepEqual([stats.visits, stats.pageviews], [2, 3], "the visit across midnight is one visit");
});

test("each site's timezone keeps the salts its own visits need", async () => {
  // Toronto is still on the 9th when UTC reaches the 10th.
  const t = setup({ sites: [{ id: "utc", name: "UTC", hostnames: ["example.com"], timezone: "UTC" }, { id: "to", name: "Toronto", hostnames: ["example.org"], timezone: "America/Toronto" }] });
  t.advance(-12 * 60 * MIN + 2 * 60 * MIN); // 02:00 UTC on the 6th, 22:00 on the 5th in Toronto
  await t.rl.check();
  const days = (await t.rl.store.db.all<{ day: string }>("SELECT day FROM rl_salts ORDER BY day")).map((s) => s.day);
  for (const day of days) assert.ok(day === "2026-10-05" || day === "2026-10-06", day);
  await t.send({ k: "pageview", u: "https://example.org/", i: "to1" });
  await t.send({ k: "pageview", u: "https://example.com/", i: "utc1" });
  await t.rl.check();
  assert.deepEqual((await t.rl.store.db.all<{ day: string }>("SELECT day FROM rl_salts ORDER BY day")).map((s) => s.day), ["2026-10-05", "2026-10-06"], "today in each timezone");
});

test("a visitor is one visitor for the whole of the site's own day", async () => {
  // Toronto: 11pm on the 6th and 1am on the 7th UTC are both the evening of October 6th.
  const t = setup({ site: { timezone: "America/Toronto" } });
  t.advance(11 * 60 * MIN);
  await t.send({ k: "pageview", u: "https://example.com/", i: "t1" });
  t.advance(2 * 60 * MIN);
  await t.send({ k: "pageview", u: "https://example.com/later", i: "t2" });
  const { stats } = await t.get("/api/stats?from=2026-10-06&to=2026-10-06&compare=off");
  assert.equal(stats.visits, 2, "two hours apart is two visits");
  assert.equal(stats.visitors, 1, "but one visitor, since it is the same day in Toronto");
});

test("nothing identifying is stored", async () => {
  const t = setup();
  await t.send({ k: "pageview", u: "https://example.com/?email=jane@example.org&utm_campaign=x", i: "p1" }, { ip: "192.0.2.55" });
  const dump = JSON.stringify([
    await stored(t, "SELECT * FROM rl_sessions"),
    await stored(t, "SELECT * FROM rl_events"),
  ]);
  assert.ok(!dump.includes("192.0.2.55"), "no IP");
  assert.ok(!dump.includes("jane@example.org"), "no query string");
  assert.ok(!dump.includes("AppleWebKit"), "no user agent");
});

test("bots, AI agents, junk, and other sites are dropped quietly", async () => {
  const t = setup({ site: { hostnames: ["example.com"] } });
  await t.send({ k: "pageview", u: "https://example.com/", i: "b1" }, { ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" });
  await t.send({ k: "pageview", u: "https://example.com/", i: "b2" }, { ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2)" });
  await t.send({ k: "pageview", u: "https://elsewhere.net/", i: "b3" });
  await t.send({ k: "pageview", u: "javascript:alert(1)" });
  await t.send({ k: "nonsense", u: "https://example.com/" });
  await t.send({ k: "event", u: "https://example.com/" });
  const response = await t.routes.POST(new Request("https://example.com/runlight/e", { method: "POST", body: "{not json" }));
  assert.equal(response.status, 202);
  const { stats } = await t.get("/api/stats?period=today");
  assert.equal(stats.pageviews, 0);
});

test("AI agents are recorded as fetches by observe()", async () => {
  const t = setup();
  const fetch = (path: string, ua: string) => t.rl.observe(new Request(`https://example.com${path}`, { headers: { "user-agent": ua, host: "example.com" } }));
  await fetch("/blog/post", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ChatGPT-User/1.0; +https://openai.com/bot");
  await fetch("/blog/post", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0)");
  await fetch("/logo.png", "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0)");
  await fetch("/", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36");
  const agents = (await t.get("/api/breakdown?period=today&dimension=ai_agent")).rows;
  // With no address to check, the names rest on the user agent alone.
  assert.deepEqual(agents, [
    { value: "ChatGPT-User", visitors: 0, fetches: 1, claimed: true },
    { value: "ClaudeBot", visitors: 0, fetches: 1, claimed: true },
  ]);
  const pages = (await t.get("/api/breakdown?period=today&dimension=ai_page")).rows;
  assert.deepEqual(pages, [{ value: "/blog/post", visitors: 0, fetches: 2 }]);
  const { stats } = await t.get("/api/stats?period=today");
  assert.equal(stats.visitors, 0, "fetches are not visits");
});

test("an AI agent's address is checked against its company's list, and only the answer is kept", async () => {
  const t = setup();
  const GPTBOT = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
  const META = "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)";
  const fetch = (ua: string, ip?: string) => t.rl.observe(new Request("https://example.com/post", { headers: { "user-agent": ua, host: "example.com", ...(ip ? { "x-forwarded-for": ip } : {}) } }));
  await fetch(GPTBOT, "20.171.206.17"); // in OpenAI's published GPTBot list
  await fetch(GPTBOT, "20.171.206.18");
  await fetch(GPTBOT, "198.51.100.23"); // says GPTBot, comes from elsewhere
  await fetch(GPTBOT); // no address to check
  await fetch(META, "157.240.0.1"); // Meta publishes no list
  // A log reader's or plugin's report names the agent's address itself; it never stands in for the reporter's.
  await t.rl.observe(new Request("https://example.com/post", { headers: { "user-agent": GPTBOT, "x-forwarded-for": "198.51.100.40" } }), undefined, { agentIp: "20.171.206.99" });

  const agents = (await t.get("/api/breakdown?period=today&dimension=ai_agent")).rows;
  assert.deepEqual(agents, [
    { value: "GPTBot", visitors: 0, fetches: 3, claimed: false },
    { value: "GPTBot", visitors: 0, fetches: 2, claimed: true },
    { value: "meta-externalagent", visitors: 0, fetches: 1, claimed: true },
  ]);
  const titles = (await stored<{ title: string }>(t, "SELECT title FROM rl_events WHERE kind = 'fetch'")).map((r) => r.title).sort();
  assert.deepEqual(titles, ["", "", "mismatch", "verified", "verified", "verified"]);
  const dump = JSON.stringify(await stored(t, "SELECT * FROM rl_events"));
  for (const ip of ["20.171.206.17", "198.51.100.23", "157.240.0.1", "198.51.100.40", "20.171.206.99"]) assert.ok(!dump.includes(ip), `no address: ${ip}`);
});

// These replace globalThis.fetch, which the ClickHouse store itself talks through, so they run once, on SQLite.
if (kind === "sqlite") test("updateAgentRanges downloads the lists once a day, keeps a good copy over a bad download, and shares it through the database", async () => {
  let now = Date.UTC(2026, 10, 8, 12);
  const asked: string[] = [];
  let answer: (url: string) => Response = () => Response.json({ prefixes: [{ ipv4Prefix: "192.0.2.0/24" }] });
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    return answer(url);
  }) as typeof fetch;
  try {
    const t = setup({ updateAgentRanges: true, now: () => now });
    const GPTBOT = "Mozilla/5.0 (compatible; GPTBot/1.2; +https://openai.com/gptbot)";
    const fetchFrom = (ip: string) => t.rl.observe(new Request("https://example.com/post", { headers: { "user-agent": GPTBOT, host: "example.com", "x-forwarded-for": ip } }));
    await t.rl.check();
    assert.ok(asked.includes("https://openai.com/gptbot.json"));
    const firstRound = asked.length;
    await fetchFrom("192.0.2.7"); // in the downloaded list
    await fetchFrom("20.171.206.17"); // in the bundled list only, which the download replaced
    now += 3_600_000;
    await t.rl.check();
    assert.equal(asked.length, firstRound, "not again within the day");

    now += 86_400_000;
    answer = () => new Response("<html>maintenance</html>", { status: 200 });
    await t.rl.check();
    assert.equal(asked.length, firstRound * 2, "a day later it tries again");
    await fetchFrom("192.0.2.8"); // the bad download kept the good copy

    // Another process sharing the database uses the lists without downloading them.
    const other = runlight({ store: t.rl.store, site: {}, now: () => now });
    await other.check();
    assert.equal(asked.length, firstRound * 2);
    await other.observe(new Request("https://example.com/post", { headers: { "user-agent": GPTBOT, host: "example.com", "x-forwarded-for": "192.0.2.9" } }));

    const titles = (await stored<{ title: string }>(t, "SELECT title FROM rl_events WHERE kind = 'fetch'")).map((r) => r.title).sort();
    assert.deepEqual(titles, ["mismatch", "verified", "verified", "verified"]);
  } finally {
    globalThis.fetch = real;
  }
});

if (kind === "sqlite") test("without updateAgentRanges, Runlight never downloads the lists", async () => {
  const real = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (async () => {
    asked++;
    return new Response("{}");
  }) as typeof fetch;
  try {
    const t = setup();
    await t.rl.check();
    assert.equal(asked, 0);
  } finally {
    globalThis.fetch = real;
  }
});

test("several sites in one install, told apart by hostname", async () => {
  const t = setup({
    sites: [
      { id: "brand-a", hostnames: ["brand-a.com"] },
      { id: "brand-b", hostnames: ["brand-b.com"], timezone: "America/Toronto" },
    ],
  });
  await t.send({ k: "pageview", u: "https://www.brand-a.com/", i: "x1" });
  await t.send({ k: "pageview", u: "https://brand-b.com/", i: "x2" });
  await t.send({ k: "pageview", u: "https://brand-b.com/two", i: "x3" });
  assert.equal((await t.get("/api/stats?period=today&site=brand-a")).stats.pageviews, 1);
  assert.equal((await t.get("/api/stats?period=today&site=brand-b")).stats.pageviews, 2);
  assert.equal((await t.get("/api/sites")).sites.length, 2);
  await assert.rejects(t.get("/api/stats?site=brand-c"));
});
}

test("a region name from a location database is kept readable, and a code stays a code", async () => {
  const { runlight } = await import("../src/index.js");
  const { sqlite } = await import("../src/stores/sqlite.js");
  const names: Record<string, { country: string; region: string; city: string }> = {
    "203.0.113.1": { country: "ca", region: "Ontario", city: "Toronto" },
    "203.0.113.2": { country: "GB", region: "ENG", city: "London" },
  };
  const rl = runlight({ store: sqlite({ path: ":memory:" }), geo: (ip) => names[ip] ?? null });
  const { GET, POST } = rl.routes({ token: null });
  for (const ip of Object.keys(names)) {
    await POST(new Request("https://x.com/runlight/e", { method: "POST", headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/129.0.0.0 Safari/537.36", "x-forwarded-for": ip }, body: JSON.stringify({ k: "pageview", u: "https://x.com/" }) }));
  }
  const rows = (await (await GET(new Request("https://x.com/runlight/api/breakdown?period=today&dimension=region"))).json()) as any;
  assert.deepEqual(rows.rows.map((r: any) => r.value).sort(), ["CA-Ontario", "GB-ENG"]);
});

test("a hosting platform's location headers count only when proxy headers are trusted", async () => {
  const { runlight } = await import("../src/index.js");
  const { sqlite } = await import("../src/stores/sqlite.js");
  const countries = async (trustProxy: boolean) => {
    const rl = runlight({ store: sqlite({ path: ":memory:" }), trustProxy, geo: () => ({ country: "DE", region: "BE", city: "Berlin" }) });
    const { GET, POST } = rl.routes({ token: null });
    const platform = { "cf-ipcountry": "US", "cf-region-code": "CA", "cf-ipcity": "San Francisco", "x-vercel-ip-country": "FR", "x-nf-geo": btoa(JSON.stringify({ country: { code: "JP" } })) };
    for (const [i, [name, value]] of Object.entries(platform).entries()) {
      // A visitor each, so each request opens a visit of its own.
      const ip = `203.0.113.${i + 1}`;
      const headers = { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/129.0.0.0 Safari/537.36", "x-forwarded-for": ip, [name]: value };
      await POST(new Request("https://x.com/runlight/e", { method: "POST", headers, body: JSON.stringify({ k: "pageview", u: `https://x.com/${name}` }) }), { ip });
    }
    const rows = (await (await GET(new Request("https://x.com/runlight/api/breakdown?period=today&dimension=country"))).json()) as any;
    return rows.rows.map((r: any) => r.value).sort();
  };
  assert.deepEqual(await countries(false), ["DE"], "without a proxy in front, a client writes them itself, so the lookup answers");
  assert.deepEqual(await countries(true), ["DE", "FR", "JP", "US"], "behind one, they come first, and the lookup answers where they name no country");
});

test("tracker requests over the per-address limit are dropped until the next minute", async () => {
  const { runlight } = await import("../src/index.js");
  const { sqlite } = await import("../src/stores/sqlite.js");
  let now = Date.UTC(2026, 9, 6, 12, 0, 0);
  const rl = runlight({ store: sqlite({ path: ":memory:" }), site: { hostnames: ["example.com"] }, rateLimit: 3, now: () => now });
  const { POST, GET } = rl.routes({ token: "t" });
  const hit = (ip: string, n: number) =>
    POST(new Request("https://example.com/runlight/e", {
      method: "POST",
      headers: { "user-agent": "Mozilla/5.0 (Macintosh) Chrome/129.0.0.0 Safari/537.36", "x-forwarded-for": ip },
      body: JSON.stringify({ k: "pageview", u: `https://example.com/${n}` }),
    }));
  for (let n = 0; n < 5; n++) assert.equal((await hit("203.0.113.9", n)).status, 202, "the answer never changes");
  await hit("198.51.100.1", 9);
  const views = async () => ((await (await GET(new Request("https://example.com/runlight/api/stats?period=today", { headers: { authorization: "Bearer t" } }))).json()) as any).stats.pageviews;
  assert.equal(await views(), 4, "three from the busy address, one from the other");
  now += 60_000;
  await hit("203.0.113.9", 7);
  assert.equal(await views(), 5, "a new minute starts a new count");
});

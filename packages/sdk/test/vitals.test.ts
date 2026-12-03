import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import { parsePayload, roundShift, roundVital } from "../src/payload.js";
import { binned, percentile, VITAL_BANDS } from "../src/vitals.js";
import { ClickHouseStore } from "../src/stores/clickhouse.js";
import { TRACKER, TRACKER_VITALS } from "../src/generated/tracker.js";
import { SAFARI_IPHONE, STORES, cleanup, setup as setupFor, type StoreKind } from "./helpers.js";

after(cleanup);

test("a time is kept rounded up, so it never grades better than it was", () => {
  // Google's lines all fall on a step, so a value just over one stays over it.
  for (const [given, kept] of [[0, 0], [2500, 2500], [2501, 2510], [2509.9, 2510], [4001, 4010], [201, 210], [10_000, 10_000], [10_001, 10_100]]) {
    assert.equal(roundVital(given!), kept, `${given} ms`);
  }
  // Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
  for (const [given, kept] of [[0, 0], [0.07, 70], [0.1, 100], [0.1001, 101], [0.25, 250], [0.2501, 251], [1.0001, 1010], [12, 10_000]]) {
    assert.equal(roundShift(given!), kept, `CLS ${given}`);
  }
});

test("a vitals hit needs its pageview's id and at least one sane number", () => {
  const base = { k: "vitals", u: "https://example.com/", i: "pv1" };
  const parse = (body: object) => parsePayload(JSON.stringify(body));
  assert.deepEqual(parse({ ...base, v: { l: 2501, c: 0.07, t: 300 } })?.vitals, { lcp: 2510, inp: null, cls: 70, fcp: null, ttfb: 300 });
  assert.equal(parse({ ...base, i: "", v: { l: 1000 } }), null, "no pageview");
  assert.equal(parse({ ...base, v: {} }), null, "nothing measured");
  assert.equal(parse({ ...base, v: { l: "1000", c: -1, f: Infinity, t: 70_000 } }), null, "nothing sane: text, negative, infinite, past a minute");
  assert.equal(parse({ ...base, v: [1000] }), null, "not an object");
  // Vitals sent with another kind of hit are not read.
  assert.equal(parse({ k: "pageview", u: "https://example.com/", i: "pv1", v: { l: 1000 } })?.vitals, null);
});

test("percentiles are the nearest rank, as Google's are, and bars break on Google's lines", () => {
  const loads = [1000, 2000, 3000, 4000].map((value) => ({ value, n: 1 }));
  assert.equal(percentile(loads, 0.5), 2000);
  assert.equal(percentile(loads, 0.75), 3000);
  assert.equal(percentile(loads, 0.9), 4000);
  assert.equal(percentile([], 0.75), null);
  assert.equal(percentile([{ value: 500, n: 3 }, { value: 100, n: 1 }], 0.25), 100, "sorted before it is read");
  for (const metric of ["lcp", "inp", "cls", "fcp", "ttfb"] as const) {
    const [good, poor] = VITAL_BANDS[metric];
    const bins = binned([{ value: good, n: 1 }, { value: poor, n: 1 }], metric);
    // A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
    assert.ok(bins.some((b) => b.to === good && b.n === 1), `${metric}: a bar ends on the good line`);
    assert.ok(bins.some((b) => b.to === poor && b.n === 1), `${metric}: a bar ends on the poor line`);
    assert.equal(bins[bins.length - 1]!.to, poor * 1.5, `${metric}: bars run to half again past the poor line`);
  }
  assert.equal(binned([{ value: 999_999, n: 2 }], "lcp").at(-1)!.n, 2, "the last bar holds everything past the end");
});

test("the tracker is built twice, and only the build with vitals measures them", () => {
  assert.ok(!TRACKER.includes("layout-shift"));
  assert.ok(TRACKER_VITALS.includes("layout-shift") && TRACKER_VITALS.includes("largest-contentful-paint"));
});

for (const kind of STORES) describe(kind, () => suite(kind));

function suite(kind: StoreKind) {
  const setup = () => setupFor(kind);
  const patch = async (t: ReturnType<typeof setup>, body: object) => {
    const answer = await t.routes.PATCH(
      new Request("https://example.com/runlight/api/sites/default", { method: "PATCH", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: JSON.stringify(body) }),
    );
    assert.equal(answer.status, 200, await answer.clone().text());
  };
  const vitalsRows = async (t: ReturnType<typeof setup>): Promise<Array<Record<string, unknown>>> =>
    t.rl.store instanceof ClickHouseStore
      ? t.rl.store.clickhouse.all(`SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview`)
      : t.rl.store.db.all(`SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview`);
  const script = async (t: ReturnType<typeof setup>) => (await t.routes.GET(new Request("https://example.com/runlight/s.js"))).text();

  test("Core Web Vitals are kept only for a site that measures them, once per page load", async () => {
    const t = setup();
    await t.send({ k: "pageview", u: "https://example.com/", i: "pv1" });
    t.advance(3_000);
    await t.send({ k: "vitals", u: "https://example.com/", i: "pv1", v: { l: 1200 } });
    assert.deepEqual(await vitalsRows(t), [], "off until it is turned on");
    assert.ok(!(await script(t)).includes("layout-shift"), "the plain tracker while off");
    assert.equal((await t.get("/api/vitals?period=today")).measuring, false);

    await patch(t, { vitals: true });
    assert.equal((await t.get("/api/sites")).sites[0].vitals, true);
    assert.ok((await script(t)).includes("layout-shift"), "the tracker that measures them once on");

    const pageviewAt = t.now - 3_000;
    await t.send({ k: "vitals", u: "https://example.com/", i: "pv1", v: { l: 2501, c: 0 } });
    t.advance(60_000);
    // Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
    await t.send({ k: "vitals", u: "https://example.com/", i: "pv1", v: { l: 2501, c: 0.12, i: 240 } });
    // Not for a pageview Runlight never saw, nor for another site's.
    await t.send({ k: "vitals", u: "https://example.com/", i: "nopv", v: { l: 900 } });
    const rows = await vitalsRows(t);
    assert.equal(rows.length, 1);
    assert.deepEqual({ ...rows[0], ts: Number(rows[0]!.ts), lcp: Number(rows[0]!.lcp), inp: Number(rows[0]!.inp), cls: Number(rows[0]!.cls) }, { pageview: "pv1", ts: pageviewAt, lcp: 2510, inp: 240, cls: 120 });

    await patch(t, { vitals: false });
    assert.ok(!(await script(t)).includes("layout-shift"), "the plain tracker again once off");
  });

  test("the vitals report: percentiles, grades, the pass rate, bars, pages, countries, and devices", async () => {
    const t = setup();
    await patch(t, { vitals: true });
    const loads: Array<[string, string, string | undefined, Record<string, number>]> = [
      ["a", "/", "GB", { l: 1000, i: 100, c: 0.01, f: 800, t: 200 }],
      ["b", "/", "GB", { l: 2000, c: 0.05, f: 900, t: 300 }],
      ["c", "/slow", "US", { l: 3000, i: 300, c: 0.2, f: 2000, t: 900 }],
      ["d", "/slow", "US", { l: 5000, i: 600, c: 0.3, f: 3500, t: 2000 }],
    ];
    for (const [id, path, country, v] of loads) {
      const phone = id === "d";
      await t.send({ k: "pageview", u: `https://example.com${path}`, i: id }, { ip: `203.0.113.${id.charCodeAt(0)}`, ua: phone ? SAFARI_IPHONE : undefined, headers: country ? { "x-vercel-ip-country": country } : {} });
      await t.send({ k: "vitals", u: `https://example.com${path}`, i: id, v }, { ip: `203.0.113.${id.charCodeAt(0)}`, ua: phone ? SAFARI_IPHONE : undefined });
      t.advance(1_000);
    }
    const report = await t.get("/api/vitals?period=today&compare=off");
    assert.equal(report.loads, 4);
    assert.deepEqual(
      { p50: report.metrics.lcp.p50, p75: report.metrics.lcp.p75, p90: report.metrics.lcp.p90, n: report.metrics.lcp.n },
      { p50: 2000, p75: 3000, p90: 5000, n: 4 },
    );
    assert.deepEqual([report.metrics.lcp.good, report.metrics.lcp.improve, report.metrics.lcp.poor], [0.5, 0.25, 0.25]);
    assert.equal(report.metrics.inp.n, 3, "INP only where someone interacted");
    assert.equal(report.metrics.cls.p75, 200);
    // Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
    assert.deepEqual(report.passed, { measured: 4, passed: 2 });
    assert.equal(report.metrics.lcp.bins.reduce((n: number, b: { n: number }) => n + b.n, 0), 4);
    assert.deepEqual(report.pages.map((p: any) => [p.path, p.loads, p.lcp]), [["/", 2, 2000], ["/slow", 2, 5000]]);
    assert.deepEqual(report.countries.map((c: any) => [c.country, c.loads, c.lcp]), [["GB", 2, 2000], ["US", 2, 5000]]);
    const phones = await t.get("/api/vitals?period=today&compare=off&filter=device:is:mobile");
    assert.deepEqual([phones.loads, phones.metrics.lcp.p75], [1, 5000]);
    const slow = await t.get("/api/vitals?period=today&compare=off&filter=page:is:/slow");
    assert.deepEqual([slow.loads, slow.metrics.lcp.p50], [2, 3000]);
  });

  test("vitals go with retention and with their site", async () => {
    const t = setup();
    await patch(t, { vitals: true });
    await t.send({ k: "pageview", u: "https://example.com/", i: "old" });
    await t.send({ k: "vitals", u: "https://example.com/", i: "old", v: { l: 1000 } });
    const cutoff = t.now + 1;
    t.advance(86_400_000);
    await t.send({ k: "pageview", u: "https://example.com/", i: "new" }, { ip: "198.51.100.9" });
    await t.send({ k: "vitals", u: "https://example.com/", i: "new", v: { l: 1000 } }, { ip: "198.51.100.9" });
    await t.rl.store.dropBefore("default", cutoff);
    assert.deepEqual((await vitalsRows(t)).map((r) => r.pageview), ["new"]);
    await t.rl.store.deleteSite("default");
    assert.deepEqual(await vitalsRows(t), []);
  });

  test("realtime names cities only when asked, and never to a share link", async () => {
    const t = setup();
    await t.send({ k: "pageview", u: "https://example.com/", i: "rt1" }, { headers: { "x-vercel-ip-country": "CA", "x-vercel-ip-country-region": "ON", "x-vercel-ip-city": "Toronto" } });
    assert.equal((await t.get("/api/realtime")).cities, undefined);
    const live = await t.get("/api/realtime?cities=1");
    assert.deepEqual(live.cities, [{ country: "CA", region: "CA-ON", city: "Toronto", visitors: 1 }]);
    assert.deepEqual(live.devices, [{ value: "desktop", visitors: 1 }]);
    assert.equal(live.recent[0].browser, "Chrome");
    // A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
    const made = await t.routes.POST(new Request("https://example.com/runlight/api/shares", { method: "POST", headers: { authorization: "Bearer secret", "content-type": "application/json" }, body: "{}" }));
    const { share } = (await made.json()) as { share: { id: string } };
    const shared = await (await t.routes.GET(new Request("https://example.com/runlight/api/realtime?cities=1", { headers: { "x-runlight-share": share.id } }))).json();
    assert.equal(shared.visitors, 1);
    assert.deepEqual(shared.recent, []);
    assert.equal(shared.cities, undefined);
    // Vitals are a share link's to read, as the other reports are.
    assert.equal((await t.routes.GET(new Request("https://example.com/runlight/api/vitals?period=today", { headers: { "x-runlight-share": share.id } }))).status, 200);
  });
}

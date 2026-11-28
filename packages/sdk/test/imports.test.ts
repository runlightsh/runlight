import assert from "node:assert/strict";
import { after, test } from "node:test";
import { ROLLUP_STORES, STORES, cleanup, setup } from "./helpers.js";

after(cleanup);

const DAY = 86_400_000;

/** A day's totals as the dashboard sends them, with the numbers not given at zero. */
const row = (day: string, dim: string, value: string, numbers: Record<string, number>) => ({
  day,
  dim,
  value,
  visitors: 0,
  visits: 0,
  pageviews: 0,
  bounced: 0,
  duration: 0,
  engaged: 0,
  views: 0,
  scrollSum: 0,
  scrollN: 0,
  events: 0,
  ...numbers,
});

/** Three days of September as Plausible would have counted them. */
const september = [
  row("2026-09-01", "", "", { visitors: 10, visits: 12, pageviews: 30, bounced: 4, duration: 600_000 }),
  row("2026-09-01", "source", "Google", { visitors: 6, visits: 7, pageviews: 20, bounced: 2, duration: 400_000 }),
  row("2026-09-01", "page", "/", { visitors: 8, visits: 9, pageviews: 13, engaged: 90_000, views: 6 }),
  row("2026-09-01", "event", "Signup", { visitors: 2, events: 3 }),
  row("2026-09-02", "", "", { visitors: 5, visits: 6, pageviews: 9, bounced: 2, duration: 120_000 }),
  row("2026-09-02", "source", "Google", { visitors: 1, visits: 1, pageviews: 2, bounced: 0, duration: 10_000 }),
  row("2026-10-20", "", "", { visitors: 99, visits: 99, pageviews: 99 }),
];

function api(t: ReturnType<typeof setup>) {
  const call = async (method: string, path: string, body?: unknown) => {
    const handler = method === "GET" ? t.routes.GET : method === "DELETE" ? t.routes.DELETE : t.routes.POST;
    const response = await handler(
      new Request(`https://example.com/runlight${path}`, {
        method,
        headers: { authorization: "Bearer secret", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as any };
  };
  return {
    call,
    stats: async (from: string, to: string) => (await t.get(`/api/stats?from=${from}&to=${to}&compare=off`)).stats,
    sources: async (from: string, to: string) => (await t.get(`/api/breakdown?from=${from}&to=${to}&dimension=source`)).rows,
  };
}

for (const kind of ROLLUP_STORES) {
  test(`${kind}: imported daily totals are reviewed, then kept, then shown, then rolled back`, async () => {
    const t = setup(kind, { site: { hostnames: ["example.com"], timezone: "UTC" } });
    const { call, stats, sources } = api(t);
    // The site's first visit here, on October 6th: imported days must come before it.
    await t.send({ k: "pageview", u: "https://example.com/", i: "own1" });

    assert.deepEqual((await call("GET", "/api/imports")).body, { imports: [] });
    assert.equal((await call("POST", "/api/imports", { source: "umami" })).body.code, "import_source");
    const started = await call("POST", "/api/imports", { source: "plausible" });
    assert.equal(started.status, 201);
    const id = started.body.import.id as string;
    assert.match(id, /^[a-f0-9]{24}$/);
    assert.deepEqual({ ...started.body.import, id: "", createdAt: 0 }, { id: "", source: "plausible", state: "review", createdAt: 0, keptAt: null, from: "", to: "", days: 0, visitors: 0, visits: 0, pageviews: 0 });

    // A bad row refuses the whole request and says which.
    const bad = await call("POST", `/api/imports/${id}/rows`, { rows: [september[0], { ...september[1], visits: -1 }] });
    assert.deepEqual([bad.status, bad.body.code, bad.body.params], [400, "import_rows_bad", { row: "1" }]);
    assert.equal((await call("POST", `/api/imports/${id}/rows`, { rows: [row("2026-02-30", "", "", {})] })).body.code, "import_rows_bad");
    assert.equal((await call("POST", `/api/imports/${id}/rows`, { rows: [row("2026-09-01", "page", "", {})] })).body.code, "import_rows_bad");
    assert.equal((await call("POST", `/api/imports/${id}/rows`, { rows: [row("2026-09-01", "nonsense", "x", {})] })).body.code, "import_rows_bad");

    // The day after the first visit here is left out, so nothing is counted twice.
    assert.deepEqual((await call("POST", `/api/imports/${id}/rows`, { rows: september })).body, { addedDays: 2, skippedDays: 1, rows: 6 });
    // Sending a day again replaces it.
    assert.deepEqual((await call("POST", `/api/imports/${id}/rows`, { rows: september.slice(4, 6) })).body, { addedDays: 1, skippedDays: 0, rows: 2 });

    const review = (await call("GET", `/api/imports/${id}`)).body;
    assert.deepEqual({ ...review.import, createdAt: 0 }, { id, source: "plausible", state: "review", createdAt: 0, keptAt: null, from: "2026-09-01", to: "2026-09-02", days: 2, visitors: 15, visits: 18, pageviews: 39 });
    assert.deepEqual(review.months, [{ month: "2026-09", visitors: 15, visits: 18, pageviews: 39 }]);
    // In review, no report shows it.
    assert.equal((await stats("2026-09-01", "2026-09-30")).visitors, 0);

    const kept = await call("POST", `/api/imports/${id}/keep`);
    assert.equal(kept.body.import.state, "kept");
    assert.equal(kept.body.import.keptAt, t.now);
    assert.equal((await call("POST", `/api/imports/${id}/rows`, { rows: september.slice(0, 1) })).status, 409);
    const shown = await stats("2026-09-01", "2026-09-30");
    assert.deepEqual([shown.visitors, shown.visits, shown.pageviews], [15, 18, 39]);
    assert.deepEqual((await sources("2026-09-01", "2026-09-30")).map((r: any) => [r.value, r.visitors]), [["Google", 7]]);
    // A range reaching past the import adds the site's own visits to it.
    assert.equal((await stats("2026-09-01", "2026-10-06")).visitors, 16);

    assert.deepEqual((await call("DELETE", `/api/imports/${id}`)).body, { ok: true });
    assert.equal((await stats("2026-09-01", "2026-09-30")).visitors, 0);
    assert.deepEqual((await call("GET", "/api/imports")).body, { imports: [] });
    assert.equal((await call("GET", `/api/imports/${id}`)).status, 404);
  });

  test(`${kind}: kept days stay through what builds days again, and retention takes them as it takes visits`, async () => {
    const t = setup(kind, { site: { hostnames: ["example.com"], timezone: "UTC" } });
    const { call, stats } = api(t);
    await t.send({ k: "pageview", u: "https://example.com/", i: "own1" });
    const id = (await call("POST", "/api/imports", { source: "plausible" })).body.import.id;
    await call("POST", `/api/imports/${id}/rows`, { rows: [...september.slice(0, 6), row("2026-09-01", "event", "Join", { visitors: 1, events: 1 })] });
    await call("POST", `/api/imports/${id}/keep`);

    // A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
    await t.rl.store.clearRollups("default");
    await t.rl.buildRollups();
    assert.equal((await stats("2026-09-01", "2026-09-30")).visitors, 15);

    // A click goal renamed takes its imported events along, added to any already under the new name.
    const goal = await call("POST", "/api/goals", { name: "Signup", kind: "click", match: "#signup", clickBy: "selector", valueMode: "none" });
    assert.equal(goal.status, 201, JSON.stringify(goal.body));
    const renamed = await t.routes.PATCH(
      new Request(`https://example.com/runlight/api/goals/${goal.body.goal.id}`, {
        method: "PATCH",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ name: "Join", kind: "click", match: "#signup", clickBy: "selector", valueMode: "none" }),
      }),
    );
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const events = (await t.get("/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=event")).rows.map((r: any) => [r.value, r.visitors, r.events]);
    assert.deepEqual(events, [["Join", 3, 4]]);

    // Keeping visits for six months deletes the September days once October 2027 comes.
    t.advance(400 * DAY);
    await t.rl.updateSite("default", { retentionMonths: 6 });
    await t.rl.idle();
    assert.deepEqual((await call("GET", "/api/imports")).body, { imports: [] });
  });

  test(`${kind}: a new import throws away one still in review, and a kept day belongs to its import alone`, async () => {
    const t = setup(kind, { site: { hostnames: ["example.com"], timezone: "UTC" } });
    const { call } = api(t);
    const first = (await call("POST", "/api/imports", { source: "plausible" })).body.import.id;
    await call("POST", `/api/imports/${first}/rows`, { rows: september.slice(0, 2) });
    t.advance(1000);
    const second = (await call("POST", "/api/imports", { source: "plausible" })).body.import.id;
    assert.deepEqual((await call("GET", "/api/imports")).body.imports.map((i: any) => i.id), [second]);
    await call("POST", `/api/imports/${second}/rows`, { rows: september.slice(0, 2) });
    await call("POST", `/api/imports/${second}/keep`);
    t.advance(1000);
    const third = (await call("POST", "/api/imports", { source: "plausible" })).body.import.id;
    assert.deepEqual((await call("POST", `/api/imports/${third}/rows`, { rows: september.slice(0, 6) })).body, { addedDays: 1, skippedDays: 1, rows: 2 });
    assert.deepEqual((await call("GET", "/api/imports")).body.imports.map((i: any) => [i.id, i.state, i.days]), [
      [third, "review", 1],
      [second, "kept", 1],
    ]);
  });
}

if (STORES.includes("clickhouse")) {
  test("clickhouse: imports are refused, since it keeps no daily totals to import into", async () => {
    const t = setup("clickhouse", { site: { hostnames: ["example.com"], timezone: "UTC" } });
    const { call } = api(t);
    for (const [method, path, body] of [
      ["GET", "/api/imports"],
      ["POST", "/api/imports", { source: "plausible" }],
      ["POST", "/api/imports/0123456789abcdef01234567/rows", { rows: [september[0]] }],
    ] as const) {
      const answer = await call(method, path, body);
      assert.deepEqual([answer.status, answer.body.code], [400, "imports_unsupported"], `${method} ${path}`);
    }
  });
}

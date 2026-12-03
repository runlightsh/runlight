"""Core Web Vitals and the live map's cities, as vitals.test.ts tests them: rounding, parsing, percentiles, bars, the
two trackers, and on every database the setting, the hits, the report, retention, and realtime."""

from __future__ import annotations

import json
from typing import Any

import pytest
from support.databases import store_kinds
from support.routes import clear_env
from support.store import NOW

from runlight import Runlight, _js, assets
from runlight.http import Request
from runlight.payload import parse_payload, round_shift, round_vital
from runlight.store import Stores
from runlight.vitals import VITAL_BANDS, binned, percentile

KINDS = store_kinds()
CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"
SAFARI_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"


@pytest.fixture(autouse=True)
def _no_env():
    with clear_env():
        yield


def test_a_time_is_kept_rounded_up_so_it_never_grades_better_than_it_was() -> None:
    # Google's lines all fall on a step, so a value just over one stays over it.
    for given, kept in [(0, 0), (2500, 2500), (2501, 2510), (2509.9, 2510), (4001, 4010), (201, 210), (10_000, 10_000), (10_001, 10_100)]:
        assert round_vital(given) == kept, f"{given} ms"
    # Layout shift in thousandths, worked out in whole ten-thousandths so 0.07 is 70 and not 71.
    for given, kept in [(0, 0), (0.07, 70), (0.1, 100), (0.1001, 101), (0.25, 250), (0.2501, 251), (1.0001, 1010), (12, 10_000)]:
        assert round_shift(given) == kept, f"CLS {given}"


def test_a_vitals_hit_needs_its_pageviews_id_and_at_least_one_sane_number() -> None:
    base = {"k": "vitals", "u": "https://example.com/", "i": "pv1"}

    def parse(body: Any) -> dict[str, Any] | None:
        return parse_payload(json.dumps(body))

    assert (parse({**base, "v": {"l": 2501, "c": 0.07, "t": 300}}) or {}).get("vitals") == {"lcp": 2510, "inp": None, "cls": 70, "fcp": None, "ttfb": 300}
    assert parse({**base, "i": "", "v": {"l": 1000}}) is None, "no pageview"
    assert parse({**base, "v": {}}) is None, "nothing measured"
    # Infinity is not JSON, so 1e999 stands in for it, as JSON.parse reads it as Infinity.
    assert parse_payload('{"k":"vitals","u":"https://example.com/","i":"pv1","v":{"l":"1000","c":-1,"f":1e999,"t":70000}}') is None, (
        "nothing sane: text, negative, infinite, past a minute"
    )
    assert parse({**base, "v": [1000]}) is None, "not an object"
    assert parse({**base, "v": {"l": True}}) is None, "true is not a number"
    # Vitals sent with another kind of hit are not read.
    pageview = parse({"k": "pageview", "u": "https://example.com/", "i": "pv1", "v": {"l": 1000}})
    assert pageview is not None and pageview["vitals"] is None


def test_percentiles_are_the_nearest_rank_as_googles_are_and_bars_break_on_googles_lines() -> None:
    loads = [{"value": value, "n": 1} for value in (1000, 2000, 3000, 4000)]
    assert percentile(loads, 0.5) == 2000
    assert percentile(loads, 0.75) == 3000
    assert percentile(loads, 0.9) == 4000
    assert percentile([], 0.75) is None
    assert percentile([{"value": 500, "n": 3}, {"value": 100, "n": 1}], 0.25) == 100, "sorted before it is read"
    for metric in ("lcp", "inp", "cls", "fcp", "ttfb"):
        good, poor = VITAL_BANDS[metric]
        bins = binned([{"value": good, "n": 1}, {"value": poor, "n": 1}], metric)
        # A load on a line is in the bar that ends on it, so no bar holds loads of two grades.
        assert any(b["to"] == good and b["n"] == 1 for b in bins), f"{metric}: a bar ends on the good line"
        assert any(b["to"] == poor and b["n"] == 1 for b in bins), f"{metric}: a bar ends on the poor line"
        assert bins[-1]["to"] == poor * 1.5, f"{metric}: bars run to half again past the poor line"
    assert binned([{"value": 999_999, "n": 2}], "lcp")[-1]["n"] == 2, "the last bar holds everything past the end"
    assert [len(binned([], metric)) for metric in ("lcp", "inp", "cls", "fcp", "ttfb")] == [24, 30, 30, 30, 27]


def test_the_tracker_is_built_twice_and_only_the_build_with_vitals_measures_them() -> None:
    assert "layout-shift" not in assets.TRACKER
    assert "layout-shift" in assets.TRACKER_VITALS and "largest-contentful-paint" in assets.TRACKER_VITALS
    assert assets.TRACKER_HASH != assets.TRACKER_VITALS_HASH
    assert 0 < assets.TRACKER_BYTES < assets.TRACKER_VITALS_BYTES


class Site:
    """A Runlight with a clock the test moves, on October 6th at noon UTC, read through its routes as the owner."""

    def __init__(self, databases: Any, kind: str) -> None:
        self.now = NOW
        self.rl = Runlight({"store": Stores.from_db(databases.db(kind)), "now": lambda: self.now, "site": {"hostnames": ["example.com"], "timezone": "UTC"}})
        self.routes = self.rl.routes({"token": "secret"})

    def advance(self, ms: int) -> None:
        self.now += ms

    def send(self, body: dict[str, Any], ip: str = "203.0.113.1", ua: str = CHROME, headers: dict[str, str] | None = None) -> None:
        response = self.routes.handle(
            Request("https://example.com/runlight/e", "POST", {"user-agent": ua, "x-forwarded-for": ip, **(headers or {})}, _js.dumps(body))
        )
        assert response.status == 202

    def get(self, path: str, headers: dict[str, str] | None = None) -> Any:
        response = self.routes.handle(Request(f"https://example.com/runlight{path}", "GET", headers or {"authorization": "Bearer secret"}))
        assert response.status == 200, f"{path}: {response.status} {response.text()}"
        return _js.loads(response.text())

    def patch(self, body: dict[str, Any]) -> None:
        response = self.routes.handle(
            Request(
                "https://example.com/runlight/api/sites/default",
                "PATCH",
                {"authorization": "Bearer secret", "content-type": "application/json"},
                _js.dumps(body),
            )
        )
        assert response.status == 200, response.text()

    def script(self) -> str:
        return self.routes.handle(Request("https://example.com/runlight/s.js")).text()

    def vitals_rows(self) -> list[dict[str, Any]]:
        rows = self.rl.store.db.all("SELECT pageview, ts, lcp, inp, cls FROM rl_vitals ORDER BY pageview")
        return [{k: (v if v is None or k == "pageview" else int(v)) for k, v in row.items()} for row in rows]


@pytest.mark.parametrize("kind", KINDS)
def test_core_web_vitals_are_kept_only_for_a_site_that_measures_them_once_per_page_load(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    t.send({"k": "pageview", "u": "https://example.com/", "i": "pv1"})
    t.advance(3_000)
    t.send({"k": "vitals", "u": "https://example.com/", "i": "pv1", "v": {"l": 1200}})
    assert t.vitals_rows() == [], "off until it is turned on"
    assert "layout-shift" not in t.script(), "the plain tracker while off"
    assert t.get("/api/vitals?period=today")["measuring"] is False

    t.patch({"vitals": True})
    assert t.get("/api/sites")["sites"][0]["vitals"] is True
    assert "layout-shift" in t.script(), "the tracker that measures them once on"

    pageview_at = t.now - 3_000
    t.send({"k": "vitals", "u": "https://example.com/", "i": "pv1", "v": {"l": 2501, "c": 0}})
    t.advance(60_000)
    # Reported again as the page goes on: the latest numbers replace the first, at the page load's own time.
    t.send({"k": "vitals", "u": "https://example.com/", "i": "pv1", "v": {"l": 2501, "c": 0.12, "i": 240}})
    # Not for a pageview Runlight never saw.
    t.send({"k": "vitals", "u": "https://example.com/", "i": "nopv", "v": {"l": 900}})
    assert t.vitals_rows() == [{"pageview": "pv1", "ts": pageview_at, "lcp": 2510, "inp": 240, "cls": 120}]

    t.patch({"vitals": False})
    assert "layout-shift" not in t.script(), "the plain tracker again once off"


@pytest.mark.parametrize("kind", KINDS)
def test_the_vitals_report_percentiles_grades_the_pass_rate_bars_pages_countries_and_devices(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    t.patch({"vitals": True})
    loads = [
        ("a", "/", "GB", {"l": 1000, "i": 100, "c": 0.01, "f": 800, "t": 200}),
        ("b", "/", "GB", {"l": 2000, "c": 0.05, "f": 900, "t": 300}),
        ("c", "/slow", "US", {"l": 3000, "i": 300, "c": 0.2, "f": 2000, "t": 900}),
        ("d", "/slow", "US", {"l": 5000, "i": 600, "c": 0.3, "f": 3500, "t": 2000}),
    ]
    for id_, path, country, v in loads:
        ip = f"203.0.113.{ord(id_)}"
        ua = SAFARI_IPHONE if id_ == "d" else CHROME
        t.send({"k": "pageview", "u": f"https://example.com{path}", "i": id_}, ip, ua, {"x-vercel-ip-country": country})
        t.send({"k": "vitals", "u": f"https://example.com{path}", "i": id_, "v": v}, ip, ua)
        t.advance(1_000)
    report = t.get("/api/vitals?period=today&compare=off")
    assert report["loads"] == 4
    lcp = report["metrics"]["lcp"]
    assert {k: lcp[k] for k in ("p50", "p75", "p90", "n")} == {"p50": 2000, "p75": 3000, "p90": 5000, "n": 4}
    assert [lcp["good"], lcp["improve"], lcp["poor"]] == [0.5, 0.25, 0.25]
    assert report["metrics"]["inp"]["n"] == 3, "INP only where someone interacted"
    assert report["metrics"]["cls"]["p75"] == 200
    # Good on all three: a (all good) and b (no interaction, so it counts on LCP and CLS alone).
    assert report["passed"] == {"measured": 4, "passed": 2}
    assert sum(b["n"] for b in lcp["bins"]) == 4
    assert [[p["path"], p["loads"], p["lcp"]] for p in report["pages"]] == [["/", 2, 2000], ["/slow", 2, 5000]]
    assert [[c["country"], c["loads"], c["lcp"]] for c in report["countries"]] == [["GB", 2, 2000], ["US", 2, 5000]]
    # The series has one point a bucket, the hour the loads were in holding them.
    assert len(lcp["series"]["p75"]) == len(report["starts"]) == 24
    assert lcp["series"]["p75"][12] == 3000
    phones = t.get("/api/vitals?period=today&compare=off&filter=device:is:mobile")
    assert [phones["loads"], phones["metrics"]["lcp"]["p75"]] == [1, 5000]
    slow = t.get("/api/vitals?period=today&compare=off&filter=page:is:/slow")
    assert [slow["loads"], slow["metrics"]["lcp"]["p50"]] == [2, 3000]
    compared = t.get("/api/vitals?period=today&compare=previous")
    assert compared["previousPassed"] == {"measured": 0, "passed": 0}
    assert compared["metrics"]["lcp"]["previous"] is None


@pytest.mark.parametrize("kind", KINDS)
def test_vitals_go_with_retention_and_with_their_site(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    t.patch({"vitals": True})
    t.send({"k": "pageview", "u": "https://example.com/", "i": "old"})
    t.send({"k": "vitals", "u": "https://example.com/", "i": "old", "v": {"l": 1000}})
    cutoff = t.now + 1
    t.advance(86_400_000)
    t.send({"k": "pageview", "u": "https://example.com/", "i": "new"}, "198.51.100.9")
    t.send({"k": "vitals", "u": "https://example.com/", "i": "new", "v": {"l": 1000}}, "198.51.100.9")
    t.rl.store.drop_before("default", cutoff)
    assert [r["pageview"] for r in t.vitals_rows()] == ["new"]
    t.rl.store.delete_site("default")
    assert t.vitals_rows() == []


@pytest.mark.parametrize("kind", KINDS)
def test_vitals_whose_visit_is_gone_are_swept_with_the_orphaned_events(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    t.patch({"vitals": True})
    t.send({"k": "pageview", "u": "https://example.com/", "i": "gone"})
    t.send({"k": "vitals", "u": "https://example.com/", "i": "gone", "v": {"l": 1000}})
    t.rl.store.db.run("DELETE FROM rl_sessions")
    t.rl.store.drop_orphans("default", 0, t.now + 1)
    assert t.vitals_rows() == []


@pytest.mark.parametrize("kind", KINDS)
def test_realtime_names_cities_only_when_asked_and_never_to_a_share_link(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    t.send(
        {"k": "pageview", "u": "https://example.com/", "i": "rt1"},
        headers={"x-vercel-ip-country": "CA", "x-vercel-ip-country-region": "ON", "x-vercel-ip-city": "Toronto"},
    )
    assert "cities" not in t.get("/api/realtime")
    live = t.get("/api/realtime?cities=1")
    assert live["cities"] == [{"country": "CA", "region": "CA-ON", "city": "Toronto", "visitors": 1}]
    assert live["devices"] == [{"value": "desktop", "visitors": 1}]
    assert live["recent"][0]["browser"] == "Chrome"
    # A share link sees how many are here and from where by country, but no feed and no cities, asked or not.
    made = t.routes.handle(
        Request("https://example.com/runlight/api/shares", "POST", {"authorization": "Bearer secret", "content-type": "application/json"}, "{}")
    )
    share = _js.loads(made.text())["share"]["id"]
    shared = t.get("/api/realtime?cities=1", {"x-runlight-share": share})
    assert shared["visitors"] == 1
    assert shared["recent"] == []
    assert "cities" not in shared
    # Vitals are a share link's to read, as the other reports are.
    assert t.get("/api/vitals?period=today", {"x-runlight-share": share})["measuring"] is False


def test_the_site_list_says_how_large_each_tracker_is_and_a_share_is_not_told() -> None:
    rl = Runlight({"store": Stores.sqlite(":memory:"), "now": lambda: NOW, "site": {"hostnames": ["example.com"], "timezone": "UTC"}})
    routes = rl.routes({"token": "secret"})
    owner = _js.loads(routes.handle(Request("https://example.com/runlight/api/sites", "GET", {"authorization": "Bearer secret"})).text())
    assert owner["tracker"] == {"bytes": assets.TRACKER_BYTES, "vitalsBytes": assets.TRACKER_VITALS_BYTES}
    assert owner["sites"][0]["vitals"] is False
    made = routes.handle(Request("https://example.com/runlight/api/shares", "POST", {"authorization": "Bearer secret", "content-type": "application/json"}, "{}"))
    share = _js.loads(made.text())["share"]["id"]
    shared = _js.loads(routes.handle(Request("https://example.com/runlight/api/sites", "GET", {"x-runlight-share": share})).text())
    assert "tracker" not in shared
    assert shared["sites"][0]["vitals"] is False, "a share sees it too, so its dashboard shows the box or not"


def test_the_dashboard_finds_the_places_and_they_are_served_for_a_year() -> None:
    rl = Runlight({"store": Stores.sqlite(":memory:"), "site": {"hostnames": ["example.com"], "timezone": "UTC"}})
    routes = rl.routes({"token": "secret"})
    page = routes.handle(Request("https://example.com/runlight/", "GET", {"authorization": "Bearer secret"})).text()
    assert f'data-places="/runlight/assets/places.{assets.PLACES_HASH}.json"' in page
    places = routes.handle(Request(f"https://example.com/runlight/assets/places.{assets.PLACES_HASH}.json"))
    assert places.status == 200
    assert places.headers.get("cache-control") == "public, max-age=31536000, immutable"
    assert places.text() == assets.PLACES_JSON
    assert routes.handle(Request("https://example.com/runlight/assets/places.000000000000.json")).status == 404


def test_patching_vitals_takes_a_boolean_only() -> None:
    rl = Runlight({"store": Stores.sqlite(":memory:"), "site": {"hostnames": ["example.com"], "timezone": "UTC"}})
    routes = rl.routes({"token": "secret"})
    for bad in ("yes", 1, 0, None):
        answer = routes.handle(
            Request(
                "https://example.com/runlight/api/sites/default",
                "PATCH",
                {"authorization": "Bearer secret", "content-type": "application/json"},
                _js.dumps({"vitals": bad}),
            )
        )
        assert answer.status == 400, bad
        assert _js.loads(answer.text()) == {"error": "vitals is true or false", "code": "vitals_bad"}
    assert rl.vitals("default") is False

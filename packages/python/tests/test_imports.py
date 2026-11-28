"""Daily totals imported from another service, as imports.test.ts tests them."""

from __future__ import annotations

import re
from typing import Any

import pytest
from support.databases import store_kinds
from support.routes import clear_env
from support.store import DAY, NOW

from runlight import Runlight, _js
from runlight.http import Request
from runlight.store import Stores

KINDS = store_kinds()
AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"


@pytest.fixture(autouse=True)
def _no_env():
    with clear_env():
        yield


def row(day: str, dim: str, value: str, **numbers: int) -> dict[str, Any]:
    """A day's totals as the dashboard sends them, with the numbers not given at zero."""
    out: dict[str, Any] = {"day": day, "dim": dim, "value": value}
    for k in ("visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scrollSum", "scrollN", "events"):
        out[k] = numbers.get(k, 0)
    return out


# Three days of September as Plausible would have counted them.
SEPTEMBER = [
    row("2026-09-01", "", "", visitors=10, visits=12, pageviews=30, bounced=4, duration=600_000),
    row("2026-09-01", "source", "Google", visitors=6, visits=7, pageviews=20, bounced=2, duration=400_000),
    row("2026-09-01", "page", "/", visitors=8, visits=9, pageviews=13, engaged=90_000, views=6),
    row("2026-09-01", "event", "Signup", visitors=2, events=3),
    row("2026-09-02", "", "", visitors=5, visits=6, pageviews=9, bounced=2, duration=120_000),
    row("2026-09-02", "source", "Google", visitors=1, visits=1, pageviews=2, bounced=0, duration=10_000),
    row("2026-10-20", "", "", visitors=99, visits=99, pageviews=99),
]


class Site:
    """A Runlight with a clock the test moves, on October 6th at noon UTC, read through its routes as the owner."""

    def __init__(self, databases: Any, kind: str) -> None:
        self.now = NOW
        store = Stores.from_db(databases.db(kind))
        self.rl = Runlight({"store": store, "now": lambda: self.now, "site": {"hostnames": ["example.com"], "timezone": "UTC"}})
        self.routes = self.rl.routes({"token": "secret"})

    def advance(self, ms: int) -> None:
        self.now += ms

    def send(self, body: dict[str, Any]) -> None:
        response = self.routes.handle(Request("https://example.com/runlight/e", "POST", {"user-agent": AGENT, "x-forwarded-for": "203.0.113.1"}, _js.dumps(body)))
        assert response.status == 202

    def call(self, method: str, path: str, body: Any = None) -> tuple[int, Any]:
        headers = {"authorization": "Bearer secret"}
        if body is not None:
            headers["content-type"] = "application/json"
        response = self.routes.handle(Request(f"https://example.com/runlight{path}", method, headers, "" if body is None else _js.dumps(body)))
        return response.status, _js.loads(response.text())

    def get(self, path: str) -> Any:
        status, body = self.call("GET", path)
        assert status == 200, f"{path}: {status} {body}"
        return body

    def stats(self, from_: str, to: str) -> dict[str, Any]:
        return self.get(f"/api/stats?from={from_}&to={to}&compare=off")["stats"]

    def sources(self, from_: str, to: str) -> list[dict[str, Any]]:
        return self.get(f"/api/breakdown?from={from_}&to={to}&dimension=source")["rows"]


@pytest.mark.parametrize("kind", KINDS)
def test_imported_daily_totals_are_reviewed_then_kept_then_shown_then_rolled_back(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    # The site's first visit here, on October 6th: imported days must come before it.
    t.send({"k": "pageview", "u": "https://example.com/", "i": "own1"})

    assert t.call("GET", "/api/imports")[1] == {"imports": []}
    assert t.call("POST", "/api/imports", {"source": "umami"})[1]["code"] == "import_source"
    status, started = t.call("POST", "/api/imports", {"source": "plausible"})
    assert status == 201
    id_ = started["import"]["id"]
    assert re.fullmatch(r"[a-f0-9]{24}", id_)
    assert {**started["import"], "id": "", "createdAt": 0} == {
        "id": "", "source": "plausible", "state": "review", "createdAt": 0, "keptAt": None, "from": "", "to": "", "days": 0, "visitors": 0, "visits": 0, "pageviews": 0,
    }  # fmt: skip

    # A bad row refuses the whole request and says which.
    status, bad = t.call("POST", f"/api/imports/{id_}/rows", {"rows": [SEPTEMBER[0], {**SEPTEMBER[1], "visits": -1}]})
    assert [status, bad["code"], bad["params"]] == [400, "import_rows_bad", {"row": "1"}]
    for wrong in (row("2026-02-30", "", ""), row("2026-09-01", "page", ""), row("2026-09-01", "nonsense", "x")):
        assert t.call("POST", f"/api/imports/{id_}/rows", {"rows": [wrong]})[1]["code"] == "import_rows_bad"
    # A number must be a whole one, and true is not a number.
    for value in (1.5, True, "3", None):
        status, bad = t.call("POST", f"/api/imports/{id_}/rows", {"rows": [{**SEPTEMBER[0], "visits": value}]})
        if value is None:
            # null counts as left out, which is zero.
            assert status == 200, bad
        else:
            assert [status, bad["code"]] == [400, "import_rows_bad"], value

    # The day after the first visit here is left out, so nothing is counted twice.
    assert t.call("POST", f"/api/imports/{id_}/rows", {"rows": SEPTEMBER})[1] == {"addedDays": 2, "skippedDays": 1, "rows": 6}
    # Sending a day again replaces it.
    assert t.call("POST", f"/api/imports/{id_}/rows", {"rows": SEPTEMBER[4:6]})[1] == {"addedDays": 1, "skippedDays": 0, "rows": 2}

    review = t.get(f"/api/imports/{id_}")
    assert {**review["import"], "createdAt": 0} == {
        "id": id_, "source": "plausible", "state": "review", "createdAt": 0, "keptAt": None, "from": "2026-09-01", "to": "2026-09-02", "days": 2, "visitors": 15, "visits": 18, "pageviews": 39,
    }  # fmt: skip
    assert review["months"] == [{"month": "2026-09", "visitors": 15, "visits": 18, "pageviews": 39}]
    # In review, no report shows it.
    assert t.stats("2026-09-01", "2026-09-30")["visitors"] == 0

    status, kept = t.call("POST", f"/api/imports/{id_}/keep")
    assert kept["import"]["state"] == "kept"
    assert kept["import"]["keptAt"] == t.now
    assert t.call("POST", f"/api/imports/{id_}/rows", {"rows": SEPTEMBER[:1]})[0] == 409
    shown = t.stats("2026-09-01", "2026-09-30")
    assert [shown["visitors"], shown["visits"], shown["pageviews"]] == [15, 18, 39]
    assert [[r["value"], r["visitors"]] for r in t.sources("2026-09-01", "2026-09-30")] == [["Google", 7]]
    # A range reaching past the import adds the site's own visits to it.
    assert t.stats("2026-09-01", "2026-10-06")["visitors"] == 16

    assert t.call("DELETE", f"/api/imports/{id_}")[1] == {"ok": True}
    assert t.stats("2026-09-01", "2026-09-30")["visitors"] == 0
    assert t.call("GET", "/api/imports")[1] == {"imports": []}
    assert t.call("GET", f"/api/imports/{id_}")[0] == 404


@pytest.mark.parametrize("kind", KINDS)
def test_kept_days_stay_through_what_builds_days_again_and_retention_takes_them_as_it_takes_visits(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    t.send({"k": "pageview", "u": "https://example.com/", "i": "own1"})
    id_ = t.call("POST", "/api/imports", {"source": "plausible"})[1]["import"]["id"]
    t.call("POST", f"/api/imports/{id_}/rows", {"rows": [*SEPTEMBER[:6], row("2026-09-01", "event", "Join", visitors=1, events=1)]})
    t.call("POST", f"/api/imports/{id_}/keep")

    # A new timezone and a new way of counting clear every built day, but an imported day cannot be built again.
    t.rl.store.clear_rollups("default")
    t.rl.build_rollups()
    assert t.stats("2026-09-01", "2026-09-30")["visitors"] == 15

    # A click goal renamed takes its imported events along, added to any already under the new name.
    status, goal = t.call("POST", "/api/goals", {"name": "Signup", "kind": "click", "match": "#signup", "clickBy": "selector", "valueMode": "none"})
    assert status == 201, goal
    status, renamed = t.call("PATCH", f"/api/goals/{goal['goal']['id']}", {"name": "Join", "kind": "click", "match": "#signup", "clickBy": "selector", "valueMode": "none"})
    assert status == 200, renamed
    events = [[r["value"], r["visitors"], r["events"]] for r in t.get("/api/breakdown?from=2026-09-01&to=2026-09-30&dimension=event")["rows"]]
    assert events == [["Join", 3, 4]]

    # Keeping visits for six months deletes the September days once October 2027 comes.
    t.advance(400 * DAY)
    t.rl.update_site("default", {"retentionMonths": 6})
    t.rl.idle()
    assert t.call("GET", "/api/imports")[1] == {"imports": []}
    assert t.rl.store.db.all("SELECT day FROM rl_import_days") == []
    assert t.rl.store.db.all("SELECT day FROM rl_rollups WHERE day < '2026-10-01'") == []


@pytest.mark.parametrize("kind", KINDS)
def test_a_new_import_throws_away_one_still_in_review_and_a_kept_day_belongs_to_its_import_alone(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    first = t.call("POST", "/api/imports", {"source": "plausible"})[1]["import"]["id"]
    t.call("POST", f"/api/imports/{first}/rows", {"rows": SEPTEMBER[:2]})
    t.advance(1000)
    second = t.call("POST", "/api/imports", {"source": "plausible"})[1]["import"]["id"]
    assert [i["id"] for i in t.call("GET", "/api/imports")[1]["imports"]] == [second]
    t.call("POST", f"/api/imports/{second}/rows", {"rows": SEPTEMBER[:2]})
    t.call("POST", f"/api/imports/{second}/keep")
    t.advance(1000)
    third = t.call("POST", "/api/imports", {"source": "plausible"})[1]["import"]["id"]
    assert t.call("POST", f"/api/imports/{third}/rows", {"rows": SEPTEMBER[:6]})[1] == {"addedDays": 1, "skippedDays": 1, "rows": 2}
    assert [[i["id"], i["state"], i["days"]] for i in t.call("GET", "/api/imports")[1]["imports"]] == [[third, "review", 1], [second, "kept", 1]]


def test_rows_go_in_six_to_a_statement_and_two_rows_for_one_value_are_added_together(databases: Any) -> None:
    t = Site(databases, "sqlite")
    id_ = t.call("POST", "/api/imports", {"source": "plausible"})[1]["import"]["id"]
    rows = [row("2026-09-03", "page", f"/p{i}", visitors=1, pageviews=1) for i in range(13)]
    rows.append(row("2026-09-03", "page", "/p0", visitors=2, pageviews=5))
    seen: list[str] = []
    db = t.rl.store.db
    run = db.run
    db.run = lambda sql, params=None: (seen.append(sql), run(sql, params))[1]  # type: ignore[method-assign]
    try:
        assert t.call("POST", f"/api/imports/{id_}/rows", {"rows": rows})[1] == {"addedDays": 1, "skippedDays": 0, "rows": 13}
    finally:
        db.run = run  # type: ignore[method-assign]
    inserts = [sql.count("(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)") for sql in seen if sql.startswith("INSERT INTO rl_rollups")]
    assert inserts == [6, 6, 1]
    assert db.all("SELECT visitors, pageviews FROM rl_rollups WHERE value = '/p0'") == [{"visitors": 3, "pageviews": 6}]

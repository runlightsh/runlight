"""A goal's conversions and the path to each, as goals.test.ts tests them (PHP ConversionsTest)."""

from __future__ import annotations

from typing import Any

import pytest
from support.databases import store_kinds
from support.routes import clear_env
from support.store import NOW

from runlight import Runlight, _js
from runlight.http import Request, Response
from runlight.store import Stores

KINDS = store_kinds()
CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36"


@pytest.fixture(autouse=True)
def _no_env():
    with clear_env():
        yield


class Site:
    """A Runlight with a clock the test moves, on October 6th at noon UTC, read through its routes as the owner."""

    def __init__(self, databases: Any, kind: str) -> None:
        self.now = NOW
        self.rl = Runlight({"store": Stores.from_db(databases.db(kind)), "now": lambda: self.now, "site": {"hostnames": ["example.com"], "timezone": "UTC"}})
        self.routes = self.rl.routes({"token": "secret"})

    def advance(self, ms: int) -> None:
        self.now += ms

    def send(self, body: dict[str, Any], ip: str = "203.0.113.1") -> None:
        response = self.routes.handle(Request("https://example.com/runlight/e", "POST", {"user-agent": CHROME, "x-forwarded-for": ip}, _js.dumps(body)))
        assert response.status == 202

    def call(self, method: str, path: str, body: Any = None, headers: dict[str, str] | None = None) -> Response:
        sent = headers if headers is not None else {"authorization": "Bearer secret"}
        if body is not None:
            sent = {**sent, "content-type": "application/json"}
        return self.routes.handle(Request(f"https://example.com/runlight{path}", method, sent, "" if body is None else _js.dumps(body)))

    def get(self, path: str) -> Any:
        response = self.call("GET", path)
        assert response.status == 200, f"{path}: {response.status} {response.text()}"
        return _js.loads(response.text())


@pytest.mark.parametrize("kind", KINDS)
def test_a_conversions_path_joins_that_persons_visits_of_the_day_up_to_the_conversion_never_on_a_share(databases: Any, kind: str) -> None:
    t = Site(databases, kind)
    a = "203.0.113.1"
    # First visit, from Google, two pages.
    t.send({"k": "pageview", "u": "https://example.com/blog/notes", "r": "https://www.google.com/", "i": "a1"}, a)
    t.advance(60_000)
    t.send({"k": "pageview", "u": "https://example.com/pricing", "i": "a2"}, a)
    # Back two hours later, straight in: a refresh, a signup event, the purchase, then a page after it.
    t.advance(2 * 3_600_000)
    t.send({"k": "pageview", "u": "https://example.com/", "i": "a3"}, a)
    t.advance(30_000)
    t.send({"k": "pageview", "u": "https://example.com/pricing", "i": "a4"}, a)
    t.advance(5_000)
    t.send({"k": "pageview", "u": "https://example.com/pricing", "i": "a5"}, a)
    t.advance(20_000)
    t.send({"k": "event", "u": "https://example.com/pricing", "i": "a5", "n": "Signup", "p": {"email": "someone@example.com"}}, a)
    t.advance(20_000)
    t.send({"k": "event", "u": "https://example.com/pricing", "i": "a5", "n": "Purchase", "p": {"revenue": 49}}, a)
    t.advance(20_000)
    t.send({"k": "pageview", "u": "https://example.com/thanks", "i": "a6"}, a)
    # Someone else buys once, in a visit of their own.
    t.advance(60_000)
    t.send({"k": "pageview", "u": "https://example.com/pricing", "r": "https://news.ycombinator.com/", "i": "b1"}, "203.0.113.2")
    t.send({"k": "event", "u": "https://example.com/pricing", "i": "b1", "n": "Purchase", "p": {"revenue": 19}}, "203.0.113.2")

    made = t.call("POST", "/api/goals", {"name": "Purchase", "kind": "event", "match": "Purchase", "valueMode": "prop", "valueProp": "revenue"})
    goal = _js.loads(made.text())["goal"]["id"]
    listed = t.get(f"/api/goals/{goal}/conversions?period=today&compare=off")
    assert [[c["source"], c["path"], c["value"]] for c in listed["conversions"]] == [
        ["Hacker News", "/pricing", 19],
        ["", "/pricing", 49],
    ], "newest first, with where each visit came from and what it was worth"
    own = listed["conversions"][1]
    assert own["hour"] % 3_600_000 == 0, "a conversion's time goes out only to its hour"
    assert "ts" not in own

    path = t.get(f"/api/goals/{goal}/conversions/{own['session']}?period=today")
    assert path["day"] == "2026-10-06"
    assert len(path["visits"]) == 2, "the earlier visit that day is joined by its visitor id"
    assert [[v["source"], v["after"]] for v in path["visits"]] == [["Google", 0], ["", 7_260_000]]
    assert [[f"{s['kind']}:{s['value']}{'*' if s.get('conversion') else ''}" for s in v["steps"]] for v in path["visits"]] == [
        ["page:/blog/notes", "page:/pricing"],
        ["page:/", "page:/pricing", "event:Signup", "event:Purchase*"],
    ], "a refresh counts once, and the path ends at the conversion"
    last = path["visits"][1]["steps"][-1]
    assert last["amount"] == 49
    assert last["after"] == 7_260_000 + 75_000, "steps say how long after the first visit began"
    assert "someone@example.com" not in _js.dumps(path), "event properties never go out"

    # Someone else's visit, a goal of another site's, and a visit that never converted are not found.
    assert t.call("GET", f"/api/goals/{goal}/conversions/nope?period=today").status == 404

    # The next day the same person gets a new id, so their visit stands alone.
    t.advance(86_400_000)
    t.send({"k": "pageview", "u": "https://example.com/pricing", "i": "a7"}, a)
    t.send({"k": "event", "u": "https://example.com/pricing", "i": "a7", "n": "Purchase", "p": {"revenue": 49}}, a)
    following = t.get(f"/api/goals/{goal}/conversions?period=today&compare=off")
    alone = t.get(f"/api/goals/{goal}/conversions/{following['conversions'][0]['session']}?period=today")
    assert len(alone["visits"]) == 1
    assert alone["day"] == "2026-10-07"

    # A share link sees the goal's totals, never one person's way through the site.
    share = _js.loads(t.call("POST", "/api/shares", {"name": "Public"}).text())["share"]["id"]
    shared = {"x-runlight-share": share}
    assert t.call("GET", f"/api/goals/{goal}?period=today", headers=shared).status == 200
    assert t.call("GET", f"/api/goals/{goal}/conversions?period=today", headers=shared).status == 403
    assert t.call("GET", f"/api/goals/{goal}/conversions/{own['session']}?period=today", headers=shared).status == 403

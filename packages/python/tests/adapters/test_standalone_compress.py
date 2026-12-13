"""The standalone server's gzip, as packages/server/test/compress.test.ts checks the Node one's."""

from __future__ import annotations

import gzip
import re
from collections.abc import Mapping

from runlight.http import Request, Response, SearchParams
from runlight.server.compress import accepts_gzip, compressor
from runlight.server.standalone import RunlightServer, create_server
from runlight.store import Stores

ORIGIN = "https://stats.example.com"
NOW = 1_791_374_400_000  # 2026-10-07 12:00 UTC
GZ = {"accept-encoding": "gzip, deflate, br"}


def make() -> RunlightServer:
    return create_server({"store": Stores.sqlite(":memory:"), "secret": "s" * 64, "now": lambda: NOW})


def req(path: str, method: str = "GET", headers: Mapping[str, str] | None = None, body: str = "") -> Request:
    return Request(ORIGIN + path, method, dict(headers or {}), body)


def test_the_tracker_is_gzipped_for_a_browser_that_takes_it_and_the_same_script_once_unpacked() -> None:
    server = make()
    plain = server.handle(req("/s.js"))
    assert plain.headers.get("content-encoding") is None
    # A cache keeps the two apart.
    assert plain.headers.get("vary") == "Accept-Encoding"
    script = plain.text()

    packed = server.handle(req("/s.js", headers=GZ))
    assert packed.status == 200
    assert packed.headers.get("content-encoding") == "gzip"
    assert packed.headers.get("vary") == "Accept-Encoding"
    assert packed.headers.get("etag") == plain.headers.get("etag")
    assert packed.headers.get("cache-control") == plain.headers.get("cache-control")
    body = packed.content()
    assert int(packed.headers.get("content-length") or "") == len(body)
    assert len(body) < len(script) / 1.4, f"{len(body)} bytes from {len(script)}"
    assert gzip.decompress(body).decode("utf-8") == script

    # Compressed once and kept.
    assert server.handle(req("/s.js", headers=GZ)).content() == body

    fresh = server.handle(req("/s.js", headers={"accept-encoding": "gzip", "if-none-match": plain.headers.get("etag") or ""}))
    # The etag still answers a recheck.
    assert fresh.status == 304
    assert fresh.headers.get("content-encoding") is None
    assert fresh.headers.get("vary") == "Accept-Encoding"

    head = server.handle(req("/s.js", "HEAD", GZ))
    assert head.headers.get("content-encoding") is None
    assert head.content() == b""


def test_the_dashboards_script_and_styles_are_gzipped_too() -> None:
    server = make()
    server.accounts.set_password("jon@example.com", "a long password", NOW)
    fields = SearchParams({"email": "jon@example.com", "password": "a long password"}).to_string()
    signed_in = server.handle(req("/login", "POST", {"content-type": "application/x-www-form-urlencoded"}, fields))
    cookie = (signed_in.headers.get("set-cookie") or "").split(";")[0]
    page = server.handle(req("/", headers={"cookie": cookie, "accept-encoding": "gzip"}))
    # A signed-in page is never compressed.
    assert page.headers.get("content-encoding") is None
    html = page.text()
    found = [m.group(0) for m in re.finditer(r"/assets/app\.[a-f0-9]+\.(js|css)", html)]
    for asset in found:
        plain = server.handle(req(asset)).text()
        packed = server.handle(req(asset, headers=GZ))
        assert packed.headers.get("content-encoding") == "gzip", asset
        assert gzip.decompress(packed.content()).decode("utf-8") == plain, asset
    assert len(found) == 2


def test_nothing_private_is_compressed_nor_a_body_too_small_to_gain_nor_for_a_browser_that_declines() -> None:
    server = make()
    server.accounts.set_password("jon@example.com", "a long password", NOW)
    for path in ("/login", "/api/sites", "/healthz"):
        response = server.handle(req(path, headers=GZ))
        assert response.headers.get("content-encoding") is None, path
        assert "Accept-Encoding" not in (response.headers.get("vary") or ""), path
    # This server has no web manifest, so a small public answer is made here to stand in for the Node server's.
    small = compressor()(req("/small.css", headers=GZ), Response("a {}\n" * 100, 200, {"content-type": "text/css", "cache-control": "public, max-age=60"}))
    # Under a kilobyte stays as it is.
    assert small.headers.get("content-encoding") is None
    assert small.headers.get("vary") == "Accept-Encoding"
    # The logo is public too, but a PNG is compressed already.
    logo = server.handle(req("/logo.png", headers=GZ))
    assert logo.headers.get("content-encoding") is None
    assert logo.headers.get("vary") == "Accept-Encoding"
    for encoding in ("gzip;q=0", "identity", "br", "deflate, *;q=0"):
        response = server.handle(req("/s.js", headers={"accept-encoding": encoding}))
        assert response.headers.get("content-encoding") is None, encoding


def test_accept_encoding_is_read_with_its_weights() -> None:
    def takes(value: str | None) -> bool:
        return accepts_gzip(Request(ORIGIN, headers=None if value is None else {"accept-encoding": value}))

    assert takes(None) is False
    assert takes("") is False
    assert takes("gzip") is True
    assert takes("GZIP") is True
    assert takes("x-gzip") is True
    assert takes("br, gzip;q=0.5") is True
    assert takes("gzip; q=0") is False
    assert takes("gzip;q=0.000") is False
    assert takes("*") is True
    assert takes("*;q=0") is False
    # Gzip refused by name stays refused.
    assert takes("gzip;q=0, *") is False
    assert takes("deflate, br") is False
    assert takes("gzip;q=abc") is False

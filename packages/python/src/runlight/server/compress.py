"""Gzip for the standalone server's public answers. A port of packages/server/src/compress.ts."""

from __future__ import annotations

import re
import threading
import zlib
from collections.abc import Callable

from .. import _js
from ..http import Request, Response, Url

# Smaller bodies gain too little to be worth the work, and can come out larger.
MIN_COMPRESSED = 1024
# Compressed bodies kept, each under its validator, so the tracker and dashboard are compressed once.
KEPT = 64

COMPRESSIBLE = re.compile(r"^(text/|application/(javascript|json|manifest\+json)|image/svg\+xml)")


def accepts_gzip(request: Request) -> bool:
    """Whether the request takes gzip: named, or by `*`, with a weight above zero."""
    header = request.headers.get("accept-encoding")
    if not header:
        return False
    star: bool | None = None
    for part in header.split(","):
        name, *params = _js.trim(part).lower().split(";")
        q = next((p for p in (_js.trim(p) for p in params) if p.startswith("q=")), None)
        weight = 1 if q is None else _js.number(q[2:])
        wanted = _js.is_finite(weight) and weight > 0
        if name in ("gzip", "x-gzip"):
            return wanted
        if name == "*":
            star = wanted
    return star is True


def _gzip(body: bytes, level: int) -> bytes:
    # A gzip wrapper with no file name and no time in it, as Node's zlib writes, so the same body packs the same.
    return zlib.compress(body, level, wbits=31)


def compressor() -> Callable[[Request, Response], Response]:
    """Gzips what the standalone server sends to anyone, for a server with no proxy in front to do it. Only public
    responses: the tracker, the dashboard's scripts, styles, and data, and the sign-in pages' own. A page or an
    answer with anything private in it is never compressed, so no secret is ever compressed beside text a visitor
    chose, which is what BREACH reads secrets from. Each public response says it varies by Accept-Encoding,
    compressed or not, so a cache in between keeps the two apart."""
    kept: dict[str, bytes] = {}
    lock = threading.Lock()

    def compress(request: Request, response: Response) -> Response:
        cache_control = response.headers.get("cache-control") or ""
        if not re.search(r"\bpublic\b", cache_control) or re.search(r"\bno-transform\b", cache_control):
            return response
        headers = response.headers.copy()
        if not re.search(r"\baccept-encoding\b", headers.get("vary") or "", re.IGNORECASE):
            headers.append("vary", "Accept-Encoding")
        content_type = headers.get("content-type") or ""
        # A streamed body is one too long to hold at once, such as an export, and is sent as it comes.
        if (
            response.status != 200
            or request.method != "GET"
            or response.streamed
            or headers.has("content-encoding")
            or not COMPRESSIBLE.match(content_type)
            or not accepts_gzip(request)
        ):
            return Response(response.chunks() if response.streamed else response.content(), response.status, headers)
        body = response.content()
        if len(body) < MIN_COMPRESSED:
            return Response(body, response.status, headers)
        # An immutable asset is named by its content, and anything else public carries an etag that changes with it.
        etag = headers.get("etag")
        path = Url(request.url).pathname
        key = f"{path} {etag}" if etag else path if re.search(r"\bimmutable\b", cache_control) else None
        with lock:
            packed = None if key is None else kept.get(key)
        if packed is None:
            # Kept bodies are compressed once, so they take the smallest; the rest the usual level, at less cost.
            packed = _gzip(body, zlib.Z_DEFAULT_COMPRESSION if key is None else zlib.Z_BEST_COMPRESSION)
            if key is not None:
                with lock:
                    if key not in kept and len(kept) >= KEPT:
                        del kept[next(iter(kept))]
                    kept[key] = packed
        headers.set("content-encoding", "gzip")
        headers.set("content-length", str(len(packed)))
        return Response(packed, response.status, headers)

    return compress

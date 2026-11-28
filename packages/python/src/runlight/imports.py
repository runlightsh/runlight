"""Daily totals imported from another service, such as Plausible, whose exports hold totals rather than visits, as
imports.ts has them. The dashboard turns an export into Runlight's own daily totals; here they are checked and held
as an import in review, then kept (when they become built days every report reads) or thrown away. A kept import can
be taken back later. Only days before the site's first visit here are taken, so nothing is counted twice.

An import is ImportRow: {id, site, source, state: "review" | "kept", createdAt, keptAt}. A row is ImportedRollup:
{day, dim, value, visitors, visits, pageviews, bounced, duration, engaged, views, scrollSum, scrollN, events}.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

from . import _js
from .hash import random_id
from .query import SESSION_DIMENSIONS
from .time import add_days, local_date, start_of

# Where imported totals can come from.
IMPORT_SOURCES = ("plausible",)

# Rows one request may carry.
MAX_IMPORT_ROWS = 50_000

# The reports a built day keeps: its own totals (""), pages, events, and each visit dimension.
_DIMS = {"", "page", "event", *SESSION_DIMENSIONS}
_DAY = re.compile(r"[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])")
_METRICS = ("visitors", "visits", "pageviews", "bounced", "duration", "engaged", "views", "scrollSum", "scrollN", "events")


class ImportRowsError(_js.RangeError):
    def __init__(self, message: str, code: str, params: Mapping[str, str] | None = None) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.params = dict(params or {})


def import_summary(rl: Any, row: Mapping[str, Any]) -> dict[str, Any]:
    """An import as the API shows it, with its days and totals."""
    totals = rl.store.import_totals(row["site"], row["id"])
    return {
        "id": row["id"],
        "source": row["source"],
        "state": row["state"],
        "createdAt": row["createdAt"],
        "keptAt": row["keptAt"],
        **{k: totals[k] for k in ("from", "to", "days", "visitors", "visits", "pageviews")},
    }


def start_import(rl: Any, site: str, source: Any) -> dict[str, Any]:
    """Starts an import in review. One left in review before is thrown away, since only the newest is reviewed."""
    if not isinstance(source, str) or source not in IMPORT_SOURCES:
        named = "" if source is None or source is _js.UNDEFINED else _js.string(source)
        raise ImportRowsError(f"Runlight cannot import from {named}", "import_source", {"source": named})
    for old in rl.store.imports(site):
        if old["state"] == "review":
            rl.store.delete_import(site, old["id"])
    row = {"id": random_id(), "site": site, "source": source, "state": "review", "createdAt": rl.now(), "keptAt": None}
    rl.store.create_import(row)
    return row


def _real_day(day: str) -> bool:
    """A real date: the shape, and a day the month has."""
    if not _DAY.fullmatch(day):
        return False
    year, month, date = int(day[:4]), int(day[5:7]), int(day[8:])
    leap = year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)
    return date <= (29 if leap else 28) if month == 2 else date <= (30 if month in (4, 6, 9, 11) else 31)


def _missing(value: Any) -> bool:
    return value is None or value is _js.UNDEFINED


def _read_row(raw: Any) -> dict[str, Any] | None:
    """A row as it was sent, checked, or None when it cannot be taken."""
    if not isinstance(raw, dict):
        return None
    day = raw.get("day")
    if not isinstance(day, str) or not _real_day(day):
        return None
    dim = raw.get("dim")
    if not isinstance(dim, str) or dim not in _DIMS:
        return None
    value = raw.get("value")
    value = "" if _missing(value) else value
    if not isinstance(value, str) or _js.length(value) > 1000 or (dim == "") != (value == ""):
        return None
    row: dict[str, Any] = {"day": day, "dim": dim, "value": value}
    for k in _METRICS:
        v = raw.get(k)
        v = 0 if _missing(v) else v
        # A whole number, never true or false, which JSON keeps apart from numbers.
        if not _js.is_integer(v) or v < 0 or v > 1e12:
            return None
        row[k] = _js.whole(v)
    return row


def add_import_rows(rl: Any, site: str, row: Mapping[str, Any], raw: Any) -> dict[str, int]:
    """Adds rows to an import in review, every day sent whole. A day is taken only when it comes before the site's
    first visit here and before today, and no other import or built day has it; rows of other days are left out,
    and their days counted as skipped."""
    if row["state"] != "review":
        raise ImportRowsError("This import is kept already", "import_kept")
    if not isinstance(raw, list) or len(raw) > MAX_IMPORT_ROWS:
        raise ImportRowsError(f"Send 0 to {MAX_IMPORT_ROWS} rows at a time", "import_rows_bad", {"row": "0"})
    # Two rows for one value of one day are added together, as a day's rows are one total each.
    rows: dict[tuple[str, str, str], dict[str, Any]] = {}
    for i, item in enumerate(raw):
        r = _read_row(item)
        if r is None:
            raise ImportRowsError(f"Row {i} is not a day's totals", "import_rows_bad", {"row": str(i)})
        key = (r["day"], r["dim"], r["value"])
        before = rows.get(key)
        if before is not None:
            for k in _METRICS:
                before[k] += r[k]
        else:
            rows[key] = r
    timezone = rl.site(site)["timezone"]
    first = rl.store.first_seen(site)
    today = local_date(rl.now(), timezone)
    until = today if first is None else min(local_date(first, timezone), today)
    built = rl.store.built_days(site)
    taken = rl.store.imported_days(site)
    days = sorted({r["day"] for r in rows.values()})
    keep = [day for day in days if day < until and day not in built and taken.get(day, row["id"]) == row["id"]]
    kept = set(keep)
    chosen = [r for r in rows.values() if r["day"] in kept]
    rl.store.put_import_days(
        site,
        row["id"],
        [{"day": day, "start": start_of(day, timezone), "end": start_of(add_days(day, 1), timezone)} for day in keep],
        chosen,
    )
    return {"addedDays": len(keep), "skippedDays": len(days) - len(keep), "rows": len(chosen)}

"""Replays tests/fixtures/intl.json (scripts/python-intl.mts): Intl's numbers, money, dates, and region names as
reports.ts writes them, from Node's ICU."""

from __future__ import annotations

from support import fixtures

from runlight import _intl, _js


def run(case: dict) -> str:
    lang = case["lang"]
    kind = case["kind"]
    if kind in ("number", "percent", "decimal", "currency"):
        n = _js.number(case["n"])
        if kind == "number":
            return _intl.number(lang, n)
        if kind == "percent":
            return _intl.percent(lang, n)
        if kind == "decimal":
            return _intl.number(lang, n, 1, 1)
        return _intl.currency(lang, n, case["currency"], 0 if _js.is_integer(n) else 2)
    if kind == "monthYear":
        return _intl.month_year(lang, case["date"])
    if kind == "shortDay":
        return _intl.short_day(lang, case["date"], False)
    if kind == "shortDayYear":
        return _intl.short_day(lang, case["date"], True)
    return _intl.region(lang, case["code"])


def test_intl_matches_node() -> None:
    cases = fixtures.own("intl")["cases"]
    failures = [f"{fixtures.label(c)} gave {run(c)!r}" for c in cases if run(c) != c["out"]]
    assert len(cases) > 1000
    assert failures[:20] == []


def test_dutch_writes_the_minus_after_the_currency_symbol() -> None:
    assert _intl.currency("nl", -1234567.891, "EUR", 2) == "€\u00a0-1.234.567,89"
    assert _intl.currency("nl", -1234567.891, "USD", 2) == "US$\u00a0-1.234.567,89"
    assert _intl.currency("nl", -1234567.891, "KWD", 3) == "KWD\u00a0-1.234.567,891"
    assert _intl.currency("nl", -1234567.891, "JPY", 0) == "JP¥\u00a0-1.234.568"
    assert _intl.currency("nl", -3, "QQQ", 0) == "QQQ\u00a0-3"
    assert _intl.currency("nl", -0.0, "EUR", 0) == "€\u00a0-0"
    assert _intl.currency("nl", 12, "EUR", 2) == "€\u00a012,00"
    assert _intl.currency("de", -3, "EUR", 0) == "-3\u00a0€"
    assert _intl.number("nl", 1234567.891) == "1.234.567,891"
    assert _intl.number("nl", 1234) == "1.234"
    assert _intl.percent("nl", -0.12) == "-12%"
    assert _intl.percent("nl", 0.125) == "13%"
    assert _intl.month_year("nl", "2026-03-05") == "maart 2026"
    assert _intl.short_day("nl", "2026-03-05", False) == "5 mrt"
    assert _intl.short_day("nl", "2026-03-05", True) == "5 mrt 2026"

"""Day type of a service date: weekday, saturday, sunday or holiday (Croatian public holidays).

A holiday is always "holiday", whatever day of the week it falls on. src/day-types.js
does the same for the web service; both read holidays.json.
"""

import json
from datetime import date, timedelta
from pathlib import Path

_HOLIDAYS = json.loads((Path(__file__).parent / "holidays.json").read_text(encoding="utf-8"))


def easter(year):
    """Gregorian Easter Sunday (anonymous Gregorian algorithm)."""
    a, b, c = year % 19, year // 100, year % 100
    h = (19 * a + b - b // 4 - (b - (b + 8) // 25 + 1) // 3 + 15) % 30
    k = (32 + 2 * (b % 4) + 2 * (c // 4) - h - c % 4) % 7
    m = (a + 11 * h + 22 * k) // 451
    n = h + k - 7 * m + 114
    return date(year, n // 31, n % 31 + 1)


def holiday_name(day: date):
    offset = str((day - easter(day.year)).days)
    return _HOLIDAYS["fixed"].get(f"{day:%m-%d}") or _HOLIDAYS["days_after_easter"].get(offset)


def day_type(day: date):
    if holiday_name(day):
        return "holiday"
    return {5: "saturday", 6: "sunday"}.get(day.weekday(), "weekday")

import unittest
from datetime import date

from analytics.day_types import day_type, easter, holiday_name


class DayTypes(unittest.TestCase):
    def test_easter(self):
        for expected in [date(2026, 4, 5), date(2027, 3, 28), date(2028, 4, 16), date(2038, 4, 25)]:
            self.assertEqual(easter(expected.year), expected)

    def test_day_types(self):
        cases = {
            date(2026, 12, 28): "weekday", date(2026, 12, 19): "saturday", date(2026, 12, 20): "sunday",
            date(2026, 12, 25): "holiday", date(2026, 12, 26): "holiday", date(2026, 12, 24): "weekday",
            date(2026, 4, 3): "weekday",  # Good Friday is a working day
            date(2026, 4, 5): "holiday", date(2026, 4, 6): "holiday", date(2026, 6, 4): "holiday",
        }
        for day, expected in cases.items():
            self.assertEqual(day_type(day), expected, day)
        self.assertEqual(holiday_name(date(2027, 5, 27)), "Corpus Christi")


if __name__ == "__main__":
    unittest.main()

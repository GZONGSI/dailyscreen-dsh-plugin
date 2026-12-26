"""对照原判定在边界上的行为，防止切换发布实现时丢失原读数、缺口或分类。"""

from dataclasses import replace
import unittest
from test_daily_evaluation import series
from dailyscreen_plugin.monitoring import builtin, daily


class AssemblyTests(unittest.TestCase):
    def test_original_measurements_have_the_same_meaning_after_cutover(self):
        sets = [
            series([100] * 20 + [92, 93, 94, 93, 94, 90, 92.5, 98, 101]),
            series([100] * 20 + [103, 103, 101, 101, 104.03], [100] * 20 + [150, 200, 210, 240, 1200]),
            series([10 * 1.01**i for i in range(25)]),
            series([100] * 18),
            series([100] * 20, [0] * 20),
            series([100] * 110 + [90, 92.5, 98, 100]),
        ]
        suspended = list(sets[-1])
        suspended[-7] = replace(suspended[-7], close=None, gap="suspended")
        sets.append(suspended)
        for j, rows in enumerate(sets):
            for n in range(1, len(rows) + 1):
                bars = rows[:n]
                old = builtin.evaluate_rules(bars)
                inputs = {"sid": ({"scopeGap": None}, bars, {})}
                actual = daily.calculate(inputs, builtin.DEFAULTS)
                for key, want in old.items():
                    got = actual[key][0]
                    for attr in ("matched", "changed", "status", "reason", "measurements"):
                        self.assertEqual(got[attr], want[attr], (j, n, key, attr))
                    if got["status"] == "evaluated":
                        self.assertEqual(got["public"], dict(hit=got["matched"], signal=got["changed"]))

"""核对 Python 侧协议常量与 TypeScript 真源（src/contracts/protocol.ts、api.ts）一致。

两边分别由 Python worker 与 Host 插件使用，一旦漂移就会出现"帧发得出去但没人认得"的
故障，所以用最小解析把跨语言的常量钉在一起。
"""

from __future__ import annotations

import re
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python" / "src"))

from dailyscreen_plugin import protocol  # noqa: E402

PROTOCOL_TS = ROOT / "src" / "contracts" / "protocol.ts"
API_TS = ROOT / "src" / "contracts" / "api.ts"
WORKER_LOCK_TS = ROOT / "src" / "host" / "worker-lock.ts"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def ts_string_const(source: str, name: str) -> str:
    match = re.search(rf"export const {name} = '([^']*)'", source)
    assert match is not None, f"找不到 export const {name}"
    return match.group(1)


def ts_number_const(source: str, name: str) -> int:
    match = re.search(rf"export const {name} = ([0-9*\s]+)$", source, re.MULTILINE)
    assert match is not None, f"找不到 export const {name}"
    return eval(match.group(1).strip())  # noqa: S307 - 只用来算字面量乘法


class ProtocolParityTest(unittest.TestCase):
    def test_version_and_frame_limit_match(self) -> None:
        source = read(PROTOCOL_TS)
        self.assertEqual(protocol.PROTOCOL_VERSION, ts_number_const(source, "PROTOCOL_VERSION"))
        self.assertEqual(protocol.MAX_FRAME_BYTES, ts_number_const(source, "MAX_FRAME_BYTES"))

    def test_panel_sends_a_command_the_worker_accepts(self) -> None:
        panel = read(ROOT / "src" / "client" / "index.tsx")
        for command in protocol.COMMANDS:
            with self.subTest(command=command):
                self.assertIn(f"name: '{command}'", panel)

    def test_error_codes_are_kebab_case(self) -> None:
        codes = {name: value for name, value in vars(protocol).items() if name.startswith("ERR_")}
        self.assertGreaterEqual(len(codes), 9)
        for name, value in codes.items():
            with self.subTest(code=name):
                self.assertRegex(value, r"^[a-z]+(-[a-z]+)*$")

    def test_api_prefix_and_plugin_id_match(self) -> None:
        source = read(API_TS)
        self.assertEqual(ts_string_const(source, "API_PREFIX"), "/dailyscreen/api")
        self.assertEqual(ts_string_const(source, "PLUGIN_ID"), "dailyscreen-plugin")

    def test_worker_lock_filename_matches_host(self) -> None:
        self.assertIn(f"'{protocol.WORKER_LOCK}'", read(WORKER_LOCK_TS))


if __name__ == "__main__":
    unittest.main()

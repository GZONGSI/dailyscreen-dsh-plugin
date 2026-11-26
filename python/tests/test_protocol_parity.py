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
from dailyscreen_plugin.imports import models as import_models  # noqa: E402

PROTOCOL_TS = ROOT / "src" / "contracts" / "protocol.ts"
API_TS = ROOT / "src" / "contracts" / "api.ts"
RESEARCH_TS = ROOT / "src" / "contracts" / "research.ts"


def read(path: Path) -> str:
    return path.read_text(encoding="utf-8")


def ts_string_const(source: str, name: str) -> str:
    match = re.search(rf"export const {name} = '([^']*)'", source)
    assert match is not None, f"找不到 export const {name}"
    return match.group(1)


def ts_number_const(source: str, name: str) -> int:
    match = re.search(rf"export const {name} = ([0-9_*\s]+)$", source, re.MULTILINE)
    assert match is not None, f"找不到 export const {name}"
    return eval(match.group(1).strip())  # noqa: S307 - 只用来算字面量乘法（含 5_000 这种写法）


class ProtocolParityTest(unittest.TestCase):
    def test_version_and_frame_limit_match(self) -> None:
        source = read(PROTOCOL_TS)
        self.assertEqual(protocol.PROTOCOL_VERSION, ts_number_const(source, "PROTOCOL_VERSION"))
        self.assertEqual(protocol.MAX_FRAME_BYTES, ts_number_const(source, "MAX_FRAME_BYTES"))

    def test_panel_commands_are_known_to_the_worker(self) -> None:
        # 面板拆成多个模块后，命令名可能出现在任一客户端源文件里。真正的漂移是
        # "面板发了一个 worker 不认识的命令"；反过来 worker 有面板不直接发的命令
        # （交接由问财适配器经 /execute 调用）不算问题。
        client_dir = ROOT / "src" / "client"
        panel = "\n".join(path.read_text(encoding="utf-8") for path in sorted(client_dir.rglob("*.ts*")))
        used = set(re.findall(r"name: '([a-z][a-z0-9.-]*)'", panel))
        self.assertLessEqual({"smoke.echo", "import.submit"}, used)
        for command in sorted(used):
            with self.subTest(command=command):
                self.assertIn(command, protocol.COMMANDS)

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

    def test_import_limits_match_between_host_and_core(self) -> None:
        # 上传上限两边各写一份：宿主拦请求体、Core 拦受理，必须同一个数。
        source = read(API_TS)
        self.assertEqual(ts_number_const(source, "MAX_SOURCE_BYTES"), import_models.MAX_SOURCE_BYTES)
        self.assertEqual(ts_number_const(source, "MAX_SOURCES"), import_models.MAX_SOURCES)
        self.assertEqual(ts_number_const(source, "MAX_DRAFT_CHARS"), import_models.MAX_DRAFT_CHARS)
        self.assertEqual(ts_number_const(source, "MAX_CODE_LINES"), import_models.MAX_CODE_LINES)

    def test_source_kinds_match_between_host_and_core(self) -> None:
        # 宿主的暂存入口按这份名单校验 kind；Core 按自己的名单解析，两边必须一致。
        from dailyscreen_plugin.imports import service as import_service

        match = re.search(r"export const SOURCE_KINDS = \[([^\]]+)\]", read(API_TS))
        assert match is not None, "找不到 export const SOURCE_KINDS"
        self.assertEqual(tuple(re.findall(r"'([a-z]+)'", match.group(1))), import_service.SUPPORTED_KINDS)

    def test_classification_limits_match_between_host_and_core(self) -> None:
        from dailyscreen_plugin.classification import models as classification_models

        source = read(API_TS)
        self.assertEqual(
            ts_number_const(source, "MAX_CANDIDATE_ACTION_ITEMS"),
            classification_models.MAX_CANDIDATE_ACTION_ITEMS,
        )
        self.assertEqual(
            ts_number_const(source, "MAX_CANDIDATE_SEARCH_CHARS"),
            classification_models.MAX_CANDIDATE_SEARCH_CHARS,
        )

    def test_candidate_reads_and_commands_are_registered(self) -> None:
        self.assertIn("candidate.queue", protocol.READ_KINDS)
        self.assertIn("candidate.detail", protocol.READ_KINDS)
        for command in ("candidate.act", "candidate.navigate", "candidate.view", "candidate.filter", "candidate.cleanup", "candidate.restart"):
            with self.subTest(command=command):
                self.assertIn(command, protocol.COMMANDS)

    def test_observation_and_note_reads_and_commands_are_registered(self) -> None:
        for kind in ("observation.groups", "observation.view", "security.search", "note.list"):
            with self.subTest(kind=kind):
                self.assertIn(kind, protocol.READ_KINDS)
        for command in (
            "observation.group.create",
            "observation.group.rename",
            "observation.group.delete",
            "observation.membership.save",
            "observation.observe",
            "observation.skip",
            "observation.leave",
            "observation.update",
            "observation.focus",
            "note.create",
            "note.update",
            "note.delete",
        ):
            with self.subTest(command=command):
                self.assertIn(command, protocol.COMMANDS)

    def test_observation_and_note_limits_match_between_host_and_core(self) -> None:
        from dailyscreen_plugin.notes import models as note_models
        from dailyscreen_plugin.observation import models as observation_models

        source = read(API_TS)
        self.assertEqual(ts_number_const(source, "MAX_GROUP_NAME"), observation_models.MAX_GROUP_NAME)
        self.assertEqual(ts_number_const(source, "MAX_NOTE_CHARS"), note_models.MAX_NOTE_CHARS)
        self.assertEqual(ts_number_const(source, "MAX_SEARCH_ROWS"), observation_models.MAX_SEARCH_ROWS)
        self.assertEqual(ts_number_const(source, "MAX_SEARCH_CHARS"), observation_models.MAX_SEARCH_CHARS)

    def test_research_reads_and_commands_are_registered(self) -> None:
        for kind in (
            "research.snapshots",
            "research.snapshot",
            "research.snapshot.data",
            "research.artifacts",
            "research.artifact",
            "research.selection",
            "research.compare",
        ):
            with self.subTest(kind=kind):
                self.assertIn(kind, protocol.READ_KINDS)
        for command in ("research.capture", "research.artifact.adopt", "research.followup"):
            with self.subTest(command=command):
                self.assertIn(command, protocol.COMMANDS)

    def test_research_limits_and_error_codes_match_between_host_and_core(self) -> None:
        from dailyscreen_plugin.research import knowledge_models as knowledge_models
        from dailyscreen_plugin.research import models as research_models

        source = read(RESEARCH_TS)
        for name, expected in (
            ("SNAPSHOT_PREVIEW_BARS", research_models.SNAPSHOT_PREVIEW_BARS),
            ("SNAPSHOT_DATA_PAGE", research_models.SNAPSHOT_DATA_PAGE),
            ("SNAPSHOT_DATA_MAX", research_models.MAX_SNAPSHOT_DATA_PAGE),
            ("SNAPSHOT_LIST_PAGE", 20),
            ("ARTIFACT_LIST_PAGE", 20),
            ("KNOWLEDGE_LIST_PAGE", 20),
            ("KNOWLEDGE_MAX_PAGE", knowledge_models.MAX_LIST_PAGE),
        ):
            with self.subTest(const=name):
                self.assertEqual(ts_number_const(source, name), expected)

        # 错误码真源在 Host 契约里；Core 的 protocol.py 必须包含同一组值。
        declared = set(re.findall(r"'([a-z]+-[a-z-]+)'", source))
        for code in (
            protocol.ERR_SNAPSHOT_NOT_FOUND,
            protocol.ERR_SNAPSHOT_FILE_MISSING,
            protocol.ERR_SNAPSHOT_CORRUPT,
            protocol.ERR_SNAPSHOT_NOT_FIXED,
            protocol.ERR_ARTIFACT_NOT_FOUND,
            protocol.ERR_ARTIFACT_FILE_MISSING,
            protocol.ERR_ARTIFACT_CORRUPT,
            protocol.ERR_SELECTION_INVALID,
            protocol.ERR_FILE_WRITE_FAILED,
            protocol.ERR_KNOWLEDGE_NOT_FOUND,
            protocol.ERR_KNOWLEDGE_NOT_ADOPTED,
        ):
            with self.subTest(code=code):
                self.assertIn(code, declared)
                self.assertIn(code, protocol.RESEARCH_ERROR_CODES)

    def test_knowledge_reads_and_commands_are_registered(self) -> None:
        for kind in ("research.knowledge.list", "research.knowledge"):
            with self.subTest(kind=kind):
                self.assertIn(kind, protocol.READ_KINDS)
        for command in (
            "research.knowledge.create",
            "research.knowledge.revise",
            "research.knowledge.disable",
            "research.knowledge.adopt",
        ):
            with self.subTest(command=command):
                self.assertIn(command, protocol.COMMANDS)

    def test_statistics_reads_are_registered_without_duplicates(self) -> None:
        # 工单 04 的四条只读统计路由都经 `runtime.read` 进 Core；漏登记会变成
        # unknown-read-kind，重复登记则说明 READ_KINDS 已失去唯一性。
        for kind in (
            "stats.business",
            "stats.import.items",
            "stats.classification.items",
            "stats.observation.items",
        ):
            with self.subTest(kind=kind):
                self.assertIn(kind, protocol.READ_KINDS)
        self.assertEqual(len(set(protocol.READ_KINDS)), len(protocol.READ_KINDS))

    def test_statistics_enums_and_limits_match_between_host_and_core(self) -> None:
        from dailyscreen_plugin.statistics import models as stats_models

        source = read(ROOT / "src" / "contracts" / "statistics.ts")

        def ts_array_const(name: str) -> tuple[str, ...]:
            match = re.search(rf"export const {name} = \[([^\]]+)\]", source)
            assert match is not None, f"找不到 export const {name}"
            return tuple(re.findall(r"'([a-z_-]+)'", match.group(1)))

        for name, expected in (
            ("STATS_GRANULARITIES", stats_models.GRANULARITIES),
            ("STATS_IMPORT_METRICS", stats_models.IMPORT_METRICS),
            ("STATS_CLASSIFICATION_ACTIONS", stats_models.CLASSIFICATION_ACTIONS),
            ("STATS_STATE_KEYS", stats_models.STATE_KEYS_WITH_OTHER),
            ("STATS_OBSERVATION_KINDS", stats_models.OBSERVATION_KINDS),
            ("STATS_CLASSIFICATION_KINDS", stats_models.CLASSIFICATION_KINDS),
        ):
            with self.subTest(name=name):
                self.assertEqual(ts_array_const(name), tuple(expected))
        for name, expected in (
            ("STATS_ITEM_PAGE", stats_models.DEFAULT_PAGE),
            ("STATS_ITEM_PAGE_MAX", stats_models.MAX_PAGE),
            ("STATS_MAX_RANGE_DAYS", stats_models.MAX_RANGE_DAYS),
        ):
            with self.subTest(name=name):
                self.assertEqual(ts_number_const(source, name), expected)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""盘点并导出旧 Research 资料（Research 退役一次性迁移）。

在 Research 运行时退役后，旧库表与旧文件仍留在原数据目录，由独立决定处理。
本脚本只读旧数据目录，把有价值的报告、方法与固定输入导出为普通 Markdown /
JSON，并记录实际清单、摘要和未完成发布。它不写旧数据目录。

用法（在仓库根目录）：

    python scripts/export-research.py \
      --out docs/research-retirement \
      --source web-main=.local/dev-rework/data-08-web-main \
      --source desktop-window=~/.dsh/dailyscreen-08-window/data

重复运行先写同级临时目录，全部生成成功后才替换 reports/methods/snapshots/raw 与清单；
中途失败保留上一轮导出。导出目录与任何源数据目录重合时直接拒绝，绝不删除源快照。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
GENERATED_DIRS = ("reports", "methods", "snapshots", "raw")


def utc_now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def display_path(value: Path) -> str:
    """清单里的路径尽量相对仓库或家目录，避免把本机绝对路径写进提交物。"""
    try:
        return str(value.resolve().relative_to(ROOT))
    except ValueError:
        pass
    home = Path.home().resolve()
    try:
        return "~/" + str(value.resolve().relative_to(home))
    except ValueError:
        return str(value)


def human_time(value: object) -> str:
    if not isinstance(value, str) or not value:
        return "—"
    text = value.replace("Z", "+00:00")
    try:
        stamp = datetime.fromisoformat(text)
    except ValueError:
        return value
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    from datetime import timedelta

    bj = stamp.astimezone(timezone(timedelta(hours=8)))
    return f"{bj.strftime('%Y-%m-%d %H:%M:%S')}（北京时间，原值 {value}）"


def slug(text: str, fallback: str) -> str:
    cleaned = re.sub(r"[^0-9A-Za-z\u4e00-\u9fff._-]+", "-", text).strip("-")
    return cleaned[:80] if cleaned else fallback


def load_tables(db_path: Path) -> dict[str, list[dict[str, Any]]]:
    """只读打开旧库；缺表说明该库版本更早，按空表处理并记录。"""
    tables: dict[str, list[dict[str, Any]]] = {}
    if not db_path.exists():
        return {"__missing__": [{"path": str(db_path)}]}
    con = sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        names = {row[0] for row in con.execute("select name from sqlite_master where type='table'")}
        for table in (
            "research_snapshots",
            "research_artifacts",
            "research_artifact_versions",
            "research_knowledge",
            "research_knowledge_versions",
            "research_knowledge_adoptions",
            "research_publishes",
        ):
            if table not in names:
                continue
            tables[table] = [dict(row) for row in con.execute(f"select * from {table}")]
    finally:
        con.close()
    return tables


def read_json(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def section_list(items: list[Any], empty: str) -> str:
    if not items:
        return empty
    lines = []
    for item in items:
        if isinstance(item, dict):
            label = item.get("summary") or item.get("text") or item.get("title") or item.get("name") or item.get("evidenceId")
            lines.append(f"- {label}")
        else:
            lines.append(f"- {item}")
    return "\n".join(lines)


def report_markdown(source: str, artifact_row: dict[str, Any], version_row: dict[str, Any], document: dict[str, Any]) -> str:
    basis = document.get("basis") if isinstance(document.get("basis"), dict) else {}
    actual = basis.get("actual") if isinstance(basis.get("actual"), dict) else {}
    requested = basis.get("requested") if isinstance(basis.get("requested"), dict) else {}
    coverage = basis.get("coverage") if isinstance(basis.get("coverage"), dict) else {}
    securities = basis.get("securities") if isinstance(basis.get("securities"), list) else []
    methods = document.get("methods") if isinstance(document.get("methods"), list) else []
    sources = document.get("sources") if isinstance(document.get("sources"), list) else []
    charts = document.get("charts") if isinstance(document.get("charts"), list) else []
    claims = document.get("claims") if isinstance(document.get("claims"), list) else []
    evidence = document.get("evidence") if isinstance(document.get("evidence"), list) else []

    security_lines = []
    for item in securities:
        if isinstance(item, dict):
            security_lines.append(
                f"- {item.get('securityId')} {item.get('name')}：{item.get('actualStart')} — {item.get('actualEnd')}，"
                f"{item.get('barCount')} 根，来源 {item.get('source')}（seriesVersion {item.get('seriesVersion')}）"
            )
    chart_lines = []
    for item in charts:
        if not isinstance(item, dict):
            continue
        categories = item.get("categories") if isinstance(item.get("categories"), list) else []
        series = item.get("series") if isinstance(item.get("series"), list) else []
        chart_lines.append(
            f"- {item.get('title')}（{item.get('kind')}）：{len(series)} 个序列 × {len(categories)} 个分类；"
            f"{item.get('note') or '未注明口径'}"
        )
    claim_lines = []
    for item in claims:
        if not isinstance(item, dict):
            continue
        refs = item.get("evidenceRefs") if isinstance(item.get("evidenceRefs"), list) else []
        claim_lines.append(f"- {item.get('text')}" + (f"（证据：{', '.join(map(str, refs))}）" if refs else ""))
    evidence_lines = []
    for item in evidence:
        if not isinstance(item, dict):
            continue
        evidence_lines.append(
            f"- {item.get('evidenceId')}（{item.get('kind')}）：{item.get('summary') or ''}"
        )
    method_lines = [
        f"- {item.get('kind')} {item.get('methodId')} v{item.get('version')}：{item.get('name')}"
        for item in methods
        if isinstance(item, dict)
    ]
    source_lines = [
        f"- {item.get('kind')} {item.get('name')} {item.get('version')}"
        for item in sources
        if isinstance(item, dict)
    ]

    return "\n".join(
        [
            f"# {document.get('title') or artifact_row.get('title') or '未命名旧报告'}",
            "",
            f"> 从旧 Research 结构化成果导出。来源库：`{source}`；成果 `{artifact_row.get('artifact_id')}` 第 "
            f"{version_row.get('version')} 版；导出时间 {utc_now()}。",
            "> 这是迁移留存的普通知识文件，不再由 Research 运行时读取。",
            "",
            "## 固定事实",
            "",
            f"- 标题：{document.get('title') or artifact_row.get('title')}",
            f"- 创建时间：{human_time(document.get('createdAt') or version_row.get('created_at'))}",
            f"- 固定输入：`{document.get('snapshotId') or version_row.get('snapshot_id')}`",
            f"- 请求区间：{requested.get('start') or '—'} — {requested.get('end') or '—'}",
            f"- 实际区间：{actual.get('start') or '—'} — {actual.get('end') or '—'}",
            f"- 复权口径：{basis.get('adjustLabel') or basis.get('adjust') or '—'}",
            f"- 覆盖：{coverage.get('coveredDays', '—')} / {coverage.get('expectedDays', '—')} 个交易日；"
            f"换手率 {coverage.get('turnoverCoveredDays', '—')} / {coverage.get('turnoverExpectedDays', '—')}；"
            f"缺失日 {coverage.get('missingDays', '—')}",
            f"- 内容摘要（旧库）：`{version_row.get('digest')}`",
            "",
            "## 对象与来源",
            "",
            *(security_lines or ["- 未记录证券对象"]),
            "",
            "### 来源",
            "",
            *(source_lines or ["- 未记录来源"]),
            "",
            "### 采用的方法",
            "",
            *(method_lines or ["- 未采用共享方法"]),
            "",
            "## 正文",
            "",
            str(document.get("body") or "（旧文件没有正文）"),
            "",
            "## 修订说明",
            "",
            str(document.get("changeNote") or version_row.get("change_note") or "（无修订说明）"),
            "",
            "## 论断",
            "",
            *(claim_lines or ["- 无"]),
            "",
            "## 图表",
            "",
            *(chart_lines or ["- 无"]),
            "",
            "## 证据",
            "",
            *(evidence_lines or ["- 无"]),
            "",
            "## 旧版本历史",
            "",
            f"- 该成果当前共 {artifact_row.get('latest_version')} 版；本文件导出第 {version_row.get('version')} 版，"
            "其余版本仍保留在原数据目录。",
            "",
        ]
    )


def method_markdown(source: str, index_row: dict[str, Any], version_row: dict[str, Any]) -> str:
    scope = {}
    try:
        scope = json.loads(version_row.get("scope_json") or "{}")
    except json.JSONDecodeError:
        scope = {}
    sources = []
    cases = []
    try:
        sources = json.loads(version_row.get("sources_json") or "[]")
    except json.JSONDecodeError:
        pass
    try:
        cases = json.loads(version_row.get("cases_json") or "[]")
    except json.JSONDecodeError:
        pass
    return "\n".join(
        [
            f"# {version_row.get('title') or index_row.get('title')}",
            "",
            f"> 从旧 Research 共享{'方法' if index_row.get('kind') == 'method' else '知识'}导出的知识文件。"
            f"来源库：`{source}`；稳定名称 `{index_row.get('name')}` 第 {version_row.get('version')} 版；"
            f"导出时间 {utc_now()}。",
            "> 可复用步骤已迁为随包 DSH Skill；本文件保留当时的完整正文、适用条件与来源，供人工查阅。",
            "",
            "## 摘要",
            "",
            str(version_row.get("description") or "—"),
            "",
            "## 适用条件",
            "",
            str(scope.get("conditions") or "—"),
            "",
            f"- 主题：{scope.get('topic') or '—'}",
            f"- 证券范围：{', '.join(scope.get('securityIds') or []) or '—'}",
            f"- 日期范围：{scope.get('start') or '—'} — {scope.get('end') or '—'}",
            "",
            "## 正文",
            "",
            str(version_row.get("body") or "—"),
            "",
            "## 来源与案例",
            "",
            *(section_list(sources, "- 未记录来源").splitlines()),
            *(section_list(cases, "- 未记录案例").splitlines()),
            "",
        ]
    )


def snapshot_markdown(source: str, row: dict[str, Any]) -> str:
    try:
        summary = json.loads(row.get("summary_json") or "{}")
    except json.JSONDecodeError:
        summary = {}
    try:
        metadata = json.loads(row.get("metadata_json") or "{}")
    except json.JSONDecodeError:
        metadata = {}
    limitations = metadata.get("limitations") if isinstance(metadata.get("limitations"), list) else []
    return "\n".join(
        [
            f"# 固定输入 {row.get('snapshot_id')}：{row.get('label')}",
            "",
            f"> 从旧 Research 固定输入导出。来源库：`{source}`；导出时间 {utc_now()}。",
            "",
            f"- 采集时间：{human_time(row.get('captured_at'))}",
            f"- 请求区间：{row.get('requested_start')} — {row.get('requested_end')}",
            f"- 实际区间：{summary.get('actualStart')} — {summary.get('actualEnd')}",
            f"- 复权：{row.get('adjust_label') or row.get('adjust')}",
            f"- 行数：{row.get('row_count')}",
            f"- 数据摘要：`{row.get('data_digest')}`",
            f"- 数据文件：`{row.get('data_file')}`（原始 JSON 已复制到本目录 `raw/`）",
            "",
            "## 覆盖限制",
            "",
            *(f"- {item}" for item in limitations),
            "" if limitations else "- 未记录限制",
            "",
        ]
    )


def main() -> int:
    parser = argparse.ArgumentParser(description="导出旧 Research 资料")
    parser.add_argument("--out", default="docs/research-retirement", help="导出目录（仓库内）")
    parser.add_argument(
        "--source",
        action="append",
        default=[],
        metavar="NAME=PATH",
        help="旧数据目录，可重复；NAME 用于导出文件名与清单",
    )
    args = parser.parse_args()
    if not args.source:
        parser.error("至少给一个 --source NAME=PATH")

    resolved_sources: list[tuple[str, Path, Path]] = []
    for spec in args.source:
        if "=" not in spec:
            parser.error(f"--source 需要 NAME=PATH，实际是 {spec!r}")
        name, raw_path = spec.split("=", 1)
        data_dir = Path(os.path.expanduser(raw_path))
        if not data_dir.is_absolute():
            data_dir = ROOT / data_dir
        if not data_dir.is_dir():
            print(f"源数据目录不存在：{data_dir}", file=sys.stderr)
            return 2
        db_path = data_dir / "dailyscreen.sqlite3"
        if not db_path.exists():
            print(f"源数据缺少数据库：{db_path}", file=sys.stderr)
            return 2
        resolved_sources.append((name, data_dir, db_path))

    out = Path(args.out)
    if not out.is_absolute():
        out = ROOT / out
    resolved_out = out.resolve()
    if resolved_out != ROOT / "docs" / "research-retirement" and out.name != "research-retirement":
        print("拒绝导出到非常规目录；请使用 docs/research-retirement 或以其结尾的路径", file=sys.stderr)
        return 2

    # 输出目录绝不能与任何旧资料源重合：清理生成目录时不能碰到源 snapshots/artifacts。
    for name, data_dir, _ in resolved_sources:
        source_resolved = data_dir.resolve()
        if (
            resolved_out == source_resolved
            or resolved_out.is_relative_to(source_resolved)
            or source_resolved.is_relative_to(resolved_out)
        ):
            print(
                f"拒绝导出：输出目录 {resolved_out} 与源 {name}={source_resolved} 重合或互相包含",
                file=sys.stderr,
            )
            return 2

    # 先写到同级的临时目录，全部生成成功后才替换正式目录；中途失败保留上一轮导出。
    staging = resolved_out.with_name(f"{resolved_out.name}.tmp-{os.getpid()}")
    if staging.exists():
        print(f"临时导出目录已存在，拒绝覆盖：{staging}", file=sys.stderr)
        return 2
    staging.mkdir(parents=True)
    export_root = staging
    # 生成中途失败时只清理临时目录，保留上一轮正式导出。
    import atexit

    atexit.register(lambda: shutil.rmtree(staging, ignore_errors=True) if staging.exists() else None)
    if (out.is_symlink() or (out.exists() and getattr(out.lstat(), "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
            or (resolved_out.exists() and not resolved_out.is_dir())):
        raise RuntimeError(f"导出位置不是普通目录：{out}")
    # 保留此目录中由用户维护的内容。
    generated = {*GENERATED_DIRS, "inventory.json", "README.md"}
    if resolved_out.exists():
        shutil.copytree(
            resolved_out, staging, dirs_exist_ok=True, symlinks=True,
            ignore=lambda directory, names: generated if Path(directory) == resolved_out else (),
        )

    inventory: dict[str, Any] = {
        "exportedAt": utc_now(),
        "note": "Research 运行时已退役；本清单是一次性迁移导出的实际资料，不包含旧库表/文件的清理决定。",
        "sources": [],
        "artifacts": [],
        "methods": [],
        "snapshots": [],
        "unfinishedPublishes": [],
        "untrackedFiles": [],
    }

    for name, data_dir, db_path in resolved_sources:
        tables = load_tables(db_path)
        source_entry: dict[str, Any] = {
            "name": name,
            "dataDir": display_path(data_dir),
            "dbPath": display_path(db_path),
            "dbPresent": db_path.exists(),
            "tables": {key: len(value) for key, value in tables.items() if key != "__missing__"},
        }
        inventory["sources"].append(source_entry)
        if "__missing__" in tables:
            source_entry["error"] = "缺少 dailyscreen.sqlite3"
            continue

        knowledge_versions = {
            (row.get("kind"), row.get("name"), row.get("version")): row
            for row in tables.get("research_knowledge_versions", [])
        }
        for index_row in tables.get("research_knowledge", []):
            key = (index_row.get("kind"), index_row.get("name"), index_row.get("latest_version"))
            version_row = knowledge_versions.get(key)
            if version_row is None:
                continue
            filename = f"{slug(index_row.get('name') or 'method', 'method')}-v{version_row.get('version')}.md"
            target = export_root / "methods" / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(method_markdown(name, index_row, version_row), encoding="utf-8")
            inventory["methods"].append(
                {
                    "source": name,
                    "kind": index_row.get("kind"),
                    "name": index_row.get("name"),
                    "version": version_row.get("version"),
                    "title": version_row.get("title"),
                    "digest": version_row.get("digest"),
                    "exported": target.relative_to(export_root).as_posix(),
                }
            )

        for row in tables.get("research_snapshots", []):
            filename = f"{slug(name, 'source')}-{row.get('snapshot_id')}.md"
            target = export_root / "snapshots" / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(snapshot_markdown(name, row), encoding="utf-8")
            data_file = data_dir / str(row.get("data_file") or "")
            raw_target = export_root / "raw" / "snapshots" / f"{name}-{row.get('snapshot_id')}.json"
            raw_target.parent.mkdir(parents=True, exist_ok=True)
            exported_data = None
            if data_file.is_file():
                shutil.copy2(data_file, raw_target)
                exported_data = raw_target.relative_to(export_root).as_posix()
            inventory["snapshots"].append(
                {
                    "source": name,
                    "snapshotId": row.get("snapshot_id"),
                    "label": row.get("label"),
                    "capturedAt": row.get("captured_at"),
                    "rowCount": row.get("row_count"),
                    "digest": row.get("data_digest"),
                    "exported": target.relative_to(export_root).as_posix(),
                    "raw": exported_data,
                }
            )

        for version_row in tables.get("research_artifact_versions", []):
            source_file = data_dir / str(version_row.get("file") or "")
            document = read_json(source_file)
            if document is None:
                inventory["unfinishedPublishes"].append(
                    {
                        "source": name,
                        "artifactId": version_row.get("artifact_id"),
                        "version": version_row.get("version"),
                        "reason": f"索引存在但文件缺失或不可读：{source_file}",
                    }
                )
                continue
            artifact_row = next(
                (
                    row
                    for row in tables.get("research_artifacts", [])
                    if row.get("artifact_id") == version_row.get("artifact_id")
                ),
                {"artifact_id": version_row.get("artifact_id"), "title": version_row.get("title")},
            )
            title = document.get("title") or version_row.get("title") or "report"
            filename = f"{version_row.get('artifact_id')}-v{version_row.get('version')}-{slug(title, 'report')}.md"
            target = export_root / "reports" / filename
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(report_markdown(name, artifact_row, version_row, document), encoding="utf-8")
            raw_target = export_root / "raw" / "artifacts" / f"{name}-{version_row.get('artifact_id')}-v{version_row.get('version')}.json"
            raw_target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source_file, raw_target)
            inventory["artifacts"].append(
                {
                    "source": name,
                    "artifactId": version_row.get("artifact_id"),
                    "version": version_row.get("version"),
                    "title": title,
                    "digest": version_row.get("digest"),
                    "status": version_row.get("status"),
                    "exported": target.relative_to(export_root).as_posix(),
                    "raw": raw_target.relative_to(export_root).as_posix(),
                }
            )

        for row in tables.get("research_publishes", []):
            inventory["unfinishedPublishes"].append(
                {
                    "source": name,
                    "requestId": row.get("request_id"),
                    "artifactId": row.get("artifact_id"),
                    "version": row.get("version"),
                    "file": row.get("file"),
                    "digest": row.get("digest"),
                    "createdAt": row.get("created_at"),
                    "reason": "旧发布意图表仍有记录；未在运行时补登记，原文件留在原数据目录。",
                }
            )

        for sub in ("artifacts", "snapshots"):
            root_dir = data_dir / sub
            if not root_dir.is_dir():
                continue
            for file in sorted(root_dir.rglob("*.json")):
                rel = file.relative_to(data_dir).as_posix()
                tracked = any(
                    row.get("file") == rel for row in tables.get("research_artifact_versions", [])
                ) or any(
                    row.get("data_file") == rel for row in tables.get("research_snapshots", [])
                )
                if not tracked:
                    inventory["untrackedFiles"].append({"source": name, "path": str(file)})

    manifest = export_root / "inventory.json"
    manifest.write_text(json.dumps(inventory, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    index_lines = [
        "# 旧 Research 资料导存清单",
        "",
        f"导出时间：{inventory['exportedAt']}。Research 运行时已退役；下面是本次实际盘点并导出的资料。"
        "旧库表与旧文件仍保留在原数据目录，清理由独立决定处理。",
        "",
        "## 资料来源",
        "",
        *(
            f"- `{item['name']}`：`{item['dataDir']}`；库{'存在' if item['dbPresent'] else '缺失'}；"
            f"表计数 {json.dumps(item.get('tables', {}), ensure_ascii=False)}"
            for item in inventory["sources"]
        ),
        "",
        "## 报告",
        "",
        *(
            f"- [{item['title']}]({item['exported']}) — 来源 {item['source']}，`{item['artifactId']}` v{item['version']}"
            for item in inventory["artifacts"]
        ),
        "",
        "## 方法",
        "",
        *(
            f"- [{item['title']}]({item['exported']}) — 来源 {item['source']}，`{item['name']}` v{item['version']}"
            for item in inventory["methods"]
        ),
        "",
        "## 固定输入",
        "",
        *(
            f"- [{item['label']} {item['snapshotId']}]({item['exported']}) — {item['rowCount']} 行，摘要 `{item['digest']}`"
            for item in inventory["snapshots"]
        ),
        "",
        "## 未完成发布与未登记文件",
        "",
        *(
            [f"- {item['source']} `{item.get('artifactId')}` v{item.get('version')}：{item['reason']}" for item in inventory["unfinishedPublishes"]]
            + [f"- {item['source']}：`{item['path']}` 不在旧库索引中，未删除。" for item in inventory["untrackedFiles"]]
            or ["- 无。"]
        ),
        "",
        "## 处理约定",
        "",
        "- 可复用方法已按原文的适用条件与缺失口径改写成新工具链 Skill（`dailyscreen_read` + `dailyscreen_outcome`）；本目录保留当时的原始正文、适用条件与来源，旧正文中的 `dailyscreen_research` 调用只作历史对照。",
        "- 报告是普通知识文件，可用 DSH 会话或文件引用直接读取；原结构化 JSON 同时保留在 `raw/`。",
        "- 未删除或改写任何旧库表、旧报告文件、旧快照文件；迁移不再依赖旧运行时。",
        "",
    ]
    (export_root / "README.md").write_text("\n".join(index_lines), encoding="utf-8")

    # 数据与清单以同一个目录为单位发布。换入失败时恢复整份旧目录。
    backup = resolved_out.with_name(f"{resolved_out.name}.old-{os.getpid()}")
    if backup.exists() or backup.is_symlink():
        raise RuntimeError(f"导出备份已存在：{backup}")
    had_previous = resolved_out.exists()
    if had_previous:
        resolved_out.rename(backup)
    try:
        staging.rename(resolved_out)
    except BaseException:
        if had_previous:
            backup.rename(resolved_out)
        raise
    if had_previous:
        shutil.rmtree(backup)

    print(f"导出完成：{resolved_out / 'inventory.json'}")
    print(
        f"报告 {len(inventory['artifacts'])} 个版本、方法 {len(inventory['methods'])} 个、"
        f"固定输入 {len(inventory['snapshots'])} 份；未完成发布 {len(inventory['unfinishedPublishes'])} 条，"
        f"未登记文件 {len(inventory['untrackedFiles'])} 个。"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())


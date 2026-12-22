"""CLI 入口。

生产：`python -m dailyscreen_plugin --data-dir <dir>` 启动本机 TCP Core，
先取得数据目录的 OS 锁、打开并恢复业务库，再发布连接记录，供 Web 与 Desktop 同时连接。

测试/离线：`python -m dailyscreen_plugin --stdio --data-dir <dir>` 进入 stdin/stdout
上的 JSONL 协议循环；`--check` 只做环境自检并打印一行 JSON。

启动失败会在数据目录写入 `core-startup.json`，让发起候选的宿主按本次启动凭据读出
真实原因；失败记录不改变「一个数据目录一个活动 Core」的判定，锁仍由 OS 决定。
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sqlite3
import sys
import time
from collections.abc import Callable, Sequence
from pathlib import Path

from . import endpoint, maintenance, protocol, retention, runtime_record
from .core import Core
from .preflight import collect_environment
from .securities import SnapshotError
from .server import CoreServer
from .storage import DB_FILENAME, SCHEMA_VERSION, StorageError
from .timekit import fixed_clock
from .worker import Worker
from .worker_lock import WorkerBusyError, WorkerLock
from .transport import FrameWriter

#: 环境变量形式，方便宿主不拼命令行也能指定目录。
ENV_DATA_DIR = "DAILYSCREEN_DATA_DIR"

#: 固定时钟（测试与跨日用例）：带时区的 ISO 时刻，例如 `2026-11-16T23:50:00+08:00`。
ENV_NOW = "DAILYSCREEN_NOW"

#: 行情固定样本来源；设置后日线/换手率/日历/状态都从该 JSON 回放，不联网。
ENV_MARKET_FIXTURE = "DAILYSCREEN_MARKET_FIXTURE"

#: 自动补取开关；生产由 Host 显式设为 1，直接运行 worker 默认关闭，避免测试联网。
ENV_MARKET_AUTO = "DAILYSCREEN_MARKET_AUTO"

#: 更新在命令内同步执行（仅用于确定性测试）；默认在后台线程执行。
ENV_MARKET_INLINE = "DAILYSCREEN_MARKET_INLINE"

#: 导入发布后是否立即为新证券登记后台补取；Host 随自动补取开关一起设置。
ENV_MARKET_FETCH_ON_IMPORT = "DAILYSCREEN_MARKET_FETCH_ON_IMPORT"

#: 本次候选启动的凭据；启动失败记录用它让发起方只认领自己的失败。
ENV_STARTUP_ATTEMPT = "DAILYSCREEN_STARTUP_ATTEMPT"

#: 数据目录选定的运行版本（当前由插件包版本提供）。
ENV_RUN_VERSION = "DAILYSCREEN_RUN_VERSION"

#: 实际运行版本目录；宿主从数据目录的版本目录启动 Core 时传入。
ENV_RUN_DIR = "DAILYSCREEN_RUN_DIR"

#: 本 Core 声明的能力与协议集合；只用于隔离验收收缩能力，生产留空。
ENV_CORE_CAPABILITIES = "DAILYSCREEN_CORE_CAPABILITIES"
ENV_CORE_PROTOCOLS = "DAILYSCREEN_CORE_PROTOCOLS"

#: 生命周期覆盖（测试与隔离验收用；生产沿用 protocol 里的默认值）。
ENV_IDLE_SECONDS = "DAILYSCREEN_CORE_IDLE_SECONDS"
ENV_SETTLE_SECONDS = "DAILYSCREEN_CORE_SETTLE_SECONDS"
ENV_CONNECTION_IDLE_SECONDS = "DAILYSCREEN_CORE_CONNECTION_IDLE_SECONDS"
#: 维护发起端失联后自动恢复的宽限（隔离测试可缩短）。
ENV_OWNER_GRACE_SECONDS = "DAILYSCREEN_CORE_OWNER_GRACE_SECONDS"
#: 发起端在线但长期不推进维护状态时的租期（隔离测试可缩短）。
ENV_OWNER_LEASE_SECONDS = "DAILYSCREEN_CORE_OWNER_LEASE_SECONDS"


def _env_flag(name: str, *, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw not in ("0", "false", "False")


def _env_float(name: str, fallback: float) -> float:
    raw = os.environ.get(name, "").strip()
    if raw == "":
        return fallback
    try:
        value = float(raw)
    except ValueError:
        return fallback
    return value if value >= 0 else fallback


def _market_options() -> dict:
    raw = os.environ.get(ENV_MARKET_FIXTURE, "")
    return {
        "market_fixture": Path(raw).expanduser() if raw else None,
        "market_auto": _env_flag(ENV_MARKET_AUTO, default=False),
        "market_run_inline": _env_flag(ENV_MARKET_INLINE, default=False),
        "market_fetch_on_import": _env_flag(ENV_MARKET_FETCH_ON_IMPORT, default=True),
    }


def _startup_error(code: str, message: str) -> int:
    if sys.stdout is not None:
        FrameWriter(sys.stdout.buffer).write({
            "type": protocol.STARTUP_ERROR_TYPE, "protocol": protocol.PROTOCOL_VERSION,
            "error": {"code": code, "message": message},
        })
    return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dailyscreen-core",
        description="DailyScreen 领域 Core：默认在本机 TCP 上服务多个宿主连接；--stdio 为测试入口。",
    )
    parser.add_argument("--data-dir", default=None, help=f"数据目录；也接受环境变量 {ENV_DATA_DIR}")
    parser.add_argument("--stdio", action="store_true", help="使用 stdin/stdout 的 JSONL 单连接入口（测试/离线）")
    parser.add_argument("--check", action="store_true", help="只做环境自检并输出 JSON，不进入协议循环")
    return parser


def _install_sigterm(server: CoreServer | None) -> None:
    """被受管终止时也走统一收尾；TCP 模式让已受理请求结算后再退。"""

    def _stop(_signum: int, _frame: object) -> None:
        if server is not None:
            server.request_shutdown("收到终止信号")
        else:
            raise SystemExit(0)

    try:
        signal.signal(signal.SIGTERM, _stop)
    except ValueError:  # 非主线程（测试里可能这样调）
        return


def _env_text_list(name: str) -> tuple[str, ...] | None:
    raw = os.environ.get(name, "").strip()
    if raw == "":
        return None
    values = tuple(part.strip() for part in raw.split(",") if part.strip() != "")
    return values or None


def _env_int_list(name: str) -> tuple[int, ...] | None:
    raw = os.environ.get(name, "").strip()
    if raw == "":
        return None
    values: list[int] = []
    for part in raw.split(","):
        try:
            values.append(int(part.strip()))
        except ValueError:
            continue
    return tuple(values) or None


#: 没有记录版本的迁移来源：旧受管包、未知来源或直接运行。这些来源回到原版本时
#: 不要求版本号相等，由实际 schema 与备份决定能否继续。
LEGACY_SOURCE_VERSIONS = (None, "", "legacy", "unknown")


def _source_matches(source_version: str | None, run_version: str) -> bool:
    return source_version in LEGACY_SOURCE_VERSIONS or source_version == run_version


def _run_dir(data_dir: Path) -> Path:
    """本进程实际加载的运行版本目录；宿主传入，缺省按模块位置回推。"""
    raw = os.environ.get(ENV_RUN_DIR, "").strip()
    if raw != "":
        return Path(raw).expanduser().resolve()
    # python/src/dailyscreen_plugin/__main__.py → 版本目录（含 resources/）。
    return Path(__file__).resolve().parents[3]


def _mark_rolled_back(data_dir: Path, reason: str, *, restored: bool) -> None:
    """冻结/失败后按原版本回到接单：留下已回退证据，下次启动不再当作进行中切换。"""
    stamp = endpoint.utc_stamp()

    def mutate(record: dict[str, object]) -> None:
        state = dict(runtime_record.maintenance_of(record) or {})
        state.update({
            "phase": "rolled-back",
            "updatedAt": stamp,
            "rollback": {"at": stamp, "reason": reason, "restoredBackup": restored},
        })
        record["maintenance"] = state

    runtime_record.update_record(data_dir, mutate)


def _record_resumed(
    data_dir: Path,
    *,
    run_version: str,
    version_dir: Path,
    schema_version: int,
    receipts: int,
    instance_id: str,
    reason: str,
) -> None:
    """确认当前运行版本并持久化恢复接单边界；必须在启用写入与调度之前调用。"""
    stamp = endpoint.utc_stamp()

    def mutate(record: dict[str, object]) -> None:
        versions = record.get("versions")
        entry = versions.get(run_version) if isinstance(versions, dict) else None
        entry = entry if isinstance(entry, dict) else {}
        protocols = entry.get("protocols")
        capabilities = entry.get("capabilities")
        current = {
            "version": run_version,
            "dir": entry.get("dir") or str(version_dir),
            "python": entry.get("python") or sys.executable,
            "protocols": protocols if isinstance(protocols, list) and protocols else list(protocol.SUPPORTED_PROTOCOLS),
            "capabilities": (
                capabilities if isinstance(capabilities, list) and capabilities else list(protocol.CAPABILITIES)
            ),
            "schemaVersion": schema_version,
            "preparedAt": entry.get("preparedAt") or stamp,
        }
        record["current"] = current
        if reason in ("switch", "legacy", "first-start"):
            state = dict(runtime_record.maintenance_of(record) or {})
            state.update({
                "phase": "resumed",
                "updatedAt": stamp,
                "resumeBoundary": {
                    "at": stamp,
                    "version": run_version,
                    "schemaVersion": schema_version,
                    "receipts": receipts,
                    "instanceId": instance_id,
                    "backupDir": state.get("backupDir"),
                },
            })
            record["maintenance"] = state

    runtime_record.update_record(data_dir, mutate)


def _resolve_startup(
    data_dir: Path,
    run_version: str,
    *,
    attempt: str,
    instance_id: str,
    started: float,
) -> dict | int:
    """按持久运行记录与维护阶段决定这次启动做什么。

    返回 `mode`（`maintenance_mode` 表示先迁移/自检、恢复边界落盘后才启用业务）
    或已写好的启动失败退出码。判定只看数据目录里的记录与实际 schema，不看宿主
    包版本：两端按不同顺序启动或重连时都得到同一个结论。
    """
    version_dir = _run_dir(data_dir)
    record = runtime_record.read_record(data_dir)
    state = runtime_record.maintenance_of(record)
    phase = runtime_record.maintenance_phase(record)
    current_version = runtime_record.current_version(record)
    db_path = data_dir / DB_FILENAME
    db_exists = db_path.is_file()
    db_schema = maintenance.schema_version(db_path)

    def fail(code: str, message: str, *, stage: str | None = None) -> int:
        return _startup_failure(
            data_dir,
            code=code,
            message=message,
            attempt=attempt,
            instance_id=instance_id,
            started=started,
            maintenance_stage=stage,
        )

    # 目录级配置只在“已确认”后强制：两端不一致时宿主会先要求用户确认采用值，
    # 这里兜底拒绝按本端配置绕过，保证不同启动顺序不会改变自动补取日程。
    adopted_market_auto = runtime_record.shared_market_auto(record)
    if runtime_record.market_auto_conflict(record):
        return fail(protocol.ERR_CONFIG_MISMATCH, "两端行情自动补取设置不一致，请先确认目录采用值")
    if adopted_market_auto is not None:
        requested_market_auto = _env_flag(ENV_MARKET_AUTO, default=False)
        if requested_market_auto != adopted_market_auto:
            return fail(
                protocol.ERR_CONFIG_MISMATCH,
                "数据目录已确认行情自动补取"
                f"{'开启' if adopted_market_auto else '关闭'}，本次启动参数是"
                f"{'开启' if requested_market_auto else '关闭'}；请按目录采用值启动",
            )

    if phase in ("handover", "migrating", "self-checking"):
        target = dict((state or {}).get("target") or {})
        target_version = target.get("version")
        if target_version != run_version:
            return fail(
                protocol.ERR_RUN_VERSION_UNAVAILABLE,
                f"维护切换目标是 {target_version!r}，本进程是 {run_version!r}；宿主应按运行记录启动目标版本",
            )
        backup_dir = (state or {}).get("backupDir")
        backup = (state or {}).get("backup")
        reason = (state or {}).get("reason")
        verified = False
        recovered_digest = None
        if isinstance(backup_dir, str) and backup_dir:
            if maintenance.read_manifest(backup_dir) is None:
                return fail(protocol.ERR_MAINTENANCE_FAILED, f"备份目录不可读：{backup_dir}", stage="migrate")
            if isinstance(backup, dict) and reason in ("switch", "user"):
                post_migration = (state or {}).get("migratedDigest")
                if not isinstance(post_migration, str):
                    post_migration = None
                verified, why = maintenance.verify_no_new_writes(
                    backup, db_path, migrated_digest=post_migration
                )
                if (
                    not verified and phase == "migrating" and post_migration is None
                    and db_schema == SCHEMA_VERSION and db_schema != backup.get("schemaVersion")
                    and isinstance(backup.get("dbSha256"), str)
                ):
                    recovered_digest = maintenance.verify_interrupted_migration(
                        db_path, Path(backup_dir), backup["dbSha256"]
                    )
                    verified = recovered_digest is not None
                if not verified:
                    return fail(
                        protocol.ERR_MAINTENANCE_FAILED,
                        f"候选迁移前核对失败：{why}；备份在 {backup_dir}",
                        stage="migrate",
                    )
        elif reason == "first-start":
            # 首次迁移时还没有业务库，没有旧数据需要回退；中断发生在建库之前时
            # 不能要求一份从未存在过的备份。继续迁移，建库后仍走自检与 resumed。
            backup_dir = None
        else:
            return fail(protocol.ERR_MAINTENANCE_FAILED, "切换记录缺少备份位置，不能继续迁移", stage="migrate")
        if phase != "migrating" or recovered_digest is not None:
            def mark(record_value: dict) -> None:
                value = dict(runtime_record.maintenance_of(record_value) or {})
                value.update({"phase": "migrating", "updatedAt": endpoint.utc_stamp()})
                if recovered_digest is not None:
                    value["migratedDigest"] = recovered_digest
                record_value["maintenance"] = value

            runtime_record.update_record(data_dir, mark)
        return {
            "maintenance_mode": True,
            "reason": reason if reason in ("legacy", "first-start") else "switch",
            "versionDir": str(version_dir),
            "backupDir": backup_dir,
            "target": target,
            "willMigrate": verified and db_schema != SCHEMA_VERSION,
        }

    if phase == "failed":
        source = dict((state or {}).get("source") or {})
        source_version = source.get("version") or current_version
        if not _source_matches(source_version, run_version):
            return fail(
                protocol.ERR_RUN_VERSION_UNAVAILABLE,
                f"上次切换失败，应回到原版本 {source_version!r}；本进程是 {run_version!r}",
            )
        backup_dir = (state or {}).get("backupDir")
        backup = dict((state or {}).get("backup") or {})
        restored = False
        # 恢复动作本身中断时，当前库可能已经被移开或替换；先按持久阶段续跑同一份
        # 备份，不能再按「回执数」重新判断，否则会把未完成的恢复当成新写入拒绝。
        restoring = maintenance.restore_in_progress(data_dir)
        restore_dir = backup_dir
        if not (isinstance(restore_dir, str) and restore_dir) and restoring is not None:
            restore_dir = restoring.get("backupDir")
        if restoring is not None and isinstance(restore_dir, str) and restore_dir:
            try:
                maintenance.restore_backup(data_dir, Path(restore_dir), db_path)
                restored = True
            except maintenance.MaintenanceError as error:
                return fail(error.code, f"续跑未完成的恢复失败：{error}", stage="rollback")
        # 只有显式维护切换失败才自动恢复匹配备份；首次迁移失败保留现场，让用户
        # 修正数据后按原版本重试，不能用同一份坏数据覆盖用户已经做的修复。
        switch_failure = (state or {}).get("reason") in ("switch", "user")
        if not restored and switch_failure and isinstance(backup_dir, str) and backup_dir and backup:
            migrated_digest = (state or {}).get("migratedDigest")
            if not isinstance(migrated_digest, str) or (state or {}).get("resumeBoundary"):
                migrated_digest = None
            ok, why = maintenance.verify_no_new_writes(backup, db_path, migrated_digest=migrated_digest)
            if not ok:
                return fail(
                    protocol.ERR_MAINTENANCE_FAILED,
                    f"切换失败后不能自动恢复旧副本：{why}；备份在 {backup_dir}，请确认后再恢复",
                    stage="rollback",
                )
            try:
                maintenance.restore_backup(data_dir, Path(backup_dir), db_path)
                restored = True
            except maintenance.MaintenanceError as error:
                return fail(error.code, f"恢复切换备份失败：{error}", stage="rollback")
        legacy_retry = source_version in LEGACY_SOURCE_VERSIONS and current_version is None
        if legacy_retry and (backup_dir or (state or {}).get("reason") == "first-start"):
            retry_reason = "legacy" if backup_dir else "first-start"

            def resume_legacy(record_value: dict) -> None:
                value = dict(runtime_record.maintenance_of(record_value) or {})
                value.update({
                    "phase": "migrating",
                    "reason": retry_reason,
                    "target": {"version": run_version, "dir": str(version_dir), "schemaVersion": SCHEMA_VERSION},
                    "updatedAt": endpoint.utc_stamp(),
                })
                record_value["maintenance"] = value

            runtime_record.update_record(data_dir, resume_legacy)
            return {
                "maintenance_mode": True,
                "reason": retry_reason,
                "versionDir": str(version_dir),
                "backupDir": backup_dir,
            }
        if not legacy_retry:
            return {
                "maintenance_mode": False,
                "reason": "rollback",
                "versionDir": str(version_dir),
                "backupDir": backup_dir,
                # 回退阶段要等原版本成功打开库之后才落盘。
                "rollbackReason": "切换失败后按原版本恢复",
                "restoredBackup": restored,
            }

    if phase in ("frozen", "backed-up"):
        source = dict((state or {}).get("source") or {})
        source_version = source.get("version") or current_version
        if not _source_matches(source_version, run_version):
            return fail(
                protocol.ERR_RUN_VERSION_UNAVAILABLE,
                f"维护冻结后应在原版本 {source_version!r} 恢复；本进程是 {run_version!r}",
            )
        backup_dir = (state or {}).get("backupDir")
        backup = dict((state or {}).get("backup") or {})
        if isinstance(backup_dir, str) and backup_dir and backup:
            ok, why = maintenance.verify_no_new_writes(backup, db_path)
            if not ok:
                return fail(
                    protocol.ERR_MAINTENANCE_FAILED,
                    f"冻结后出现了新的业务写入，不能自动回到原副本：{why}；备份在 {backup_dir}",
                    stage="rollback",
                )
        return {
            "maintenance_mode": False,
            "reason": "frozen-recovery",
            "versionDir": str(version_dir),
            "backupDir": backup_dir,
            "rollbackReason": "冻结后未完成交班，按原版本恢复接单",
            "restoredBackup": False,
        }

    if current_version is not None and current_version != run_version:
        return fail(
            protocol.ERR_RUN_VERSION_UNAVAILABLE,
            f"数据目录当前运行版本是 {current_version!r}，本进程是 {run_version!r}；"
            "请从运行版本目录启动，或用维护入口切换",
        )

    if current_version is not None and (db_schema is None or db_schema >= SCHEMA_VERSION):
        return {
            "maintenance_mode": False,
            "reason": "normal",
            "versionDir": str(version_dir),
            "backupDir": None,
        }

    # 首次迁移（旧受管 stdio 包或全新目录），或同一版本换包后 schema 前进。
    backup_dir: str | None = None
    backup_summary: dict | None = None
    if db_exists:
        try:
            backup = maintenance.create_backup(data_dir, db_path, label="legacy")
        except maintenance.MaintenanceError as error:
            return fail(error.code, f"迁移前无法取得一致备份：{error}", stage="migrate")
        backup_dir = backup["backupDir"]
        backup_summary = {
            key: backup[key]
            for key in ("at", "dbBytes", "dbSha256", "schemaVersion", "receipts", "originals")
        }
    stamp = endpoint.utc_stamp()
    reason = "legacy" if db_exists else "first-start"
    state_value = {
        "phase": "migrating",
        "reason": reason,
        "source": {"version": current_version or "legacy", "schemaVersion": db_schema},
        "target": {
            "version": run_version,
            "dir": str(version_dir),
            "schemaVersion": SCHEMA_VERSION,
        },
        "startedAt": stamp,
        "updatedAt": stamp,
        "backupDir": backup_dir,
        "backup": backup_summary,
        "resumeBoundary": None,
        "failure": None,
    }

    def start(record_value: dict) -> None:
        record_value["maintenance"] = state_value

    runtime_record.update_record(data_dir, start)
    return {
        "maintenance_mode": True,
        "reason": reason,
        "versionDir": str(version_dir),
        "backupDir": backup_dir,
        "target": state_value["target"],
    }


def _startup_failure(
    data_dir: Path,
    *,
    code: str,
    message: str,
    attempt: str,
    instance_id: str,
    started: float,
    maintenance_stage: str | None = None,
) -> int:
    """写启动失败记录并按 stdio 形状回报；返回进程退出码。"""
    endpoint.write_startup_failure(
        data_dir,
        code=code,
        message=message,
        attempt=attempt,
        duration_seconds=time.monotonic() - started,
        instance_id=instance_id,
    )
    if maintenance_stage is not None:
        maintenance.record_failure(data_dir, maintenance_stage, code, message)
    endpoint.DiagnosticsLog(data_dir).write(f"[dailyscreen-core] 启动失败（{code}）：{message}")
    print(f"[dailyscreen-core] 启动失败（{code}）：{message}", file=sys.stderr, flush=True)
    return _startup_error(code, message)


def _exit_after_writer_timeout(data_dir: Path, instance_id: str) -> None:
    """后台写入线程超期还没停：保留数据目录锁，直接结束进程。

    先清掉本实例的连接记录，避免宿主继续连到正在退出的端口；再把原因写进诊断
    日志并冲刷 stderr。不调用 `lock.close()`、也不走正常返回：daemon 线程随进程
    终止，SQLite 与 OS 锁都由进程退出回收。这样继任实例不可能在旧线程仍写库时
    拿到 `worker.guard`。
    """
    endpoint.clear_endpoint(data_dir, instance_id)
    endpoint.DiagnosticsLog(data_dir).write(
        "[dailyscreen-core] 后台写入线程未在期限内停止；保留数据目录锁，随进程退出由 OS 释放"
    )
    try:
        if sys.stderr is not None:
            sys.stderr.flush()
    except (OSError, ValueError):
        pass
    # 异常收尾用非零退出码，避免被脚本/上层误认为一次正常关闭。
    os._exit(1)


def _finish_core(
    core: Core | int | None,
    lock: WorkerLock,
    data_dir: Path,
    instance_id: str,
) -> None:
    """TCP 与 stdio 共用同一条收尾锁约定。

    `Core.close()` 只在所有后台写入线程（行情采集、行情调度、监控）都退出后
    返回 True；异常也按未停处理。未停时保留 `worker.guard` 并结束进程，绝不
    让继任实例在旧线程还能写库时取得锁。两个入口不能各自维护一份不同的规则。
    """
    stopped = True
    if core is not None and not isinstance(core, int):
        try:
            stopped = core.close()
        except Exception as error:
            # 收尾异常按「线程未停」处理：宁可保留锁让进程退出，也不误放锁。
            stopped = False
            endpoint.DiagnosticsLog(data_dir).write(
                f"[dailyscreen-core] 关闭 Core 时发生异常：{type(error).__name__}: {error}"
            )
    if stopped:
        lock.close()
    else:
        # SQLite 未关闭且后台写入线程仍存活：保留 worker.guard，由进程退出释放。
        _exit_after_writer_timeout(data_dir, instance_id)


def main(argv: Sequence[str] | None = None) -> int:
    started = time.monotonic()
    args = build_parser().parse_args(argv)
    raw = args.data_dir or os.environ.get(ENV_DATA_DIR, "")
    data_dir = Path(raw).expanduser() if raw else None
    attempt = os.environ.get(ENV_STARTUP_ATTEMPT, "") or endpoint.new_instance_id()

    if args.check:
        if data_dir is None:
            report = {
                "ok": False,
                "reasons": [f"没有提供数据目录：需要 --data-dir 或 {ENV_DATA_DIR}"],
                "python": sys.version.split()[0],
                "executable": sys.executable,
            }
            print(json.dumps(report, ensure_ascii=False), flush=True)
            return 2
        report = collect_environment(data_dir)
        print(json.dumps(report, ensure_ascii=False), flush=True)
        return 0 if report["ok"] else 1

    if data_dir is None:
        print(f"[dailyscreen-core] 缺少数据目录：请传 --data-dir 或设置 {ENV_DATA_DIR}", file=sys.stderr, flush=True)
        return 2

    instance_id = endpoint.new_instance_id()
    # 直接运行（测试/离线）没有宿主声明的版本时记成 unknown，避免每次启动都被当成
    # 未登记版本重复迁移与备份。
    run_version = os.environ.get(ENV_RUN_VERSION, "").strip() or "unknown"

    if args.stdio:
        return _serve_stdio(data_dir, started, attempt, instance_id, run_version)

    try:
        lock = WorkerLock(data_dir)
    except WorkerBusyError as error:
        return _startup_failure(
            data_dir,
            code=protocol.ERR_DATA_DIR_BUSY,
            message=f"{error}；如果这是旧版插件的受管 worker，请先停用旧插件再重试",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    except OSError as error:
        return _startup_failure(
            data_dir,
            code="storage-unavailable",
            message=f"无法锁定数据目录，请检查目录权限：{error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )

    try:
        mode = _resolve_startup(
            data_dir, run_version, attempt=attempt, instance_id=instance_id, started=started
        )
    except OSError as error:
        lock.close()
        return _startup_failure(
            data_dir,
            code=protocol.ERR_MAINTENANCE_FAILED,
            message=f"无法读写数据目录的运行记录：{error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    if isinstance(mode, int):
        lock.close()
        return mode
    maintenance_mode = mode.get("maintenance_mode") is True
    version_dir = Path(str(mode.get("versionDir")))
    reason = str(mode.get("reason"))
    rollback_reason = mode.get("rollbackReason")

    server: CoreServer | None = None
    core: Core | None = None
    try:
        def checkpoint_migration() -> None:
            digest = maintenance.snapshot_digest(data_dir / DB_FILENAME)
            if digest is None:
                raise OSError("已迁移的数据库无法生成一致快照")

            def save(record: dict) -> None:
                state = dict(runtime_record.maintenance_of(record) or {})
                state["migratedDigest"] = digest
                record["maintenance"] = state

            runtime_record.update_record(data_dir, save)

        core = _build_core(
            data_dir,
            instance_id=instance_id,
            attempt=attempt,
            started=started,
            maintenance_mode=maintenance_mode or isinstance(rollback_reason, str),
            on_migrated=checkpoint_migration if mode.get("willMigrate") else None,
            failure_stage=(
                "migrate" if maintenance_mode
                else ("rollback" if isinstance(rollback_reason, str) else None)
            ),
        )
        if isinstance(core, int):
            return core
        if maintenance_mode:
            # 迁移已完成；先把阶段单独记为 self-checking，再只读自检。
            def mark_self_checking(record: dict) -> None:
                state = dict(runtime_record.maintenance_of(record) or {})
                state.update({"phase": "self-checking", "updatedAt": endpoint.utc_stamp()})
                record["maintenance"] = state

            try:
                runtime_record.update_record(data_dir, mark_self_checking)
            except OSError as error:
                return _startup_failure(
                    data_dir,
                    code=protocol.ERR_MAINTENANCE_FAILED,
                    message=f"无法写入维护阶段：{error}",
                    attempt=attempt,
                    instance_id=instance_id,
                    started=started,
                    maintenance_stage="self-check",
                )
            check = maintenance.self_check(data_dir, version_dir, expected_schema=SCHEMA_VERSION)
            if not check["ok"]:
                detail = "；".join(
                    f"{item['name']}：{item['detail']}"
                    for item in check["checks"]
                    if not item["ok"]
                )
                return _startup_failure(
                    data_dir,
                    code=protocol.ERR_MAINTENANCE_FAILED,
                    message=f"维护自检未通过：{detail}",
                    attempt=attempt,
                    instance_id=instance_id,
                    started=started,
                    maintenance_stage="self-check",
                )
            # 先确认当前版本并持久化恢复接单边界，再允许第一笔业务与后台写入。
            _record_resumed(
                data_dir,
                run_version=run_version,
                version_dir=version_dir,
                schema_version=core.schema_version,
                receipts=int(check.get("receipts") or 0),
                instance_id=instance_id,
                reason=reason,
            )
        else:
            if isinstance(rollback_reason, str):
                # 原版本已经成功打开业务库，才把回退阶段落盘。
                _mark_rolled_back(
                    data_dir,
                    rollback_reason,
                    restored=bool(mode.get("restoredBackup")),
                )
            _record_resumed(
                data_dir,
                run_version=run_version,
                version_dir=version_dir,
                schema_version=core.schema_version,
                receipts=core.storage.count_receipts(),
                instance_id=instance_id,
                reason=reason,
            )
        failure = _start_background(core, data_dir, instance_id=instance_id, attempt=attempt, started=started)
        if failure is not None:
            return failure
        try:
            server = CoreServer(
                core,
                data_dir,
                run_version=run_version,
                instance_id=instance_id,
                idle_seconds=_env_float(ENV_IDLE_SECONDS, protocol.DEFAULT_IDLE_SECONDS),
                settle_seconds=_env_float(ENV_SETTLE_SECONDS, protocol.DEFAULT_SETTLE_SECONDS),
                connection_idle_seconds=_env_float(
                    ENV_CONNECTION_IDLE_SECONDS, protocol.DEFAULT_CONNECTION_IDLE_SECONDS
                ),
                owner_grace_seconds=_env_float(
                    ENV_OWNER_GRACE_SECONDS, protocol.DEFAULT_OWNER_GRACE_SECONDS
                ),
                owner_lease_seconds=_env_float(
                    ENV_OWNER_LEASE_SECONDS, protocol.DEFAULT_OWNER_LEASE_SECONDS
                ),
                supported_protocols=_env_int_list(ENV_CORE_PROTOCOLS),
                capabilities=_env_text_list(ENV_CORE_CAPABILITIES),
            )
        except Exception as error:
            return _startup_failure(
                data_dir,
                code=protocol.ERR_STARTUP_CRASHED,
                message=f"{type(error).__name__}: {error}",
                attempt=attempt,
                instance_id=instance_id,
                started=started,
            )
        try:
            server.prepare()
        except OSError as error:
            return _startup_failure(
                data_dir,
                code="listen-failed",
                message=f"无法建立本机监听或发布连接记录：{error}",
                attempt=attempt,
                instance_id=instance_id,
                started=started,
            )
        except Exception as error:
            return _startup_failure(
                data_dir,
                code=protocol.ERR_STARTUP_CRASHED,
                message=f"{type(error).__name__}: {error}",
                attempt=attempt,
                instance_id=instance_id,
                started=started,
            )
        _install_sigterm(server)
        if reason == "switch":
            retention.cleanup_after_switch(data_dir)
        return server.serve()
    finally:
        _finish_core(core, lock, data_dir, instance_id)


def _build_core(
    data_dir: Path,
    *,
    instance_id: str,
    attempt: str,
    started: float,
    maintenance_mode: bool = False,
    failure_stage: str | None = None,
    on_migrated: Callable[[], None] | None = None,
) -> Core | int:
    """打开业务库并做启动恢复；失败时写失败记录并返回退出码。

    `maintenance_mode=True` 时推迟原件清理、行情与监控的启动收尾和协作在途核对：
    自检阶段只允许 schema 迁移这一项写入，接单边界持久化后再由 `begin_business()`
    补做。`failure_stage` 让「维护迁移」或「失败回退」的异常归到正确的维护阶段。
    """
    stage = failure_stage if failure_stage is not None else ("migrate" if maintenance_mode else None)
    clock = None
    raw_now = os.environ.get(ENV_NOW, "")
    if raw_now:
        try:
            clock = fixed_clock(raw_now)
        except ValueError as error:
            return _startup_failure(
                data_dir,
                code="invalid-clock",
                message=str(error),
                attempt=attempt,
                instance_id=instance_id,
                started=started,
                maintenance_stage=stage,
            )
    try:
        options = _market_options()
        if clock is not None:
            options["clock"] = clock
        return Core(
            data_dir,
            start_background=False,
            defer_business_start=maintenance_mode,
            on_migrated=on_migrated,
            **options,
        )
    except SnapshotError as error:
        return _startup_failure(
            data_dir,
            code="securities-missing",
            message=str(error),
            attempt=attempt,
            instance_id=instance_id,
            started=started,
            maintenance_stage=stage,
        )
    except StorageError as error:
        return _startup_failure(
            data_dir,
            code="storage-unavailable",
            message=str(error),
            attempt=attempt,
            instance_id=instance_id,
            started=started,
            maintenance_stage=stage,
        )
    except (OSError, sqlite3.Error) as error:
        return _startup_failure(
            data_dir,
            code="storage-unavailable",
            message=f"无法打开数据库，请检查数据目录：{error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
            maintenance_stage=stage,
        )
    except Exception as error:  # 未预期构造异常也必须留下可核对原因
        return _startup_failure(
            data_dir,
            code=protocol.ERR_STARTUP_CRASHED,
            message=f"{type(error).__name__}: {error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
            maintenance_stage=stage,
        )


def _start_background(
    core: Core, data_dir: Path, *, instance_id: str, attempt: str, started: float
) -> int | None:
    # 由入口先持有 Core，再启动线程。部分启动失败时 finally 仍能等待这些写入线程。
    try:
        core.begin_business()
    except Exception as error:
        return _startup_failure(
            data_dir,
            code=protocol.ERR_STARTUP_CRASHED,
            message=f"无法启动后台任务：{type(error).__name__}: {error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    return None


def _serve_stdio(data_dir: Path, started: float, attempt: str, instance_id: str, run_version: str) -> int:
    """stdio 测试入口保留原来的锁与 EOF 收尾语义。"""
    try:
        lock = WorkerLock(data_dir)
    except WorkerBusyError as error:
        return _startup_failure(
            data_dir,
            code=protocol.ERR_DATA_DIR_BUSY,
            message=str(error),
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    except OSError as error:
        return _startup_failure(
            data_dir,
            code="storage-unavailable",
            message=f"无法锁定数据目录，请检查目录权限：{error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    core: Core | None = None
    try:
        core = _build_core(data_dir, instance_id=instance_id, attempt=attempt, started=started)
        if isinstance(core, int):
            return core
        failure = _start_background(core, data_dir, instance_id=instance_id, attempt=attempt, started=started)
        if failure is not None:
            return failure
        _install_sigterm(None)
        return Worker(core, run_version=run_version, instance_id=instance_id).serve()
    finally:
        # stdio 入口与 TCP 入口遵守同一条锁约定；共用 _finish_core，避免两套
        # 收尾逻辑在「线程是否停止」上分叉。
        _finish_core(core, lock, data_dir, instance_id)


if __name__ == "__main__":
    raise SystemExit(main())

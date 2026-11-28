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
from collections.abc import Sequence
from pathlib import Path

from . import endpoint, protocol
from .core import Core
from .preflight import collect_environment
from .securities import SnapshotError
from .server import CoreServer
from .storage import StorageError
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

#: 生命周期覆盖（测试与隔离验收用；生产沿用 protocol 里的默认值）。
ENV_IDLE_SECONDS = "DAILYSCREEN_CORE_IDLE_SECONDS"
ENV_SETTLE_SECONDS = "DAILYSCREEN_CORE_SETTLE_SECONDS"
ENV_CONNECTION_IDLE_SECONDS = "DAILYSCREEN_CORE_CONNECTION_IDLE_SECONDS"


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


def _startup_failure(
    data_dir: Path,
    *,
    code: str,
    message: str,
    attempt: str,
    instance_id: str,
    started: float,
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
    run_version = os.environ.get(ENV_RUN_VERSION, "")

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

    server: CoreServer | None = None
    core: Core | None = None
    try:
        core = _build_core(data_dir, instance_id=instance_id, attempt=attempt, started=started)
        if isinstance(core, int):
            return core
        failure = _start_background(core, data_dir, instance_id=instance_id, attempt=attempt, started=started)
        if failure is not None:
            return failure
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
        return server.serve()
    finally:
        _finish_core(core, lock, data_dir, instance_id)


def _build_core(data_dir: Path, *, instance_id: str, attempt: str, started: float) -> Core | int:
    """打开业务库并做启动恢复；失败时写失败记录并返回退出码。"""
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
            )
    try:
        options = _market_options()
        if clock is not None:
            options["clock"] = clock
        return Core(data_dir, start_background=False, **options)
    except SnapshotError as error:
        return _startup_failure(
            data_dir,
            code="securities-missing",
            message=str(error),
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    except StorageError as error:
        return _startup_failure(
            data_dir,
            code="storage-unavailable",
            message=str(error),
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    except (OSError, sqlite3.Error) as error:
        return _startup_failure(
            data_dir,
            code="storage-unavailable",
            message=f"无法打开数据库，请检查数据目录：{error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )
    except Exception as error:  # 未预期构造异常也必须留下可核对原因
        return _startup_failure(
            data_dir,
            code=protocol.ERR_STARTUP_CRASHED,
            message=f"{type(error).__name__}: {error}",
            attempt=attempt,
            instance_id=instance_id,
            started=started,
        )


def _start_background(
    core: Core, data_dir: Path, *, instance_id: str, attempt: str, started: float
) -> int | None:
    # 由入口先持有 Core，再启动线程。部分启动失败时 finally 仍能等待这些写入线程。
    try:
        core.start_background()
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

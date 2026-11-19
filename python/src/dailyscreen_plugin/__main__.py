"""CLI 入口。

`python -m dailyscreen_plugin --data-dir <dir>` 进入协议循环（stdin/stdout 上的 JSONL）；
`python -m dailyscreen_plugin --check --data-dir <dir>` 只做环境自检并打印一行 JSON。
"""

from __future__ import annotations

import argparse
import json
import os
import signal
import sqlite3
import sys
from collections.abc import Sequence
from pathlib import Path

from .core import Core
from .preflight import collect_environment
from .securities import SnapshotError
from .storage import StorageError
from .timekit import fixed_clock
from .worker import Worker
from .worker_lock import WorkerBusyError, WorkerLock
from .transport import FrameWriter
from .protocol import PROTOCOL_VERSION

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


def _env_flag(name: str, *, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw == "":
        return default
    return raw not in ("0", "false", "False")


def _market_options() -> dict:
    raw = os.environ.get(ENV_MARKET_FIXTURE, "")
    return {
        "market_fixture": Path(raw).expanduser() if raw else None,
        "market_auto": _env_flag(ENV_MARKET_AUTO, default=False),
        "market_run_inline": _env_flag(ENV_MARKET_INLINE, default=False),
        "market_fetch_on_import": _env_flag(ENV_MARKET_FETCH_ON_IMPORT, default=True),
    }


def _startup_error(code: str, message: str) -> int:
    FrameWriter(sys.stdout.buffer).write({
        "type": "startup-error", "protocol": PROTOCOL_VERSION,
        "error": {"code": code, "message": message},
    })
    return 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="dailyscreen-core",
        description="DailyScreen 领域 worker：stdin/stdout 上的 JSONL 协议，日志走 stderr。",
    )
    parser.add_argument("--data-dir", default=None, help=f"数据目录；也接受环境变量 {ENV_DATA_DIR}")
    parser.add_argument("--check", action="store_true", help="只做环境自检并输出 JSON，不进入协议循环")
    return parser


def _install_sigterm() -> None:
    """被受管终止时也走 finally，让 SQLite 正常 checkpoint。"""

    def _stop(_signum: int, _frame: object) -> None:
        raise SystemExit(0)

    try:
        signal.signal(signal.SIGTERM, _stop)
    except ValueError:  # 非主线程（测试里可能这样调）
        return


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    raw = args.data_dir or os.environ.get(ENV_DATA_DIR, "")
    data_dir = Path(raw).expanduser() if raw else None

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

    _install_sigterm()
    clock = None
    raw_now = os.environ.get(ENV_NOW, "")
    if raw_now:
        try:
            clock = fixed_clock(raw_now)
        except ValueError as error:
            return _startup_error("invalid-clock", str(error))
    try:
        lock = WorkerLock(data_dir)
    except WorkerBusyError as error:
        return _startup_error("data-dir-busy", str(error))
    except OSError as error:
        return _startup_error("storage-unavailable", f"无法锁定数据目录，请检查目录权限：{error}")
    try:
        try:
            market_options = _market_options()
            core = (
                Core(data_dir, clock=clock, **market_options)
                if clock is not None
                else Core(data_dir, **market_options)
            )
        except SnapshotError as error:
            return _startup_error("securities-missing", str(error))
        except StorageError as error:
            return _startup_error("storage-unavailable", str(error))
        except (OSError, sqlite3.Error) as error:
            return _startup_error("storage-unavailable", f"无法打开数据库，请检查数据目录：{error}")
        try:
            return Worker(core).serve()
        finally:
            core.close()
    finally:
        lock.close()


if __name__ == "__main__":
    raise SystemExit(main())

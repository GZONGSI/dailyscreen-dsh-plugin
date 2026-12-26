"""一个数据目录一个 Core：OS 锁随进程退出释放，JSON 只记录归属。"""
from __future__ import annotations

import json
import os
import time
from datetime import datetime, timezone
from pathlib import Path

from .protocol import WORKER_LOCK


class WorkerBusyError(RuntimeError):
    pass


class WorkerLock:
    def __init__(self, data_dir: Path) -> None:
        data_dir.mkdir(parents=True, exist_ok=True)
        # guard 永不删除：POSIX 下删掉会让新旧 inode 各持有一把锁。
        self._file = (data_dir / "worker.guard").open("a+b")
        self._record = data_dir / WORKER_LOCK
        self._file.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(self._file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(self._file.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            self._file.close()
            raise WorkerBusyError(f"数据目录 {data_dir} 已有活动 Core worker") from error
        try:
            # 首次并发打开时，只有拿到锁的进程才能初始化首字节。
            if self._file.seek(0, 2) == 0:
                self._file.write(b"\0")
                self._file.flush()
            if (data_dir / ".dailyscreen-cleanup.json").exists():
                raise WorkerBusyError("离线清理尚未完成，请先使用清理工具核对并继续")
            temporary = data_dir / "worker.lock.tmp"
            temporary.write_text(json.dumps({
                "pid": os.getpid(),
                "hostPid": int(os.environ.get("DAILYSCREEN_HOST_PID", os.getppid())),
                "startedAt": datetime.now(timezone.utc).isoformat(),
            }), encoding="utf-8")
            for attempt in range(6):
                try:
                    temporary.replace(self._record)
                    break
                except PermissionError:
                    # 对端或 Windows 扫描器短暂读取旧记录时，保持 guard 并重试发布。
                    if os.name != "nt" or attempt == 5:
                        raise
                    time.sleep(0.025)
        except BaseException:
            self._file.close()
            raise

    def close(self) -> None:
        if self._file.closed:
            return
        try:
            # 仍持有 OS 锁；下一位所有者尚不能发布新记录。
            self._record.unlink(missing_ok=True)
        finally:
            self._file.close()

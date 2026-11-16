"""故障注入：用真实 worker 入口处理一个请求，在指定的中断点直接结束进程。

用法：`DAILYSCREEN_CRASH_MODE=<mode> python crash_worker.py <data_dir>`，请求帧由测试从 stdin 送入。
mode：
- `before-first-batch`：受理已落库、第一批写入之前退出；
- `between-batches`：第一批已提交、第二批写入时退出；
- `after-commit`：业务事实与回执都已提交，但响应帧还没写出去就退出。

这个脚本只存在于 `python/tests/support/`，不随插件包分发，生产 worker 没有任何崩溃入口。
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src"))

from dailyscreen_plugin.core import Core  # noqa: E402
from dailyscreen_plugin.imports import store as import_store  # noqa: E402
from dailyscreen_plugin.timekit import fixed_clock  # noqa: E402
from dailyscreen_plugin.transport import FrameWriter  # noqa: E402
from dailyscreen_plugin.worker import Worker  # noqa: E402

CRASH_EXIT_CODE = 9


def main(argv: list[str]) -> int:
    if len(argv) != 1:
        print("用法：DAILYSCREEN_CRASH_MODE=<mode> crash_worker.py <data_dir>", file=sys.stderr)
        return 2
    data_dir = Path(argv[0])
    mode = os.environ.get("DAILYSCREEN_CRASH_MODE", "")

    if mode == "before-first-batch":

        def crash(conn, draft):  # noqa: ANN001 - 测试故障注入
            os._exit(CRASH_EXIT_CODE)

        import_store.insert_batch = crash
    elif mode == "between-batches":
        real_insert = import_store.insert_batch
        calls = {"count": 0}

        def crash_on_second(conn, draft):  # noqa: ANN001 - 测试故障注入
            calls["count"] += 1
            if calls["count"] == 2:
                os._exit(CRASH_EXIT_CODE)
            real_insert(conn, draft)

        import_store.insert_batch = crash_on_second
    elif mode == "after-commit":
        real_write = FrameWriter.write

        def crash_before_response(self, frame):  # noqa: ANN001 - 测试故障注入
            result = frame.get("result") if isinstance(frame, dict) else None
            if isinstance(result, dict) and "requestId" in result:
                os._exit(CRASH_EXIT_CODE)
            real_write(self, frame)

        FrameWriter.write = crash_before_response
    else:
        print(f"未知中断点：{mode}", file=sys.stderr)
        return 2

    raw_now = os.environ.get("DAILYSCREEN_NOW", "")
    clock = fixed_clock(raw_now) if raw_now else None
    core = Core(data_dir, clock=clock) if clock is not None else Core(data_dir)
    try:
        return Worker(core).serve()
    finally:
        core.close()


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

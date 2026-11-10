"""DailyScreen Lite 的 Python 领域 Core。

Core 以受管子进程形态运行在宿主插件之下，通过 stdin/stdout 的 JSONL 帧通信
（协议版本 1，见 src/contracts/protocol.ts）。它持有本插件的业务事实：每个
数据目录一份 SQLite 文件，写入走短事务并留下可核对回执。
"""

__all__ = ["__version__"]

__version__ = "0.1.0"

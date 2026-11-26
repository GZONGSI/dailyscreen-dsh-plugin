"""随包的成果文件写入助手：在宿主执行/权限链路里创建目录或写入字节。

Host 的 `dailyscreen_outcome` 工具不直接调用本机文件 API：Markdown/HTML 走
`ctx.fs.writeText`，Word/PDF 需要二进制，经 `ctx.subprocess` 启动本助手；受限会话
还会先由 `ctx.sandbox.confine` 用当前会话策略包住 argv。所以本文件只做最小的
原子写入，不解释内容、不联网、不读业务库。

用法：
    python outcome-writer.py --mkdir <目录>
    python outcome-writer.py --write <文件> text|base64   # 内容从 stdin 读

stdout 输出一行 JSON（成功事实）；任何失败写 stderr 并以非零码退出，由 Host 转成
可重试的 `file-write-failed`/`sandbox-denied`。
"""

from __future__ import annotations

import base64
import json
import os
import sys
import tempfile


def _write_atomic(path: str, data: bytes) -> None:
    parent = os.path.dirname(os.path.abspath(path))
    os.makedirs(parent, exist_ok=True)
    handle, temporary = tempfile.mkstemp(prefix=".dailyscreen-outcome-", dir=parent)
    try:
        with os.fdopen(handle, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print("缺少操作：--mkdir 或 --write", file=sys.stderr)
        return 2
    mode = argv[1]
    if mode == "--mkdir":
        if len(argv) != 3:
            print("--mkdir 需要且只需要一个目录参数", file=sys.stderr)
            return 2
        os.makedirs(os.path.abspath(argv[2]), exist_ok=True)
        print(json.dumps({"action": "mkdir", "path": os.path.abspath(argv[2])}, ensure_ascii=False))
        return 0
    if mode == "--write":
        if len(argv) != 4 or argv[3] not in ("text", "base64"):
            print("--write 需要 <文件> text|base64", file=sys.stderr)
            return 2
        path = os.path.abspath(argv[2])
        raw = sys.stdin.buffer.read()
        if argv[3] == "base64":
            try:
                raw = base64.b64decode(raw, validate=True)
            except ValueError as exc:
                print(f"内容不是合法的 base64：{exc}", file=sys.stderr)
                return 2
        else:
            raw = raw.decode("utf-8").encode("utf-8")
        _write_atomic(path, raw)
        print(json.dumps({"action": "write", "path": path, "bytes": len(raw)}, ensure_ascii=False))
        return 0
    print(f"未知操作：{mode}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))

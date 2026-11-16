"""JSONL 帧的读写。

铁律：stdout 只允许出现协议帧（一行一帧），所有日志走 stderr。
宿主把任何非帧输出都当成噪声丢弃，所以这里的边界必须干净。
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from typing import Any, BinaryIO

from . import protocol


class ProtocolError(Exception):
    """帧层违例：超长、非 UTF-8、非法 JSON 或不是对象。"""


class ResponseTooLarge(Exception):
    """要写出去的帧超过上限：调用方必须换成一条更小的错误帧，不能把这一帧写出去。"""

    def __init__(self, size: int, limit: int = protocol.MAX_FRAME_BYTES) -> None:
        super().__init__(f"响应 {size} 字节超过 {limit} 字节的单帧上限")
        self.size = size
        self.limit = limit


def encode_frame(frame: dict[str, Any]) -> bytes:
    """把一帧编码成一行 UTF-8 JSON。"""
    return (json.dumps(frame, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def decode_frame(raw: bytes, max_bytes: int = protocol.MAX_FRAME_BYTES) -> dict[str, Any]:
    """把一行字节解码成帧；任何不合规都在这里判死，不做尽力而为的修补。"""
    if len(raw) > max_bytes:
        raise ProtocolError(f"帧超过 {max_bytes} 字节上限")
    try:
        text = raw.decode("utf-8").strip()
    except UnicodeDecodeError as error:
        raise ProtocolError(f"帧不是合法 UTF-8：{error}") from error
    if not text:
        raise ProtocolError("空帧")
    try:
        value = json.loads(text)
    except json.JSONDecodeError as error:
        raise ProtocolError(f"帧不是合法 JSON：{error}") from error
    if not isinstance(value, dict):
        raise ProtocolError("帧必须是 JSON 对象")
    return value


def iter_frames(stream: BinaryIO, max_bytes: int = protocol.MAX_FRAME_BYTES) -> Iterator[dict[str, Any]]:
    """逐行读取帧直到 EOF；超长行立即判违例，不吞掉后文。"""
    while True:
        raw = stream.readline(max_bytes + 2)
        if not raw:
            return
        if len(raw) > max_bytes:
            raise ProtocolError(f"帧超过 {max_bytes} 字节上限（疑似缺少换行或帧过大）")
        if not raw.strip():
            continue
        yield decode_frame(raw, max_bytes)


class FrameWriter:
    """把帧写进二进制流并逐帧 flush，保证宿主立刻看见。"""

    def __init__(self, stream: BinaryIO) -> None:
        self._stream = stream

    def write(self, frame: dict[str, Any]) -> None:
        """写一帧；管道断开时让 BrokenPipeError 冒到调用方按 EOF 收尾。

        超过单帧上限时抛 `ResponseTooLarge` 而不写出去：宿主的读取端把超长行当成
        协议违例并重启 worker，宁可回一条小错误帧，也不能让一次查询把进程弄死。
        """
        payload = encode_frame(frame)
        if len(payload) > protocol.MAX_FRAME_BYTES:
            raise ResponseTooLarge(len(payload))
        self._stream.write(payload)
        self._stream.flush()

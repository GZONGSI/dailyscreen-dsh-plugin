"""帧编解码与逐行读取的边界。"""

from __future__ import annotations

import sys
import unittest
from io import BytesIO
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from dailyscreen_plugin.transport import (  # noqa: E402
    FrameWriter,
    ProtocolError,
    decode_frame,
    encode_frame,
    iter_frames,
)


class EncodeDecodeTest(unittest.TestCase):
    def test_roundtrip_keeps_non_ascii(self) -> None:
        frame = {"id": "t1", "method": "read", "kind": "system.status", "note": "行情"}
        raw = encode_frame(frame)
        self.assertTrue(raw.endswith(b"\n"))
        self.assertIn("行情".encode("utf-8"), raw)
        self.assertEqual(decode_frame(raw), frame)

    def test_oversized_frame_is_rejected(self) -> None:
        raw = encode_frame({"id": "big", "payload": "x" * 64})
        with self.assertRaises(ProtocolError):
            decode_frame(raw, max_bytes=32)

    def test_non_json_and_non_object_are_rejected(self) -> None:
        for raw in (b"{not json}\n", b"[1,2]\n", b"\"text\"\n", b"\n", b"\xff\xfe\n"):
            with self.subTest(raw=raw), self.assertRaises(ProtocolError):
                decode_frame(raw)


class IterFramesTest(unittest.TestCase):
    def test_reads_frames_until_eof_and_skips_blanks(self) -> None:
        stream = BytesIO(encode_frame({"id": "a"}) + b"\n" + encode_frame({"id": "b"}))
        self.assertEqual([frame["id"] for frame in iter_frames(stream)], ["a", "b"])

    def test_overlong_line_raises_instead_of_truncating(self) -> None:
        stream = BytesIO(b'{"id":"' + b"x" * 200 + b'"}\n')
        with self.assertRaises(ProtocolError):
            list(iter_frames(stream, max_bytes=64))

    def test_writer_flushes_each_frame(self) -> None:
        stream = BytesIO()
        writer = FrameWriter(stream)
        writer.write({"id": "one"})
        self.assertEqual(decode_frame(stream.getvalue()), {"id": "one"})
        writer.write({"id": "two"})
        self.assertEqual(len(stream.getvalue().splitlines()), 2)


if __name__ == "__main__":
    unittest.main()

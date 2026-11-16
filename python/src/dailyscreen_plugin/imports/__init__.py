"""导入模块：来源受理、解析、识别与发布。

一个来源独立成批次；CSV 解析规则沿用 Lite（见 `.scratch/2026-11-10-first-release/`
工单 02_1 的提取记录），本包的 `pure` 解析层不知道数据库，服务层负责事务与恢复。
"""

from __future__ import annotations

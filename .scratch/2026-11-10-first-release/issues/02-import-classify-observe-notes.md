# 02: 导入、候选归类、观察与笔记

**What to build:** 汇总四张子工单的交付，在 Web 与官方 Electron 实际走通导入、候选归类、观察、笔记和重开。

**Blocked by:** [02_2 文本、XLSX、链接与导入确认](02_2-import-formats-and-drafts.md)、[02_4 观察组、个股笔记与浏览恢复](02_4-observation-notes-and-reopen.md)

**Status:** ready-for-agent

- [ ] [02_1 CSV 导入、批次结果与中断续跑](02_1-csv-import-and-resume.md) 从实际提交产生数据，并验证原请求恢复。
- [ ] [02_2 文本、XLSX、链接与导入确认](02_2-import-formats-and-drafts.md) 走通批次内确认和草稿发布。
- [ ] [02_3 候选队列、个股详情与连续归类](02_3-candidate-queue-and-classification.md) 走通逐股处理、回看、批量操作与浏览恢复。
- [ ] [02_4 观察组、个股笔记与浏览恢复](02_4-observation-notes-and-reopen.md) 走通分组、证券查找、共用个股详情与重开。
- [ ] 用同一业务样本按 [Lite 前端体验基准](../spec.md#lite-前端体验基准)对照实际 Web 和官方 Electron。走通导入确认、从批次开始归类、处理后回看、加入观察、写笔记、查找读回与重开恢复。比较步骤、可见结果和返回位置，在窄面板核对列表与详情往返及主要动作。记录宿主差异，复用子工单的边界场景证据。
- [ ] 汇总由生产入口和真实 SQLite 生成的续跑证据，覆盖首批未提交、部分提交、已提交后响应丢失。核对原日期、来源、批次、候选和回执。

**验证归属:** 子工单维护各自的生产入口测试。本单复用其证据，并负责两端实际工作台的跨工单用户流程。宿主与测试数据范围遵循[开发验证与宿主故障恢复](../../../docs/testing-and-recovery.md)。

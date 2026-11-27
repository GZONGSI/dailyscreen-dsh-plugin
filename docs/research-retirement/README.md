# 旧 Research 资料导存清单

导出时间：2026-11-27T02:10:03Z。Research 运行时已退役；下面是本次实际盘点并导出的资料。旧库表与旧文件仍保留在原数据目录，清理由独立决定处理。

## 资料来源

- `web-main`：`D:\Program Files\Dailyscreen\dailyscreen-dsh-plugin\.local\dev-rework\data-08-web-main`；库存在；表计数 {"research_snapshots": 1, "research_artifacts": 2, "research_artifact_versions": 3, "research_knowledge": 1, "research_knowledge_versions": 1, "research_knowledge_adoptions": 1, "research_publishes": 0}
- `acceptance06`：`D:\Program Files\Dailyscreen\dailyscreen-dsh-plugin\.local\acceptance\06\window\test-data`；库存在；表计数 {"research_snapshots": 1, "research_artifacts": 1, "research_artifact_versions": 1, "research_publishes": 0}
- `desktop-window`：`C:\Users\user\.dsh\dailyscreen-08-window\data`；库存在；表计数 {"research_snapshots": 1, "research_artifacts": 1, "research_artifact_versions": 2, "research_knowledge": 0, "research_knowledge_versions": 0, "research_knowledge_adoptions": 0, "research_publishes": 0}

## 报告

- [600519 贵州茅台 价格与量能复盘（2025-11-24 — 2026-11-20）](reports/artifact-c9540baf7db3-v1-600519-贵州茅台-价格与量能复盘-2025-11-24-2026-11-20.md) — 来源 web-main，`artifact-c9540baf7db3` v1
- [600519 贵州茅台 价格与量能复盘（2025-11-24 — 2026-11-20）](reports/artifact-c9540baf7db3-v2-600519-贵州茅台-价格与量能复盘-2025-11-24-2026-11-20.md) — 来源 web-main，`artifact-c9540baf7db3` v2
- [600519 贵州茅台 日线区间复盘（2025-11-24 — 2026-11-20）：价格 + 量能](reports/artifact-bb27dd14fe63-v1-600519-贵州茅台-日线区间复盘-2025-11-24-2026-11-20-价格-量能.md) — 来源 web-main，`artifact-bb27dd14fe63` v1
- [000001 平安银行 · 2026-10-08 至 2026-11-20 区间盘面摘要](reports/artifact-3b27a366b38d-v1-000001-平安银行-2026-10-08-至-2026-11-20-区间盘面摘要.md) — 来源 acceptance06，`artifact-3b27a366b38d` v1
- [000530 冰山冷热 2026-05-26 至 2026-11-20 前复权区间行情与量能结构](reports/artifact-eb0de852a0b0-v1-000530-冰山冷热-2026-05-26-至-2026-11-20-前复权区间行情与量能结构.md) — 来源 desktop-window，`artifact-eb0de852a0b0` v1
- [000530 冰山冷热 2026-05-26 至 2026-11-20 区间行情与量能结构（修订版）](reports/artifact-eb0de852a0b0-v2-000530-冰山冷热-2026-05-26-至-2026-11-20-区间行情与量能结构-修订版.md) — 来源 desktop-window，`artifact-eb0de852a0b0` v2

## 方法

- [茅台 600519 日线区间复盘方法（价格 + 量能，缺失口径优先）](methods/maotai-range-review-v1.md) — 来源 web-main，`maotai-range-review` v1

## 固定输入

- [600519 贵州茅台 snap-eedf46476ef6](snapshots/web-main-snap-eedf46476ef6.md) — 241 行，摘要 `d25073b50afdfb9abc958e7a654a9dd83d249ca3a484e04903ba352b4b17f207`
- [000001 平安银行 snap-44c328df259a](snapshots/acceptance06-snap-44c328df259a.md) — 32 行，摘要 `4591600262df903c6dbdb8471077480250b517daa48c14f8d633bd68a25ce841`
- [000530 冰山冷热 snap-5351307767ff](snapshots/desktop-window-snap-5351307767ff.md) — 122 行，摘要 `fbf56540c759f6640f1566251ba3473d6b4cb1d7a1781f11cf5167daaf1dad69`

## 未完成发布与未登记文件

- 无。

## 处理约定

- 可复用方法已按原文的适用条件与缺失口径改写成新工具链 Skill（`dailyscreen_read` + `dailyscreen_outcome`）；本目录保留当时的原始正文、适用条件与来源，旧正文中的 `dailyscreen_research` 调用只作历史对照。
- 报告是普通知识文件，可用 DSH 会话或文件引用直接读取；原结构化 JSON 同时保留在 `raw/`。
- 未删除或改写任何旧库表、旧报告文件、旧快照文件；迁移不再依赖旧运行时。

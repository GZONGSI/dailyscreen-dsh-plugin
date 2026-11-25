# 固定输入与结构化报告，首轮不迁入完整计算归档链

Status: accepted，2026-11-10 用户明确选择。

**2026-11-25 更新** 固定输入快照、结构化成果、版本比较和精确选区续谈的后续产品承诺由 [ADR 0006](0006-workspace-outcomes-and-research-retirement.md) 重新裁定。

Lite 已保存计算代码、全量输入、参数、环境及真实执行回执；本插件为减少个人项目的保存和恢复职责，首轮只固定输入快照、实际采用的业务查询参数/统计口径/来源与方法版本，以及最终结构化报告，不迁入完整计算归档链。版本比较、图表/论断/数据行的精确续谈继续保留；这些依靠固定报告内容和引用，不承诺重建当时执行环境、复跑相同结果或验证计算正确性。普通探索及执行资料交给宿主，业务写入回执和领域数据可靠性要求仍按原有规则保留。

该决定是相对 [Lite 计算 Implementation](<D:/Program Files/Dailyscreen/dailyscreenlite-main/backend/src/dailyscreen_lite/agent/computations.py:46>) 的主动产品裁剪，优先于泛称“沿用 Lite”所可能引出的完整计算证据承诺。裁决及官方接口复核见[审查记录](../../.scratch/2026-11-10-design-conflicts/review.md)。

# 页面对象通过原生输入引用绑定到消息

**状态** 已接受 · 2026-11-25

DailyScreen 使用 DSH 的显式原生引用附送页面对象。锁定版 DSH 提供公开的引用扩展，本轮源码核对未找到普通发送自动附加引用的公开接口。页面对象引用用于本条输入的读取，业务写入由 Core 按明确委派和目标范围独立校验，子会话继承时也核验父输入的授权类型。

- 插入引用时固定证券身份及采用条件，在现有 SQLite 中以独立的小表保存会话内的只读引用。入队后由 Host 使用原生消息身份绑定到只读引用绑定表，按 `(session_id, native_message_id, ref_id)` 唯一；它与交付输入的 `collab_inputs` 分开，避免只读依据进入写入门控。同一引用可在所属会话再次使用。已绑定消息可以编辑正文，改换引用需取消原消息后重新发送。
- Host 按消息保存本次领取的输入依据。只有一个引用时读取工具可以默认使用。多个不同引用时，`dailyscreen_read` 接收并核验本次已领取消息中的 `contextRef`。
- 入队前的序列化失败沿用 DSH 的草稿恢复行为。入队后的只读绑定失败会提示引用不可用，领域读取返回 `context-unavailable`，原生会话可继续。写入委派沿用现有执行前校验。

参见[页面对象引用](../../GLOSSARY.md)与 [DSH 原生输入引用](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/client/ui-input-trigger/src/types.ts)。

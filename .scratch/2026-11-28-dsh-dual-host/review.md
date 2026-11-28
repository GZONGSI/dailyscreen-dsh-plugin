# 四个 DSH 插件的双宿主运行与数据共享

核对日期为 2026-11-28。以下结论来自各仓库的固定提交、源码和作者文档。验证范围为源码审阅。

## dsh_kline

**每个宿主使用自己的 Python 图表服务。** Bundle 按宿主启动 stdio MCP，并传入 DSH 宿主 PID。Python 把服务地址写入 `runtime/services/<宿主 PID>.json`，Host 根据自己的 `process.pid` 查找并探测服务。图表快照按随机 token 独立保存。默认端口 `8765` 绑定失败时，Python 改用由操作系统分配的空闲端口。源码注释明确说明同一安装可以同时服务多个 Harness Profile。公开安装与支持矩阵列出 DSH Web，矩阵里的桌面版指 Codex。 [Bundle](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/cordis.patch.yml#L3-L18) · [Host 定位](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/src/index.ts#L12-L19) · [PID 与定位文件](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/chart_service.py#L79-L86) · [快照](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/chart_service.py#L545-L565) · [端口回退](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/chart_service.py#L598-L622) · [安装和支持矩阵](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/README.md#L130-L165)

自选列表另外保存到用户缓存目录里的 `watchlist-v1.json`。保存采用临时文件加 `os.replace`，客户端传版本时会比较 `revision`。比较和替换受进程内 `threading.RLock` 保护，两个 Python 进程仍可能同时读到同一个版本并先后覆盖，同一份自选列表的并发写入与图表进程隔离是两个问题。 [路径和锁](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/tools/watchlist.py#L18-L28) · [版本检查和持久化](https://github.com/FTShare-Lab/dsh_kline/blob/4599b94b173c04b13242fb36c79e0cc100a6c436/tools/watchlist.py#L98-L149)

## dsh-media-desk

**两个宿主各自创建一个 Store，使用同一份 JSON。** 同一 `DSH_HOME` 下，两端直接使用 `media-desk/state.json` 和附件。作者报告在 DSH `0.2.2-rc.1` 的 Desktop 和 Web 上测过。Store 在读取和修改前按文件 `mtime` 决定是否重新加载。写入时先保存到带本进程 PID 的临时文件，再用 `rename` 替换。队列只串行化同一个 Store 内的操作，两个宿主若都基于旧快照修改，后写入的一方可能覆盖先写入的改动。撤销路径的三方回退作用于撤销，普通修改仍然写回整个 JSON。 [作者验证记录](https://github.com/woniuniuniu/dsh-media-desk/blob/d51464345705489b942bdcec242375ee3930c2b6/README.md#L165-L194) · [共享目录说明](https://github.com/woniuniuniu/dsh-media-desk/blob/d51464345705489b942bdcec242375ee3930c2b6/README.md#L262-L270) · [宿主入口](https://github.com/woniuniuniu/dsh-media-desk/blob/d51464345705489b942bdcec242375ee3930c2b6/src/host.js#L461-L487) · [Store 实现](https://github.com/woniuniuniu/dsh-media-desk/blob/d51464345705489b942bdcec242375ee3930c2b6/src/store.js#L59-L145)

## dsh-oil-creator

**工作台只支持提供 `desktopWorkbenches` 服务的 DSH Desktop。**正文在用户选定的内容目录，工作台额外状态在 `~/.dsh-oil-creator/overlay.json`，`withOverlayLock` 通过模块内的 `Map` 排队。它确实会复用一种后台进程。字幕预览按内容 ID 查找已记录且身份仍匹配的 Python 预览进程，找到后直接打开原地址。这个机制的作用域是字幕预览。 [支持范围和存储](https://github.com/oil-oil/dsh-oil-creator/blob/6c944b23f9d8f022313fae3703b62a147727cfac/README.md#L11-L34) · [客户端依赖](https://github.com/oil-oil/dsh-oil-creator/blob/6c944b23f9d8f022313fae3703b62a147727cfac/src/client/workbench.ts#L22-L26) · [Overlay 队列](https://github.com/oil-oil/dsh-oil-creator/blob/6c944b23f9d8f022313fae3703b62a147727cfac/src/overlay.ts#L73-L103) · [字幕预览复用](https://github.com/oil-oil/dsh-oil-creator/blob/6c944b23f9d8f022313fae3703b62a147727cfac/src/service.ts#L690-L725)

## Oh Story DSH

**创作状态主要由工作区文件承载。** 安装文档面向 DSH Web。Host 把工具、技能和路由挂到当前 DSH 进程，作品以 Markdown、JSON 和媒体文件保存在工作区。编辑路由带上读取时的 `baseVersion`，通过当前 DSH 会话的 `FileSystem.writeText` 调用 `replaceIfVersion`。遇到文件版本陈旧或当前进程没有观察到该版本时，返回 HTTP 412，让编辑者处理冲突。DSH `0.2.2-rc.5` 的本地 FileSystem 将同一目标的操作放在实例内队列里，两个宿主仍可能分别通过对同一旧版本的检查。 [安装与本地文件](https://github.com/zenstory-ai/oh-story-dsh/blob/b8485fa42bd1a12d8d7e35f9e5aa79b57f8ccf57/README.md#L30-L52) · [宿主入口](https://github.com/zenstory-ai/oh-story-dsh/blob/b8485fa42bd1a12d8d7e35f9e5aa79b57f8ccf57/packages/dsh-plugin/src/index.ts#L82-L114) · [写入契约](https://github.com/zenstory-ai/oh-story-dsh/blob/b8485fa42bd1a12d8d7e35f9e5aa79b57f8ccf57/packages/dsh-plugin/src/workspace-route.ts#L1500-L1515) · [冲突映射](https://github.com/zenstory-ai/oh-story-dsh/blob/b8485fa42bd1a12d8d7e35f9e5aa79b57f8ccf57/packages/dsh-plugin/src/workspace-route.ts#L1349-L1360) · [DSH 本地文件队列](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-local/src/index.ts#L105-L144) · [DSH 版本检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.2.2-rc.5/packages/fs/fs-local/src/index.ts#L216-L237)

## 对 DailyScreen 的含义

四个项目里，dsh_kline 对多 Profile 的后端定位最有参考价值，dsh-media-desk 最接近 Web 与 Desktop 共用一个目录，Oh Story 提供了成果文件的编辑冲突处理实例。DailyScreen 的 Core 同时管理导入请求与批次、回执、行情补取以及监控，当前导入锁在 Core 进程内。采纳每宿主独立图表进程、整份 JSON 重写或单文件版本检查，都需要另外解决这些跨进程业务约束。若目标是两端同时读写同一份业务库，可评估让两个宿主连接同一个 Core，继续由它执行现有的写入、恢复和定时任务。 [DailyScreen 进程约束](../../docs/architecture.md#5-进程协议与长操作) · [监控运行与发布](../../docs/adr/0004-monitoring-rules-and-publication.md)

# Lite 复用来源：行情、数据页与协作

本票的 Market 模块与个股图表、数据中心交互按 Lite 当前生产链提取。Lite 本机
`HEAD` 为 `0251153802023fa067bf01bc3c151af2f7185571`，但工作树在设计时已有 40 项
未提交修改（原生接入、设置等）。因此该 SHA **不是工作树全部内容的版本证明**；
下表用选取文件的 SHA-256 固定实际参考内容。插件运行时不引用该目录、其
venv、node_modules 或数据库，只按业务语义重写并保留接口差异。

提取位置：`python/src/dailyscreen_plugin/market/`、`src/client/market-chart.tsx`、
`src/client/market-workspace.tsx`、`src/client/market-stats.tsx`。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 |
| --- | --- |
| `backend/src/dailyscreen_lite/quotes/package_source.py` | `daf9092ecc2a2e9072e1ad01ceca45abc9f42180c9b0be6fb610cc05c44c6644` |
| `backend/src/dailyscreen_lite/quotes/source.py` | `14b6b330be55d70d3abb317c469a7262b369e1276e6bc75c37a80c807966d05d` |
| `backend/src/dailyscreen_lite/quotes/raw_update.py` | `0532f1f32645e67dbb8b7c33573282e4a6b454fd10babf7852d01bedca1a1291` |
| `backend/src/dailyscreen_lite/quotes/update.py` | `0e7fa01b7b5e789b2157541b3663fdd9f390c1b13de4bcdf0b87deba7d15fddb` |
| `backend/src/dailyscreen_lite/quotes/tencent_http.py` | `76821e0e66db2d74aba3befd891cb6bace2c7fa86a7e705be4235e390f5ef8cf` |
| `backend/src/dailyscreen_lite/quotes/turnover.py` | `edf6b3811f0a6b2da52a12c024fab5c40b96bb9283595d9d1c08cb53ec239843` |
| `backend/src/dailyscreen_lite/quotes/calendar.py` | `9a0c7649b7e3e909d42120e54e14241079decc80a7fa2e46372819550ad9128b` |
| `backend/src/dailyscreen_lite/quotes/calendar_source.py` | `404a2e5cf9e4019ed6377977589381130f4964b910d1e62855e8e35c3751adf3` |
| `backend/src/dailyscreen_lite/quotes/market_status.py` | `8d16369184e52bb49ca99ba29e625f846bfa66da5a0403680deaf765acfab754` |
| `backend/src/dailyscreen_lite/quotes/suspension_history.py` | `ea92f191a3dd364a203726a04a89baf4353bfb03d9762a8c2546a27ee25d1383` |
| `backend/src/dailyscreen_lite/quotes/daily.py` | `6b9c31ae410f7921b64e983313ea776e043d314211d1f34a484088d49cf6826a` |
| `backend/src/dailyscreen_lite/analysis/market_window.py` | `08af12cf3d0ec537ec1fdfb4db5ee1944daa8c2eacef4421e2f2908cd1898149` |
| `backend/src/dailyscreen_lite/repository/raw_quotes_repo.py` | `296cd8058c5412033cc12f5dcff496addd39ae3c0d0e87fc200eacc38c97621e` |
| `backend/src/dailyscreen_lite/repository/quotes_repo.py` | `3896f792608f34e91ded0f22058181cb4c554a235c3a19c953819947e25e688c` |
| `backend/src/dailyscreen_lite/repository/market_status_repo.py` | `92155e48c289afd86bb8d7eeaee2a905edaa03a1e0d68b2c624f202ba0793d54` |
| `backend/src/dailyscreen_lite/repository/quote_storage.py` | `0ac9bda07efce64b87d6a24c6bee878cb13a91f79c358fb0a7795b5c62db73e7` |
| `backend/src/dailyscreen_lite/app/routes/quotes.py` | `693c9a84b03ad3269d9cc8d87cfde8bb33e4b2db5faf372707efb3a3d5e37aea` |
| `backend/src/dailyscreen_lite/app/quotes_contract.py` | `16e163c2fceda56da3a1b4a4ceb8e082269cee60c5129647833518b91a00d0ad` |
| `frontend/src/features/data/DataWorkspace.tsx` | `08a29b89dc6f6844255f9b6cf34e3e01eb4bf3dd6247e535b06b9a5f8064d991` |
| `frontend/src/features/data/QuoteStorageCard.tsx` | `68b96d97c90abce25b4c21ee0f5dda7c08eae7d46dec5bbeacb720b734f2c87a` |
| `frontend/src/features/data/useUpdateController.ts` | `131304e9e2eb032dac9d651a3583dcec55abb8525c3c1c04d8c650fbf4eb59b0` |
| `frontend/src/features/quotes/CandleChart.tsx` | `f61ea8ac58486f73e321585f6b372c8e1f1e8f3a1685d88e70260c83328f313a` |
| `frontend/src/features/quotes/ChartSession.tsx` | `a53e7cd87d06793386d8b4adc3fd345e56221d5a3f07a3d6ecb1cbdaf1b1403a` |
| `frontend/src/features/quotes/QuotePanel.tsx` | `3965a6c341878b39a5b60f01046d7d405c8ee18c185f2be10f0dd0f02e5c4b65` |
| `frontend/src/api/quotes.ts` | `60b13b5307832d8fe99aceec913dff55a863b8bd28160d35fdbc2f1cb5db6fbc` |

## 保留与差异

- 日包/因子/换手率/日历/停复牌来源与单位、前复权锚点、20 日换手率窗口、目标交易日
  与自动补取时点沿用 Lite；代码重写为独立 Python 包，不 import Lite。
- 图表日/周/月、缩放、拖动、「看更早」与数据中心覆盖/进度/失败/重试沿用其交互；
  React 组件按 DSH 主题与同源路由重写，图表库随插件 client 打包。
- 首轮不迁入 Lite 的完整 Agent 装配、旧 schema 迁移、`DataWorkspace` 中的研究/成果
  模块；统计只保留本票定义的区间指标。

## 协作与原生接线（工单 05）

工单 05 的协作语义参考 Lite 的冲突、输入上下文与原生控制实现，并在 DSH 公开扩展点上重写。
Lite 本机 `HEAD` 同为 `0251153802023fa067bf01bc3c151af2f7185571`；该工作树在
`backend/src/dailyscreen_lite/agent/native.py`、`agent/service.py`、`app/routes/agent.py`、
`agent/native-bundle/src/index.ts`、`agent/native-host/profile.patch.yml` 有未提交修改，
因此下表用**实际读取到的文件内容**的 SHA-256 固定参考版本（2026-11-20 读取），
不以 HEAD 代表这些文件的内容。

| Lite 文件（相对 `dailyscreenlite-main/`） | SHA-256 | 参考内容 |
| --- | --- | --- |
| `backend/src/dailyscreen_lite/agent/conflicts.py` | `6fa2b47753a3083f038dae6e293fa5bff02ac5281f97810f25edcb4355d75810` | 人工/Agent 同对象冲突的登记、两种选择与收尾语义 |
| `backend/src/dailyscreen_lite/agent/native_control.py` | `d8560ca6fb871e8e4049c20264d4442fcd0156fc224cbe62c9aa2519131caf0f` | 持久挂起、显式继续、原生命令与队列保持 |
| `backend/src/dailyscreen_lite/agent/context.py` | `01e20b71b19e2db81e2517eb09632ab1c588dd9c46503e639e4c571c55fbb893` | 每条任务的固定输入范围与只读投影 |
| `backend/src/dailyscreen_lite/agent/native.py` | `d90730ad0272795c22468b57244c5a64ad966b8c2c1ef7db699eb6c2a67038cb` | 原生会话事件、暂停/停止/继续接线 |
| `backend/src/dailyscreen_lite/agent/service.py` | `a0f48c29184642e7bb64f6929b5c9392f27696f988d08f1aeaa9e88c2cc203bc` | 任务/输入/执行状态与领域调用边界的研究输入 |
| `backend/src/dailyscreen_lite/app/routes/agent.py` | `0fb6467419b1a2cc8b63e8769e93b956fc4b8432bd1c69f5b4176599c2336ec3` | 人工入口与冲突/回执的 HTTP 行为 |
| `agent/native-bundle/src/index.ts` | `221e0a9f966f4d21965a4273d1e543a2156d96aac534e8b299a7e6209133669b` | 工具注册、条件可见性与原生客户端接线 |
| `agent/native-host/profile.patch.yml` | `9c3ab310d4a5ac84bc4c21a8e09bfa87ed996f940b744b4b411d7d3aadb0ed4f` | 原生宿主 Profile 补丁与入口声明 |

提取位置：`python/src/dailyscreen_plugin/collaboration/`、`src/host/collaboration.ts`、
`src/host/collaboration-hold.ts`、`src/host/collaboration-tools.ts`、
`src/client/collaboration.tsx`、`skills/dailyscreen-collaboration/SKILL.md`。

### 保留

- 冲突只对「已领取且尚未结算」的同对象写入成立；人工请求保存精确内容；人工优先等在途
  结算后按最新事实重新校验并经同一命令提交；已提交事实不回滚。
- 「Agent 优先继续 / 人工优先暂停」两种产品选择，以及裁决待定期间拦住相关对象的新写入。
- 手动挂起是持久意图，原生队列保留，只有显式继续才解除；刷新与重启不解除。
- 输入受理时固定对象范围与授权快照；子代理只取父输入的受限子集并记录实际执行者。
- 父子关系从实际原生事件登记，任务/回合/队列本身继续由宿主管理。

### 差异

- 请求身份按本仓库架构规则处理：同 `requestId` 同内容重放、不同内容返回
  `request-conflict`。没有照搬 Lite 在 pending 冲突上按新请求改写（retarget）的做法。
- 原生控制换成 DSH 公开的 `cancel(keepInbox)`、`whenIdle()` 与 `runMaintenance()`；
  不复制 Lite 的 task/turn/control 表、`NativeControl` 类与完整 native bundle。
- 冲突行保存一次人工请求涉及的全部对象与全部在途写入，而不是只保留一个对象；
  这是本插件对批量动作的明确扩展。
- 不迁入 `AgentService`、任务/回合历史表和 Lite 的完整 Agent 装配；插件运行时不引用
  Lite 的源码、venv、node_modules 或数据库。

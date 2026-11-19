# Lite 行情与数据页复用来源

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

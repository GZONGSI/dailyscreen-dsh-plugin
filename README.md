# DailyScreen DSH 插件

**DailyScreen 是面向个人的 A 股选股研究工作台。** 从用户筛选和挑选形成的小范围候选池出发，结合 DSH Agent、Skills 与量化研究方法，持续改进标的选择和研究顺序。 [项目定位](docs/adr/0007-screen-and-pick-positioning.md)

DailyScreen Lite 的个人轻量插件化改造：在 DeepSeek Harness Web 与官方 Electron Desktop 中提供选股结果交接、导入、候选归类、观察笔记、真实行情与监控工作台；同一工作台可在独立主区或原生会话右栏使用。个股详情可把页面对象作为原生引用附进当前会话输入，由 Host 按真实消息绑定只读依据；也支持把业务对象交给指定原生会话、在固定范围内由 Agent 读写，以及手动挂起与人机写入冲突裁决。通用会话、模型和执行继续交给宿主。旧 Research 运行时已退役，资料导出与方法迁移见 [`docs/research-retirement/`](docs/research-retirement/README.md)。

> **非官方项目。** 本项目与同花顺/问财（Hithink/Wencai）及其权利人没有关联，也未获得其授权、认可或支持。

## 快速入口

- 项目原则与协作约定：[AGENTS.md](AGENTS.md)
- 架构、职责与宿主接入：[docs/architecture.md](docs/architecture.md)
- 开发、隔离、打包与两端验证：[docs/development.md](docs/development.md)
- 测试分层与宿主故障恢复：[docs/testing-and-recovery.md](docs/testing-and-recovery.md)
- 首轮规格与工单：[.scratch/2026-11-10-first-release/](.scratch/2026-11-10-first-release/)
- 问财页面助手安装说明：[resources/page-assistant/README.md](resources/page-assistant/README.md)

## 开发与验证

```powershell
pnpm install          # 安装 Node 依赖
pnpm run setup        # 安装依赖并准备隔离 Python 环境
pnpm run typecheck
pnpm test             # Node 测试
pnpm run test:python  # Python 测试
pnpm run pack:plugin  # 构建并打插件包
```

`pnpm run host:verify` 和 `pnpm run desktop:verify` 分别核对 Web 与桌面宿主。`pnpm run wencai:verify` 用本地夹具核对 Web 助手连接、分页与交接，消耗 0 次问财选股额度。环境选择和真实联测规则见 [测试与恢复](docs/testing-and-recovery.md)。

Web 页面助手安装一次，回到问财工作区点「连接」。首次连接或工作台地址变化时，在浏览器助手弹窗确认来源。日常使用可直接复用已确认的连接。

**问财免费选股每日 50 次。** 请以问财页面显示的账号额度为准，复用已打开的结果，避免反复发起同一个问句。开发回归使用本地夹具，必要的真实联测每轮只选一个代表性问句，遇到额度提示就停止。

## 合规与使用边界（重要）

本项目按“个人、本机、自用”的定位开发和验收，不提供对外数据服务。使用、分发或商业化前请完整阅读本节。

1. **非官方**：本项目不是同花顺/问财的官方客户端、插件或数据服务，未获其授权、认可或支持。相关名称、页面、数据与商标归其权利人。
2. **遵守问财条款**：问财页面由浏览器或受管 webview 直接加载，用户必须使用自己的账号登录，并遵守问财/同花顺的用户协议、隐私政策与 robots 规则。**若其条款不允许页面嵌入、自动化访问、读取结果或商业使用，请立即停止使用本功能。** 本项目不绕过登录、验证码、付费墙、访问频率限制、反爬措施或其他技术措施。
3. **最小读取**：问财页面助手/受管页面只读取用户**当前结果页已经显示**的 6 位股票代码，用于本次交接；不读取或保存股票名称、行情、财务字段、Cookie 或账号信息，不向第三方发送。读取结果只留在用户本机的插件数据目录。
4. **不转售、不批量、不对外服务**：不得将本项目或读取结果用于转售、批量抓取、构建对外数据库、替代问财服务或其他未经授权的用途；不得用其进行大规模自动查询或规避问财的访问限制。
5. **商业使用与分发**：对外分发、收费、嵌入商业产品或提供 SaaS 之前，请自行核对问财/同花顺条款、浏览器扩展商店政策与适用的互联网、数据、竞争和消费者保护法律，并取得必要许可。权利人提出异议或要求停止时，请停止使用与分发。
6. **无担保**：软件按“现状”提供，不保证第三方页面结构、接口、账号状态或法律合规性。在适用法律允许的范围内，作者不对账号受限、数据错误、服务中断、第三方索赔或协议争议承担责任。
7. **许可证**：本仓库目前未声明开源许可证（`license` 为 `UNLICENSED`）；在补充 `LICENSE` 文件前，不自动授予复制、分发、修改或商业使用许可。若计划开源分发，请先补充许可证，并确认其与本合规条款不冲突。
8. **非法律意见**：以上是项目层面的风险说明，不构成法律意见。涉及商业分发、数据处理或跨境提供时，请咨询熟悉中国互联网与数据合规的专业律师。

## English compliance notice

This is an unofficial, personal-use project, not affiliated with, endorsed by, or authorized by Hithink/Wencai (同花顺/问财). The browser extension and managed desktop guest load the official Wencai page, require the user's own login, and do not bypass authentication, CAPTCHAs, paywalls, rate limits, or other technical measures. Only the stock codes already visible on the user's current result page are read, for that one handoff; names, quotes, cookies, and account data are not collected or transmitted. Do not use this project for resale, bulk scraping, competing data services, or other unauthorized purposes. If you distribute or commercialize it, review the site's terms, browser-extension store policies, and applicable law, and obtain any required permission. The software is provided "as is" without warranty. No license is granted until a `LICENSE` file is added. This notice is not legal advice.

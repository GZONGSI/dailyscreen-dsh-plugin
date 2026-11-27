# 01: 右栏「开始」页同级入口

**What to build:** 会话右栏「开始」页里，DailyScreen 工作台应与「工作区文件」「新建终端」「浏览器」同级显示为顶层入口卡片，而不是藏在「更多工具」子菜单里。点卡片直接在右栏打开共用工作台。

**Blocked by:** 无。

**Status:** ready-for-human

范围与既有行为见[工单 01](../../2026-11-25-monitoring-and-native-workbench/issues/01-native-session-workbench.md) · [导航与回读 ADR](../../../docs/adr/0003-workbench-navigation-and-refresh.md)

## 验收目标

- [x] 右栏「开始」页出现「DailyScreen 工作台」卡片，与工作区文件、新建终端、浏览器同级；官方 Electron 内置宿主实际顺序为 `files → terminal → browser → dailyscreen`。
- [x] 卡片不在「更多工具」菜单里；该菜单只保留宿主的「浏览更多插件 / 创建你的插件」。
- [x] 点卡片在当前会话右栏打开共用工作台，`keepMounted` 与业务行为不变。
- [x] 用户在当前运行窗口重载后确认实际观感与点击。

## 实施

1. `src/client/index.tsx` 的右栏页签类型注册增加 `guide: [{ id: 'workbench', order: 40, title, description, icon }]`；文件 10、终端 20、浏览器 30 之后。
2. 删除 `sidebar.right.tab.guide.actions` 的入口行注册（`GUIDE_ACTIONS_SLOT` / `GUIDE_ACTION_ID` / `WorkbenchGuideAction`）；「更多工具」仍由宿主 entry-customization 提供，不再承载 DailyScreen 入口。
3. 客户端 bundle 测试改为断言页签类型自带 guide 条目（id/order/title/description/icon）且不再注册 `guide.actions`。
4. 验收脚本改为优先点 `[data-sidebar-right-guide-entry="dailyscreen"]`，保留旧「更多工具」菜单作为兼容回退。

## 验证

- `pnpm run typecheck` 通过；`pnpm test` **279/279** 通过（含客户端 bundle 的 guide 条目与「不再注册 guide.actions」断言）。
- 隔离 Web 宿主（`.local/dev-rework`）：**通过**，证据 [web-guide.log](../../../.local/acceptance/2026-11-27-sidebar-guide-entry/web-guide.log)。
- 官方 Electron 内置宿主（`.local/dev-desktop-rework`，Node 模式）：**通过**，证据 [desktop-guide.log](../../../.local/acceptance/2026-11-27-sidebar-guide-entry/desktop-guide.log)。卡片顺序 `files → terminal → browser → dailyscreen`，菜单为 `["浏览更多插件","创建你的插件"]`，点卡片后右栏出现 `.dailyscreen-workbench[data-dailyscreen-surface="session"]`。
- 候选包 `0.8.0-native.24`（94 文件，SHA-256 `60223D20BF67B0FB2D56A196C7ED208E3AFC230FAB241453A485E4B0F8508954`）已用 `plugin_manager install_bundle` 装进当前 `desktop` Profile（`application: applied`）。已安装的 `dist/client.js` 含 guide 条目（order 40）且不含 `sidebar.right.tab.guide.actions` 注册；客户端半体由 client-hmr 监视 bundle 变化后重载，刷新页面即可看到新卡片。当前 Electron 窗口最小化，尚未做窗口内目视确认。

## Comments

### 2026-11-27 实现与两端核对（`0.8.0-native.24`）

- **原因**：此前把入口注册在 `sidebar.right.tab.guide.actions`，那只是宿主「更多工具」菜单的扩展行；工作区文件、新建终端、浏览器是各自页签类型通过 `guide` 条目贡献的顶层卡片。同一层级只能由页签类型的 `guide` 提供。
- **改动**：页签类型一次注册 kind/body/title 与 guide 卡片；「更多工具」不再因本插件出现入口行。页签仍用 `ctx.sidebarRight.openTab('dailyscreen')` 打开，独立主区与业务视图不变。
- **验收摘要**：`pnpm test` 279/279；隔离 Web 与官方 Electron 内置宿主各跑一次安装后页面的真实 DOM 断言，均通过。证据与摘要见 [`.local/acceptance/2026-11-27-sidebar-guide-entry/`](../../../.local/acceptance/2026-11-27-sidebar-guide-entry/summary.json)。
- **仍待**：用户在运行窗口重载后的目视确认（当前窗口没有调试通道，无法在用户实例里自动点击）。

### 2026-11-27 窗口目视确认

用户在 Electron 当前窗口重载后确认：右栏「开始」页的 DailyScreen 卡片与工作区文件、新建终端、浏览器同级可见，点击可打开共用工作台；「更多工具」不再出现 DailyScreen 行。该确认补上本工单最后一项人工检查，代码与两端自动证据仍以 `0.8.0-native.24` 记录；后续 `0.8.0-native.25` 只做封版清理，不改变入口行为。

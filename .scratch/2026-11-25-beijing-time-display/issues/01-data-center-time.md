# 01: 数据中心按北京时间显示更新时间

**What to build:** 用户在数据中心手动或自动更新行情后，「本轮更新」的开始时间与「更新记录」按北京时间显示；区间统计的默认日期也按北京时间自然日计算。

**Blocked by:** 无，可直接开工。

**Status:** resolved

## 现象与根因

- 安装包 `0.8.0-native.1` 中点击「更新数据」后，本轮「开始」显示 `2026-11-25 15:19:13`，而当时北京时间是 `2026-11-25 23:19:13`。
- `market_runs.started_at/finished_at` 按 [timekit.py](../../../python/src/dailyscreen_plugin/timekit.py) 约定存 UTC（`2026-11-25T15:19:13.051Z`）。[market-workspace.tsx](../../../src/client/market-workspace.tsx) 直接把 ISO 串截断显示，没有换算时区。
- [market-stats.tsx](../../../src/client/market-stats.tsx) 的默认区间用 `toISOString()` 取日期；北京时间 00:00–08:00 之间会得到前一个 UTC 日期。

## 范围

- 只在浏览器显示层换算，不改 SQLite、协议或 Core 的 UTC 时间戳。
- 北京时间按固定 UTC+8 处理（中国大陆无夏令时，与 `timekit.BEIJING` 相同）。

## 验收目标

- [x] UTC `2026-11-25T15:19:13.051Z` 显示为 `2026-11-25 23:19:13`；同一时刻的 UTC 串不再出现在数据中心。
- [x] 北京时间跨日的 UTC 时刻（如 `2026-11-24T16:30:00Z`）显示为次日 `00:30:00`，统计默认结束日取北京时间当天。
- [x] 无法解析的时间串原样显示，不抛异常。
- [x] 包重新构建并安装后，在隔离 Web 宿主用真实浏览器核对页面文本。

## Answer

根因是显示层直接截断 UTC ISO 串：`market_runs.started_at` 为 `2026-11-25T15:19:13.051Z`，数据中心原样显示成 15:19，正是北京时间少 8 小时。

- 新增 [time.ts](../../../src/client/time.ts) 的 `beijingStamp` / `beijingDate`；固定 UTC+8，与 `timekit.BEIJING` 一致，无法解析的时间串原样返回。
- [market-workspace.tsx](../../../src/client/market-workspace.tsx) 的「本轮更新」开始时间与「更新记录」改用 `beijingStamp`，并在页面注明时间按北京时间显示；SQLite 与协议仍存 UTC。
- [market-stats.tsx](../../../src/client/market-stats.tsx) 的默认区间改用北京时间当天（修复北京时间 00:00–08:00 之间取到前一 UTC 日期的问题）。
- 新增 [time.test.ts](../../../tests/time.test.ts) 覆盖 UTC→北京、跨日、带偏移、无法解析和默认日期。

验证：

- `pnpm run typecheck`、`pnpm test`（190 项 Node）通过，`python` 测试未改动。
- 打包 `dailyscreen-plugin-0.8.0-native.2.tgz`（91 文件，SHA-256 `68865E705DDB180FD2DA31802458C6A09DF3BE2190B4FE80E976E82EFD3EACA6`），已通过 `plugin_manager install_bundle` 安装到 `desktop` Profile（`application: applied`）。
- 用真实 Edge/Chrome 打开隔离 Web 宿主（拷贝当时真实业务库的独立数据目录），进入工作台「数据中心」核对：最近一轮 `2026-11-25T15:19:13.051Z` 显示为 `开始 2026-11-25 23:19:13`，更新记录每一条均为北京时间且无 UTC 残留，统计默认结束日为北京时间当天；证据见 [data-center-time.json](../../../.local/acceptance/beijing-time-01/data-center-time.json)。

人工确认：2026-11-25 23:46 用户在现有桌面窗口刷新后确认数据中心时间已按北京时间显示；官方 Electron 窗口截图未单独留存。一次性隔离数据、脚本与浏览器资料已按 `.local` 规则清理。

## Comments


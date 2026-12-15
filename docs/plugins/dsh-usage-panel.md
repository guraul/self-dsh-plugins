# dsh-usage-panel（插件级 agent 说明）

> 面向 agent 的工作要点。目录：`dsh-usage-panel/`　包名：`dsh-usage-panel`
> 来源：**fork**（[`AlfredChaos/dsh-usage-panel`](https://github.com/AlfredChaos/dsh-usage-panel)，MIT）。
> 本仓版本 `0.2.3-fork.2`；面向使用者的说明见 [`../../dsh-usage-panel/README.md`](../../dsh-usage-panel/README.md)（上游原文），
> 上游自己的 agent 说明保留为 [`../../dsh-usage-panel/UPSTREAM-AGENTS.md`](../../dsh-usage-panel/UPSTREAM-AGENTS.md)。

## 一句话

设置页「消耗统计」：Token 用量 KPI、半年活跃热力图、按模型堆叠柱图 / 环形图、Top 会话表。
Host 半只读重算会话日志 + RPC 投影，**永不写回会话**。

## fork 基线（导入时的事实）

| 项 | 值 |
|---|---|
| 上游仓库 | `https://github.com/AlfredChaos/dsh-usage-panel` |
| 上游 commit | `f77e7f4a6f158d0869cc7924f70fa6837de0428a`（2026-09-15，`chore(package): declare dsh.engines.dsh minimum host floor`） |
| 上游版本 | `0.2.3` → 本仓 `0.2.3-fork.2` |
| 导入方式 | `git clone --depth 1`（HTTPS 在该网络下报 `HTTP2 framing layer` / `Empty reply from server`，改用 SSH）+ `tar` 复制，**不带 `.git`** |

## 本仓 fork 改了什么（相对上游 `f77e7f4`）

| 项 | 上游 | 本仓 |
|---|---|---|
| `package.json` `version` | `0.2.3` | `0.2.3-fork.2` |
| `package.json` `upstream` | 无 | 新增 `"upstream": "https://github.com/AlfredChaos/dsh-usage-panel"` |
| 包管理器 | npm（`package-lock.json`） | **pnpm**：删除 `package-lock.json`，`pnpm install` 生成 `pnpm-lock.yaml` |
| 构建脚本放行 | npm 默认跑 postinstall | 新增 `pnpm-workspace.yaml`：`allowBuilds: { esbuild: true }`（pnpm 11+ 用 `allowBuilds` 取代 `onlyBuiltDependencies`；设置不再读 `package.json` 的 `pnpm` 字段。不放行会 `ERR_PNPM_IGNORED_BUILDS`） |
| 子目录 `AGENTS.md` | 有 | 重命名为 `UPSTREAM-AGENTS.md`（本仓强制规定 1：全仓只允许根目录一份 `AGENTS.md`），内容未改 |
| `src/`、`tests/`、`scripts/` | — | 导入时**零改动**（`diff -rq` 与上游一致）；0.3.0 适配只改 `src/host/index.ts` 与 `smoke.mjs`（见下节） |

> `pnpm build` 重建出的 `lib/` 与上游提交的产物**逐字节一致**（`diff -rq lib` 无输出），可放心把 `lib/` 当已打包状态。

## 基线（导入时实测，2026-10-31，node v24.21.0 / pnpm 12.6.0）

| 命令 | 结果 |
|---|---|
| `pnpm typecheck` | ✅ exit 0 |
| `pnpm test` | ✅ exit 0（64 tests / 64 pass） |
| `pnpm build` | ✅ exit 0（`lib/index.js` 27.8kb、`lib/client.js` 56.7kb） |
| `pnpm check-pack` | ✅ exit 0（tarball 16 files，无静态资源） |

## dsh 0.3.0 适配（2026-12-15，`0.2.3-fork.2`）

- **现象**：在 `0.3.0-rc.2` 宿主启动时，插件 `apply` 里一次性 `ctx.get('sessionQuery'/'sessionProjections'/'sessionProjectionCache')` 拿到 `undefined`（服务延迟激活），日志变成 `mode=none`，设置页「消耗统计」永远为空；`dsh-auto-upgrade` 冒烟在 `coldSnapshot` 上抛 `Cannot read properties of undefined (reading 'register')`。
- **0.3.0 API 变更**：`SessionProjectionCache.coldSnapshot()` 已移除；`SessionProjectionRegistry.register()` 变为需要 `await` 的句柄（且 registry 依赖 `sessionData` 服务）；冷读应走 `sessionQuery.observeSession(id, { projectionMode: 'none' })` 后再 `sessionProjections.getProjections(obs.data, ['usagePanel'])`。
- **修法**：用 `ctx.inject(['sessionQuery'], ...)` 等服务就绪后再判定模式并 `await` 注册；0.3.0 走新冷读路径（只折本单元），0.2.x 保留 `readSession` + `coldSnapshot` 回退；冒烟按宿主 `SessionProjectionRegistry.prototype.getProjections` 是否存在自动选路。
- **验证**：0.2.2-rc.5 与 0.3.0-rc.2 下各跑 `pnpm test`（106/106）与 `pnpm typecheck`（0 错）、`pnpm build` 成功；0.3.0 类型临时 `tsc` host/client 均 0 错；一次性 0.3.0 web 宿主日志 `boot: mode=projection` + `first scan done`，`dsh-auto-upgrade` 启动冒烟 0 问题。
- **未验**：真实多会话数据的 GUI 端到端业务链路（临时 HOME 无会话；L4 待真机确认）。兼容记录：`dsh.compatibility` → `0.3.0-rc.2: compatible` / `L3`。

## 改哪里

| 路径 | 职责 |
|---|---|
| `src/host/index.ts` | 宿主入口：RPC 端点、投影注册、聚合（**子代理维度要接在这里**） |
| `src/host/scan.ts` | 只读扫描会话日志 |
| `src/host/aggregate.ts` | 按模型 / 按天聚合（当前**不分 depth**，主子混桶） |
| `src/host/projection.ts`、`projection-unit.ts` | 投影单元与缓存 |
| `src/client/StatsSection.tsx` | 「设置 → Usage」主区块 |
| `src/client/components/*` | KpiCards / Heatmap / BarChart / ModelDonut / SessionsCard / ProvidersCard / ExportMenu |
| `src/shared/` | 契约（`contract.ts`）、格式化（`format.ts`）、用量模型（`usage.ts`） |
| `lib/` | 构建产物（esbuild host ESM + client CJS factory + tsc d.ts），**已入库** |
| `smoke.mjs` | 升级后冒烟（`dsh.smoke`）：`usagePanel-fold` 纯函数 + 用宿主真实投影 API 冷读 fixture（0.3.0 走 `getProjections`，旧宿主走 `coldSnapshot`） |
| `tests/smoke.test.ts` | 冒烟自测（2 条；需要宿主 dsh 的那条在无 dsh 的机器上跳过） |

## 注意

- 构建脚本里 `scripts/build.mjs` 用 `npx tsc`、`scripts/check-pack.mjs` 用 `npm pack --dry-run`：
  都是**上游脚本原文**，只调用本地 `node_modules/.bin`、不安装任何东西。要彻底 pnpm 化得改脚本（属功能改动，另开 issue）。
- 冒烟断言必须对着**宿主安装的那份** `@deepseek-ai/dsh-session-projection[-cache]` / `@deepseek-ai/dsh-session-data`（`ctx.dshDir`），
  不能用本包 devDependencies 里的 `0.1.5-rc.*`；后者只能证明旧契约，抓不到宿主升级后的漂移。
- 本插件目录已进 CI matrix（`.github/workflows/ci.yml`），但尚未进根 `README.md` 插件索引。
- 上游 `AGENTS.md`（现 `UPSTREAM-AGENTS.md`）里写的 `npm version` / `npm publish` 流程在本仓**不适用**：
  本仓通过 profile `link:` 挂载，没有发布流程。

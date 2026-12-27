# DSH 兼容矩阵（插件实测记录）

> **⚠️ 自 2026-11-15 起预检不再读取本表；本表仅作历史记录，不再要求维护。**
> 升级预检现在只判官方声明范围（`engines.dsh` / `peerDependencies`）是否覆盖目标版本，
> 不看 `dsh.compatibility.dshReleases` / `dshDepth`（见 issue #438）。

> 本表记录**插件 × dsh 版本**的实际验证结果。规则 6（见根 [`AGENTS.md`](../AGENTS.md)）要求：
> 插件的 `peerDependencies` 声明不覆盖当前 dsh 时，profile 会**跳过该 bundle**（表现是插件莫名其妙没加载）。
> 所以"放宽声明"必须先验证、再放宽，并把 verdict 同时写进插件的
> `package.json` → `dsh.compatibility.dshReleases` 与本文。
>
> **版本豁免（`dsh plugin allow-version --accept-risk`）不是本表的替代品**——那只是逃生舱，
> 用完必须撤销，且不能作为放宽 peer 声明的依据。
>
> `dsh-plugin-product-subagents` 另有一份更细的插件级记录：
> [`dsh-plugin-product-subagents/docs/COMPATIBILITY.md`](../dsh-plugin-product-subagents/docs/COMPATIBILITY.md)。
> 本文是**跨插件**的汇总表，逐个插件补行即可。

## 门禁的真实口径（`@deepseek-ai/dsh-app-boot` 实测）

`evaluatePluginCompatibility()` 的判定顺序：

1. 插件 `package.json` **有 `engines.dsh`** → **只**看它，`peerDependencies` 一律忽略；
2. 否则遍历 `peerDependencies`，**每一个** `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 都必须满足；
3. 判定用 `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`。

由此得出三条实操结论：

- `dsh.compatibility.dsh` / `dshReleases` 是**纯记录**，门禁不读；真正起作用的是 `peerDependencies`。
  反之，**给插件加 `engines.dsh` 会让逐条 peer 检查整体失效**——别为了"让门禁过"而加。
- `includePrerelease: true` 下 `^0.2.1-rc.2` 已经覆盖 `0.2.1-rc.4` 甚至 `0.2.2-alpha.2`；
  之所以之前升不上去，是因为那些 peer 写的是**精确版本** `0.2.1-rc.2`，不是 range。
  仍然按"每个验过的 patch 线单独锚点"写，是为了让**验过哪些版本**在声明里一眼可见。
- ⚠️ 反过来说：**只要用 `^`，`0.2.2-alpha.2` 就会被门禁顺带放行**（即使声明里没写它）。
  想真正挡住某个预发布线得显式写 `<0.2.2-0`。所以"声明没写"≠"装不上"——矩阵里的
  `incompatible` 是**我们自己的 verdict**，不保证门禁会拦。

## 验证深度（L1–L4）

同一个「✅ 通过」可能只代表「能装配」，也可能代表「业务链路实测过」——两者不是一回事。
所以每条记录都要带**深度**：`package.json` 的 `dsh.compatibility.dshDepth[<版本>]`，与 `dshReleases` 并列。

| 深度 | 验的是什么 | 怎么验 | 能得出什么结论 |
|---|---|---|---|
| **L1 装配** | profile 能否把这个插件装进去 | 一次性 `DSH_HOME` + `plugin add` + `--dump-config` grep 包名（原 `install-check.sh` / `compat-matrix.sh`，已于 2026-11-05 删除，能力移交 `dsh-auto-upgrade` #300） | 插件不会因为装配失败而「莫名其妙没加载」 |
| **L2 启动 + 冒烟** | 加载后会不会当场报错，**行为断言还过不过** | ① headless 起一次，看插件自身日志有没有异常栈；② 升级后跑插件的 `dsh.smoke` 断言（`/api/dsh-auto-upgrade/smoke`，见 #300 P2） | 初始化路径没炸，且插件自报的基本行为没漂 |
| **L3 编译期** | 依赖的官方 API 有没有变 | 该版本依赖下 `tsc` / `pnpm run build`（只对有构建步骤的插件有意义） | 类型契约没漂移（im-bridge 的 `TS2554` 就是这层抓到的） |
| **L4 业务链路** | 功能是否真的可用 | 真机实测：发消息 / 点按钮 / `/ws` 切换 | 端到端可用 |

规则：

- **verdict 在「该深度及更深」成立**：记 `L2` + ✅ 表示「装配与启动都过」，不表示 L3/L4 过。
- **`dshDepth` 与 `dshReleases` 必须成对**：有 verdict 就该有深度；缺深度 = **深度未记录**
  （按最浅的 L1 理解，表里显式写「未记录」，不许默认当成验深了）。
- 只想快速铺一遍「能不能装配」时，结论是 **L1**（原 `scripts/pipeline/compat-matrix.sh <版本>` 已于 2026-11-05 删除：周报与升级事件脱钩、只测 L1 装得上，能力移交 `dsh-auto-upgrade` #300）。

## 矩阵

| 插件 | 包版本 | 验过的 dsh 版本 | 深度 | 结果 | 日期 | 怎么验的 |
|---|---|---|---|---|---|---|
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.1` | `0.2.1-rc.2` | **L2** | ✅ 通过 | 2026-10-29 | 一次性 `DSH_HOME`：`plugin --profile headless add` + `--dump-config` grep + headless 启动看到插件自身日志 |
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.1` | `0.2.1-rc.4` | **L2** | ✅ 通过 | 2026-10-29 | 同上（headless 启动输出 `[im-bridge] workspaceRegistry 不可用…` / `[im-bridge] 跳过启动: 缺少 botId/secret…`） |
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.1` | `0.2.2-alpha.2` | **L3** | ❌ **不兼容（未放宽）**<br>装配/加载可过，但 `tsc` 报 `TS2554`，且 `reasoningEffort` 静默失效 | 2026-10-29 | 一次性 `DSH_HOME` 装配 + headless 启动均通过；**CI 解析到 alpha.2 类型后 `pnpm run typecheck` 失败** → 见文末「已知差异」 |
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.2` | `0.2.2-rc.1` | **L3** | ✅ 通过（**已放宽**） | 2026-11-05 | 按 rc.1 类型跑 `tsc` 通过（临时 `paths` 指向已装的 rc.1）；`pnpm test` 54/54；`build:host` 产物 `node --check` 通过；按 arity 分流 `installModelSelection`（issue #299） |
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.2` | `0.2.2-alpha.2` | **L3** | ✅ 通过（**已放宽**） | 2026-11-05 | 同上，按 alpha.2 类型跑 `tsc` 通过（arity 同为 1，走同一条适配路径） |
| `dsh-subagents` | `dsh-plugin-subagents@0.2.1` | `0.2.2-rc.2` | **L4** | ✅ 通过 | 2026-11-13 | 真机：`product_delegate` + `product_continue` 跑通（session `01a1d5a0-…`）；无构建步骤，L3 不适用 |
| `dsh-subagents` | `dsh-plugin-subagents@0.2.2` | `0.3.0-rc.2` | **L4** | ✅ 通过（**已放宽**） | 2026-12-15 | 0.3.0 真宿主 headless + 假 LLM 适配器 + 假 CLI：`product_delegate` / `product_continue` 走通（修复 `stopReason` `'end'→'completed'`，结算通知不再报 abnormal）；一次性 HOME 无豁免装配 + `--dump-config`；`node --test` 165 过 / 1 跳过；无构建步骤，L3 不适用 |
| `dsh-subagents` | `dsh-plugin-subagents@0.2.3` | `0.4.0-rc.1` | **L4** | ✅ 通过（**已放宽**） | 2026-12-27 | peer `@deepseek-ai/dsh-tools` 追加 `|| ^0.4.0-rc.1`；按 0.4 指南从 provider 能力声明移除已删除的 `outputSchema`；一次性 HOME 无豁免装配；真 0.4.0-rc.1 headless 宿主 + 本地假 OpenAI 协议 LLM + 假 codebuddy CLI：假 LLM 触发 `product_delegate`（role=reviewer）→ 假 CLI 实收 `-p --output-format json --model codebuddy/glm-5.3-flash ... --permission-mode plan`、cwd=/private/tmp/l4-040/target，工具结果含 `[delegate-session: cb-session-0001]`；随后 `product_continue`（不传 session）→ 假 CLI 实收 `--resume cb-session-0001`，最终回答 `delegation harness complete`；`pnpm test` 165 过 / 1 跳过、`pnpm run check` 过、`smoke` 4/4；未验证：真实 codebuddy/opencode CLI 配额与真实模型调用 |
| `dsh-prompt-optimizer` | `@y1x1n/dsh-prompt-optimizer@0.6.1-fork.2` | `0.3.0-rc.2` | **L3** | ✅ 通过（**已放宽**） | 2026-12-15 | 一次性 HOME 无豁免装配；真机 web：设置页出现「提示词优化」（`settings.section`）、模型目录走 `remote.models.catalog()`（`/api/models/catalog`）、发送栏按钮点出 `POST /dsh-prompt-optimizer/optimize` SSE；0.2.2-rc.5 回归旧标签页 / 旧 `/api/session/modelCatalog`；按 0.3.0 类型 `tsc` 0 错；真实模型成功写回未验（临时 HOME 无凭据，止于 `MISSING_CREDENTIAL`） |
| `dsh-prompt-optimizer` | `@y1x1n/dsh-prompt-optimizer@0.6.1-fork.3` | `0.4.0-rc.1` | **L3** | ✅ 通过（**已放宽**） | 2026-12-27 | `engines.dsh` 放宽为 `>=0.1.0-rc.7 <0.5.0-0`；一次性 HOME 无豁免装配；`dsh web` 启动日志含 `loaded, POST /dsh-prompt-optimizer/optimize`；Playwright：`__DSH_BOOT__.release.version=0.4.0-rc.1`、client 条目含本插件、插件页列出本插件、console 0 error/warning、无失败请求；按 0.4.0-rc.1 类型 `tsc --noEmit` 0 错、`smoke` 4/4（`host-load` 用 0.4.0-rc.1 cordis 真加载）、`pnpm test` 全绿；未验证：真实模型成功写回（临时 HOME 无凭据）；`remote.models` 注入沿用 `.` 键名（0.4 兼容层归一化为 `remote:models`，保留以兼容 0.3 的 cordis 4.2） |
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.8` | `0.3.0-rc.2` | **L3** | ✅ 通过（**已放宽**） | 2026-12-15 | 一次性 HOME 无豁免装配 + `--dump-config`；`dsh web` 启动仅「跳过启动: 缺少 botId/secret」、无插件报错；Playwright 插件页详情卡展开 9 字段+保存落盘、console 0 error/warning；`pnpm test` 83/83、0.3.0 类型 + React 19 临时 `tsc` 0 错、`build:host` + `smoke` 5/5；修复 `sessionPersistence.list()` 快照/扁平 header 归一化；L4 真实企微链路未跑（缺 botId/secret） |
| `dsh-im-bridge-workspaces` | `@mhfire/dsh-im-bridge@0.5.0-ws.9` | `0.4.0-rc.1` | **L3** | ✅ 通过（**已放宽**） | 2026-12-27 | 一次性 HOME 无豁免装配（`plugin add` 退出 0 + `--dump-config` 命中 2 处）；`dsh web` 启动输出默认工作区解析（0.4 实体经 `environments.mainDirectory()` 读出目录）、无插件报错；Playwright：`__DSH_BOOT__.release.version=0.4.0-rc.1`、client 条目含本插件、插件页列出本插件与「企业微信桥接」、console 0 error/warning、无失败请求；`pnpm test` 90/90（新增 workspace 形状归一化单测）、0.4.0-rc.1 类型 `tsc` 0 错、`build:host` + `smoke` 5/5（`installModelSelection` arity=1 分流）；修复 `Workspace.path`/`status()` 移除：目录改读 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`，状态改文件系统检查；L4 真实企微链路未跑（缺 botId/secret） |

> **显示口径（#300 P3）**：只有 **L2 及以上**的自述 `compatible` 才在界面上显示「兼容」；
> 只到 **L1** 或没记深度 → 显示「**可装配 · 未验证行为**」。理由：声明覆盖 ≠ 行为验证过
> ——2026-11-05 的 `installModelSelection` 签名变更就是装配通过、冒烟才抓到的。

**未验证的版本不要写进表**。验不过的版本按下面"失败时怎么记"处理；写进表的每条都要有深度（缺了就写「未记录」）。

## 验证方法（可复现）

```sh
# 一次性 DSH_HOME，绝不碰真实 ~/.dsh
H=$(mktemp -d)
trap 'rm -rf "$H"' EXIT

DSH_HOME="$H" pnpm dlx @deepseek-ai/dsh@<V> plugin --profile headless add <插件绝对路径>
DSH_HOME="$H" pnpm dlx @deepseek-ai/dsh@<V> --profile headless --dump-config | grep -c '<包名>'
```

判定：`add` 退出码 0 **且** `grep -c` ≥ 1，两条都满足才算"装配成功"。

想再确认"不只是配置里有、而是真被加载"，可以再起一次 headless（`dsh --profile headless` 需要带 task
参数，裸跑会以 rc=1 退出，那是用法错误、不是插件错误）：

```sh
DSH_HOME="$H" pnpm dlx @deepseek-ai/dsh@<V> --profile headless 2>&1 | head -20
```

## 验证时看什么

装配通过 ≠ 行为正确。放宽声明前还要确认插件**实际用到的** API 在这些版本里还在：

| 检查项 | 做法 |
|---|---|
| 包目录是否存在该版本 | `pnpm view @deepseek-ai/<pkg>@<V> version` |
| 源码 import 的符号是否还在 | 解包 tarball，`grep` 对应 `lib/types/**/*.d.ts` |
| 整体改动面 | `diff -rq <pkg>@<旧> <pkg>@<新>`；只有 `package.json` 不同 = 纯版本号，零风险 |
| 签名/语义是否变了 | 光看 `.d.ts` 不够，**要读 `lib/index.js` 的实现**（`installModelSelection` 就是这样被发现的） |

## 失败时怎么记

- 装配失败 → **该版本不加锚点**，本表对应行结果写"❌ 失败"并附原始报错摘要。
- 装配通过但**编译/测试过不去**或**语义降级** → 同样**不加锚点**，结果写
  "❌ 不兼容（未放宽）"，并在文末"已知差异"写清证据与影响面。
- **任何情况下都不许用版本豁免把失败版本"变绿"**；也不许为了让门禁过而加 `engines.dsh`。

## 已解决：`installModelSelection` 签名差异（issue #299，2026-11-05）

`@deepseek-ai/dsh-agent` 的 `installModelSelection` 在 `0.2.2-alpha.2` 改了签名：

| 版本 | 签名 | 行为 |
|---|---|---|
| `0.2.1-rc.2` / `0.2.1-rc.4` | `installModelSelection(agentCtx, selection: ModelSelectionRef)` | 第二个参数**驱动**每次请求的 `provider` / `model` / `reasoningEffort`（挂在 `agent/request` + `system-prompt/assemble` 上） |
| `0.2.2-alpha.2` | `installModelSelection(agentCtx)` | 第二个参数被移除，只剩"切换模型时插一条 notice"；路由改由 Session projection（`AgentModel`）决定 |

插件 `src/index.ts:1285` 仍按旧签名调用 `installModelSelection(agentCtx, selected)`。

**实测结论（两类证据）**：

1. **运行期**：一次性 `DSH_HOME` 装配 + headless 启动**都通过**，插件照常加载
   （多传的参数被 JS 忽略，不报错、不崩溃）。`provider` / `model` 仍生效——插件同时把它们作为
   `agentOptions` 传给了 `agents.create` / `resume`。
2. **编译期**：把 alpha.2 写成锚点后，CI 的 `pnpm install` 会把 `@deepseek-ai/dsh-agent`
   解析到 `0.2.2-alpha.2`（range 里显式点名它就等于给它最高优先级），于是 `pnpm run typecheck` 直接红：
   ```
   src/index.ts(1285,41): error TS2554: Expected 1 arguments, but got 2.
   ```
3. **语义**：`reasoningEffort` 配置项在 alpha.2 上会静默失效（它只在那个被忽略的 selection 里传递）。
   只在用户显式填了非空 `reasoningEffort` 时才有影响。

**修法（`0.5.0-ws.2`）**：两条线的差别只在 **arity**，所以按 `installModelSelection.length` 分流，
一次源码同时支持（`src/index.ts` 的 `installSelectionCompat`）：

| 运行时的 arity | 分支 | 依据 |
|---|---|---|
| `2`（≤ `0.2.1-rc.x`） | 传 `{ current, assembled }` | 该版本第二参数负责路由，少传会退回默认模型 |
| `1`（`0.2.2-alpha.2` / `0.2.2-rc.1`+） | 只传 `ctx` | 该版本只发「切换提示」，路由改由 `agentOptions` 承担 |

同时把 `reasoningEffort` 放进 `agentOptions`（官方 `AgentOptions` 自 `0.2.2-alpha.2` 起支持该字段；
老版本没有这个字段，所以在两参数线上**不展开**）。

**验证（2026-11-05）**：按 `0.2.2-rc.1` 与 `0.2.2-alpha.2` 两种类型各跑一次 `tsc` 均通过；
`pnpm test` 54/54（新增 3 条：两参数线交接 selection、一参数线只传 1 个实参、`reasoningEffort` 随
`agentOptions` 下发）；`build:host` 产物 `node --check` 通过。因此两个版本都改为 `compatible` / **L3**。

**反证（非空转）**：把 `installSelectionCompat` 的 arity 分支去掉、永远传两参数 →
用例「一参数线：只传 ctx」立刻红（`AssertionError: 一参数线上不许再塞第二个实参`）；恢复后 54/54 绿。
而「无条件两参数调用」正是 #299 的原始症状：在 0.2.2 线类型下必报
`TS2554: Expected 1 arguments, but got 2`——本轮改法在 rc.1 / alpha.2 两种类型下 `tsc` 均通过，
说明该错误已消除而不是被绕过。

**仍未验证**：GUI 端的端到端（模型切换提示是否按预期出现、`reasoningEffort` 在真实请求头里是否生效）——
这需要重启宿主并观察实际请求，属合并后补验项。

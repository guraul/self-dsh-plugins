# dsh-subagents

**角色化子代理层**。改这个插件之前先读这一页；面向使用者的安装与用法在
[`dsh-subagents/README.md`](../../dsh-subagents/README.md)。

| 项 | 值 |
|---|---|
| 包名 | `dsh-plugin-subagents` |
| 来源 | **原创**（重写替代 fork `dsh-plugin-product-subagents`，见 [ADR-0001](../adr/0001-不再跟随上游重写-subagents.md)） |
| 当前阶段 | 契约/角色/记录/CLI + 形态 B 委派（provider + `product_delegate` / `product_continue`） |
| 设计依据 | [`docs/requirements/REQ-001-design.md`](../requirements/REQ-001-design.md) |

## 改哪里

| 想改 | 改哪个文件 | 注意 |
|---|---|---|
| 判定行格式 / 解析规则 / 高风险路径 | 共享包 `tools/node_modules/dsh-pipeline`（`@guraul/dsh-pipeline`） | **插件端没有第二份实现**；改包要同步 `schema/review-result.json` 与 `REQ-001-design.md` §4 |
| 请求组装、diff 围栏、预算 | `lib/request.js` | diff 走 git，元数据走 gh；`--diff-file` / `--meta-file` 留给测试 |
| 记录落盘、traceId、熔断 | `lib/record.js` | 记录目录 `.dsh-web/reviews/` 已在 `.gitignore` 里忽略；**落在主工作区**（`mainWorktreeRoot`），不要改回 `cwd` |
| 分片切分 / 合成规则 | `lib/shard.js` | 按 diff 的 `diff --git` 段落切（段落是文件的真源）；缺片、越界片号、轮次不一致、各片 base 不一致一律报错，**不许放宽判定**；分片不计熔断，合成时按最终判定计一次 |
| 角色字段与加载 | `lib/roles.js` + `roles/*.json` | 非法值降级到最保守值，坏文件跳过；`provider` / `model` 两个可选字段由 `resolveRoleProvider()` / `resolveRoleModel()` 解析，**冲突直接报错，不静默降级** |
| 形态 B 的 CLI 调用 | `lib/bridge-cli.js` | 一期只有 `opencode` / `codebuddy`；ACP 在 PR4 |
| 子命令 | `lib/cli.js` | 退出码契约：0 通过 / 1 拒绝 / 2 参数或环境错误 |
| 宿主侧注册 | `lib/index.js` | 注册 `product-subagents:*` provider 与 `product_delegate`；见「已知坑」第一条 |
| provider 实现 | `lib/provider.js` | 外部 provider（不声明 `continuable`）：每次 `start` spawn 一次 CLI；续接复用 CLI 会话（`--resume` / `--session`） |
| 委派工具 | `lib/tools/delegate.js` | 动态 import `@deepseek-ai/dsh-tools`，拿不到就跳过注册并告警 |

## 形态 B 的默认配置与权限映射

reviewer 默认走**形态 B**（`codebuddy/kimi-k3.2-flash`，2026-12-27 用户指定由 `glm-5.3-flash` 切换而来）：独立模型家族，能读仓库但改不了文件。

**角色字段钉死 provider / model**（issue #314）：`roles/reviewer.json` 声明 `"provider": "codebuddy"` 与
`"model": "codebuddy/kimi-k3.2-flash"`，`executor` 不钉（按调用方指定）。`product_delegate` / `product_continue`
取值走 `lib/roles.js` 的 `resolveRoleProvider()` / `resolveRoleModel()`：没传用角色钉的；传了等价值
（比对忽略 `codebuddy/` 前缀）放行并下发角色钉的带前缀形式；**传了不一致的值在发起调用之前直接抛错**，
错误信息写明「角色 `<id>` 钉的模型是 …，本次请求 …」。不静默覆盖、不静默回落到 CLI 默认模型。

| 角色权限 | opencode | codebuddy |
|---|---|---|
| `readonly` | `--agent plan`（内置只读 agent） | `--permission-mode plan` |
| `default` | 不附加参数 | 不附加参数 |
| `full` | `--auto` | `--permission-mode auto` |

超时按形态区分：opencode `300s`、codebuddy `900s`（plan 模式要读仓库，5k+ diff 实测超 300s、成功的审核常态 250~580s，600s 会顶穿），可在 `config.products[].timeoutMs` 覆盖。

映射实现在 `lib/provider.js` 的 `permissionArgs()`；`codebuddy` 在本机是 shim，路径通过 profile 的 `config.products` 指定。

**B 不可用时停下上报，不自动退回形态 A**——退回同族模型等于把「独立视角」这个唯一价值悄悄换掉。

## 已知坑

1. **provider 重名会让整个 profile 插件树启动失败。** 旧插件注册了 `product-subagents:opencode` 等；
   本插件 PR4 也要用同一前缀（`scripts/pipeline/audit-subagents.mjs` 硬编码了它；该脚本已于 2026-11-05 删除）。因此**挂载前必须先卸载旧插件**，
   两者不能同时挂。
2. **不要提前注册 provider。** PR2 的 `lib/index.js` 是空的，这是刻意的：装配验证只验「装得进去」，
   注册对不对留到 PR4 一次验完，否则一个红灯查不出是装配问题还是注册问题。
3. **随机标记必须每次新生成。** 复用会让「判定行来自模型」这件事不可证。
4. **`nonce` 是 `ReviewResult` 的必填字段**，比 REQ-001 §7.2 多一个——结果不带它就无法证明对应哪次标记。
5. **不要在这里写「自动换模型」。** 模型不可用就 `ESCALATE`，静默降级比失败更危险。
6. **记录不能落在工作树里。** 工作树合并完就被删；`mainWorktreeRoot()` 就是为这件事存在的，PR3 上线后真实丢过一次跳过审计。
7. **与旧插件不能同时挂载。** 两者都注册 `product-subagents:opencode` / `:codebuddy`，provider 名全局唯一，重名会让整个 profile 插件树启动失败。切换与回滚步骤见 [`docs/pipeline/review-loop.md`](../pipeline/review-loop.md)。
8. **两个 gh 身份在 macOS 上会互相覆盖 active 指针。** bot 登录后主号会读到 bot 的 token；修法是 `gh auth switch --user guraul`（不需要重新授权），且辅助身份必须用 `--insecure-storage` 落在自己的 `GH_CONFIG_DIR`。
9. **spawn 产品 CLI 必须 `stdio: ['ignore','pipe','pipe']`。** `opencode run` 在 stdin 是未关闭管道时会一直等输入，表现为「宿主里调永远超时、终端里 5 秒返回」。这一条踩过一次（issue #146）。
10. **形态 B 的沙盒只能读工作目录内的文件。** `codebuddy` 读不到 `/tmp`（实测），所以任务卡必须**内联进 task 文本**，不要让它去读文件路径。
11. **形态 B 首次调用可能反问确认。** 委派 prompt 已固定带执行前言（`DELEGATION_PREAMBLE`）；自己手写任务书时也要带上，否则一次调用会空转。
12. **续接只走 CLI 自带会话。** `product_continue` 用 `--resume` / `--session` 复用上一次 CLI 会话，没有 `product_submit` / `product_wait` 的后台任务语义；外部 provider 在 0.3.0 不声明 `continuable`，子级不能接收 `send_message` 后续消息（父级收到的仍是 `subagent-settled` 结算通知）。
13. **分片记录绝不能写规范文件名。** 闸门读的是 `<pr>-<sha>.json`；分片如果落在那里，一片的 `APPROVE` 就能放行整份变更。分片写 `<pr>-<sha>.shard-<i>-of-<n>.json`，落盘后立刻删掉规范文件；`record --aggregate` 才写规范文件。
14. **规范文件「写入后立即删除」的窗口是已知且可接受的。** 共享包先把这条记录写成 `<pr>-<sha>.json`，`finalizeShardRecord` 再改名为分片文件名并删掉规范文件；两步之间有一个毫秒级窗口，此刻跑闸门会把「单片 APPROVE」当成整份变更的判定。接受它的理由：审核由控制面在**本机串行**驱动，窗口内不会并发跑闸门；能卡进这个窗口的人已经能直接往 `.dsh-web/reviews/` 写规范记录，信任边界没有扩大。真要收紧要靠共享包支持「直接以分片文件名落盘」，不是插件端加锁。
15. **各片必须来自同一次 diff。** `prepare --shard` 把**整份 diff** 的 sha256 写进 `request.shard.diffSha256`（切片后的哈希片片不同，无法作为共同基准），`record` 原样带进记录；`record --aggregate` 发现哈希缺失或集合不一致直接退出 2。同一 PR 同一轮只计一次熔断：分片记录不 bump，合成时按最终判定 bump 一次。

## 怎么验证

```bash
# 单插件门禁（测试 + 语法检查）
scripts/pipeline/pipeline.sh check-all --packages dsh-subagents

# 一次性 DSH_HOME 装配验证（绝不碰真实 ~/.dsh）
# scripts/pipeline/install-check.sh dsh-subagents   # 已于 2026-11-05 删除，能力移交 dsh-auto-upgrade 的升级前试装

# 手工
cd dsh-subagents && node --test && node --check lib/cli.js
```

基线（2026-12-15，dsh `0.3.0-rc.2` / `@deepseek-ai/dsh-tools@0.3.0-rc.2`，Node 24.22.3）：
`node --test` **166 项：165 过 / 1 跳过**（跳过的是「未安装 `dsh-pipeline` 真包」的既有集成项）；`smoke.mjs` 4 项全过。

`0.2.2-rc.2` 的 `startActivation` 扁平 spec 已按源码适配并有单测覆盖；真机验收已完成（2026-11-13）：
`product_delegate`（codebuddy / `codebuddy/deepseek-v4.1-flash`）返回 `subagents-ok: 0.2.2-rc.2`，
同会话 `product_continue` 返回 `continue-ok`（session `01a1d5a0-cbfc-72f0-994f-88611826aec2`）。
verdict 为 **L4**（该包无构建步骤，L3 编译期不适用），已写进
[`docs/COMPATIBILITY.md`](../COMPATIBILITY.md) 的矩阵。

### dsh `0.3.0-rc.2` 兼容记录（2026-12-15，verdict **L4**，`dsh-plugin-subagents@0.2.2`）

- **声明**：`peerDependencies["@deepseek-ai/dsh-tools"]` 放宽为
  `^0.2.1-alpha.5 || ^0.2.2-alpha.2 || ^0.3.0-rc.2`；`dsh.compatibility.dsh` 同步；
  `dshReleases["0.3.0-rc.2"] = "compatible"`、`dshDepth["0.3.0-rc.2"] = "L4"`；版本 bump `0.2.1 → 0.2.2`。
- **逐条核对 0.3.0 源码**：`startActivation` 的 `startExternal` 路径仍把 spec 的未知顶层字段
  （`model` / `sessionId` / `permissionMode` 等）原样交给 `provider.start(request)`；外部 provider
  不声明 `continuable` 时 `start` 仍被使用；`ctx.subagents.registerProvider` / `ctx.tools.register` /
  `defineTool` / `exec.agent` / `exec.signal` / `output.render` 在 0.3.0 仍可用。
- **修掉的真实契约问题**：provider 返回的 `stopReason` 原为自定义 `'end'`，而 0.2.2/0.3.0 的
  `SubagentStopReasonMap` 是 `completed | aborted | error | max-tokens | refusal`；在 0.3.0 真宿主里
  父级结算通知因此写成 `Background subagent agent-1 ended abnormally (end) before it finished.`。
  已改为 `'completed'`，复测通知变为 `... finished. It cannot receive follow-up messages.`。
- **验证证据**：
  - **L1（无豁免）**：一次性 `DSH_HOME` 里 `dsh plugin --profile probe add <worktree>/dsh-subagents` 退出 0，
    `--dump-config` 命中 3 处 `subagents`（含 `dsh-plugin-subagents` 行与 `config.products`）。
  - **L2**：真宿主 headless 启动 stderr 为空、无插件报错；web profile 启动日志仅 1 行 `dsh web:`，无错误/告警
    （无 `[subagents]`）。
  - **L4 行为级**：真实 `0.3.0-rc.2` headless 宿主 + 临时假 LLM 适配器（驱动真实 agent loop 发工具调用，临时文件都在 `/tmp`、未入库）+
    `config.products` 指向假 `codebuddy` 脚本（不消耗任何真实外部 CLI 配额）：
    `product_delegate`（role=reviewer，`cwd=/tmp/.../cwd-target`）→ 工具结果含 `[delegate-session: cb-session-0001]`；
    随后 `product_continue`（不传 `session`，走「最近一次会话」回退）→ 假 CLI 实收
    `--resume cb-session-0001`。假 CLI 两次实际参数均为
    `-p --output-format json [--resume <id>] --model codebuddy/glm-5.3-flash <带执行前言+角色指令的任务> --permission-mode plan`，
    工作目录分别为显式 `cwd` 与父会话工作目录；`product_continue` 返回同一会话 id。
  - **单测 / 语法**：`node --test` 与 `node --check` 全过（见上基线）；`smoke.mjs` 全过。
- **没验证 / 遗留风险**：
  - 真实 `codebuddy` / `opencode` 外部 CLI 与真实模型调用**未跑**（用假 CLI + 假 LLM 打通宿主链路），
    所以 CLI 自身 `--permission-mode plan` 的真实只读行为、真实 token 消耗不在本次证据内；
    单测覆盖了 argv / 模型自报校验 / 超时等纯函数。
  - `model` / `sessionId` / `permissionMode` 依赖 0.3.0 manager 对未声明扩展字段的原样透传（rc.2 实测有效，
    但不在 `SubagentActivationSpec` 类型里）；未来宿主若收紧字段透传需重新适配。
  - 0.3.0 运行要求 Node `^24.22.3 || >=26.13.1`；本次用 24.22.3 验证。插件自身 `engines.node` 未改。

真实调用形态 B 需要本机有 `opencode` 或 `codebuddy`，并且要用**完整权限**跑
（受限沙盒下 `gh` 读不到系统钥匙串，会报「令牌无效」）。

### dsh `0.4.0-rc.1` 兼容记录（2026-12-27，verdict **L4**，`dsh-plugin-subagents@0.2.3`，issue #476）

- **声明**：`peerDependencies["@deepseek-ai/dsh-tools"]` 与 `dsh.compatibility.dsh` 追加
  `|| ^0.4.0-rc.1`；`dshReleases["0.4.0-rc.1"] = "compatible"`、`dshDepth["0.4.0-rc.1"] = "L4"`；
  版本 bump `0.2.2 → 0.2.3`。
- **按 0.4 升级指南修掉的能力位**：`@deepseek-ai/dsh-subagent` 自 0.3.0-rc.4 起移除了
  `SubagentCapabilities.outputSchema`（与 `SubagentStartRequest.outputSchema` / `SubagentResult.structured`）。
  `provider.capabilities` 删掉 `outputSchema: false`，只声明 `agentOptions: false` / `agentPreset: false` / `depthLimit: true`
  （0.3 线只在请求带 `outputSchema` 时才查这个能力位，删掉不影响 0.3）。
- **0.4.0 源码核对**：`startExternal()` 仍把 spec 的未知顶层字段（`model` / `sessionId` / `permissionMode` / `cwd` / `parent`）
  原样交给 `provider.start(request)`；外部 provider 返回的 `run.result` 原样成为 `activation.result`，额外的 `sessionId` 字段保留；
  `ctx.subagents.registerProvider` / `startActivation`、`ctx.tools.register` / `defineTool`（`parameters` + `output.schema` + `render`）、
  `exec.agent` / `exec.signal` 在 0.4.0-rc.1 仍可用。
- **验证证据**：
  - **L1（无豁免）**：一次性 `DSH_HOME` 里 `dsh plugin --profile headless add <worktree>/dsh-subagents` 退出 0，
    `--dump-config` 命中 2 处（`dsh-plugin-subagents` 行）。
  - **L2**：真 0.4.0-rc.1 headless 启动 stderr 为空、无 `[subagents]` 告警；web profile 一并挂载时无插件报错。
  - **L4 行为级**：真 `0.4.0-rc.1` headless 宿主 + 本地假 OpenAI 协议 LLM（`llm-pi-ai` 指向 `127.0.0.1` 临时服务器驱动真实 agent loop）
    + `config.products` 指向假 `codebuddy` 脚本（不消耗真实 CLI 配额），临时文件都在 `/tmp`、未入库：
    `product_delegate`（role=reviewer，`cwd=/tmp/.../target`）→ 工具结果含 `[delegate-session: cb-session-0001]`；
    `product_continue`（不传 `session`，走「最近一次会话」回退）→ 假 CLI 实收 `--resume cb-session-0001`；
    `product_continue` 返回同一会话 id。假 CLI 两次实际参数均为
    `-p --output-format json [--resume <id>] --model codebuddy/glm-5.3-flash <带执行前言+角色指令的任务> --permission-mode plan`，
    工作目录分别为显式 `cwd`（`/private/tmp/l4-040/target`）与父会话工作目录；最终回答 `delegation harness complete`。
  - **单测 / 语法 / 冒烟**：`pnpm test` 165 过 / 1 跳过、`pnpm run check` 通过、`smoke.mjs` 4/4；`smoke.mjs` 用 0.4 包路径验证导出面。
- **没验证 / 遗留风险**：真实 `codebuddy` / `opencode` 外部 CLI 与真实模型调用未跑（假 CLI + 假 LLM 打通宿主链路）；
  `model` / `sessionId` / `permissionMode` 仍依赖 0.4.0 manager 对未声明扩展字段的原样透传，未来若收紧需重新适配。

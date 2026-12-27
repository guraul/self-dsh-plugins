# self-dsh-plugins

本仓是自维护的 DSH 插件集合，同时是本机 dsh web GUI 的工作目录。术语表只收**本仓特有的概念**，通用编程词汇（超时、幂等、schema）不在此列。

## 交付流程

**闸门**：
合并前必须通过的一道校验。本仓有两道：CI（测试与语法检查）与审核闸门（reviewer 的判定记录）。闸门**默认开启**（拿不到合格记录就拒绝合并），只允许**显式**跳过，跳过必须留下审计；审计写不进去时脚本会告警（不静默）。
_Avoid_: 门禁、卡点、gate

**审核闸门**：
`merge-pr.sh` 在合并前对审核记录做的校验，逐项检查存在、判定、提交绑定、时效、高风险路径。任一项不过即拒绝合并。
_Avoid_: review gate、人工闸门

**人在环**：
流程中必须由人做决定的那一步。本仓现在有三处：判定为 `ESCALATE`、命中高风险路径、审核轮次超限。除此之外（`APPROVE` 且未命中高风险）自动合并，不再问人。
_Avoid_: 人工确认、human in the loop

**角色接转**：
控制面把同一件事依次交给不同角色完成：executor 做完交给 reviewer，reviewer 判完再交回 executor 修复或合并。接转的载体是任务卡，不是人对人转述。
_Avoid_: 交接、handoff、转派

**轮次**：
reviewer 审一次算一轮。上限 3 轮，由控制面计数并写进 PR comment 与任务卡；reviewer 自己不知道轮次，否则它可以为不超限而放行。
_Avoid_: 迭代、循环次数、retry

**任务卡**：
交给下一位 agent 的最小指令：目标、边界（不许改什么）、验收方式、指针。它与 PR comment 是两层——comment 面向人与追溯，任务卡面向执行者。
_Avoid_: 工单、卡片、ticket

**review 状态**：
GitHub 原生的 `APPROVED` / `CHANGES_REQUESTED`，由机器账号提交。它是 PR 上对外的结论，审核记录是结论的存档。
_Avoid_: 判定标签、label

**跳过审计**：
用 `--no-review` 显式绕过审核闸门时写下的一条记录。它不阻止合并，只保证「谁在什么时候绕过了闸门」可查。
_Avoid_: 豁免、白名单

## pipeline 包

**pipeline 包**：
承载交付流程与审核流程的单一实现（`@guraul/dsh-pipeline`）。各仓依赖它的固定文件名产物，不再各自保留脚本副本。它与「插件」的区别是：插件面向 DSH 会话，pipeline 包面向所有仓的交付动作。
_Avoid_: 工具包、脚手架、framework

**契约测试**：
在桩环境里跑某个消费仓的完整动作（开 PR / 合并），断言它实际发出的命令序列。它验证的不是「函数算得对」，而是「换掉实现后行为没变」。
_Avoid_: 集成测试、端到端测试

## 审核契约

**规则版本**：
审核记录里的 `policyVersion`，记录这次判定是按哪一版闸门规则做的。结构版本决定「能不能读」，规则版本决定「当时按什么判」，两者不能合并——规则改了，老记录仍然可读，但不应再被当成合格依据。
_Avoid_: 版本号、schema 版本

**判定**：
reviewer 给出的三值结论：`APPROVE` / `REJECT` / `ESCALATE`。三值之外的一切（缺失、多义、解析失败）都算 `ESCALATE`。
_Avoid_: 结论、评分、结果

**交回人工**：
判定为 `ESCALATE` 时的处置：不自动放行，把决定权交还用户。它是**拒绝**的一种，不是「待定」。
_Avoid_: 升级、待定、pending

**提交绑定**：
判定只对某一个提交（`head_sha`）有效。提交一变，判定作废，必须重审。
_Avoid_: 版本对齐、SHA 校验

**判定行**：
reviewer 输出里唯一被采信的那一行，格式 `<随机标记> VERDICT: <判定> SHA: <提交>`。判定与提交写在同一行，二者不可分离。
_Avoid_: 结论行、verdict line

**随机标记**：
每次审核由调用方生成的一次性字符串，注入提示词并要求 reviewer 原样回显。作用是让「判定行来自模型」可证——diff 里出现同一字符串即判为注入。
_Avoid_: nonce、token、盐

**审核记录**：
一次审核的不可变摘要，落在**主工作区**的 `.dsh-web/reviews/<pr>-<sha>.json`，只存 diff 的哈希与长度，不存全文。
_Avoid_: 审计日志、review log

**审计记录**：
`scripts/pipeline/audit-subagents.mjs`（已于 2026-11-05 删除）产出的子代理执行合规日报，与「审核记录」是两回事。
_Avoid_: 审核日志

**熔断**：
连续失败达到阈值后，当天全部回退人工。跨天自动清零，成功一次不清零。
_Avoid_: 限流、断路器

## 子代理

**角色**：
子代理**做什么**：决定权限模式、输出契约、提示词。取值如 `executor` / `reviewer`，可扩展。
_Avoid_: 预设、persona、agent 类型

**接入形态**：
子代理**怎么连**：A 原生（宿主内注册的 provider）、B 委派（外部 CLI 经 ACP 桥）、C 伪模型（网页端点）。三种形态共享同一份契约。
_Avoid_: provider、通道、backend

**形态 × 角色对应**：
当前 executor 走形态 A（宿主原生子代理，模型 `opencode-go/mimo-v2.6-flash`），reviewer 走形态 B（`product_delegate` 委派，`codebuddy/kimi-k3.2-flash`）。形态 A 的模型路由来自会话策略事件 `subagent/model-selection-policy`：会话里没有这个事件时，显式选模型会被拒（`child LLM route … is not allowed for this Session`）。DSH 只在 `firstLiveSeq === 0` 的顶层会话采样该设置，种子 / 恢复会话永远拿不到它（上游 discussion #8444），由插件 `dsh-subagent-policy-fallback` 按设置补写，因此换 subagent 模型不必重开会话。
_Avoid_: 角色通道、模型绑定

**provider**：
仅指接入形态 B 内部的具体 CLI（`opencode` / `codebuddy` / `acp`）。形态 A 与 C 没有这一层。
_Avoid_: 模型、厂商、服务商

**输出契约**：
角色声明的结果形状：`text` 表示自由文本，`review-result` 表示必须过 `ReviewResult` schema。
_Avoid_: 输出格式、response schema

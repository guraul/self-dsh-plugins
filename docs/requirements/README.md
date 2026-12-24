# 需求文档索引

本目录存放**需求定义**（写什么、边界在哪、怎么验收），不存放实现说明。
实现细节与运维说明在 [`docs/plugins/`](../plugins/README.md)；交付流程在 [`docs/pipeline/`](../pipeline/README.md)。

| 编号 | 文档 | 状态 | 一句话 |
|---|---|---|---|
| REQ-001 | [Reviewer 子代理接入形态](REQ-001-reviewer-subagent.md) | 草稿 | 用 reviewer 子代理替换 pipeline 中「人回复 ok」的放行环节；定义三种接入形态与统一判定契约 |
| REQ-002 | [清言网页适配器（回读与桥接）](REQ-002-qingyan-web-adapter.md) | 草稿 | 把网页清言从「单向投递」补成「可编程问答端点」：等待、回读、错误分类、宿主可发起 |
| REQ-003 | [Token 用量归集（dsh/codebuddy/opencode → homebase）](../archive/requirements/token-usage-pipeline.md) | **已归档** | 三方用量每天 12:00 写入 homebase 生产 SQLite；插件的 overview 与子代理明细全部从 API 拉取（2026-12-24 随用量面板插件移除停用） |

## 两份文档的关系

```
REQ-002（清言能力） ──► 为 REQ-001 的「形态 C：伪模型」提供执行层
REQ-001（接入形态） ──► 定义统一契约，三种形态共享
```

两份文档**可以独立实施**：先做 REQ-002 的 P1（回读），不依赖 REQ-001 的任何设计。

## 约定

- 每份需求都必须包含：范围（含明确排除项）、角色与职责、接口约定、异常与超时、可测的验收标准；
- 验收标准无法验证的条目不得进入验收；
- 高风险变更（流程、CI、依赖）在需求层面就标注为「必须人工」。

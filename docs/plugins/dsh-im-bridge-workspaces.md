# dsh-im-bridge-workspaces（插件级 agent 说明）

> 面向 agent 的工作要点，从 [`../../dsh-im-bridge-workspaces/README.md`](../../dsh-im-bridge-workspaces/README.md)
> 提炼（2026-10-17，仓库统一治理 issue #1）。使用者文档仍以该 README 为准。

- 目录：`dsh-im-bridge-workspaces/`　包名：**`@mhfire/dsh-im-bridge`**（目录名 ≠ 包名）
- 来源：**fork** 自 npm 包 `@mhfire/dsh-im-bridge@0.4.4`，本地 fork 版本 `0.5.0-ws.9`；
  上游原版说明见 `README.upstream.md`。
- 改动范围：只加**多工作区列表与 `/ws` 切换**、**`/s` 会话切换**；其余行为（按企微窗口建 Agent、单聊一人一条、
  群聊共用一条、Settings 配置卡片、wecom-cli 办公层）与上游一致。

## 改哪里

| 路径 | 职责 |
|---|---|
| `src/workspace-router.ts` | 纯函数：命令解析 `parseWorkspaceCommand`、session key `sessionKeyForWorkspace`、选择器 `resolveWorkspaceSelector`（**不 import DSH/Cordis，可单测**） |
| `src/workspace-compat.ts` | 纯函数 `workspaceDirectory()` / `workspaceDirectoryStatus()`：读工作区目录与状态，兼容 ≤ 0.3 的 `Workspace.path`/`status()` 与 0.4+ 的 `defaultEnvironmentId`/`environments.mainDirectory()` |
| `src/persistence-compat.ts` | 纯函数 `persistedSessionHeaders()`：把 `sessionPersistence.list()` 的 `{ header, … }` 快照（0.2.1-rc.4～0.3.0-rc.2 实际形状）或扁平旧 header 归一化为 flat header |
| `src/index.ts` | 绑定状态与持久化、`initWorkspaceBindings()`、`handleWorkspaceCommand()`、`ensureAgent(ref, binding, sessionKey)` 按工作区分流 |
| `test/workspace-router.test.ts` | 上述纯函数的单测（Node 24 type stripping） |
| `test/workspace-compat.test.ts` | 工作区目录/状态跨 0.3/0.4 形状归一化单测（issue #476） |
| `test/persistence-compat.test.ts` | 快照/扁平 header 归一化单测（issue #463） |
| `tsdown.host.ts` / `tsdown.client.ts` | host 出 `lib/index.js`，client 出 `lib/client.js` |
| `lib/index.js` | **构建产物**（host 侧），由 `pnpm run build:host` 重建，入库供 profile 直接加载 |

> 这是本仓库**唯一需要构建的插件**。改 `src/` 之后必须重建 `lib/` 再提交，否则运行时加载的是旧产物。
> client 侧沿用上游产物（`lib/client.js`），本次未改。

## 注意什么

- **命令不进模型**：`/ws`、`/workspace`、`/workspaces`、`/工作区` 由插件直接回复；普通文本才交给 Agent。
- **选择器匹配顺序**：1 起的序号 → 精确路径（尾部 `/` 忽略）→ 精确 id → 精确 title（大小写不敏感）→
  唯一的路径末段。title 重名时**不猜**，提示改用路径或 id。别破坏这个顺序。
- **切换目标目录不存在时拒绝切换**（列表里该行带 `⚠️ 目录不存在`），避免延迟到下一条消息才失败。
- **会话 key 兼容**：默认工作区仍用原窗口 key（`single:<userid>` / `group:<chatid>`），
  所以旧会话原样保留；其他工作区用 `<窗口key>#ws=<workspaceId>`。改 key 方案会丢历史会话。
- **持久化文件**：`$DSH_HOME/dsh-im-bridge/workspace-bindings.json`（`DSH_HOME` 为空 = `~/.dsh/...`），
  用 `tmp + rename` 写；**版本号或结构不对要明确告警，不静默丢弃**。删文件不影响功能。
- **两套权限**：`allowFrom` 决定谁能和机器人说话；`workspaceAllowFrom` 决定谁能让窗口切工作区。
  新配置项：`workspaceSwitch`（默认 `true`）、`workspaceAllowFrom`（默认 `[]`）、
  `workspaceAdd`（默认 `false`）。原有 `workspace` 字段仍是**默认工作区**。
- **启动时间盒**：工作区初始化有 5 秒时间盒，registry 卡住也不阻塞 WebSocket 连接；
  默认绑定若只是 `path:` 兜底，按 30 秒节流在消息路径上继续升级为 registry 记录。别改成阻塞式。
- **已知限制（不要顺手扩范围）**：`wecomCli`（办公 skills / 凭据目录 / office 技能）**仍绑定默认 workspace**，
  不随 `/ws` 切换；本次不做 office 凭据的多 workspace 化。
- 不修改 launchd plist 的 `WorkingDirectory`、不修改 `~/.dsh/storages/workspace.json`、
  也不改 `~/.dsh/profiles/web/node_modules` 里的上游包。

## 怎么验证

### ✅ 干净 checkout 能装依赖（issue #3 已修，2026-10-28）

- 根因：`peerDependencies` 原来全用 `*`。`*` 取的是 `dist-tags.latest`，而这些包的 latest 长期停在
  `0.0.1-rc.1`；`@deepseek-ai/dsh-session@0.0.1-rc.1` 的 peer 里有**未发布的内部包**
  `@deepseek-ai/dsh-type-meta`（npmjs / npmmirror 均 404），于是整棵树解析失败。
- 修法：把 DSH 运行时 peer 与客户端 peer 一律收窄到**实测版本 `0.2.1-rc.2`**（该版本在公共 registry 上齐全，
  且不引用 `dsh-type-meta`）；`cordis` / `schemastery` 保持 `*`（其 latest 本来就是可用版本）。
  全部仍是 `optional: true`，profile 侧仍由 DSH 自身提供 peer。
  > 精确 pin 的副作用（dsh 升不上去）已在 issue #72 解决：改成覆盖 `0.2.1-rc.2 / 0.2.1-rc.4`
  > 的 range，**仍是逐个版本验过才加的**。见下面「DSH 版本兼容」。
- 副作用：`pnpm test`（18 例）与 `pnpm run typecheck` 现在在干净环境都能跑通，CI 也因此不再跳过安装。
- ⚠️ **构建产物仍不可复现**：tsdown 打 client 包会把绝对路径和 CSS module 哈希写进 `lib/client.js`，
  换机器重建必脏，所以 CI 对这项设 `fresh: false`（不跑新鲜度检查），**别手工重建后提交 client 产物**。

### 真实验收怎么走

在一次性 DSH profile 里验证装配（**绝不碰真实 `~/.dsh`**）——原这是本插件唯一可信的完整校验，其脚本已于 2026-11-05 删除、能力移交 `dsh-auto-upgrade`（issue #300）：

```sh
# scripts/pipeline/install-check.sh dsh-im-bridge-workspaces   # 已于 2026-11-05 删除，能力移交 dsh-auto-upgrade 的升级前试装
```

该脚本已于 2026-11-05 删除（能力移交 `dsh-auto-upgrade` 的升级前试装）；它当时的机制：新建 `mktemp -d` 的 `DSH_HOME`，`pnpm dlx @deepseek-ai/dsh@<当前版本> plugin --profile headless add <插件绝对路径>`，
再用 `--dump-config` grep 到包名 `@mhfire/dsh-im-bridge` 即「装配成功」，装完即删。

### DSH 版本兼容（peer 声明怎么放宽）

12 条 `@deepseek-ai/*` peer 曾是**精确** `0.2.1-rc.2`（issue #3 为修干净 checkout 装依赖所加），
副作用是 dsh 只能停在 `0.2.1-rc.2`。issue #72 起改为 `^0.2.1-rc.2 || ^0.2.1-rc.4`
——**两个锚点都是先跑一次性 `DSH_HOME` 验过才加的**。

- 门禁口径、逐版本 verdict、验证命令、失败时怎么记：见 [`../COMPATIBILITY.md`](../COMPATIBILITY.md)。
- ✅ `0.2.2-alpha.2` / `0.2.2-rc.1` 已放宽（`0.5.0-ws.2`，issue #299）：`installModelSelection` 的签名在
  0.2.2 线从两参数变一参数（后者只发「切换提示」，路由改由 `agentOptions` 承担）。现在按
  `installModelSelection.length` 分流，两条线共用一份源码；`reasoningEffort` 在新线上随
  `agentOptions` 下发。两种类型各跑一次 `tsc` 均通过，见 [`../COMPATIBILITY.md`](../COMPATIBILITY.md)。
- ✅ `0.3.0-rc.2` 已放宽（`0.5.0-ws.8`，issue #463，深度 **L3**）：12 条 peer 追加 `|| ^0.3.0-rc.2`，
  `dsh.compatibility.dsh`、`dshReleases`、`dshDepth` 同步登记。适配与验证：
  - **client inject 清理**：去掉 0.3.0 已移除的 `@deepseek-ai/dsh-client-ui-settings-plugins`
    （0.2.2-rc.5 实测仍有旧「内置插件」分区，本插件卡片已在插件页 `plugins.item` 渲染）；卡片仍注册在 `plugins.item`，由插件页
    「内置插件配置」进入详情页以 `view: 'page'` 渲染表单（`plugins.item` 的 `view`/可选 `form` 契约与旧版一致，本插件仍用 `configForms` 自管表单）。
  - **持久化列表形状**：`sessionPersistence.list()` 在 0.3.0-rc.2 返回
    `{ header, revision, … }` 快照，而非插件原先假设的扁平 header。新增 `persistedSessionHeaders()`
    归一化（同时兼容扁平旧形状），修复 `/s <冷会话id>` 与重启时 stored 判定失效；`lib/index.js` 已重建。
  - **验证证据**：一次性 `DSH_HOME` **无豁免**装配（`plugin add` 成功 + `--dump-config` 有 `im-bridge` 行）；
    `dsh web` 启动日志只有「默认工作区」和「跳过启动: 缺少 botId/secret」，无插件报错；
    Playwright 打开插件页 → 「企业微信桥接」详情卡 → 展开 9 个字段与保存/放弃按钮，console 0 error/warning、
    无失败请求；设置弹层仅有通用设置/模型/Agent 预设/远程连接（0.3.0 无插件 tab，卡片在插件页）；
    `pnpm test` 83/83、`pnpm run typecheck` 通过、`pnpm run build` 通过；
    临时 tsconfig 指向 0.3.0 类型 + `@types/react@19.3.4` 跑 `tsc` 0 错（0.2.1 类型零残留）；
    `smoke.mjs` 传 `dshDir=/tmp/dsh-030/node_modules/@deepseek-ai/dsh` 5/5，`installModelSelection` arity=1。
  - **未验证**：真实企微端到端（缺 botId/secret，L4 业务链路未跑）；`wecomCli` 办公层注册/安装未端到端；
    插件 `devDependencies` 仍钉 React 18.3（按红线未改依赖与 lockfile），React 19 只在临时目录用下载的
    `@types/react@19.3.4` 做类型校验，运行时由浏览器模块表提供 React 19（实测无告警）。
- ✅ `0.4.0-rc.1` 已放宽（`0.5.0-ws.9`，issue #476，深度 **L3**）：12 条 peer 追加 `|| ^0.4.0-rc.1`，
  `dsh.compatibility.dsh`、`dshReleases`、`dshDepth` 同步登记。适配与验证：
  - **工作区目录契约变更**：0.4.0-rc.1 的 `Workspace.path` 与 `Workspace.status()` 被移除，目录改由
    `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)` 提供，成员归属不再看会话目录。
    新增 `workspaceDirectory()` / `workspaceDirectoryStatus()`：目录优先读 legacy `path`，否则读默认环境的主目录；
    状态优先用 legacy `status()`，否则由插件用 `existsSync` + `statSync` 检查目录；`routerEntries()` 把两类实体归一成
    `/ws` 选择器/列表所需的 `path` 形状。`lib/index.js` 已用 `pnpm run build:host` 重建。
  - **验证证据**：一次性 `DSH_HOME` **无豁免**装配（`plugin add` 退出 0 + `--dump-config` 命中 2 处）；
    `dsh web` 启动日志含 `默认工作区: self-dsh-plugins (/Users/gubin/workspace/self-dsh-plugins)`（0.4 实体经环境表解出目录）
    与「跳过启动: 缺少 botId/secret」，无插件报错；Playwright：`__DSH_BOOT__.release.version=0.4.0-rc.1`、
    client 条目含本插件、插件页列出本插件与「企业微信桥接」、console 0 error/warning、无失败请求；
    `pnpm test` 90/90、`pnpm run typecheck` 通过、0.4.0-rc.1 类型临时 `tsc` 0 错、
    `build:host` + `smoke.mjs`（`dshDir` 指向 0.4.0-rc.1 包）5/5（`installModelSelection` arity=1，走单参数线）。
  - **未验证**：真实企微端到端（缺 botId/secret，L4 业务链路未跑）；`/ws` 列表/switch 的真机交互只验到单测与
    启动期的目录解析（未连企微发命令）。
- 放宽前请重跑上面的装配验证（原 `install-check.sh` 已于 2026-11-05 删除，能力移交 `dsh-auto-upgrade` 的升级前试装）；**不要**用 `dsh plugin allow-version` 的版本豁免代替验证。

### 本机开发命令（依赖已装好时）

> ⚠️ 本插件 README §4 的开发命令写的是 **npm**，属历史遗留（早于本仓库 pnpm 约定）。
> 本仓库一律用 pnpm 等价命令，见下表。

```sh
cd dsh-im-bridge-workspaces
pnpm install
pnpm test                       # = node --experimental-strip-types --test test/*.test.ts
pnpm run typecheck              # tsc -p tsconfig.json
pnpm run build:host             # 重建 lib/index.js
pnpm run build                  # host + client 一起重建
node --check lib/index.js       # 产物语法检查
```

- `node_modules/@deepseek-ai` 是指向本机 DSH 安装的**软链，只服务于 `typecheck`**
  （peer 依赖运行时由 profile 解析层接管）。**换 node 版本后该软链要重建**，否则 typecheck 报找不到模块，
  但**不影响运行**。
- `pipeline.sh check-all` 会跑 `test` / `typecheck`，但**不会**替你先 build；改了 `src/` 记得手动重建 `lib/`。

## 接入与回滚（本机已完成，仅供复核）

- profile `~/.dsh/profiles/web/package.json` 里：
  `"@mhfire/dsh-im-bridge": "link:/Users/gubin/workspace/self-dsh-plugins/dsh-im-bridge-workspaces"`，
  随后 `cd ~/.dsh/profiles/web && pnpm install` 并重启 DSH（fork 同名，`bundle` 列表与
  `cordis.patch.yml` 的 `id` / `name` 都不用改）。
- 回滚：把依赖改回 `"0.4.4"` → `pnpm install` → 重启 DSH。
  `~/.dsh/dsh-im-bridge/workspace-bindings.json` 可保留（上游不读它）。

## 图片接收（v1，issue #76）

**结论**：通道是智能机器人长连接，图片走 `message.image`（`{ image: { url, aeskey } }`，
url 5 分钟有效），SDK 自带 `ws.downloadFile(url, aesKey)` 做 AES 解密并返回 `Buffer`。
**不需要 corpsecret / wecom-cli 权限**。默认模型 `opencode-go/deepseek-v4.1-flash`
已声明 `input: [text, image]`，看图能力现成。

### 新增/改动

| 文件 | 职责 |
|---|---|
| `src/wecom-image.ts`（新） | 纯函数：`detectImageMediaType(bytes)` 魔数判 png/jpeg/webp/gif；`imageLimitMessage(error)` 把 `AttachmentError.code` 映射成中文；`IMAGE_PLACEHOLDER_TEXT` 占位文本 |
| `src/index.ts` | 注册 `ws.on('message.image')`；把 `message.text` 回调体抽成共享 `dispatchInbound`；`handle()` 增加图片参数；`attachments.saveImage()`；模型能力闸门 |
| `test/wecom-image.test.ts`（新） | 上述纯函数单测 |
| `cordis.patch.yml` + `README.md` | `imageEnabled` 默认值与用法/限制说明 |

### 数据流

```
message.image → 立即 ws.downloadFile(url, aeskey)（守 5 分钟有效期）
             → detectImageMediaType(buffer)（不支持则友好拒绝）
             → ctx.attachments.saveImage({ data, mediaType, name })
             → ImageAttachmentRef
             → createUserMessage({ content: [{type:'text', text}, {type:'image', attachment: ref}] })
             → st.agent.followup(...)
```

**顺序纪律**：回调里**立即启动**下载（拿到 promise），把 promise 交给该会话的 `st.queue`
再 await —— 既守住 URL 有效期，又不打乱文本/图片的到达顺序。

### 能力闸门

`ctx.get('llm')?.resolveModelInfo(sel.provider, sel.model)` 的 `inputModalities` 若已定义且不含
`image`，直接回「当前模型不支持看图」——与 GUI（`dsh-api-session-controller` 的 `prompt()`）
一致。**不要**让 DSH 静默投影成文本句柄，那会让模型"看不见却照常作答"。

### 错误矩阵（必须全部落到中文提示，不得静默）

| 情况 | 回复 |
|---|---|
| 下载/解密失败、url 过期 | 「图片下载失败，请重发一次」 |
| 魔数不在 png/jpeg/webp/gif | 「不支持该图片格式，请转成 PNG/JPEG」 |
| `AttachmentError`（`IMAGE_TOO_LARGE` 等） | 按 code 映射中文（含 DSH 默认 20MB/张、64MP） |
| `ctx.attachments` 不可用 | 「附件服务不可用」 |
| `imageEnabled=false` | 「本通道未开启图片」 |

### 配置

`imageEnabled`（默认 `true`）——总开关。`Config` interface + schema + `cordis.patch.yml` 三处同步。

### 验收

- `pnpm test` 全绿（新增用例覆盖：四种格式、伪扩展名、超限 code 映射）。
- `pnpm run build:host` → `node --check lib/index.js` 通过。
- 手工（需真机）：单聊/群聊发图 → Agent 描述图片；切纯文本模型发图 → 明确提示；`/ws` 命令不回归。
- 不在本次范围：`message.mixed`、`quote.image`、`message.file`、语音。

## 审批转接（v1，issue #78）

**结论**：通道原来没有任何审批应答方，工具被沙盒拒绝后 DSH 的审批请求按「拿不到答复就拒绝」
直接失败。现在桥接注册一个应答方，把请求转成企微按钮卡片，点按后放行**这一次**。

### 新增/改动

| 文件 | 职责 |
|---|---|
| `src/approval.ts`（新） | 纯函数 + 队列：`redactArguments`（参数脱敏）、`parseApprovalReply`（文本回复）、`parseButtonKey`（按钮 key）、`buildApprovalCard` / `formatApprovalText`（渲染）、`ApprovalQueue`（串行、一次一条） |
| `src/index.ts` | 注册 `approval/request` 应答方（`prepend` 前置，按发起方路由）；按会话 id 反查窗口；发卡/降级文本；`event.template_card_event` 处理点击；入站文本在**入队前**拦截审批回复；超时与审计 |
| `test/approval.test.ts`（新） | 上述纯函数与队列的单测 |
| `README.md` + 本文档 | 用法、规则、配置、限制 |

### 数据流

```
工具被沙盒拒绝 → 提权重试 → DSH approval.request()
   ├─ 属于企微会话（chats 里按 session id 对得上）
   │     → 独占：ApprovalQueue → 卡片（失败重试一次 → 纯文本）
   │       → 用户点按钮 / 回复「同意 3」
   │       → settle → 返回 allowed-once | rejected
   │       （**不调用 next()**，网页端不弹框）
   └─ 不属于企微会话 → next()，交给网页端，企微完全不打扰
```

**按发起方路由**：谁的会话发起，就只在那个渠道审批。取代了 issue #78 定的「两个渠道同时弹、先点先算」。

### 四个必须守住的点

0. **注册方式（两个开关缺一不可）**：审批事件按 Agent 作用域分发（`scopeTarget(agent, agent)`），
   Cordis 派发时用 `hook.global || !filter || filter(...)` 过滤监听，**插件上下文过不了这个过滤，
   监听会被静默丢弃**（issue #91 实测：连一条日志都没有）。所以必须带 `{ global: true }` 跳过过滤。
   同时 `dsh-api-remotes` 启动时注册了转发监听，它会**接管所有请求并一直等浏览器**，
   排在它后面同样轮不到我们（issue #85 实测），所以还要带 `{ prepend: true }`。
   issue #89 起**两处同时注册**：
   - 根 ctx 那条用 `request.agent.session.id` 反查 `chats` 里的 `st.sessionId`（**只比 id，不比较 Agent 对象**）；
     匹配不到就 `next()` 交回下游。
   - 同一个请求只由一个位置接管（`WeakSet` 去重），避免重复发卡片。
   - 诊断日志：注册时 `[im-bridge] 审批应答方已注册(root|agent)`；收到请求时
     `[im-bridge] 审批请求 <root|agent> session=<id|none> tool=<工具名> 窗口=<chats key|none>`。
     日志落在 `.dsh-web/web.out.log`；`窗口=none` 说明会话 id 没对上，需要改匹配方式。

1. **队列绕过**：审批是在当前 turn 内等待的，用户回复必须像 `/ws` 命令一样在
   `st.queue` **之前**拦截，否则排在当前轮后面 → 死锁。
2. **身份绑定**：只认发起者（`st.sender`），卡片点击用 `body.from.userid` 校验；
   非发起者点按只回提示，不结算。
3. **失败即拒绝**：卡片与文本都发不出去、断线超过 30 秒、或超时 → 一律 `rejected`，
   绝不留下挂起的请求。

### 企微平台约束（六条，改这块前必读）

1. **监听注册必须带 `{ global: true }`**（issue #91）：审批事件按智能体（agent）作用域分发，
   Cordis 派发时按作用域过滤监听，不带 `global` 的注册会被**静默丢弃**——连一条日志都没有，
   排查时极易误判成「根本没收到请求」。
2. **还要带 `{ prepend: true }`**（issue #85）：`dsh-api-remotes` 在启动时注册了自己的转发监听，
   会一直等浏览器应答；排在它后面的监听轮不到执行，企微收不到请求。
3. **卡片 `task_id` 必须全局唯一**（issue #247）：进程内自增编号在进程重启后会重复，
   重复的 `task_id` 会被企微拒收，且错误信息形如 `[object Object]`（对象没被序列化，
   看不出真实原因）。
4. **点击事件里 `event_key` 的真实位置**（issue #96）：在 `body.event.template_card_event.event_key`，
   **不在** `body.event.event_key`。读错位置会让点击被静默忽略。
5. **更新卡片要求前后 `card_type` 一致**：待审批态与结果态必须是同一类型，跨类型更新会被企微拒绝
   （无独立 issue，平台限制）。
6. **`button_interaction` 的按钮没有禁用字段**：按钮只支持 `text` / `style` / `key`，
   没有「禁用」属性，所以结果态只能留一个点了不响应的「已处理」按钮（无独立 issue，平台限制）。

### 卡片点击的真实结构（issue #96）

企微推送的点击事件是：

```json
{ "event": { "eventtype": "template_card_event",
             "template_card_event": { "event_key": "approve:1", "task_id": "1" } } }
```

`event_key` 在 `event.template_card_event` 里，**不在 `event` 上**——读错位置会让点击被静默忽略。
点击处理后必须在 **5 秒内**调用 `updateTemplateCard` 把卡片换成结果态，否则卡片会一直停在「待审批」。

### 错误矩阵（全部落到中文提示）

| 情况 | 处理 |
|---|---|
| 卡片发送失败 | 重试一次，再降级纯文本 |
| 文本也发不出去 | 按不可用拒绝，回「审批通道不可用」 |
| 断线 | 最多等 30 秒重连，超时拒绝 |
| 超时 | 默认 5 分钟，回「审批超时，已按拒绝处理」 |
| 编号不存在 / 已处理 | 回「没有找到这条待审批记录」 |
| 非发起者点按 | 回「只有发起这次操作的人可以批准」 |

### 配置

`approval.enabled`（默认 `true`）、`approval.timeoutSec`（默认 `300`）。
`Config` interface + schema + `cordis.patch.yml` + README 四处同步。

### 验收

- `pnpm test` 全绿（新增 14 条：脱敏、文本解析、按钮 key、卡片渲染、队列串行/排队结算/发送失败/清空）。
- `pnpm run build:host` → `lib/index.js` 更新；`node --check lib/index.js` 通过。
- 手工（需真机）：越界写文件 → 收到卡片 → 点同意放行一次；再触发同样操作 → 重新询问；
  非发起者在群里点 → 被拒；不操作 5 分钟 → 超时拒绝。
- 诊断（issue #85）：真机触发一次越界操作后，`.dsh-web/web.out.log` 应能看到
  `已注册(root)`、`已注册(agent)` 以及「审批请求 …」行；`窗口=` 打出 chats key 说明 session id 匹配成功，
  打出 `none` 说明 `request.agent.session.id` 与 `st.sessionId` 对不上。

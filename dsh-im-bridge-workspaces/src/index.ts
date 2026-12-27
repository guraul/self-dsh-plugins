/**
 * dsh-im-bridge — WeCom AI bot ⇄ DSH Agent host plugin.
 *
 * Function-plugin shape (`name` / `inject` / `Config` / `apply`, no default
 * export). Messages create in-process Agents so per-chat-window sessions stay on
 * the same Loader tree as the Web GUI. The Config schema is volatile, so the
 * settings form edits this entry in place. Live fields read `source()`;
 * credentials still require a process restart to open the WebSocket.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildListPages, bytesOf, fitEntry, pickPage } from './session-list.ts'
import type { ListEntry } from './session-list.ts'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { installModelSelection, type ModelSelection } from '@deepseek-ai/dsh-agent'
// Type-only: the ctx.settings Context merge; the section installs through the service.
import type {} from '@deepseek-ai/dsh-settings'
// Type-only: the 'session/title' SessionEventMap merge this bridge reads and appends.
import type {} from '@deepseek-ai/dsh-session-title'
import {
  ApprovalQueue,
  buildApprovalCard,
  makeTaskId,
  formatApprovalText,
  parseApprovalReply,
  parseButtonKey,
  redactArguments,
  type ApprovalDecision,
  type ApprovalOutcome,
  type PendingApproval,
} from './approval.ts'
import {
  collectReplyPngs,
  resolveChatId,
  sendCollectedPngs,
} from './reply-images.ts'
import {
  isLegacyPinnedWecomTitle,
  planWecomBind,
  resolveWecomSession,
  stripBotMention,
  wecomDisplayTitle,
  type WecomBindPlan,
  WecomSessionReject,
  type WecomSessionRef,
} from './session-key.ts'
import { registerPromptVariable, type PromptVariableRegistry } from './prompt-variable.ts'
import {
  persistedSessionHeaders,
  type PersistedSessionHeader,
  type PersistedSessionSnapshotLike,
} from './persistence-compat.ts'
import {
  parseWorkspaceCommand,
  resolveWorkspaceSelector,
  sessionKeyForWorkspace,
  type WorkspaceBinding,
  type WorkspaceCommand,
  type WorkspaceEntityLike,
} from './workspace-router.ts'
import {
  workspaceDirectory,
  workspaceDirectoryStatus,
  type WorkspaceEnvironmentsLike,
} from './workspace-compat.ts'
import {
  parseSessionCommand,
  sessionKeyForPinnedSession,
  type SessionCommand,
} from './session-router.ts'
import {
  ALLOW_FROM_REQUIRED_MESSAGE,
  IM_BRIDGE_RPC_CHANNEL,
  INSTALL_SKILLS_ENDPOINT,
  SKILLS_RPC_UNAVAILABLE_MESSAGE,
  WECOM_CLI_NO_OFFICE_PROMPT,
  WECOM_CLI_PROMPT,
  WECOM_CLI_TOOL_NAME,
  WORKSPACE_WECOMCLI_LEAK_MESSAGE,
  authInitHint,
  countWecomcliSkills,
  countWorkspaceWecomcliLeaks,
  ensureOnPath,
  installOfficialWecomSkills,
  loadWecomSkills,
  probeAuth,
  registerWecomCliTool,
  registerWecomOfficeSkills,
  resolveConfigDir,
  resolveSkillsDir,
  resolveWecomBin,
  senderHasOfficeAccess,
  shouldEnableWecomCli,
  shouldInjectWecomOfficeSkills,
  skillsInstallHint,
  tryEnsureConfigDir,
  trySeedAuth,
  type InstallWecomSkillsResult,
  type WecomSkill,
} from './wecom-cli.ts'
import {
  DEFAULT_THINKING,
  footerOf,
  fmtDuration,
  labelTool,
  pickStatusLine,
  sendFinal,
  startThinking,
  streamPhaseFromChunk,
  truncate,
  type ThinkingConfig,
} from './wecom.ts'
import {
  IMAGE_PLACEHOLDER_TEXT,
  detectImageMediaType,
  imageLimitMessage,
} from './wecom-image.ts'

/** Package root (persona files live beside package.json). */
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
/** Built-in Chinese persona. */
const DEFAULT_PERSONA_ZH = join(PACKAGE_ROOT, 'persona.default.md')
/** Built-in English persona. */
const DEFAULT_PERSONA_EN = join(PACKAGE_ROOT, 'persona.default.en.md')
/** Host locale settings namespace (`dsh-client-locale`). */
const LOCALE_SETTINGS_NS = 'locale'
/** 兜底默认绑定升级为 registry 记录的最小重试间隔。 */
const DEFAULT_BINDING_RETRY_MS = 30_000
/** 本轮中途弹过审批卡片时，先收尾流式消息用的占位文案（成功/失败路径共用）。 */
const APPROVAL_DONE_HINT = '🔐 审批已完成（结果见上方卡片），继续处理…'

/** Settings namespace paired with the browser card. */
export const IM_BRIDGE_NS = 'im-bridge'

/** Cordis diagnostic name. */
export const name = 'im-bridge'

/** Required host services. */
export const inject = ['agents', 'sessions', 'agentDefaultModel']

const ThinkingPhase = z.object({
  atSec: z.number(),
  text: z.string(),
})

const ThinkingSchema = z.object({
  phases: z.array(ThinkingPhase).default(DEFAULT_THINKING.phases),
  spin: z.array(String).default(DEFAULT_THINKING.spin),
  eggs: z.array(String).default(DEFAULT_THINKING.eggs),
  eggAfterSec: z.number().default(DEFAULT_THINKING.eggAfterSec),
  intervalMs: z.number().default(DEFAULT_THINKING.intervalMs),
  activityPrefix: z.string().default(DEFAULT_THINKING.activityPrefix),
  toolLabels: z.dict(String).default(DEFAULT_THINKING.toolLabels),
  reasoningStatus: z.array(String).default(DEFAULT_THINKING.reasoningStatus),
  outputStatus: z.array(String).default(DEFAULT_THINKING.outputStatus),
  reasoningSpin: z.array(String).default(DEFAULT_THINKING.reasoningSpin),
  outputSpin: z.array(String).default(DEFAULT_THINKING.outputSpin),
})

const WecomCliSchema = z.object({
  enabled: z.boolean().default(false),
  skillsDir: z.string().default(''),
  configDir: z.string().default(''),
  allowFrom: z.array(String).default([]),
})

const ApprovalSchema = z.object({
  enabled: z.boolean().default(true),
  timeoutSec: z.number().default(300),
})

/** Approval relay settings: forward DSH approval requests to WeCom. */
export interface ApprovalConfig {
  /** Master switch; off restores the fail-closed "no approval channel" behaviour. */
  enabled: boolean
  /** How long one prompt stays pending before it is rejected automatically. */
  timeoutSec: number
}

/** Optional wecom-cli office skills (mail, calendar, docs, …). */
export interface WecomCliConfig {
  /** Explicit opt-in; off by default because it shares the authorized identity. */
  enabled: boolean
  /** Skills root; empty = `$DSH_HOME/wecom-cli-skills`. */
  skillsDir: string
  /** Credential directory; empty = `<workspace>/.dsh/wecom-cli`. */
  configDir: string
  /** Office-command userid list; empty skips PATH / auth. Independent of chat `allowFrom`. */
  allowFrom: string[]
}

/** Plugin config: secrets come from the profile patch or Settings. */
export interface Config {
  botId: string
  secret: string
  workspace: string
  /** Allow `/ws` to move a WeCom window to another workspace. */
  workspaceSwitch: boolean
  /** Workspace command allow-list; empty allows every authorized sender. */
  workspaceAllowFrom: string[]
  /** Allow `/ws add <path>` to register a new directory. */
  workspaceAdd: boolean
  allowFrom: string[]
  startHint: string
  agentTimeoutSec: number
  agentPreset: string
  provider: string
  model: string
  reasoningEffort: string
  persona: string
  personaFile: string
  maxReplyBytes: number
  thinking: ThinkingConfig
  /** Accept inbound images from the bot's long connection. */
  imageEnabled: boolean
  deniedMessage: string
  welcomeMessage: string
  wecomCli: WecomCliConfig
  approval: ApprovalConfig
}

/** Schemastery schema for the composition entry and settings form. */
export const Config = z.object({
  botId: z.string().default('').role('secret'),
  secret: z.string().default('').role('secret'),
  workspace: z.string().default(process.cwd()),
  workspaceSwitch: z.boolean().default(true),
  workspaceAllowFrom: z.array(String).default([]),
  workspaceAdd: z.boolean().default(false),
  allowFrom: z.array(String).default([]),
  startHint: z.string().default('🧠 正在思考...'),
  agentTimeoutSec: z.number().default(600),
  agentPreset: z.string().default('standard'),
  provider: z.string().default(''),
  model: z.string().default(''),
  reasoningEffort: z.string().default(''),
  persona: z.string().default(''),
  personaFile: z.string().default(''),
  maxReplyBytes: z.number().default(20000),
  thinking: ThinkingSchema.default(DEFAULT_THINKING),
  imageEnabled: z.boolean().default(true),
  deniedMessage: z.string().default('无权访问本服务'),
  welcomeMessage: z.string().default('👋 办公助手已就绪。直接发消息即可，例如查文件、整理文档、查资料或处理日常事务。'),
  wecomCli: WecomCliSchema.default({ enabled: false, skillsDir: '', configDir: '', allowFrom: [] }),
  approval: ApprovalSchema.default({ enabled: true, timeoutSec: 300 }),
}).volatile()

interface LoggedEvent {
  seq: number
  type: string
  /** Per-type payload; each reader narrows it to the event it handles. */
  data: unknown
}

interface TextBlock {
  type: string
  text?: string
}

interface AssistantMessageData {
  message?: { content?: TextBlock[] }
}

interface ToolCallData {
  name?: string
  callId?: string
  /** Raw JSON arguments, captured so an approval prompt can show the command. */
  arguments?: string
}

interface ToolResultData {
  error?: unknown
  message?: { source?: { callId?: string } }
}

interface ChunkData {
  chunk?: { type?: string; blockType?: string }
}

interface LiveAgent {
  whenIdle(): Promise<void>
  followup(message: unknown): void
  ctx: Context
  session: {
    seq: number
    snapshotEvents(): readonly LoggedEvent[]
    header?: { cwd?: string; agentPreset?: string }
  }
}

interface ChatState {
  agent?: LiveAgent
  sessionId?: string
  kind?: 'single' | 'group'
  /** 当前窗口发送者 userid（私聊）—— 侧边栏标题显示「谁在问」。 */
  sender?: string
  /** 当前窗口群 id（群聊）。 */
  chatid?: string
  /** True when the current inbound sender is on `wecomCli.allowFrom`. */
  office: boolean
  /** Prompt sections already registered on this Agent. */
  wecomPromptInstalled: boolean
  /** wecomcli-* already registered on this Agent. */
  officeSkillsRegistered: boolean
  /** The gated `wecom_cli` tool already registered on this Agent. */
  officeToolRegistered: boolean
  /** Approval answerer already registered on this Agent's context. */
  approvalRelayInstalled: boolean
  /** 本轮对话内派出过审批卡片：结束时先收尾流式消息，再另起一条发最终回复。 */
  approvalDuringTurn: boolean
  /** 本状态槽是 `/s` 钉住的会话（可能就是 GUI 正在用的那个）：跳过会改到它的副作用。 */
  pinned?: boolean
  queue: Promise<unknown>
  lastActivity: string
  activityClearAt: number
  lastToolByCallId: Map<string, string>
  /** Raw tool arguments by call id, kept only until the approval prompt shows them. */
  toolArgsByCallId: Map<string, string>
  modelStreamPhase: 'idle' | 'reasoning' | 'outputting'
  streamStatusTick: number
}

/** Placeholder Map value so later messages on the same key share one queue. */
function emptyChatState(): ChatState {
  return {
    office: false,
    wecomPromptInstalled: false,
    officeSkillsRegistered: false,
    officeToolRegistered: false,
    approvalRelayInstalled: false,
    approvalDuringTurn: false,
    queue: Promise.resolve(),
    lastActivity: '',
    activityClearAt: 0,
    lastToolByCallId: new Map(),
    toolArgsByCallId: new Map(),
    modelStreamPhase: 'idle',
    streamStatusTick: 0,
  }
}

/** Duck-typed Connection RPC result (no apiproxy import). */
type SkillsRpcResult =
  | { ok: true; value: InstallWecomSkillsResult }
  | { ok: false; error: { code: 'internal' | 'cancelled'; message: string; details: Record<string, never> } }

/** Optional Host Connection used by the Settings install button. */
interface HostConnectionRpc {
  handle(
    channel: string,
    handler: (endpoint: string, payload: unknown, signal: AbortSignal) => Promise<SkillsRpcResult>,
    options: { authority: 'loopback' },
  ): () => Promise<void>
}

interface DefaultModel {
  currentSelection(): ModelSelection
}

/** Durable image reference returned by the attachment service. */
interface ImageAttachmentRef {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
  name?: string
}

/** The read/write face of `ctx.attachments` this bridge needs (optional service). */
interface AttachmentStore {
  saveImage(input: {
    data: Uint8Array
    mediaType: string
    name?: string
  }): Promise<ImageAttachmentRef>
}

/** The model-capability query this bridge needs (optional service). */
interface LlmService {
  resolveModelInfo(provider: string, model: string): Promise<{ inputModalities?: readonly string[] }>
}

/** One inbound image whose download already started in the event callback. */
interface InboundImage {
  /** `ws.downloadFile` promise; awaited inside the session queue, not before. */
  download: Promise<{ buffer: Buffer; filename?: string }>
}

/** Prompt content the bridge builds for one inbound message. */
type InboundContent =
  | { type: 'text'; text: string }
  | { type: 'image'; attachment: ImageAttachmentRef }

interface AgentRegistry {
  get(id: ReturnType<typeof SessionId>): LiveAgent | undefined
  create(options: {
    sessionId: ReturnType<typeof SessionId>
    meta?: { cwd?: string; agentPreset?: string }
    agentOptions?: { provider: string; model: string }
    setup?: (agentCtx: Context) => void | Promise<void>
  }): Promise<{ agent: LiveAgent }>
  resume(options: {
    resumeSessionId: ReturnType<typeof SessionId>
    agentOptions?: { provider: string; model: string }
    setup?: (agentCtx: Context) => void | Promise<void>
  }): Promise<{ agent: LiveAgent }>
}

interface SessionPersistence {
  /** DSH 返回 `{ header, revision, … }` 快照；旧形状是扁平 header，由归一化兼容。 */
  list(): Promise<readonly (PersistedSessionHeader | PersistedSessionSnapshotLike)[]>
}

interface WorkspaceRegistry {
  readonly archivedSessionIds: readonly string[]
  /** 0.4+：工作区目录所在环境表；0.3 及更早没有这个服务。 */
  readonly environments?: WorkspaceEnvironmentsLike
  /**
   * Create or reuse the workspace record for an existing directory. The registry
   * canonicalizes the path, so repeated calls for the same directory reuse the
   * existing record instead of creating duplicates.
   */
  create(path: string, title?: string): Promise<WorkspaceEntity>
  /** Every workspace in durable display order (the `/ws` list order). */
  list(): WorkspaceEntity[]
  /** Look one workspace up by its stable id. */
  get(id: string): WorkspaceEntity | undefined
  /** Resolve an existing directory to its workspace without creating one. */
  resolveByPath(path: string): Promise<WorkspaceEntity | undefined>
}

/**
 * The workspace-record operations this bridge needs: the `/ws` listing, and
 * folding a session into its workspace group. Sessions this plugin creates
 * start out ungrouped otherwise — `agents.create()` / `agents.resume()`
 * register the session with the client store (so the sidebar *lists* it) but
 * never touch the workspace ledger the sidebar *groups* by, which is why every
 * WeCom window used to land under 「未分组」.
 */
interface WorkspaceEntity {
  /** Stable record id (generated uuid; fallback bindings use `path:<dir>`). */
  readonly id: string
  /** ≤ 0.3.x：记录自带规范目录；0.4 起目录改由默认环境提供。 */
  readonly path?: string
  /** 0.4+：默认环境 id，经 `registry.environments.mainDirectory()` 解析目录。 */
  readonly defaultEnvironmentId?: string
  /** Display title. */
  readonly title: string
  /** Header-validated sessions this workspace already groups. */
  readonly sessionIds: readonly string[]
  attachSession(sessionId: SessionId): Promise<void>
  /** ≤ 0.3.x 的目录检查；0.4 移除后由文件系统检查兜底。 */
  status?(): Promise<'ok' | 'missing-dir'>
}

/** Persisted shape of `$DSH_HOME/dsh-im-bridge/workspace-bindings.json`. */
interface StoredWorkspaceBindings {
  version: number
  windows: Record<string, WorkspaceBinding>
  /** 可选：每个窗口 `/s` 钉住的会话；旧文件没有该字段照常可读。 */
  sessions?: Record<string, StoredSessionPin>
}

/** 一个窗口 `/s` 钉住的会话：id + 回复里展示的标题与路径。 */
interface StoredSessionPin {
  sessionId: string
  title: string
  path: string
}

interface SessionStore {
  flush(session: LiveAgent['session']): Promise<void>
  /** 活跃会话（`/s` 列表的数据源）。 */
  list(): readonly TitledSession[]
}

interface SessionTitleSnapshot {
  title: string
  source: { kind: string }
}

interface SessionTitleService {
  /** 参数并上 `TitledSession`：`/s list` 拿到的是 `sessions.list()` 的元素。 */
  get(session: LiveAgent['session'] | TitledSession): SessionTitleSnapshot | undefined
  refresh(session: LiveAgent['session']): Promise<unknown>
}

interface TitledSession {
  id: string
  snapshotEvents(): readonly LoggedEvent[]
  append(type: 'session/title', data: {
    title: string
    messageSeqs: number[]
    source: unknown
  }): void
  /** 会话头：cwd、子代理来源与委派深度（`/s` 的子代理判定用）。 */
  header?: { cwd?: string; origin?: string; delegationDepth?: number }
}

interface SessionTitleEventData {
  title?: string
  messageSeqs?: number[]
  source?: { kind?: string }
}

interface AgentPresets {
  resolve(id: string): Promise<{ id: string }>
  mount(agentCtx: Context, id: string): Promise<unknown>
}

interface SystemPromptService extends PromptVariableRegistry {
  section(entry: { name: string; order: number; text: () => string }): unknown
}

/** Caller-bound prompt registry on an Agent context (not a raw `get()` result). */
interface PromptHost {
  get(name: string): unknown
  systemPrompt?: SystemPromptService
}

/** The read face persona / locale resolution needs. */
interface SettingsReader {
  get(ns: string): unknown
}

/** Settings service face this bridge reads. Forms come from the volatile Config schema. */
interface SettingsForms {
  configure(presentation: { auto?: boolean }, owner: Context['fiber']): () => void
  describe(): ReadonlyArray<{ ns: string; value: unknown }>
}

interface LoaderTree {
  await(): Promise<void>
}

interface WecomFrame {
  body?: {
    text?: { content?: string }
    image?: { url?: string; aeskey?: string }
    sender?: { userid?: string }
    from?: { userid?: string }
    userid?: string
    chatid?: string
    chattype?: string | number
    /** Template-card click payload (`event.template_card_event`). */
    event?: {
      eventtype?: string
      /** 兼容旧结构：有的通道把 key 直接放在 event 上。 */
      event_key?: string
      task_id?: string
      /** 企微实际下发的结构：key/task_id 嵌在这一层里。 */
      template_card_event?: { card_type?: string; event_key?: string; task_id?: string }
    }
  }
}

interface WecomClient {
  replyStream(frame: unknown, streamId: string, content: string, finish: boolean): Promise<unknown>
  replyWelcome(frame: unknown, payload: { msgtype: string; text: { content: string } }): Promise<unknown>
  /** Download and AES-decrypt one inbound media file (the URL lives for five minutes). */
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>
  uploadMedia(
    fileBuffer: Buffer,
    options: { type: string; filename: string },
  ): Promise<{ media_id?: string; mediaId?: string }>
  sendMediaMessage(chatid: string, mediaType: string, mediaId: string): Promise<unknown>
  /** Proactive push (approval cards); independent of the inbound frame. */
  sendMessage(chatid: string, body: { msgtype: string; [key: string]: unknown }): Promise<unknown>
  /** 用点击事件的帧替换卡片内容（企微要求 5 秒内）。 */
  updateTemplateCard(frame: unknown, templateCard: Record<string, unknown>): Promise<unknown>
  connect(): void
  close?(): void
  on(event: string, handler: (...args: never[]) => void): void
}

/**
 * 把任意异常压成一行可读文本。
 *
 * 企微 SDK 拒收卡片时抛出的是普通对象（errcode/errmsg），直接拼接会变成
 * `[object Object]`，日志里什么都看不到。
 * @param error - 捕获到的任意值。
 * @returns 一行描述，最长 300 字。
 */
function describeError(error: unknown): string {
  let text: string
  if (error instanceof Error) {
    text = `${error.name}: ${error.message}`
  } else if (error !== null && typeof error === 'object') {
    try {
      text = JSON.stringify(error)
    } catch {
      text = Object.prototype.toString.call(error)
    }
  } else {
    text = String(error)
  }
  return text.length > 300 ? `${text.slice(0, 300)}…` : text
}

/** Duck-typed approval request (the host service owns the real type). */
interface ApprovalRequestLike {
  agent: unknown
  toolName: string
  callId?: string
  reason?: string
  displayReason?: Record<string, string>
  signal?: AbortSignal
}

/** Join assistant text from one turn starting at `firstSeq`. */
function summarize(events: readonly LoggedEvent[], firstSeq: number): { text: string; reason: unknown } {
  let started = false
  let text = ''
  let reason: unknown
  for (const event of events) {
    if (event.seq < firstSeq) continue
    if (event.type === 'turn/start') { started = true; continue }
    if (!started) continue
    if (event.type === 'assistant/message') {
      const message = (event.data as AssistantMessageData).message
      const joined = (message?.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text ?? '')
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = (event.data as { reason?: unknown }).reason
  }
  return { text, reason }
}

/**
 * Payload of the log's last `session/title` event — the title in force now.
 * @param session - live session whose log to fold.
 * @returns the payload, or undefined when the session has no title event.
 */
function latestTitleData(session: TitledSession): SessionTitleEventData | undefined {
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.type === 'session/title') return event.data as SessionTitleEventData
  }
  return undefined
}

/** Read Host `locale.preference`; missing or unknown falls back to `zh`. */
function readLocalePreference(settings: SettingsReader | undefined): 'zh' | 'en' {
  if (settings === undefined) return 'zh'
  try {
    const section = settings.get(LOCALE_SETTINGS_NS)
    const pref = section && typeof section === 'object' && 'preference' in section
      ? (section as { preference?: unknown }).preference
      : undefined
    return pref === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

/** Strip leading `#` comment lines from a built-in persona file. */
function stripLeadingHashComments(text: string): string {
  const lines = text.split(/\r?\n/)
  let i = 0
  while (i < lines.length && /^\s*#/.test(lines[i] ?? '')) i++
  while (i < lines.length && (lines[i] ?? '').trim() === '') i++
  return lines.slice(i).join('\n')
}

/** Resolve persona: personaFile → persona string → built-in locale file. */
function resolvePersona(config: Config, settings: SettingsReader | undefined): string {
  if (config.personaFile) {
    try {
      return readFileSync(config.personaFile, 'utf8')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[im-bridge] 读取 personaFile 失败: ${message}`)
    }
  }
  if (config.persona !== '') return config.persona
  const file = readLocalePreference(settings) === 'en' ? DEFAULT_PERSONA_EN : DEFAULT_PERSONA_ZH
  try {
    return stripLeadingHashComments(readFileSync(file, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`[im-bridge] 读取默认人设失败: ${message}`)
    return ''
  }
}

/**
 * Resolve the model for a new WeCom chat session. Both provider and model must be
 * non-empty to override; otherwise fall back to agent-default-model.
 */
/** `agents.create/resume` 的 agentOptions 形状（跟着当前安装的 dsh 类型走）。 */
type AgentOptionsForCreate = Parameters<AgentRegistry['create']>[0]['agentOptions']

/**
 * 按 dsh 版本线分流 `installModelSelection` 的调用方式（issue #299）。
 *
 * - **0.2.1-rc.x**：`installModelSelection(ctx, selection)` 的第二参数是「真的在路由」——
 *   它 hook `system-prompt/assemble` 与 `agent/request`，把 provider/model/reasoningEffort
 *   下发给每次请求；少传就会退回默认模型。
 * - **0.2.2-rc.1+**：签名变成 `installModelSelection(ctx)`，只负责「模型切换提示」，
 *   路由改由 `agentOptions` 承担；多传的实参被静默忽略（这正是 `reasoningEffort`
 *   曾静默失效的原因）。
 *
 * 两条线的差别只在 arity，所以按 `install.length` 分流即可，一次源码同时支持。
 * @param ctx agent 上下文。
 * @param install 官方 `installModelSelection`（两种签名都接受）。
 * @param selection 当前选择（仅在两参数线上使用）。
 */
export function needsSelectionArg(install: { length: number }): boolean {
  return install.length >= 2
}

/**
 * 同上，但返回走的是哪条线——调用方不必再判一次 arity（单一真源，issue #299 review）。
 * @param ctx agent 上下文。
 * @param install 官方 `installModelSelection`。
 * @param selection 当前选择。
 * @returns `'legacy'`（两参数线）或 `'modern'`（一参数线）。
 */
export function installSelectionCompat(
  ctx: Context,
  install: (ctx: Context, selection?: { current: ModelSelection; assembled?: ModelSelection }) => void,
  selection: ModelSelection,
): 'legacy' | 'modern' {
  if (needsSelectionArg(install)) {
    install(ctx, { current: selection, assembled: undefined })
    return 'legacy'
  }
  install(ctx)
  return 'modern'
}

/**
 * 组装 `agents.create/resume` 的 agentOptions。
 *
 * `reasoningEffort` 只在「一参数线」展开：老版本（≤0.2.1-rc.x）的 `AgentOptions` 没有这个字段，
 * 而那条线的路由本来就走 `installModelSelection` 的第二个参数（issue #299）。
 * @param selection 当前选择。
 * @param withEffort 是否下发 `reasoningEffort`（即一参数线）。
 * @returns 可直接交给 `agents.create/resume` 的 agentOptions。
 */
export function buildAgentOptions(
  selection: ModelSelection,
  withEffort: boolean,
): AgentOptionsForCreate {
  return {
    provider: selection.provider,
    model: selection.model,
    ...(withEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
  } as AgentOptionsForCreate
}

function resolveSelection(
  config: Config,
  defaultModel: DefaultModel,
): ModelSelection {
  const provider = config.provider.trim()
  const model = config.model.trim()
  if (provider !== '' && model !== '') {
    const effort = config.reasoningEffort.trim()
    return effort === ''
      ? { provider, model }
      : { provider, model, reasoningEffort: ReasoningEffortId(effort) }
  }
  if (provider !== '' || model !== '') {
    console.warn('[im-bridge] provider/model 需同时填写才覆盖企微模型, 已回退 agent-default-model。')
  }
  return defaultModel.currentSelection()
}

/**
 * Read a Host service this bridge cannot run without.
 * @param ctx - host plugin context.
 * @param name - service name in the global service store.
 * @returns the service value.
 * @throws when the composition does not provide the service.
 */
function requireService<T>(ctx: Context, name: string): T {
  const service = ctx.get(name) as T | undefined
  if (service === undefined) throw new Error(`im-bridge: 需要 ${name} 服务`)
  return service
}

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/**
 * Read a volatile config reference down to the plain section the bridge uses.
 * @param value - schema output, either a plain section or a volatile reference.
 * @returns the current plain section.
 */
function unwrapConfig(value: unknown): Config {
  if (value !== null && typeof value === 'object' && VOLATILE_WRITE in value && 'get' in value) {
    const read = (value as { get?: unknown }).get
    if (typeof read === 'function') return unwrapConfig(read.call(value))
  }
  return value as Config
}

/**
 * 插件 fiber 是否已失活：`uid` 被清空（DISPOSED）或正在卸载（UNLOADING）。
 *
 * `apply` 的启动续段是一个游离的 async 块，不受 cordis 生命周期约束：启动失败
 * （端口被占等）或热重载把 fiber 失活后，它仍会继续往下跑，此时 `ctx.on` /
 * `ctx.effect` 会抛 `CordisError('INACTIVE_EFFECT')`——在游离续段里它变成
 * unhandled rejection → dsh `fatal load failure`，一个插件没起来把整个进程带崩
 * （issue #294）。
 * @param ctx - 插件上下文。
 * @returns 已失活返回 true。
 */
export function isFiberInactive(ctx: Context): boolean {
  const fiber: { uid?: number | null, state?: number } | undefined = ctx.fiber
  if (fiber === undefined) return false
  if (fiber.uid === null) return true
  // 5 = `FiberState.UNLOADING`：uid 还在，但 cordis 已经拒绝新的 effect 注册。
  return fiber.state === 5
}

/**
 * 在插件上下文上执行一次 effect 注册（`ctx.on` / `ctx.effect`），fiber 已失活时
 * 跳过而不是抛出。
 *
 * 只吞 `INACTIVE_EFFECT`：注册动作自身的其它错误必须原样上抛，不能被这里遮住。
 * @param ctx - 插件上下文。
 * @param label - 被跳过时写进日志的注册标签。
 * @param run - 实际的注册动作。
 * @returns 注册动作的返回值；因失活被跳过时为 undefined。
 * @throws 注册动作抛出的、非 `INACTIVE_EFFECT` 的错误。
 */
export function guardInactiveEffect<T>(ctx: Context, label: string, run: () => T): T | undefined {
  if (isFiberInactive(ctx)) {
    console.warn(`[im-bridge] 插件上下文已失活，跳过注册: ${label}`)
    return undefined
  }
  try {
    return run()
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'INACTIVE_EFFECT') throw error
    console.warn(`[im-bridge] 插件上下文已失活，跳过注册: ${label}`)
    return undefined
  }
}

/**
 * Mount the WeCom bridge: settings namespace, then a deferred WebSocket after Loader settle.
 * @param ctx - host plugin context.
 * @param config - composition entry used as the settings `base` layer.
 */
export function apply(ctx: Context, config: Config): void {
  const agents = requireService<AgentRegistry>(ctx, 'agents')
  const sessions = requireService<SessionStore>(ctx, 'sessions')
  const defaultModel = requireService<DefaultModel>(ctx, 'agentDefaultModel')

  let settings: SettingsReader | undefined
  ctx.inject(['settings'], (settingsCtx) => {
    const forms = settingsCtx.get('settings') as SettingsForms | undefined
    // Hide the generated page; the browser half registers the WeCom card.
    const disposeAuto = forms?.configure({ auto: false }, ctx.fiber)
    settings = {
      get(ns: string) {
        return forms?.describe().find(row => row.ns === ns)?.value
      },
    }
    settingsCtx.effect(() => () => {
      disposeAuto?.()
      settings = undefined
    }, 'im-bridge: settings reader')
  })
  const cfg = (): Config => unwrapConfig(config)

  /**
   * 启动续段在一个 `await` 之后发现插件 fiber 已失活：记一条 warn 并中止整个
   * 续段。只跳过注册不够——后面还会建企微 WebSocket，失活的插件不该再起连接。
   * @param where - 检查点位置，写进日志。
   * @returns 已失活返回 true，调用方应立即 `return`。
   */
  function abortIfInactive(where: string): boolean {
    if (!isFiberInactive(ctx)) return false
    console.warn(`[im-bridge] 插件上下文已失活，中止启动（${where}）`)
    return true
  }

  const chats = new Map<string, ChatState>()
  /** 钉住会话的串行队列：按会话 id 归并，多个窗口钉同一会话时共用一条。 */
  const sessionQueues = new Map<string, Promise<unknown>>()

  /**
   * 只落在网页 GUI 的待审批：该会话没有对应的企微聊天窗口，卡片只在浏览器里弹。
   * 钉住这种会话时企微消息会排在阻塞的回合后面，所以入队前先提示用户（issue #395）。
   */
  const pendingGuiApprovals = new Map<string, { toolName: string; at: number }>()
  /** 提示节流：同一窗口 60 秒内只提示一次，避免连续发消息刷屏。 */
  const pendingHintAt = new Map<string, number>()

  // ---- 多工作区（`/ws` 列表与切换）-------------------------------------
  /** 每个企微窗口当前绑定的工作区，重启后从磁盘恢复。 */
  const windowWorkspaces = new Map<string, WorkspaceBinding>()
  /** 每个企微窗口 `/s` 钉住的会话，重启后从磁盘恢复。 */
  const windowSessions = new Map<string, StoredSessionPin>()
  /** 每个企微窗口上一次 `/s` 列表的完整会话 id 顺序，`/s <序号>` 按它取值（仅内存）。 */
  const lastSessionLists = new Map<string, { ids: string[]; page: number }>()
  /** 配置默认工作区在 registry 中的记录；初始化期间解析。 */
  let defaultBinding: WorkspaceBinding | undefined
  /** 兜底绑定的重试时刻：registry 曾失败时按节流继续升级。 */
  let defaultBindingRetryAt = 0

  /** 读工作区服务：可选依赖，用 `ctx.get` 而不是 `inject`。 */
  function workspaceRegistry(): WorkspaceRegistry | undefined {
    return ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined
  }

  /** 读一条记录的规范目录：0.3 及更早看 `path`，0.4+ 看默认环境。 */
  function entityPath(
    registry: WorkspaceRegistry | undefined,
    entity: Pick<WorkspaceEntity, 'path' | 'defaultEnvironmentId'>,
  ): string | undefined {
    return workspaceDirectory(entity, registry?.environments)
  }

  /** 把 registry 记录转成窗口绑定；读不到目录时抛错，由调用方的兜底接住。 */
  function bindingFromEntity(
    registry: WorkspaceRegistry | undefined,
    entity: WorkspaceEntityLike | WorkspaceEntity,
  ): WorkspaceBinding {
    const path = entityPath(registry, entity)
    if (path === undefined) {
      throw new Error(`无法读取工作区 ${entity.id} 的目录（workspace 记录契约不匹配）`)
    }
    return { id: entity.id, path, title: entity.title }
  }

  /** `/ws` 选择器/列表用的条目：把目录解析成 0.3 时代的结构形状。 */
  function routerEntries(registry: WorkspaceRegistry): WorkspaceEntityLike[] {
    const entries: WorkspaceEntityLike[] = []
    for (const entity of registry.list()) {
      const path = entityPath(registry, entity)
      if (path === undefined) continue
      entries.push({ id: entity.id, path, title: entity.title, sessionIds: entity.sessionIds })
    }
    return entries
  }

  /** 0.4 起目录是否存在由插件自己检查。 */
  function isDirectoryPath(path: string): boolean {
    try {
      return existsSync(path) && statSync(path).isDirectory()
    } catch {
      return false
    }
  }

  /** 工作区目录状态：legacy 有 `status()` 就用它，否则检查解析出的目录。 */
  function entityStatus(
    entity: { status?(): Promise<'ok' | 'missing-dir'> } | undefined,
    path: string | undefined,
  ): Promise<'ok' | 'missing-dir'> {
    return workspaceDirectoryStatus(entity ?? {}, path, isDirectoryPath)
  }

  /**
   * registry 不可用时的路径绑定：id 退化为 `path:<dir>`，仍能把新会话开到
   * 正确目录，只是没有跨进程的稳定记录 id。
   */
  function fallbackBinding(path: string): WorkspaceBinding {
    return { id: `path:${path}`, path, title: basename(path) || path }
  }

  /** 默认工作区（初始化前退化为 `cfg().workspace` 的路径绑定）。 */
  function currentDefaultBinding(): WorkspaceBinding {
    return defaultBinding ?? fallbackBinding(cfg().workspace)
  }

  /** 绑定是否仍是 `path:` 兜底（registry 没拿到记录 id），需要继续升级。 */
  function isFallbackBinding(binding: WorkspaceBinding): boolean {
    return binding.id.startsWith('path:')
  }

  /** 展开 `~` / `~/…`（企微里贴的路径常用），其余原样返回。 */
  function expandUserPath(input: string): string {
    if (input === '~') return homedir()
    if (input.startsWith('~/')) return join(homedir(), input.slice(2))
    return input
  }

  /**
   * 判断两串路径是否指向同一目录：先比字符串，再用 realpath 兜底，
   * 这样默认 workspace 经由 symlink 拼写时仍能匹配 registry 的规范路径。
   */
  function sameWorkspacePath(left: string, right: string): boolean {
    if (left === right) return true
    try {
      return realpathSync(left) === realpathSync(right)
    } catch {
      return false
    }
  }

  /**
   * 解析（缺失则登记）`cfg().workspace` 对应的记录，作为默认工作区。
   *
   * 只有 registry 记录才算最终结果：registry 暂时不可用或调用失败时先用
   * `path:` 兜底（消息照常收发），随后由 `activeBindingFor` 的节流重试继续
   * 升级 —— 一次启动期的瞬时失败不会让默认绑定永久降级。
   */
  async function ensureDefaultBinding(): Promise<WorkspaceBinding> {
    const path = cfg().workspace
    if (
      defaultBinding !== undefined
      && !isFallbackBinding(defaultBinding)
      && sameWorkspacePath(defaultBinding.path, path)
    ) {
      return defaultBinding
    }
    const registry = workspaceRegistry()
    if (registry === undefined) {
      defaultBinding ??= fallbackBinding(path)
      return defaultBinding
    }
    try {
      const existing = await registry.resolveByPath(path)
      if (existing !== undefined) {
        defaultBinding = bindingFromEntity(registry, existing)
        return defaultBinding
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 解析默认工作区失败: ${message}`)
    }
    try {
      defaultBinding = bindingFromEntity(registry, await registry.create(path))
      return defaultBinding
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 登记默认工作区失败（先用路径兜底）: ${message}`)
    }
    defaultBinding ??= fallbackBinding(path)
    return defaultBinding
  }

  /** `$DSH_HOME/dsh-im-bridge/workspace-bindings.json`；`DSH_HOME` 为空用 `~/.dsh`。 */
  function workspaceBindingsFile(): string {
    const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
    return join(home, 'dsh-im-bridge', 'workspace-bindings.json')
  }

  /** 读取窗口绑定；文件缺失或损坏都不致命。 */
  function loadWorkspaceBindings(): void {
    const file = workspaceBindingsFile()
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      return
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredWorkspaceBindings> | null
      if (parsed === null || typeof parsed !== 'object') return
      if (parsed.version !== 1) {
        // 静默丢弃会让用户以为绑定“自己没了”，下一次保存还会覆盖原文件。
        console.warn(
          `[im-bridge] ${file} 版本不兼容（${String(parsed.version)}），本次忽略；下次保存会覆盖它`,
        )
        return
      }
      const windows = parsed.windows
      if (windows === null || typeof windows !== 'object') {
        console.warn(`[im-bridge] ${file} 缺少 windows 字段，本次忽略`)
        return
      }
      for (const [key, value] of Object.entries(windows)) {
        if (value === null || typeof value !== 'object') continue
        const { id, path, title } = value as Partial<WorkspaceBinding>
        if (typeof id !== 'string' || typeof path !== 'string' || typeof title !== 'string') continue
        if (id === '' || path === '') continue
        windowWorkspaces.set(key, { id, path, title })
      }
      // sessions 是可选段：结构不对只丢这一段，不能把 windows 一起丢掉。
      const sessionPins: unknown = parsed.sessions
      if (sessionPins !== undefined) {
        if (sessionPins === null || typeof sessionPins !== 'object') {
          console.warn(`[im-bridge] ${file} 的 sessions 字段结构不对，本次忽略该段`)
        } else {
          for (const [key, value] of Object.entries(sessionPins as Record<string, unknown>)) {
            if (value === null || typeof value !== 'object') {
              console.warn(`[im-bridge] ${file} sessions.${key} 结构不对，已跳过`)
              continue
            }
            const { sessionId, title, path } = value as Partial<StoredSessionPin>
            if (
              typeof sessionId !== 'string' ||
              sessionId === '' ||
              typeof title !== 'string' ||
              typeof path !== 'string'
            ) {
              console.warn(`[im-bridge] ${file} sessions.${key} 结构不对，已跳过`)
              continue
            }
            windowSessions.set(key, { sessionId, title, path })
          }
        }
      }
      if (windowWorkspaces.size > 0) {
        console.log(`[im-bridge] 已恢复 ${String(windowWorkspaces.size)} 个工作区绑定`)
      }
      if (windowSessions.size > 0) {
        console.log(`[im-bridge] 已恢复 ${String(windowSessions.size)} 个会话绑定`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 读取 workspace-bindings.json 失败: ${message}`)
    }
  }

  /** 原子写回窗口绑定（tmp + rename）。 */
  function saveWorkspaceBindings(): void {
    const file = workspaceBindingsFile()
    const payload: StoredWorkspaceBindings = {
      version: 1,
      windows: Object.fromEntries([...windowWorkspaces.entries()]),
      sessions: Object.fromEntries([...windowSessions.entries()]),
    }
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(tmp, file)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 保存 workspace-bindings.json 失败: ${message}`)
    }
  }

  /**
   * 窗口当前生效的工作区：有绑定且 registry 仍认识该记录就用绑定，
   * 否则清掉失效绑定并回退默认工作区。
   */
  function activeBindingFor(windowKey: string): WorkspaceBinding {
    // registry 尚未就绪、或默认绑定还只是 `path:` 兜底时，按节流继续升级。
    const needsDefaultUpgrade = defaultBinding === undefined || isFallbackBinding(defaultBinding)
    if (needsDefaultUpgrade && workspaceRegistry() !== undefined) {
      const now = Date.now()
      if (now - defaultBindingRetryAt >= DEFAULT_BINDING_RETRY_MS) {
        defaultBindingRetryAt = now
        void ensureDefaultBinding()
      }
    }
    const saved = windowWorkspaces.get(windowKey)
    if (saved === undefined) return currentDefaultBinding()
    const registry = workspaceRegistry()
    if (registry === undefined) return saved
    try {
      const entity = registry.get(saved.id)
      if (entity !== undefined) return bindingFromEntity(registry, entity)
      // id 找不到时先按路径再找一次（与 init 的恢复同款），
      // 只有路径也无归属才放弃绑定，避免一次记录变更就永久丢窗口设置。
      const byPath = registry.list().find((entry) => {
        const entryDir = entityPath(registry, entry)
        return entryDir !== undefined && sameWorkspacePath(entryDir, saved.path)
      })
      if (byPath !== undefined) {
        const recovered = bindingFromEntity(registry, byPath)
        windowWorkspaces.set(windowKey, recovered)
        saveWorkspaceBindings()
        console.log(`[im-bridge] 窗口 ${windowKey} 的工作区 id 已变更，按路径恢复为 ${recovered.path}`)
        return recovered
      }
      windowWorkspaces.delete(windowKey)
      saveWorkspaceBindings()
      console.log(`[im-bridge] 窗口 ${windowKey} 的工作区记录已失效，回退默认工作区`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 校验工作区绑定失败（${windowKey}）: ${message}`)
      return saved
    }
    return currentDefaultBinding()
  }

  /** 窗口当前 `/s` 钉住的会话；没有绑定返回 undefined。 */
  function activePinFor(windowKey: string): StoredSessionPin | undefined {
    return windowSessions.get(windowKey)
  }

  /** `workspaceAllowFrom` 为空表示允许所有已授权发送者切换。 */
  function canManageWorkspace(sender: string): boolean {
    const allowFrom = cfg().workspaceAllowFrom
    return allowFrom.length === 0 || allowFrom.includes(sender)
  }

  /**
   * 启动时初始化工作区状态：恢复窗口绑定 → 解析默认工作区 → 清理 registry
   * 中已消失的记录。在 Loader 结束、WebSocket 连接之前调用，保证第一条
   * 入站消息就能确定归属。
   */
  async function initWorkspaceBindings(): Promise<void> {
    loadWorkspaceBindings()
    try {
      await ensureDefaultBinding()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 默认工作区初始化失败: ${message}`)
    }
    const registry = workspaceRegistry()
    if (registry === undefined) {
      console.warn('[im-bridge] workspaceRegistry 不可用，/ws 列表与切换降级为路径绑定')
      return
    }
    let dirty = false
    for (const [key, saved] of [...windowWorkspaces.entries()]) {
      // `get` 与 `resolveByPath` 各自兜底：前者失败也必须继续按路径找一次，
      // 否则一次瞬时异常就跳过恢复、把绑定删掉。
      let entity: WorkspaceEntity | undefined
      try {
        entity = registry.get(saved.id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 读取工作区记录失败（${key}）: ${message}`)
      }
      if (entity !== undefined) {
        const fresh = bindingFromEntity(registry, entity)
        if (fresh.path !== saved.path || fresh.title !== saved.title) {
          windowWorkspaces.set(key, fresh)
          dirty = true
        }
        continue
      }
      try {
        const byPath = await registry.resolveByPath(saved.path)
        if (byPath !== undefined) {
          windowWorkspaces.set(key, bindingFromEntity(registry, byPath))
          dirty = true
          continue
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 按路径恢复工作区绑定失败（${key}）: ${message}`)
        continue
      }
      windowWorkspaces.delete(key)
      dirty = true
      console.log(`[im-bridge] 窗口 ${key} 的工作区已不存在，回退默认工作区`)
    }
    if (dirty) saveWorkspaceBindings()
    const current = currentDefaultBinding()
    console.log(`[im-bridge] 默认工作区: ${current.title} (${current.path})`)
  }

  let wecomCliReady = false
  let officeSkills: WecomSkill[] = []
  /** Launcher and credential directory the gated tool spawns with; set once wecom-cli is usable. */
  let officeCli: { binJs: string; configDir: string } | undefined

  /**
   * Install the office layer on one Agent: wecomcli-* skills and the gated
   * `wecom_cli` tool. Both register through the Agent's own context, so a group
   * chat or the GUI never sees them. Idempotent per Agent, and retried on each
   * inbound message because skills can arrive from the Settings button later.
   */
  function installOfficeLayer(agentCtx: Context, st: ChatState): void {
    // 钉住的会话可能是 GUI 正在用的那个：office 技能与工具不往它上面装。
    if (st.pinned) return
    if (!wecomCliReady) return
    if (!shouldInjectWecomOfficeSkills(st.kind, st.office)) return
    if (!st.officeSkillsRegistered) {
      const count = registerWecomOfficeSkills(agentCtx, officeSkills)
      if (count > 0) {
        st.officeSkillsRegistered = true
        console.log(`[im-bridge] 已在该 Agent 注册 ${String(count)} 个 wecomcli-*`)
      }
    }
    if (st.officeToolRegistered || officeCli === undefined) return
    try {
      st.officeToolRegistered = registerWecomCliTool(agentCtx, officeCli.binJs, officeCli.configDir)
      if (st.officeToolRegistered) {
        console.log(`[im-bridge] 已在该 Agent 注册 ${WECOM_CLI_TOOL_NAME} 工具`)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`[im-bridge] 注册 ${WECOM_CLI_TOOL_NAME} 失败: ${message}`)
    }
  }

  ctx.inject(['connection'], (bound) => {
    const rpc = (bound.get('connection') as { rpc?: HostConnectionRpc } | undefined)?.rpc
    if (rpc === undefined) {
      console.warn(`[im-bridge] ${SKILLS_RPC_UNAVAILABLE_MESSAGE}`)
      return
    }
    bound.effect(
      () => rpc.handle(IM_BRIDGE_RPC_CHANNEL, async (endpoint, _payload, signal) => {
        if (endpoint !== INSTALL_SKILLS_ENDPOINT) {
          return {
            ok: false,
            error: { code: 'internal', message: `unknown endpoint ${endpoint}`, details: {} },
          }
        }
        if (signal.aborted) {
          return {
            ok: false,
            error: { code: 'cancelled', message: '安装已取消', details: {} },
          }
        }
        try {
          const dest = resolveSkillsDir(cfg().wecomCli.skillsDir, cfg().workspace)
          const result = await installOfficialWecomSkills(dest, { signal })
          officeSkills = loadWecomSkills(result.dest).filter(skill => skill.name.startsWith('wecomcli-'))
          for (const st of chats.values()) {
            if (st.agent === undefined) continue
            installOfficeLayer(st.agent.ctx, st)
          }
          console.log(`[im-bridge] 已安装 ${String(result.count)} 个 wecomcli-* 到 ${result.dest}`)
          return { ok: true, value: result }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          return { ok: false, error: { code: 'internal', message, details: {} } }
        }
      }, { authority: 'loopback' }),
      'im-bridge: wecomcli.installSkills',
    )
  })

  void (async () => {
    const loader = ctx.get('loader') as LoaderTree | undefined
    // 时间盒：loader 等待卡住时不能拖住 WebSocket 连接——先连企微，其余按需补齐。
    // 超时不抛错：消息通路优先，loader 只影响工作区登记的时机，后续由按需重试收尾。
    let loaderTimer: ReturnType<typeof setTimeout> | undefined
    const loaderTimeout = new Promise<void>((done) => {
      const timer = setTimeout(() => {
        console.warn('[im-bridge] 等待 loader 超时（10s），先连企微，其余按需补齐')
        done()
      }, 10000)
      timer.unref()
      loaderTimer = timer
    })
    await Promise.race([loader?.await(), loaderTimeout])
    // loader 先完成时清掉定时器，免得 10 秒后误报一条并不存在的超时。
    if (loaderTimer !== undefined) clearTimeout(loaderTimer)
    // 时间盒：registry 启动卡住时不能拖住 WebSocket 连接——消息通路优先，
    // 未完成的工作区初始化由首条消息的按节流重试继续收尾。
    const workspaceInit = initWorkspaceBindings().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      console.warn(`[im-bridge] 工作区初始化异常: ${message}`)
    })
    let workspaceTimer: ReturnType<typeof setTimeout> | undefined
    const workspaceInitTimeout = new Promise<void>((done) => {
      const timer = setTimeout(() => {
        console.warn('[im-bridge] 工作区初始化超时，改为按需完成（不阻塞消息收发）')
        done()
      }, 5000)
      timer.unref()
      workspaceTimer = timer
    })
    await Promise.race([workspaceInit, workspaceInitTimeout])
    // 工作区初始化先完成时清掉定时器，免得 5 秒后误报一条并不存在的超时。
    if (workspaceTimer !== undefined) clearTimeout(workspaceTimer)
    if (abortIfInactive('工作区初始化后')) return
    const { botId, secret } = cfg()
    if (!botId || !secret) {
      console.warn(
        '[im-bridge] 跳过启动: 缺少 botId/secret。请在 profile cordis.patch.yml 或 Settings → 插件配置中填写后重启。',
      )
      return
    }

    const wecomCli = cfg().wecomCli
    if (wecomCli.enabled) {
      const skillsDir = resolveSkillsDir(wecomCli.skillsDir, cfg().workspace)
      officeSkills = loadWecomSkills(skillsDir).filter(skill => skill.name.startsWith('wecomcli-'))
      const wecomcliCount = countWecomcliSkills(officeSkills)
      if (wecomcliCount === 0) {
        console.warn(
          `[im-bridge] 未找到 wecomcli-* skills（${skillsDir}）。${skillsInstallHint(skillsDir)}`,
        )
      } else {
        console.log(
          `[im-bridge] 已从 ${skillsDir} 加载 ${String(wecomcliCount)} 个 wecomcli-*，将在办公单聊 Agent 上注册`,
        )
      }
      const leakCount = countWorkspaceWecomcliLeaks(cfg().workspace)
      if (leakCount > 0) {
        console.warn(`[im-bridge] ${WORKSPACE_WECOMCLI_LEAK_MESSAGE}（${String(leakCount)}）`)
      }
      // Missing wecomcli-* only warns: chat and dsh web keep running without the office layer.
      if (wecomcliCount > 0) {
        if (!shouldEnableWecomCli(true, wecomCli.allowFrom)) {
          console.warn(`[im-bridge] ${ALLOW_FROM_REQUIRED_MESSAGE}`)
        } else {
          const binJs = resolveWecomBin()
          if (binJs === undefined) {
            console.warn('[im-bridge] 未找到 @wecom/cli 二进制，办公命令不可用。请确认插件依赖已安装。')
          } else {
            try {
              const ensured = tryEnsureConfigDir(resolveConfigDir(wecomCli.configDir, cfg().workspace))
              if (!ensured.ok) {
                console.warn(
                  `[im-bridge] wecom-cli 凭证目录不可用（${ensured.message}），已跳过办公层。dsh web 继续运行。`,
                )
              } else {
                const { dir: configDir } = ensured
                wecomCliReady = true
                officeCli = { binJs, configDir }
                console.log(`[im-bridge] wecom-cli 凭证目录: ${configDir}`)
                const pathResult = ensureOnPath()
                console.log(
                  `[im-bridge] PATH 上的 wecom-cli 已改为拒绝执行: ${pathResult.shimDir}${pathResult.shadowed ? '（已遮蔽另一个 wecom-cli）' : ''}`,
                )
                let status = await probeAuth(binJs, configDir)
                if (status === 'unauthorized') {
                  if ((await trySeedAuth(binJs, cfg().botId, cfg().secret, configDir)) === undefined) {
                    status = await probeAuth(binJs, configDir)
                  }
                }
                if (status === 'authorized') {
                  console.log('[im-bridge] wecom-cli 已授权')
                } else if (status === 'unauthorized') {
                  console.warn(
                    `[im-bridge] wecom-cli 未能用 botId/secret 完成授权。请在 host 上执行 ${authInitHint(configDir)}（输入同一套密钥，不要全局安装）。`,
                  )
                } else {
                  console.warn('[im-bridge] wecom-cli auth show 失败。')
                }
              }
            } catch (error) {
              wecomCliReady = false
              officeCli = undefined
              const message = error instanceof Error ? error.message : String(error)
              console.warn(
                `[im-bridge] wecom-cli 办公层初始化失败（${message}），已跳过。dsh web 继续运行。`,
              )
            }
          }
        }
      }
    }

    /**
     * Add the channel prefix to a title the Host generated. `session/event`
     * runs inside the append publication window, which refuses a reentrant
     * append, so the prefixed title goes out in a microtask and re-reads the
     * log first: an already prefixed tail (including the one this appends)
     * stops the chain.
     */
    function prefixWecomTitle(session: TitledSession, st: ChatState): void {
      // 钉住的会话标题归 GUI 管：加前缀会直接改到它，跳过。
      if (st.pinned) return
      const kind = st.kind
      if (kind === undefined) return
      queueMicrotask(() => {
        const data = latestTitleData(session)
        if (data === undefined) return
        // An explicit GUI rename is pinned on purpose; only automatic titles get labelled.
        if (data.source?.kind === 'user') return
        const raw = typeof data.title === 'string' ? data.title : ''
        const next = wecomDisplayTitle(kind, raw, kind === 'single' ? st.sender : undefined)
        if (next === raw) return
        const messageSeqs = Array.isArray(data.messageSeqs)
          ? data.messageSeqs.filter((seq) => typeof seq === 'number')
          : []
        // A non-user title must cite at least one user/message seq, or the
        // session-title invariant rejects the append.
        if (messageSeqs.length === 0) return
        try {
          session.append('session/title', {
            title: next,
            messageSeqs,
            source: data.source ?? { kind: 'fallback' },
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          console.error(`[im-bridge] 加标题前缀失败: ${message}`)
        }
      })
    }

    /**
     * Sessions the GUI archived. Archiving is the workspace registry's global
     * set, not session state, and it has no inverse: an archived session is
     * invisible in every list, so this plugin must stop writing to it.
     */
    function archivedSessions(): ReadonlySet<string> {
      const registry = ctx.get('workspaceRegistry') as WorkspaceRegistry | undefined
      if (registry === undefined) return new Set()
      try {
        return new Set(registry.archivedSessionIds)
      } catch (error) {
        // The getter throws until the registry finishes its own startup.
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 读归档会话失败: ${message}`)
        return new Set()
      }
    }

    /**
     * Fold a session into its workspace group, so the sidebar lists it under the
     * `binding` this message runs in instead of falling back to 「未分组」.
     * `registry.create` canonicalizes the directory first, so repeated calls
     * reuse one record; the attach itself validates the session header cwd
     * against that directory, which is why new sessions are created with
     * `meta.cwd = binding.path`.
     * Best-effort: a registry failure must not break the message path.
     */
    async function attachToWorkspace(sessionId: SessionId, binding: WorkspaceBinding): Promise<void> {
      const registry = workspaceRegistry()
      if (registry === undefined) return
      try {
        const workspace = await registry.create(binding.path)
        await workspace.attachSession(sessionId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 会话归入工作区失败（${binding.path}）: ${message}`)
      }
    }

    async function unpinLegacyWecomTitle(agent: LiveAgent): Promise<void> {
      const titles = ctx.get('sessionTitle') as SessionTitleService | undefined
      if (titles === undefined) return
      try {
        const snapshot = titles.get(agent.session)
        if (snapshot?.source?.kind !== 'user') return
        if (!isLegacyPinnedWecomTitle(snapshot.title)) return
        await titles.refresh(agent.session)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[im-bridge] 解开旧标题失败: ${message}`)
      }
    }

    /**
     * Register persona + wecom prompt on this Agent's layer, synchronously.
     * Must use `agentCtx.systemPrompt` (caller-bound). `inject()` without await
     * yields a microtask and can publish the Agent before the section exists;
     * `adopt` never re-runs setup.
     */
    function installWecomChannel(agentCtx: Context, st: ChatState, cwdOf: () => string): void {
      if (st.wecomPromptInstalled) return
      const host = agentCtx as Context & PromptHost
      if (host.get('systemPrompt') === undefined || host.systemPrompt === undefined) {
        console.warn('[im-bridge] 当前 Agent 没有 systemPrompt，企微提示词未注入')
        return
      }
      const prompt = host.systemPrompt
      // DSH ≥0.2.1 只注册 provider/model 两个提示词变量，内置 persona 与用户
      // personaFile 里的 `{{cwd}}` 会按严格模式抛错（unknown prompt variable）
      // → 整轮直接失败。这里在 Agent 作用域补注册，恢复文档承诺的占位符。
      registerPromptVariable(prompt, 'cwd', () => cwdOf())
      try {
        prompt.section({
          name: 'deployment:persona',
          order: 0,
          text: () => resolvePersona(cfg(), settings),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 人设段未覆盖（可能已由 preset 注册）: ${message}`)
      }
      try {
        prompt.section({
          name: 'channel:wecom-cli',
          order: 1,
          // Re-read per request: a group Agent is shared, and its sender —
          // hence `st.office` — changes message to message. Only an office
          // 1:1 gets the tool, so only it may get the office prompt.
          // Always inject: WeCom has no GUI even when wecomCli is off.
          text: () => wecomCliReady && shouldInjectWecomOfficeSkills(st.kind, st.office)
            ? WECOM_CLI_PROMPT
            : WECOM_CLI_NO_OFFICE_PROMPT,
        })
        console.log(
          `[im-bridge] 已注入企微提示词 office=${String(st.office)} kind=${st.kind ?? '?'}`,
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[im-bridge] 注入企微提示词失败: ${message}`)
      }
      st.wecomPromptInstalled = true
    }

    /**
     * Resolve (or create) the Agent behind one *window × workspace* pair.
     * `sessionKey` already carries the workspace suffix for non-default
     * bindings, so each workspace keeps its own independent session and
     * switching back resumes the old one.
     * `pin`（`/s` 钉住的会话）优先于一切：不走 `planWecomBind` 的 epoch 推演，
     * 只按字面 id adopt / resume，并跳过会改到 GUI 那个会话的副作用。
     */
    async function ensureAgent(
      ref: WecomSessionRef,
      binding: WorkspaceBinding,
      sessionKey: string,
      pin?: StoredSessionPin,
    ): Promise<ChatState> {
      let st = chats.get(sessionKey)
      if (st === undefined) {
        st = emptyChatState()
        chats.set(sessionKey, st)
      }
      st.kind = ref.kind
      // attach / attachToWorkspace 之前先置位：早返回路径与 office 层的
      // 内部守卫都只认这个标记，不再逐处传 pin。
      st.pinned = pin !== undefined
      if (st.agent !== undefined) {
        if (st.sessionId === undefined || !archivedSessions().has(st.sessionId)) {
          // Office access is decided per inbound sender, and skills can arrive
          // from the Settings button after this Agent was created.
          installOfficeLayer(st.agent.ctx, st)
          return st
        }
        console.log(`[im-bridge] 会话 ${st.sessionId} 已归档，改开新会话`)
        st.agent = undefined
        st.sessionId = undefined
        st.wecomPromptInstalled = false
        st.officeSkillsRegistered = false
        st.officeToolRegistered = false
      }

      const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
      const headers = persistedSessionHeaders(persistence === undefined ? [] : await persistence.list())

      let plan: WecomBindPlan
      let stored: PersistedSessionHeader | undefined
      if (pin !== undefined) {
        // 归档没有反向操作：继续钉着只会每条消息都失败，先把绑定解掉再报错。
        if (archivedSessions().has(pin.sessionId)) {
          windowSessions.delete(ref.key)
          saveWorkspaceBindings()
          throw new Error(`会话已归档，已解除绑定: ${pin.sessionId}`)
        }
        // 钉住的会话按字面 id 取：活着就 adopt，只在持久化里就 resume，
        // 两边都没有就报错——绝不 create，那会绕开用户绑定的会话。
        const pinnedLive = agents.get(SessionId(pin.sessionId)) !== undefined
        const pinnedStored = headers.some((header) => header.id === pin.sessionId)
        if (!pinnedLive && !pinnedStored) {
          throw new Error(`会话不存在: ${pin.sessionId}`)
        }
        plan = {
          sessionId: pin.sessionId,
          bind: pinnedLive ? 'adopt' : 'resume',
          epoch: 1,
        }
        // 钉住的绑定跨目录合法，取全量 header，不按当前 workspace 过滤。
        stored = headers.find((header) => header.id === pin.sessionId)
      } else {
        // The default binding keeps every header so the pre-workspace `wecom-*`
        // sessions resume untouched; any other binding only considers sessions
        // already created in its own directory, or a resume would drag an Agent
        // into the wrong cwd.
        const isDefault = sameWorkspacePath(binding.path, currentDefaultBinding().path)
        const ownedHeaders = isDefault
          ? headers
          : headers.filter((header) => header.cwd !== undefined && sameWorkspacePath(header.cwd, binding.path))
        plan = planWecomBind(sessionKey, {
          live: (id) => agents.get(SessionId(id)) !== undefined,
          stored: new Set(ownedHeaders.map((header) => header.id)),
          archived: archivedSessions(),
        })
        stored = ownedHeaders.find((header) => header.id === plan.sessionId)
      }
      const sessionId = SessionId(plan.sessionId)

      const attach = (agent: LiveAgent, how: 'adopt' | 'resume' | 'create'): void => {
        st.agent = agent
        st.sessionId = sessionId
        st.kind = ref.kind
        if (agent.ctx === undefined) {
          console.warn('[im-bridge] Agent 没有 ctx，无法注入企微提示词')
        } else {
          if (!st.pinned) {
            installWecomChannel(agent.ctx, st, () => agent.session.header?.cwd ?? stored?.cwd ?? binding.path)
            installOfficeLayer(agent.ctx, st)
          }
          // 审批事件按 Agent 作用域分发：注册在插件根上收不到，必须挂 Agent 自己的上下文。
          installApprovalRelay(agent.ctx, st)
        }
        void unpinLegacyWecomTitle(agent)
        const cwd = agent.session.header?.cwd ?? stored?.cwd
        // 钉住的绑定允许跨目录：cwd 对不上是合法场景，不告警。
        if (pin === undefined && cwd !== undefined && !sameWorkspacePath(cwd, binding.path)) {
          console.warn(
            `[im-bridge] 会话 ${sessionId} 仍使用存档目录 ${cwd}，当前 workspace=${binding.path}`,
          )
        }
        const epoch = plan.epoch > 1 ? ` 第${String(plan.epoch)}段` : ''
        console.log(
          `[im-bridge] 为 ${ref.key} @${binding.title} ${how}会话 ${sessionId}${epoch} userid=${ref.sender} chattype=${ref.kind} chatid=${ref.chatid ?? ''}`,
        )
        // Fire-and-forget: `attach` stays synchronous, and its three callers
        // (adopt / resume / create) must not wait on a ledger write.
        // 钉住的是 GUI 那条会话：不折进当前企微窗口的工作区分组。
        if (!st.pinned) void attachToWorkspace(sessionId, binding)
      }

      const live = agents.get(sessionId)
      if (plan.bind === 'adopt' && live !== undefined) {
        attach(live, 'adopt')
        return st
      }

      const selection = resolveSelection(cfg(), defaultModel)
      // 两个 dsh 版本线的签名不同（0.2.1-rc.x 两参数、0.2.2-rc.1+ 一参数），
      // 且语义也变了：前者负责路由，后者只发「模型切换提示」。用 arity 分流，
      // 一次源码同时支持两条线（#299）。
      const selectionArgRequired = needsSelectionArg(installModelSelection)
      const installLegacy = installModelSelection as unknown as (
        ctx: Context,
        selection?: { current: ModelSelection; assembled?: ModelSelection },
      ) => void
      const presets = ctx.get('agentPresets') as AgentPresets | undefined
      const presetId = (plan.bind === 'resume' && stored?.agentPreset) ? stored.agentPreset : cfg().agentPreset
      let resolvedId = presetId
      if (presets !== undefined) {
        resolvedId = (await presets.resolve(presetId)).id
      }
      const setup = async (agentCtx: Context): Promise<void> => {
        installSelectionCompat(agentCtx, installLegacy, selection)
        if (presets !== undefined) await presets.mount(agentCtx, resolvedId)
        // 钉住的会话不注入企微 persona：那是 GUI 那个会话的上下文。
        if (!st.pinned) installWecomChannel(agentCtx, st, () => binding.path)
      }
      // rc 线把 selection 从 installModelSelection 移到了 AgentOptions（#299）。
      const agentOptions = buildAgentOptions(selection, !selectionArgRequired)

      try {
        if (plan.bind === 'resume') {
          const { agent } = await agents.resume({
            resumeSessionId: sessionId,
            agentOptions,
            setup,
          })
          attach(agent, 'resume')
          return st
        }
        const { agent } = await agents.create({
          sessionId,
          meta: { cwd: binding.path, agentPreset: resolvedId },
          agentOptions,
          setup,
        })
        attach(agent, 'create')
        return st
      } catch (error) {
        const raced = agents.get(sessionId)
        if (raced !== undefined) {
          attach(raced, 'adopt')
          return st
        }
        // `planWecomBind` derives its `stored` set from the persistence headers,
        // so a session that storage still owns but the headers no longer list
        // makes it pick `create` for an occupied id. `agents.create` then rejects
        // with "already exists" — which used to abort the whole message and leave
        // the bot silently unanswered, even though the session was perfectly
        // resumable. Recover by resuming it instead of rethrowing.
        const cause = error instanceof Error ? error.message : String(error)
        if (cause.includes('already exists')) {
          try {
            const { agent } = await agents.resume({
              resumeSessionId: sessionId,
              agentOptions,
              setup,
            })
            attach(agent, 'resume')
            console.log(`[im-bridge] 会话 ${sessionId} 已存在，改用 resume 复用`)
            return st
          } catch (retryError) {
            const retryMessage = retryError instanceof Error ? retryError.message : String(retryError)
            console.error(`[im-bridge] 会话 ${sessionId} resume 兜底也失败: ${retryMessage}`)
          }
        }
        throw error
      }
    }

    if (abortIfInactive('session/event 注册前')) return
    ctx.on('session/event', (session: TitledSession, event: LoggedEvent) => {
      const thinking = cfg().thinking
      const prefix = thinking?.activityPrefix ?? DEFAULT_THINKING.activityPrefix
      const flashMs = Number.isFinite(thinking?.intervalMs) && thinking.intervalMs > 0
        ? thinking.intervalMs
        : DEFAULT_THINKING.intervalMs
      for (const st of chats.values()) {
        if (st.sessionId !== session.id) continue
        if (event.type === 'session/title') {
          prefixWecomTitle(session, st)
          continue
        }
        if (event.type === 'assistant/chunk') {
          const next = streamPhaseFromChunk((event.data as ChunkData).chunk)
          if (next !== null) st.modelStreamPhase = next
          continue
        }
        if (event.type === 'tool/call') {
          const data = event.data as ToolCallData
          const toolName = data.name ?? ''
          const callId = data.callId
          if (callId !== undefined) {
            st.lastToolByCallId.set(callId, toolName)
            // Kept until the approval prompt (or the result) consumes it.
            if (data.arguments !== undefined) st.toolArgsByCallId.set(callId, data.arguments)
          }
          st.activityClearAt = 0
          st.lastActivity = `${prefix}${labelTool(toolName, thinking)}`
          return
        }
        if (event.type === 'tool/result') {
          const data = event.data as ToolResultData
          const callId = data.message?.source?.callId
          const rawName = (callId !== undefined && st.lastToolByCallId.get(callId))
            || [...st.lastToolByCallId.values()].at(-1)
            || ''
          if (callId !== undefined) st.lastToolByCallId.delete(callId)
          if (callId !== undefined) st.toolArgsByCallId.delete(callId)
          const label = labelTool(rawName || '工具', thinking)
          const failed = data.error !== undefined
          st.lastActivity = failed ? `❌ ${label} 失败` : `✅ ${label} 完成`
          st.activityClearAt = Date.now() + flashMs
          st.modelStreamPhase = 'idle'
        }
      }
    })

    // The SDK's own WSClient types its listeners per event name; this bridge
    // reads frames as JSON and needs one permissive `on`, so the narrowing goes
    // through unknown rather than widening every handler to the SDK's maps.
    const { default: AiBot, generateReqId } = await import('@wecom/aibot-node-sdk') as unknown as {
      default: { WSClient: new (options: { botId: string; secret: string }) => WecomClient }
      generateReqId: (kind: string) => string
    }
    if (abortIfInactive('WebSocket 创建前')) return

    /**
     * Gate image input on the configured model's declared input modalities.
     * Absent metadata means "unknown", which stays allowed; an explicit list
     * without `image` is negative capability and must not reach the model.
     * @returns the Chinese reply, or undefined when the image may be forwarded.
     */
    async function imageCapabilityBlocker(): Promise<string | undefined> {
      const llm = ctx.get('llm') as LlmService | undefined
      if (llm === undefined) {
        console.warn('[im-bridge] llm 服务不可用，无法校验看图能力')
        return '模型服务不可用，暂时无法接收图片'
      }
      const selection = resolveSelection(cfg(), defaultModel)
      try {
        const info = await llm.resolveModelInfo(selection.provider, selection.model)
        if (info.inputModalities !== undefined && !info.inputModalities.includes('image')) {
          return `当前模型 ${selection.model} 不支持看图，请切换模型后重试`
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 读取模型能力失败: ${message}`)
        return '无法确认当前模型是否支持看图，请稍后重试'
      }
      return undefined
    }

    /**
     * Turn one already-started image download into a durable attachment:
     * await → magic-number check → capability gate → `attachments.saveImage`.
     * Never throws; every failure becomes a Chinese reply.
     * @param image - download promise started by the event callback.
     * @returns the durable reference or the reply to send instead.
     */
    async function prepareInboundImage(
      image: InboundImage,
    ): Promise<{ ok: true; ref: ImageAttachmentRef } | { ok: false; reply: string }> {
      let buffer: Buffer
      let filename: string | undefined
      try {
        ({ buffer, filename } = await image.download)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 图片下载失败: ${message}`)
        return { ok: false, reply: '图片下载失败，请重发一次' }
      }
      const mediaType = detectImageMediaType(buffer)
      if (mediaType === undefined) {
        console.warn('[im-bridge] 收到不支持的图片格式，已拒绝')
        return { ok: false, reply: '不支持该图片格式，请转成 PNG/JPEG/GIF/WebP 后重发' }
      }
      const blocker = await imageCapabilityBlocker()
      if (blocker !== undefined) return { ok: false, reply: blocker }
      const attachments = ctx.get('attachments') as AttachmentStore | undefined
      if (attachments === undefined) {
        console.warn('[im-bridge] attachments 服务不可用，无法接收图片')
        return { ok: false, reply: '附件服务不可用，暂时无法接收图片' }
      }
      try {
        const ref = await attachments.saveImage({ data: buffer, mediaType, name: filename })
        return { ok: true, ref }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 保存图片失败: ${message}`)
        return { ok: false, reply: imageLimitMessage(error) }
      }
    }

    async function handle(
      frame: WecomFrame,
      ref: WecomSessionRef,
      content: string,
      binding: WorkspaceBinding,
      sessionKey: string,
      image?: InboundImage,
      pin?: StoredSessionPin,
    ): Promise<void> {
      let st = chats.get(sessionKey)
      if (st === undefined) {
        st = emptyChatState()
        chats.set(sessionKey, st)
      }
      st.office = senderHasOfficeAccess(cfg().wecomCli.allowFrom, ref.sender)
      st.sender = ref.sender
      st.chatid = ref.chatid
      // Image work stays inside the queue: a failure answers the chat without
      // creating a session or burning an agent turn.
      let imageRef: ImageAttachmentRef | undefined
      if (image !== undefined) {
        const prepared = await prepareInboundImage(image)
        if (!prepared.ok) {
          await replyCommand(frame, prepared.reply)
          return
        }
        imageRef = prepared.ref
      }
      st = await ensureAgent(ref, binding, sessionKey, pin)
      const startedAt = Date.now()
      const streamId = generateReqId('stream')
      let stopThinking: (() => void) | null = null
      st.lastActivity = ''
      st.activityClearAt = 0
      st.lastToolByCallId.clear()
      st.modelStreamPhase = 'idle'
      st.streamStatusTick = 0
      st.approvalDuringTurn = false
      try {
        await ws.replyStream(frame, streamId, cfg().startHint, false)
        stopThinking = startThinking(
          ws, frame, streamId, startedAt, cfg().agentTimeoutSec,
          () => {
            if (st.activityClearAt > 0 && Date.now() >= st.activityClearAt) {
              st.lastActivity = ''
              st.activityClearAt = 0
            }
            if (st.lastActivity) return st.lastActivity
            const thinking = cfg().thinking
            const tick = st.streamStatusTick++
            if (st.modelStreamPhase === 'reasoning') {
              return pickStatusLine(
                thinking?.reasoningStatus,
                DEFAULT_THINKING.reasoningStatus,
                tick,
              )
            }
            if (st.modelStreamPhase === 'outputting') {
              return pickStatusLine(
                thinking?.outputStatus,
                DEFAULT_THINKING.outputStatus,
                tick,
              )
            }
            return ''
          },
          cfg().thinking,
          () => (st.lastActivity ? 'idle' : st.modelStreamPhase),
        )
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[im-bridge] 占位回复失败: ${message}`)
      }
      try {
        if (st.agent === undefined) throw new Error('im-bridge: chat agent missing')
        await st.agent.whenIdle()
        const firstSeq = st.agent.session.seq
        const blocks: InboundContent[] = [
          { type: 'text', text: content || IMAGE_PLACEHOLDER_TEXT },
        ]
        if (imageRef !== undefined) blocks.push({ type: 'image', attachment: imageRef })
        st.agent.followup(createUserMessage({
          // The local image reference mirrors the attachment service's durable
          // shape; the branded attachment id is not part of this package's deps.
          content: blocks as Parameters<typeof createUserMessage>[0]['content'],
          source: { kind: 'user' },
        }))
        await st.agent.whenIdle()
        await sessions.flush(st.agent.session)
        const outcome = summarize(st.agent.session.snapshotEvents(), firstSeq)
        if (stopThinking) stopThinking()
        const ms = Date.now() - startedAt
        const body = outcome.text || '(agent 无输出)'
        // 图片按 Agent 实际 cwd 收集：非默认 workspace 时工作目录不再是配置值。
        const collected = collectReplyPngs(body, st.agent?.session.header?.cwd ?? binding.path)
        for (const reason of collected.skipped) {
          console.warn(`[im-bridge] 跳过图片: ${reason}`)
        }
        let reply = truncate(body, (cfg().maxReplyBytes || 20000) - 200) + footerOf(ms)
        if (collected.skipped.length > 0) {
          reply = truncate(
            `${reply}\n⚠️ ${collected.skipped.length} 张图片未发送（过大、越权或不存在）`,
            cfg().maxReplyBytes || 20000,
          )
        }
        console.log(`[im-bridge] ${ref.key} 完成 (${Buffer.byteLength(reply, 'utf8')}B, ${fmtDuration(ms)})`)
        if (st.approvalDuringTurn) {
          // 本轮中途弹过审批卡片：卡片已经排在当前流式消息之后，若继续更新同一条消息，
          // 最终回复会显示在卡片上方。先把流式消息收尾，再用新消息发回复。
          await sendFinal(ws, frame, streamId, APPROVAL_DONE_HINT)
          await sendFinal(ws, frame, generateReqId('stream'), reply)
        } else {
          await sendFinal(ws, frame, streamId, reply)
        }
        if (collected.images.length > 0) {
          await sendCollectedPngs(ws, resolveChatId(frame, ref.sender), collected.images)
        }
      } catch (error) {
        if (stopThinking) stopThinking()
        const ms = Date.now() - startedAt
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[im-bridge] agent 失败: ${message}`)
        try {
          const failure = `处理失败: ${truncate(message, 400)}\n\n---\n❌ 耗时 ${fmtDuration(ms)}`
          if (st.approvalDuringTurn) {
            // 与成功路径同理：失败文案也不回写到卡片上方那条流式消息里。
            await sendFinal(ws, frame, streamId, APPROVAL_DONE_HINT)
            await sendFinal(ws, frame, generateReqId('stream'), failure)
          } else {
            await sendFinal(ws, frame, streamId, failure)
          }
        } catch (retryError) {
          const retryMessage = retryError instanceof Error ? retryError.message : String(retryError)
          console.error(`[im-bridge] 错误回复也失败: ${retryMessage}`)
        }
      }
    }

    /**
     * `/ws` 帮助文本：命令一律由插件直接回复，不进入模型。
     */
    const workspaceHelpText = [
      '📖 企微工作区命令',
      '/ws（/workspaces、/workspace、/工作区）— 列出所有工作区并标出当前',
      '/ws <序号|title|路径|id> — 切换本窗口的工作区',
      '/ws reset — 回到默认工作区',
      '/ws add <路径> — 登记已有目录并切换（需 workspaceAdd=true）',
      '/ws help — 显示本帮助',
      '普通文本仍交给 Agent；以上命令不会发给模型。',
    ].join('\n')

    /** 直接把命令结果发回当前会话帧，不占用 Agent 流。 */
    async function replyCommand(frame: WecomFrame, text: string): Promise<void> {
      try {
        // 企微文本消息有 2048 字节上限，列表过长先截断，避免整条发送失败。
        await ws.replyStream(frame, generateReqId('stream'), truncate(text, 1800), true)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[im-bridge] 工作区命令回复失败: ${message}`)
      }
    }

    /** `/ws` 列表：序号、当前标记、title、路径、会话数与目录缺失警告。 */
    async function workspaceListText(windowKey: string): Promise<string> {
      const current = activeBindingFor(windowKey)
      const registry = workspaceRegistry()
      if (registry === undefined) {
        return [
          `📂 当前工作区：${current.title}`,
          `路径：${current.path}`,
          '⚠️ workspaceRegistry 不可用，暂时无法列出全部工作区',
        ].join('\n')
      }
      const entities = registry.list()
      const lines = [`📂 工作区列表（共 ${String(entities.length)} 个）`]
      for (let index = 0; index < entities.length; index += 1) {
        const entity = entities[index]
        const dir = entityPath(registry, entity)
        const marked = entity.id === current.id
          || (dir !== undefined && sameWorkspacePath(dir, current.path))
        let warn = ''
        try {
          if ((await entityStatus(entity, dir)) !== 'ok') warn = ' ⚠️ 目录不存在'
        } catch {
          warn = ' ⚠️ 状态未知'
        }
        const sessions = entity.sessionIds?.length ?? 0
        lines.push(
          `${String(index + 1)}. ${marked ? '← 当前 ' : ''}${entity.title} · ${dir ?? '（目录未知）'} · ${String(sessions)} 个会话${warn}`,
        )
      }
      const footer = '切换：/ws <序号|title|路径|id>　回默认：/ws reset　帮助：/ws help'
      const body = lines.join('\n')
      // 企微文本上限约 2048B：先截断正文再补页脚，别让 `truncate` 把最有用的
      // 操作指引那一行切掉。
      const budget = 1600 - Buffer.byteLength(`${footer}\n`, 'utf8')
      return `${truncate(body, budget)}\n${footer}`
    }

    /**
     * Handle one `/ws …` command: every branch replies directly on the frame,
     * so a command never reaches the model and never burns a turn.
     */
    async function handleWorkspaceCommand(
      frame: WecomFrame,
      ref: WecomSessionRef,
      command: WorkspaceCommand,
    ): Promise<void> {
      console.log(`[im-bridge] 工作区命令 key=${ref.key} kind=${command.kind}`)
      if (command.kind === 'list') {
        await replyCommand(frame, await workspaceListText(ref.key))
        return
      }
      // `list` 已在上面返回，所以这里就是规范里 `kind !== 'list'` 的分支：
      // 列表人人可看，其余命令都要过 workspaceAllowFrom。
      if (!canManageWorkspace(ref.sender)) {
        await replyCommand(frame, '你没有切换工作区的权限（workspaceAllowFrom 未包含你的 userid）')
        return
      }
      if (command.kind === 'help') {
        await replyCommand(frame, workspaceHelpText)
        return
      }
      if (!cfg().workspaceSwitch) {
        await replyCommand(frame, '工作区切换已关闭（workspaceSwitch=false）')
        return
      }

      if (command.kind === 'add') {
        if (!cfg().workspaceAdd) {
          await replyCommand(frame, '「/ws add」未启用（workspaceAdd=false）')
          return
        }
        if (command.path === '') {
          await replyCommand(frame, '用法：/ws add <目录路径>')
          return
        }
        const registry = workspaceRegistry()
        if (registry === undefined) {
          await replyCommand(frame, 'workspaceRegistry 不可用，无法登记新工作区')
          return
        }
        const base = activeBindingFor(ref.key).path
        const requested = expandUserPath(command.path)
        const target = isAbsolute(requested) ? resolve(requested) : resolve(base, requested)
        if (!existsSync(target) || !statSync(target).isDirectory()) {
          await replyCommand(frame, `目录不存在或不是文件夹：${target}`)
          return
        }
        try {
          const entity = await registry.create(target)
          const binding = bindingFromEntity(registry, entity)
          windowWorkspaces.set(ref.key, binding)
          // 登记并切换即换 cwd：与 switch / reset 同款，解除会话钉住。
          windowSessions.delete(ref.key)
          saveWorkspaceBindings()
          await replyCommand(
            frame,
            `✅ 已登记并切换到工作区「${binding.title}」\n路径：${binding.path}\n下一条消息将在此工作区执行`,
          )
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          await replyCommand(frame, `登记工作区失败：${message}`)
        }
        return
      }

      if (command.kind === 'reset') {
        windowWorkspaces.delete(ref.key)
        // cwd 变了，跨目录钉着旧会话会漂：回默认工作区时一并解除会话绑定。
        windowSessions.delete(ref.key)
        saveWorkspaceBindings()
        const fallback = await ensureDefaultBinding()
        await replyCommand(
          frame,
          `↩️ 已恢复默认工作区「${fallback.title}」\n路径：${fallback.path}\n下一条消息将在此工作区执行`,
        )
        return
      }

      // switch
      const registry = workspaceRegistry()
      if (registry === undefined) {
        await replyCommand(frame, 'workspaceRegistry 不可用，无法切换工作区')
        return
      }
      const current = activeBindingFor(ref.key)
      const picked = resolveWorkspaceSelector(routerEntries(registry), command.selector)
      let target: WorkspaceEntityLike | WorkspaceEntity | undefined = picked.ok ? picked.entry : undefined
      if (target === undefined) {
        // Not a list entry: an existing directory may still be addressable.
        const requested = expandUserPath(command.selector)
        const candidate = isAbsolute(requested) ? requested : resolve(current.path, requested)
        try {
          target = await registry.resolveByPath(candidate)
        } catch {
          target = undefined
        }
      }
      if (target === undefined) {
        await replyCommand(frame, picked.ok ? '未找到匹配的工作区' : picked.reason)
        return
      }
      const binding = bindingFromEntity(registry, target)
      if (binding.id === current.id) {
        await replyCommand(frame, `当前已是工作区「${binding.title}」（${binding.path}），无需切换`)
        return
      }
      // 目录已消失的工作区不切：列表会警告，这里直接拦下，
      // 免得下一条消息在 agents.create 处才失败。
      try {
        const record = registry.get(binding.id)
        if ((await entityStatus(record, binding.path)) === 'missing-dir') {
          await replyCommand(frame, `该工作区目录不存在，暂不切换：${binding.path}`)
          return
        }
      } catch {
        // status 读不到不阻断切换（列表同样会显示状态未知）。
      }
      windowWorkspaces.set(ref.key, binding)
      // 切工作区即换 cwd：旧的会话钉住随之解除（issue #345 第 7 条）。
      windowSessions.delete(ref.key)
      saveWorkspaceBindings()
      console.log(`[im-bridge] 窗口 ${ref.key} 切换工作区 ${current.path} -> ${binding.path}`)
      await replyCommand(
        frame,
        `✅ 已切换到工作区「${binding.title}」\n路径：${binding.path}\n下一条消息将在此工作区执行（与默认工作区的会话相互独立）`,
      )
    }

    /** `/s` 帮助文本：命令一律由插件直接回复，不进入模型。 */
    const sessionHelpText = [
      '📖 企微会话命令',
      '/s（/session、/会话）— 列出活跃会话并标出当前绑定',
      '/s <会话id> — 把本窗口绑定到指定会话',
      '/s <序号> — 绑定上一次 /s 列表里的第 N 条（序号全局，翻页后仍可用）',
      '/s more — 翻到下一页（会话多到一屏放不下时）',
      '/s reset — 解除绑定，回到按窗口的默认会话',
      '/s help — 显示本帮助',
      '普通文本仍交给 Agent；以上命令不会发给模型。',
    ].join('\n')

    /** 活跃会话列表；`sessions` 服务缺失时按空列表处理。 */
    function activeSessions(): readonly TitledSession[] {
      return (ctx.get('sessions') as SessionStore | undefined)?.list() ?? []
    }

    /** `/s` 列表：序号、当前标记、标题与 cwd，第二行给完整 id；按条目截断，渲染时记住本次顺序供 `/s <序号>` 绑定。 */
    function sessionListText(windowKey: string, page = 0): string {
      const active = activeSessions()
      if (active.length === 0) {
        // 边界二（#372）：列表变空就把序号记忆清掉，否则 /s 1 还会按旧列表绑定，
        // 与刚输出的「没有活跃会话」自相矛盾。
        lastSessionLists.delete(windowKey)
        return '当前没有活跃会话，先发起一轮对话再用 /s 绑定。'
      }
      const titles = ctx.get('sessionTitle') as SessionTitleService | undefined
      const pinned = activePinFor(windowKey)?.sessionId
      const footer = '绑定：/s <序号> 或 /s <会话id>　翻页：/s more　解绑：/s reset　帮助：/s help'
      // 给页眉/翻页提示预留：它们要等分页算完才知道写什么，先按最坏情况扣掉。
      const RESERVE = 160
      const budget = 1600 - bytesOf(footer) - RESERVE
      // 先把每条渲染好：序号是**全局**的，翻到哪一页都能用 /s <序号> 绑到对应会话。
      const items: ListEntry[] = []
      for (let index = 0; index < active.length; index += 1) {
        const session = active[index]
        if (session === undefined) continue
        const marker = session.id === pinned ? '[← 当前] ' : ''
        const title = titles?.get(session)?.title || '(无标题)'
        const cwd = session.header?.cwd ?? '(未知目录)'
        // 单条就超预算时截断标题、**保住 id 行**：否则 replyCommand 在 1800 字节处截断，
        // 正好切掉 id 行和页脚，又回到「拿不到 id」的老问题（#372 review 轮 1）。
        const head = `${String(items.length + 1)}. ${marker}${title} · ${cwd}`
        items.push({ id: session.id, text: fitEntry(head, `\n   id: ${session.id}`, budget) })
      }
      const { index, total, page: chosen } = pickPage(buildListPages(items, budget), page)
      const header = total > 1
        ? `📋 活跃会话（共 ${String(active.length)} 个，第 ${String(index + 1)}/${String(total)} 页）`
        : `📋 活跃会话（共 ${String(active.length)} 个）`
      // 末页别再说「下一页」——再发 /s more 会绕回第 1 页，明说更好。
      const hint = total > 1
        ? (index + 1 < total
          ? `下一页：/s more（共 ${String(total)} 页，序号可跨页使用）`
          : `已是最后一页，/s more 回到第 1 页（共 ${String(total)} 页）`)
        : ''
      // 存**全部** id：序号绑定按全局编号取值，与列表逐行对齐。
      lastSessionLists.set(windowKey, { ids: items.map((item) => item.id), page: index })
      return [header, ...chosen.lines, ...(hint === '' ? [] : [hint]), footer].join('\n')
    }

    /**
     * 把本窗口绑定到指定会话：先拒归档，再拒子代理，两边都查不到才算「会话不存在」。
     * `/s <会话id>` 与 `/s <序号>` 两条路径共用这一段。
     */
    async function bindWindowToSession(
      frame: WecomFrame,
      ref: WecomSessionRef,
      sessionId: string,
    ): Promise<void> {
      if (archivedSessions().has(sessionId)) {
        await replyCommand(frame, `该会话已归档，无法绑定：${sessionId}`)
        return
      }
      const titles = ctx.get('sessionTitle') as SessionTitleService | undefined
      const live = activeSessions().find((session) => session.id === sessionId)
      let title: string
      let path: string
      if (live !== undefined) {
        if (live.header?.origin === 'subagent' || (live.header?.delegationDepth ?? 0) > 0) {
          await replyCommand(frame, `该会话是子代理会话，无法绑定：${sessionId}`)
          return
        }
        title = titles?.get(live)?.title || '(无标题)'
        // header 几乎总有 cwd；缺失时先记窗口当前工作区，避免存空串。
        path = live.header?.cwd ?? activeBindingFor(ref.key).path
      } else {
        const persistence = ctx.get('sessionPersistence') as SessionPersistence | undefined
        const headers = persistedSessionHeaders(persistence === undefined ? [] : await persistence.list())
        const header = headers.find((entry) => entry.id === sessionId)
        if (header === undefined) {
          await replyCommand(frame, `会话不存在：${sessionId}`)
          return
        }
        if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) {
          await replyCommand(frame, `该会话是子代理会话，无法绑定：${sessionId}`)
          return
        }
        title = header.title || '(无标题)'
        path = header.cwd ?? activeBindingFor(ref.key).path
      }
      windowSessions.set(ref.key, { sessionId, title, path })
      saveWorkspaceBindings()
      await replyCommand(
        frame,
        `✅ 已把本窗口绑定到会话「${title}」\n会话：${sessionId}\n路径：${path}\n下一条消息将在该会话执行`,
      )
    }

    /**
     * Handle one `/s …` command: every branch replies directly on the frame,
     * so a command never reaches the model and never burns a turn.
     * 权限与 `/ws` 一致：`allowFrom` 已在 `dispatchInbound` 拦过，这里列表人人
     * 可看，其余命令要过 `workspaceAllowFrom`，改绑定另要 `workspaceSwitch=true`。
     */
    async function handleSessionCommand(
      frame: WecomFrame,
      ref: WecomSessionRef,
      command: SessionCommand,
    ): Promise<void> {
      console.log(`[im-bridge] 会话命令 key=${ref.key} kind=${command.kind}`)
      if (command.kind === 'list') {
        await replyCommand(frame, sessionListText(ref.key))
        return
      }
      // 翻页与列表同级：人人可看，不要求切换权限（#372 边界一）。
      if (command.kind === 'more') {
        const remembered = lastSessionLists.get(ref.key)
        await replyCommand(frame, sessionListText(ref.key, remembered === undefined ? 0 : remembered.page + 1))
        return
      }
      if (!canManageWorkspace(ref.sender)) {
        await replyCommand(frame, '你没有切换会话的权限（workspaceAllowFrom 未包含你的 userid）')
        return
      }
      if (command.kind === 'help') {
        await replyCommand(frame, sessionHelpText)
        return
      }
      if (!cfg().workspaceSwitch) {
        await replyCommand(frame, '会话切换已关闭（workspaceSwitch=false）')
        return
      }

      if (command.kind === 'reset') {
        windowSessions.delete(ref.key)
        saveWorkspaceBindings()
        await replyCommand(frame, '↩️ 已解除会话绑定，回到按窗口的默认会话')
        return
      }

      if (command.kind === 'bindIndex') {
        const list = lastSessionLists.get(ref.key)
        if (list === undefined) {
          await replyCommand(frame, '先发 /s 看列表，再用 /s <序号> 绑定')
          return
        }
        if (command.index > list.ids.length) {
          await replyCommand(frame, `当前列表只有 ${String(list.ids.length)} 条，先发 /s 重新看`)
          return
        }
        await bindWindowToSession(frame, ref, list.ids[command.index - 1])
        return
      }

      await bindWindowToSession(frame, ref, command.sessionId)
    }

    const ws = new AiBot.WSClient({ botId, secret })

    ws.on('connected', (() => console.log('[im-bridge] WebSocket 已连接')) as (...args: never[]) => void)
    ws.on('authenticated', (() => console.log('[im-bridge] 认证成功, 等待消息...')) as (...args: never[]) => void)
    ws.on('disconnected', ((reason: string) => console.log(`[im-bridge] 断开: ${reason}`)) as (...args: never[]) => void)
    ws.on('reconnecting', ((n: number) => console.log(`[im-bridge] 第 ${n} 次重连...`)) as (...args: never[]) => void)
    ws.on('error', ((error: Error) => console.error(`[im-bridge] 错误: ${error.message}`)) as (...args: never[]) => void)

    /**
     * Shared inbound route for text and image messages: resolve the window,
     * apply `allowFrom`, pick the workspace binding, then enqueue on that
     * session's queue. Text-only `/ws` and `/s` commands are parsed before
     * queueing; an image message never carries a command.
     * @param frame - raw WeCom frame (used for routing and replies).
     * @param content - stripped text; empty for an image message.
     * @param image - image download already in flight, when this is a picture.
     */
    /** 纯文本审批回复（卡片发送失败，或用户直接打字）。 */
    function handleApprovalReply(
      ref: WecomSessionRef,
      reply: { id: string; decision: ApprovalDecision },
    ): void {
      const chatTarget = ref.chatid ?? ref.sender
      const entry = approvals.get(reply.id)
      if (entry === undefined || entry.initiator !== ref.sender) {
        void notifyChat(
          chatTarget,
          entry === undefined
            ? '没有找到这条待审批记录（可能已超时或已处理）'
            : '只有发起这次操作的人可以批准',
        )
        return
      }
      if (!approvals.settle(reply.id, reply.decision)) {
        void notifyChat(chatTarget, '没有找到这条待审批记录（可能已超时或已处理）')
        return
      }
      void notifyChat(
        chatTarget,
        reply.decision === 'allowed-once'
          ? `✅ 已放行这一次操作：${entry.toolName}`
          : `🚫 已拒绝：${entry.toolName}`,
      )
    }

    function dispatchInbound(frame: WecomFrame, content: string, image?: InboundImage): void {
      let ref: WecomSessionRef
      try {
        ref = resolveWecomSession(frame)
      } catch (error) {
        if (error instanceof WecomSessionReject) {
          console.error(`[im-bridge] ${error.reply}`)
          void ws.replyStream(frame, generateReqId('stream'), error.reply, true).catch(() => {})
          return
        }
        throw error
      }
      if (cfg().allowFrom.length > 0 && !cfg().allowFrom.includes(ref.sender)) {
        void ws.replyStream(frame, generateReqId('stream'), cfg().deniedMessage, true).catch(() => {})
        return
      }
      // Authorization comes first: an unauthorized sender must be rejected even
      // when images are off, so the switch is checked only after `allowFrom`.
      if (image !== undefined && !cfg().imageEnabled) {
        void ws.replyStream(frame, generateReqId('stream'), '本通道未开启图片', true).catch(() => {})
        return
      }
      const summary = image === undefined ? content.slice(0, 100) : '[图片]'
      console.log(
        `[im-bridge] 收到 key=${ref.key} userid=${ref.sender} chattype=${String(frame.body?.chattype ?? '')} chatid=${ref.chatid ?? ''}: ${summary}`,
      )
      if (image === undefined) {
        // 审批回复必须在入队前拦截：审批是在当前 turn 内等待的，
        // 排进队列会等到这一轮结束，形成死锁。
        const solePendingId = approvals.size === 1 ? approvals.activeId : undefined
        const approvalReply = parseApprovalReply(content, solePendingId)
        if (approvalReply !== undefined) {
          handleApprovalReply(ref, approvalReply)
          return
        }
        // `/ws …`、`/s …` 由插件直接回复，永远不进入模型。
        const command = parseWorkspaceCommand(content)
        if (command !== undefined) {
          handleWorkspaceCommand(frame, ref, command).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[im-bridge] 工作区命令异常: ${message}`)
            // 失败也要回话，否则 `/ws` 会静默无响应，看起来像插件挂了。
            void ws.replyStream(
              frame,
              generateReqId('stream'),
              `工作区命令执行失败：${truncate(message, 300)}`,
              true,
            ).catch(() => {})
          })
          return
        }
        const sessionCommand = parseSessionCommand(content)
        if (sessionCommand !== undefined) {
          handleSessionCommand(frame, ref, sessionCommand).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error)
            console.error(`[im-bridge] 会话命令异常: ${message}`)
            // 失败也要回话，否则 `/s` 会静默无响应，看起来像插件挂了。
            void ws.replyStream(
              frame,
              generateReqId('stream'),
              `会话命令执行失败：${truncate(message, 300)}`,
              true,
            ).catch(() => {})
          })
          return
        }
      }
      const binding = activeBindingFor(ref.key)
      // “是否默认工作区”的判定要与 ensureAgent 一致（realpath）：两串拼写不同但
      // 指向同一目录时也必须拿到裸窗口 key，否则旧 wecom-* 会话会被换成新 id。
      const defaultBinding = currentDefaultBinding()
      const effective = sameWorkspacePath(binding.path, defaultBinding.path) ? defaultBinding : binding
      // `/s` 钉住的会话不掺 workspace 后缀：跨目录绑定是合法场景，
      // 会话 key 直接按字面 id 取，pin 一路透传到 ensureAgent。
      const pin = activePinFor(ref.key)
      const sessionKey = pin !== undefined
        ? sessionKeyForPinnedSession(ref.key, pin.sessionId)
        : sessionKeyForWorkspace(ref.key, effective, defaultBinding.path)
      const st = chats.get(sessionKey) ?? emptyChatState()
      st.kind = ref.kind
      chats.set(sessionKey, st)
      // 钉住的会话可能正在网页 GUI 里等审批：那个回合不结束，消息就会一直排队。
      // 先明确告诉用户，再照常入队（消息不丢），并按窗口 60 秒节流防刷屏（issue #395）。
      if (pin !== undefined) {
        const pending = pendingGuiApprovals.get(pin.sessionId)
        const lastHint = pendingHintAt.get(ref.key) ?? 0
        if (pending !== undefined && Date.now() - lastHint >= 60_000) {
          pendingHintAt.set(ref.key, Date.now())
          void ws.replyStream(
            frame,
            generateReqId('stream'),
            `⏳ 该会话正在网页 GUI 里等待审批（${pending.toolName}），消息已排队。请在 GUI 里处理，或发 /s reset 换回默认会话。`,
            true,
          ).catch(() => {})
        }
      }
      const run = (): Promise<void> =>
        handle(frame, ref, content, binding, sessionKey, image, pin).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          console.error(`[im-bridge] 任务异常: ${message}`)
          // 入队后的失败不能只落日志：企微侧会表现为「发了没反应」。
          void ws.replyStream(
            frame,
            generateReqId('stream'),
            `处理失败: ${truncate(message, 300)}`,
            true,
          ).catch(() => {})
        })
      if (pin !== undefined) {
        // 同一会话可能被多个窗口钉住：按会话 id 归并成一条串行队列。
        const previous = sessionQueues.get(pin.sessionId) ?? Promise.resolve()
        const tail = previous.then(run)
        sessionQueues.set(pin.sessionId, tail)
        // 用后清理：结算后若该键仍是当前尾巴就删掉，否则按会话 id 无界累积。
        const cleanup = (): void => {
          if (sessionQueues.get(pin.sessionId) === tail) sessionQueues.delete(pin.sessionId)
        }
        void tail.then(cleanup, cleanup)
      } else {
        st.queue = st.queue.then(run)
      }
    }

    ws.on('message.text', ((frame: WecomFrame) => {
      const inbound = (frame.body?.text?.content || '').trim()
      if (!inbound) return
      dispatchInbound(frame, stripBotMention(inbound))
    }) as (...args: never[]) => void)

    ws.on('message.image', ((frame: WecomFrame) => {
      const source = frame.body?.image
      if (source?.url === undefined || source.url === '') {
        console.warn('[im-bridge] 图片消息缺少下载地址，已忽略')
        return
      }
      // Start the download here, not in the queue: the URL expires in five
      // minutes and the session queue may still be busy with earlier turns.
      const download = ws.downloadFile(source.url, source.aeskey)
      // The route can return before the queue awaits this promise (denied
      // sender, unsupported window), so its rejection must not go unhandled.
      void download.catch(() => {})
      dispatchInbound(frame, '', { download })
    }) as (...args: never[]) => void)

    ws.on('event.enter_chat', ((frame: WecomFrame) => {
      const sender = frame.body?.from?.userid || 'unknown'
      console.log(`[im-bridge] 用户 ${sender} 进入会话`)
      void ws.replyWelcome(frame, {
        msgtype: 'text',
        text: { content: cfg().welcomeMessage },
      }).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        console.error(`[im-bridge] 欢迎语失败: ${message}`)
      })
    }) as (...args: never[]) => void)

    // ---- 审批转接（approval relay）---------------------------------------
    // DSH 的审批请求在这里转成企微消息：卡片为主、纯文本兜底；
    // 只认发起者；超时或通道不可用时按拒绝处理（fail closed）。
    /** 连接可用标记：断线期间来的审批先等重连，最多等 30 秒。 */
    let wsReady = false
    /** 等待连接恢复的唤醒函数集合。 */
    const readyWaiters = new Set<() => void>()
    /** 每个待批请求的超时计时器。 */
    const approvalTimers = new Map<string, ReturnType<typeof setTimeout>>()
    /** 请求编号：自增，短到能在手机上打出来。 */
    let approvalSeq = 0

    /** 切换连接状态；恢复时唤醒所有等待者。 */
    function markReady(ready: boolean): void {
      wsReady = ready
      if (!ready) return
      for (const wake of [...readyWaiters]) wake()
      readyWaiters.clear()
    }

    ws.on('authenticated', (() => markReady(true)) as (...args: never[]) => void)
    ws.on('connected', (() => markReady(true)) as (...args: never[]) => void)
    ws.on('disconnected', (() => markReady(false)) as (...args: never[]) => void)
    ws.on('reconnecting', (() => markReady(false)) as (...args: never[]) => void)

    /** 等连接就绪；超时返回 false（调用方按不可用处理）。 */
    function waitForReady(limitMs: number): Promise<boolean> {
      if (wsReady) return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        const wake = (): void => {
          clearTimeout(timer)
          readyWaiters.delete(wake)
          resolve(true)
        }
        const timer = setTimeout(() => {
          readyWaiters.delete(wake)
          resolve(false)
        }, limitMs)
        readyWaiters.add(wake)
      })
    }

    /** 审批记录文件：按月切分，只记身份与时间，不记参数。 */
    function approvalAuditFile(): string {
      const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
      const now = new Date()
      const stamp = `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, '0')}`
      return join(home, 'dsh-im-bridge', `approval-audit-${stamp}.jsonl`)
    }

    /** 追加一条审批记录；写失败只告警，不影响审批结果。 */
    function recordApproval(entry: PendingApproval, outcome: ApprovalOutcome): void {
      const file = approvalAuditFile()
      const line = JSON.stringify({
        at: new Date().toISOString(),
        id: entry.id,
        chat: entry.chatTarget,
        kind: entry.kind,
        initiator: entry.initiator,
        tool: entry.toolName,
        outcome,
      })
      try {
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, `${line}\n`, 'utf8')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.warn(`[im-bridge] 审批记录写入失败: ${message}`)
      }
    }

    /** 主动推一条纯文本（卡片点击回执、超时告知）。 */
    async function notifyChat(chatTarget: string, text: string): Promise<void> {
      try {
        await ws.sendMessage(chatTarget, { msgtype: 'text', text: { content: text } })
      } catch (error) {
        console.warn(`[im-bridge] 审批提示发送失败: ${describeError(error)}`)
      }
    }

    /** 超时分钟数，用于文案。 */
    function approvalTimeoutMinutes(): number {
      return Math.max(1, Math.round(cfg().approval.timeoutSec / 60))
    }

    /** 发一张审批卡片；卡片失败重试一次，再降级纯文本。 */
    async function sendApprovalPrompt(
      entry: PendingApproval,
      position: { index: number; total: number },
    ): Promise<void> {
      const ready = await waitForReady(30_000)
      if (!ready) {
        console.warn('[im-bridge] 审批卡片未发送：企微连接 30 秒内未就绪')
        throw new Error('企微连接未就绪')
      }
      const minutes = approvalTimeoutMinutes()
      const card = buildApprovalCard(entry, minutes)
      const payload = { msgtype: 'template_card', template_card: card }
      const reason = describeError
      try {
        await ws.sendMessage(entry.chatTarget, payload)
        console.log(`[im-bridge] 审批卡片已发送 id=${entry.id} 目标=${entry.chatTarget}`)
      } catch (first) {
        console.warn(`[im-bridge] 审批卡片发送失败（将重试一次）: ${reason(first)}`)
        try {
          await ws.sendMessage(entry.chatTarget, payload)
          console.log(`[im-bridge] 审批卡片重试成功 id=${entry.id} 目标=${entry.chatTarget}`)
        } catch (second) {
          console.warn(`[im-bridge] 审批卡片重试失败（降级文本）: ${reason(second)}`)
          await ws.sendMessage(entry.chatTarget, {
            msgtype: 'text',
            text: { content: formatApprovalText(entry, position, minutes) },
          })
          console.log(`[im-bridge] 审批已降级为文本 id=${entry.id} 目标=${entry.chatTarget}`)
        }
      }
      const timer = setTimeout(() => {
        approvalTimers.delete(entry.id)
        approvals.settle(entry.id, 'rejected', 'timeout')
      }, Math.max(30, cfg().approval.timeoutSec) * 1000)
      approvalTimers.set(entry.id, timer)
    }

    const approvals = new ApprovalQueue({
      send: (entry, position) => sendApprovalPrompt(entry, position),
      done: (entry, outcome) => {
        const timer = approvalTimers.get(entry.id)
        if (timer !== undefined) {
          clearTimeout(timer)
          approvalTimers.delete(entry.id)
        }
        recordApproval(entry, outcome)
        if (outcome === 'timeout') {
          void notifyChat(
            entry.chatTarget,
            `⏰ 审批超时（${String(approvalTimeoutMinutes())} 分钟），已按拒绝处理：${entry.toolName}`,
          )
        } else if (outcome === 'unavailable') {
          void notifyChat(entry.chatTarget, `⚠️ 审批通道不可用，已按拒绝处理：${entry.toolName}`)
        }
      },
    })

    /** 窗口的推送目标：群聊用 chatid，单聊用发送者 userid。 */
    function chatTargetOf(st: ChatState): string | undefined {
      if (st.kind === 'group') return st.chatid
      return st.sender
    }

    /** 卡片点击所在的会话：群聊用 chatid，单聊用点按者 userid。 */
    function chatTargetFromFrame(frame: WecomFrame, userId: string): string {
      const chatid = frame.body?.chatid
      const chattype = frame.body?.chattype
      if ((chattype === 'group' || chattype === 2 || chattype === '2') && chatid) return chatid
      return chatid ?? userId
    }

    /** 一个审批请求 → 一条待批记录；信息不全时返回 undefined（交回下游）。 */
    function approvalDraft(
      request: ApprovalRequestLike,
      st: ChatState,
    ): Omit<PendingApproval, 'settle'> | undefined {
      const chatTarget = chatTargetOf(st)
      const initiator = st.sender
      if (chatTarget === undefined || initiator === undefined || initiator === '') return undefined
      const callId = request.callId
      const rawArgs = callId === undefined ? undefined : st.toolArgsByCallId.get(callId)
      const reason = request.reason ?? request.displayReason?.zh ?? request.displayReason?.en
      approvalSeq += 1
      return {
        id: String(approvalSeq),
        taskId: makeTaskId(approvalSeq),
        chatTarget,
        kind: st.kind ?? 'single',
        initiator,
        toolName: request.toolName,
        ...(reason === undefined ? {} : { reason }),
        summary: redactArguments(rawArgs),
      }
    }

    /** 审批应答方：与网页端赛跑，先到先得。 */
    function handleApprovalRequest(
      request: ApprovalRequestLike,
      next: () => Promise<string>,
      st: ChatState,
    ): Promise<string> {
      if (!cfg().approval.enabled) return next()
      const draft = approvalDraft(request, st)
      // 归属判定失败的请求不归本通道管：交回下游（网页端）。
      if (draft === undefined) return next()

      // 按发起方路由：这个请求来自企微会话，就由企微独占，**不调用 next()**，
      // 网页端不会弹框。反过来，非企微会话在 relayApproval 里已经 next() 掉了。
      let resolveRelay: (decision: ApprovalDecision) => void = () => {}
      const relay = new Promise<ApprovalDecision>((resolve) => {
        resolveRelay = resolve
      })
      approvals.add({ ...draft, settle: (decision) => { resolveRelay(decision) } })
      // 本轮派出过审批：结束时要把流式消息收尾，最终回复另起一条，避免回复显示在卡片上方。
      st.approvalDuringTurn = true

      const onAbort = (): void => {
        console.warn(`[im-bridge] 审批被中止（工具调用取消）id=${draft.id} tool=${request.toolName}`)
        approvals.settle(draft.id, 'rejected', 'unavailable')
        resolveRelay('rejected')
      }
      request.signal?.addEventListener('abort', onAbort, { once: true })
      return relay.then((outcome) => {
        request.signal?.removeEventListener('abort', onAbort)
        return outcome
      })
    }

    /** 审批请求里的 Agent 会话 id（`request.agent.session.id`），拿不到返回 undefined。 */
    function approvalSessionId(request: ApprovalRequestLike): string | undefined {
      const agent = request.agent as { session?: { id?: unknown } } | null | undefined
      const id = agent?.session?.id
      return typeof id === 'string' ? id : undefined
    }

    /** 按会话 id 反查窗口 —— 只比 id，不比较 Agent 对象引用。 */
    function chatBySessionId(sessionId: string | undefined): ChatState | undefined {
      if (sessionId === undefined) return undefined
      for (const st of chats.values()) {
        if (st.sessionId === sessionId) return st
      }
      return undefined
    }

    /** `chats` 里的窗口 key（`single:<userid>` / `group:<chatid>` …），仅用于诊断日志。 */
    function chatKeyOf(st: ChatState): string {
      for (const [key, candidate] of chats) {
        if (candidate === st) return key
      }
      return 'none'
    }

    /**
     * 两个注册位置共用的入口：先记诊断日志，再决定是否接管。
     *
     * 同一个请求可能同时到达根与 Agent 两个位置，`relayedApprovals` 保证只有一个位置
     * 接管，避免重复发审批卡片。不是企微会话的请求一律 `next()`，交回网页端。
     */
    const relayedApprovals = new WeakSet<object>()

    function relayApproval(
      position: 'root' | 'agent',
      request: ApprovalRequestLike,
      next: () => Promise<string>,
      st: ChatState | undefined,
    ): Promise<string> {
      const sessionId = approvalSessionId(request)
      const window = st === undefined ? 'none' : chatKeyOf(st)
      console.log(
        `[im-bridge] 审批请求 ${position} session=${sessionId ?? 'none'} tool=${request.toolName} 窗口=${window}`,
      )
      if (st === undefined) {
        // 该会话没有对应的企微聊天窗口：审批只在网页 GUI 里弹，企微这边无从应答。
        // 记下来，钉住这个会话时先提示用户，别让消息静默排在阻塞的回合后面（issue #395）。
        if (sessionId !== undefined) {
          pendingGuiApprovals.set(sessionId, { toolName: request.toolName, at: Date.now() })
        }
        return next().finally(() => {
          if (sessionId !== undefined) pendingGuiApprovals.delete(sessionId)
        })
      }
      if (relayedApprovals.has(request)) return next()
      relayedApprovals.add(request)
      return handleApprovalRequest(request, next, st)
    }

    /** 插件根上下文里的应答方是否已注册（全局一次）。 */
    let rootApprovalRelayInstalled = false

    /**
     * 在插件根上下文里也注册一个应答方（诊断用）。
     *
     * 审批事件按 Agent 作用域分发（`scopeTarget(agent, agent)`），根上下文未必收得到；
     * 收到了就按 `request.agent.session.id` 反查窗口。两处日志共同回答「事件落在哪一层」。
     */
    function installRootApprovalRelay(): void {
      if (rootApprovalRelayInstalled) return
      if (isFiberInactive(ctx)) {
        console.warn('[im-bridge] 插件上下文已失活，跳过 root 审批应答方注册')
        return
      }
      rootApprovalRelayInstalled = true
      const events = ctx as unknown as {
        on(
          name: 'approval/request',
          listener: (request: ApprovalRequestLike, next: () => Promise<string>) => Promise<string>,
          options?: { global?: boolean; prepend?: boolean },
        ): () => void
      }
      // `global` 跳过作用域过滤：审批事件带的是 Agent 过滤器，插件上下文过不了，
      // 监听会被静默丢弃（issue #91 实测：连日志都没有）。
      // `prepend` 排在 `dsh-api-remotes` 的转发监听之前，否则会被它接管并等浏览器（issue #85）。
      const dispose = events.on('approval/request', (request, next) =>
        relayApproval('root', request, next, chatBySessionId(approvalSessionId(request))),
      { global: true, prepend: true })
      ctx.effect(() => () => {
        dispose()
        rootApprovalRelayInstalled = false
      }, 'im-bridge: root approval relay')
      console.log('[im-bridge] 审批应答方已注册(root)')
    }

    /**
     * 注册审批应答方：插件根 ctx 与 Agent 自己的 ctx 同时注册。
     *
     * issue #81 的结论是「只挂 Agent 上下文」，但企微侧仍然收不到审批，所以两处都挂，
     * 用日志判断事件实际落在哪一层。Agent 那条直接用自己持有的 `st`，不需要反查。
     */
    function installApprovalRelay(agentCtx: Context, st: ChatState): void {
      installRootApprovalRelay()
      if (st.approvalRelayInstalled) return
      st.approvalRelayInstalled = true
      const events = agentCtx as unknown as {
        on(
          name: 'approval/request',
          listener: (request: ApprovalRequestLike, next: () => Promise<string>) => Promise<string>,
          options?: { global?: boolean; prepend?: boolean },
        ): () => void
      }
      const dispose = events.on('approval/request', (request, next) =>
        relayApproval('agent', request, next, st), { global: true, prepend: true })
      agentCtx.effect(() => () => {
        dispose()
        st.approvalRelayInstalled = false
      }, 'im-bridge: approval relay')
      console.log('[im-bridge] 审批应答方已注册(agent)')
    }

    /** 已处理态按钮 key 前缀：点它只表示看过，不构成审批决定。 */
    const DONE_PREFIX = 'done:'

    /** 第一优先：保持 button_interaction，只留一个「已处理」按钮（同类型才允许更新）。 */
    function approvalDoneCard(
      taskId: string,
      title: string,
      desc: string,
      subTitle: string,
    ): Record<string, unknown> {
      return {
        card_type: 'button_interaction',
        task_id: taskId,
        main_title: { title, desc },
        sub_title_text: subTitle,
        button_list: [{ text: '已处理', key: `${DONE_PREFIX}${taskId}`, style: 1 }],
      }
    }

    /** 第二优先：text_notice 卡片。 */
    function approvalResultCard(
      taskId: string,
      title: string,
      desc: string,
      subTitle: string,
    ): Record<string, unknown> {
      return {
        card_type: 'text_notice',
        task_id: taskId,
        main_title: { title, desc },
        sub_title_text: subTitle,
      }
    }

    /**
     * 点击后按「同类型按钮卡 → text_notice → 文本回执」逐层降级，
     * 每层失败都 console.warn 并用 describeError 打出原因。
     */
    async function applyApprovalResult(
      frame: WecomFrame,
      entry: PendingApproval,
      title: string,
      desc: string,
      subTitle: string,
      fallbackText: string,
    ): Promise<void> {
      // 第一优先同类型 button_interaction：实测可用；企微按钮没有「禁用」字段，
      // 所以结果态会留下一个点了不响应的「已处理」，这是平台限制。
      try {
        await ws.updateTemplateCard(frame, approvalDoneCard(entry.taskId, title, desc, subTitle))
        console.log(`[im-bridge] 审批结果卡片已更新(button_interaction) id=${entry.id}`)
        return
      } catch (first) {
        console.warn(`[im-bridge] 同类型结果卡更新失败(降级 text_notice): ${describeError(first)}`)
      }
      try {
        await ws.updateTemplateCard(frame, approvalResultCard(entry.taskId, title, desc, subTitle))
        console.log(`[im-bridge] 审批结果卡片已更新(text_notice) id=${entry.id}`)
        return
      } catch (second) {
        console.warn(`[im-bridge] text_notice 结果卡更新失败(降级文本): ${describeError(second)}`)
      }
      await notifyChat(entry.chatTarget, fallbackText)
    }

    ws.on('event.template_card_event', ((frame: WecomFrame) => {
      // 企微实际结构是 `body.event.template_card_event.event_key`；旧结构直接挂在 event 上。
      const payload = frame.body?.event
      const key = payload?.template_card_event?.event_key ?? payload?.event_key
      const userId = frame.body?.from?.userid ?? ''
      if (typeof key !== 'string' || key === '') return
      // 「已处理」是结果态按钮：直接忽略，既不当审批决定，也不触发「已失效」提示。
      if (key.startsWith(DONE_PREFIX)) return
      const parsed = parseButtonKey(key)
      if (parsed === undefined) return
      const entry = approvals.get(parsed.id)
      if (entry === undefined) {
        void notifyChat(chatTargetFromFrame(frame, userId), '该审批已失效（可能已超时或已处理）')
        return
      }
      if (entry.initiator !== userId) {
        void notifyChat(entry.chatTarget, '只有发起这次操作的人可以批准')
        return
      }
      if (!approvals.settle(parsed.id, parsed.decision)) return

      const approved = parsed.decision === 'allowed-once'
      // 5 秒窗口内换卡片：同类型按钮卡优先，逐层降级，失败都有日志。
      void applyApprovalResult(
        frame,
        entry,
        approved ? '✅ 已同意' : '🚫 已拒绝',
        entry.toolName,
        approved ? '本次操作已放行（只生效这一次）' : '本次操作已拒绝',
        approved ? `✅ 已放行这一次操作：${entry.toolName}` : `🚫 已拒绝：${entry.toolName}`,
      )
    }) as (...args: never[]) => void)

    // 启动即注册：不再依赖「收到第一条企微消息」。此前实现在纯网页会话或重启后
    // 未收到消息时根本没有注册监听，触发审批会静默走浏览器。
    installRootApprovalRelay()

    ws.connect()

    guardInactiveEffect(ctx, 'im-bridge: wecom websocket', () =>
      ctx.effect(() => () => {
        try { ws.close?.() } catch { /* already closed */ }
      }, 'im-bridge: wecom websocket'))
  })()
}

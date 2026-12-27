import { createRequire } from "node:module";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import { ReasoningEffortId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { installModelSelection } from "@deepseek-ai/dsh-agent";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire as createRequire$1 } from "module";
// \0rolldown/runtime.js
var __commonJSMin = (cb, mod) => () => (mod || (cb((mod = { exports: {} }).exports, mod, mod.exports), cb = null), mod.exports);
var __require = /* #__PURE__ */ (() => createRequire(import.meta.url))();
// src/session-list.ts
/** 按 UTF-8 字节数（含行尾换行）计长，和企微的 2048 字节上限同一口径。 */
function bytesOf(text) {
	return Buffer.byteLength(`${text}\n`, "utf8");
}
/**
* 把「标题行 + id 行」压到预算内：**先截标题，保住 id 行**。
*
* 否则整条溢出后会被 `replyCommand` 在 1800 字节处截断，正好切掉 id 行和页脚，
* 用户又拿不到 id（#372 review 轮 1 抓到的正是这个）。
* @param head 标题行（不含 id 行）。
* @param idLine id 行（以换行开头）。
* @param budget 这一条允许占用的字节数。
* @returns 放得下的标题行（必要时带 `…`）与 id 行拼起来的完整文本。
*/
function fitEntry(head, idLine, budget) {
	const room = budget - bytesOf(idLine);
	if (bytesOf(head) <= room) return `${head}${idLine}`;
	let cut = [...head];
	while (cut.length > 0 && bytesOf(`${cut.join("")}…`) > room) cut = cut.slice(0, -1);
	return `${cut.join("")}…${idLine}`;
}
/**
* 按字节预算把条目切成页。
*
* 整条放不下就翻页，不硬砍；单条自身超预算时独占一页（由 {@link fitEntry} 先压过）。
* @param entries 待分页的条目（顺序即全局序号）。
* @param budget 每页可用字节数（已扣掉页眉与页脚）。
* @returns 至少一页；空输入返回空数组。
*/
function buildListPages(entries, budget) {
	const pages = [];
	let current = {
		ids: [],
		lines: [],
		used: 0
	};
	for (const entry of entries) {
		const entryBytes = bytesOf(entry.text);
		if (current.ids.length > 0 && current.used + entryBytes > budget) {
			pages.push({
				ids: current.ids,
				lines: current.lines
			});
			current = {
				ids: [],
				lines: [],
				used: 0
			};
		}
		current.ids.push(entry.id);
		current.lines.push(...entry.text.split("\n"));
		current.used += entryBytes;
	}
	if (current.ids.length > 0) pages.push({
		ids: current.ids,
		lines: current.lines
	});
	return pages;
}
/**
* 取第 `page` 页；越界与负数都按取模回绕（`/s more` 在末页会回到第 1 页）。
* @param pages {@link buildListPages} 的结果。
* @param page 请求的页码（0 起）。
* @returns 归一后的页码与该页；`pages` 为空时返回第 0 页的空页。
*/
function pickPage(pages, page) {
	const total = Math.max(pages.length, 1);
	const index = (Math.trunc(page) % total + total) % total;
	return {
		index,
		total,
		page: pages[index] ?? {
			ids: [],
			lines: []
		}
	};
}
// src/approval.ts
/** Button keys carry the request id after the colon. */
const APPROVE_PREFIX = "approve:";
const REJECT_PREFIX = "reject:";
/** Keys whose values never reach a WeCom message. */
const SECRET_KEY = /(pass(word|wd)?|secret|token|api[-_]?key|credential|cookie|authorization|bearer)/i;
/** Inline assignments inside a command line or URL query (`--token x`, `key=v`). */
const SECRET_ASSIGNMENT = /((?:--)?(?:token|secret|password|passwd|api[-_]?key|access[-_]?key)(?:\s*[=:]\s*|\s+))(\S+)/gi;
/** Provider token shapes (GitHub, generic bearer, long hex). */
const TOKEN_SHAPES = [
	[/\b(gh[pousr]_[A-Za-z0-9]{4})[A-Za-z0-9]+/g, "$1***"],
	[/\b(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, "$1***"],
	[/\b[A-Fa-f0-9]{32,}\b/g, "***"]
];
/** Field names worth showing first, in priority order. */
const SUMMARY_FIELDS = [
	"command",
	"cmd",
	"file_path",
	"path",
	"url",
	"query",
	"content"
];
/** Replace secret-looking substrings inside one string. */
function redactString(value) {
	let out = value.replace(SECRET_ASSIGNMENT, "$1***");
	for (const [pattern, replacement] of TOKEN_SHAPES) out = out.replace(pattern, replacement);
	return out;
}
/** Walk a parsed JSON value, blanking secret-named fields. */
function redactValue(value) {
	if (Array.isArray(value)) return value.map(redactValue);
	if (value !== null && typeof value === "object") {
		const out = {};
		for (const [key, inner] of Object.entries(value)) out[key] = SECRET_KEY.test(key) ? "***" : redactValue(inner);
		return out;
	}
	if (typeof value === "string") return redactString(value);
	return value;
}
/** Collapse whitespace so a multi-line command stays on one line. */
function oneLine(text) {
	return text.replace(/\s+/g, " ").trim();
}
/**
* Turn raw tool arguments into a short, redacted, single-line summary.
*
* Falls back to the raw string when the arguments are not JSON, and truncates
* with an ellipsis so a card never carries an unbounded command.
* @param raw - the tool call's `arguments` string (JSON in practice).
* @param maxLength - hard cap before the ellipsis.
* @returns one line safe to put in a WeCom message.
*/
function redactArguments(raw, maxLength = 160) {
	if (raw === void 0 || raw.trim() === "") return "（无参数）";
	let text = raw;
	try {
		const parsed = redactValue(JSON.parse(raw));
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
			const record = parsed;
			const field = SUMMARY_FIELDS.find((name) => typeof record[name] === "string");
			text = field === void 0 ? JSON.stringify(record) : String(record[field]);
		} else text = JSON.stringify(parsed);
	} catch {
		text = redactString(raw);
	}
	const flat = oneLine(text);
	return flat.length <= maxLength ? flat : `${flat.slice(0, maxLength - 1)}…`;
}
/**
* 生成一个对同一个机器人永不重复的卡片任务编号。
* @param seed - 进程内自增序号，仅用于并发时避免撞车。
* @returns 时间戳 + 序号 + 随机后缀。
*/
function makeTaskId(seed) {
	const stamp = Date.now().toString(36);
	const suffix = Math.random().toString(36).slice(2, 6);
	return `au${stamp}${seed.toString(36)}${suffix}`;
}
/** Render the plain-text fallback prompt (used when cards fail). */
function formatApprovalText(entry, position, timeoutMinutes) {
	const lines = [`🔐 需要你批准一次操作（${String(position.index)}/${String(position.total)}）`, `工具：${entry.toolName}`];
	if (entry.reason !== void 0 && entry.reason !== "") lines.push(`原因：${entry.reason}`);
	lines.push(`内容：${entry.summary}`);
	lines.push(`回复「同意 ${entry.id}」放行这一次，或「拒绝 ${entry.id}」拒绝（${String(timeoutMinutes)} 分钟内有效）`);
	return lines.join("\n");
}
/**
* Build the button card for one pending approval.
* @param entry - the pending request.
* @param timeoutMinutes - shown in the subtitle so the user knows the window.
* @returns a `button_interaction` card.
*/
function buildApprovalCard(entry, timeoutMinutes) {
	const subtitle = entry.reason === void 0 || entry.reason === "" ? entry.summary : `${entry.reason}｜${entry.summary}`;
	return {
		card_type: "button_interaction",
		task_id: entry.taskId,
		main_title: {
			title: "需要你批准一次操作",
			desc: entry.toolName
		},
		sub_title_text: `${subtitle.slice(0, 110)}（${String(timeoutMinutes)} 分钟内有效）`,
		button_list: [{
			text: "同意",
			key: `${APPROVE_PREFIX}${entry.id}`,
			style: 1
		}, {
			text: "拒绝",
			key: `${REJECT_PREFIX}${entry.id}`,
			style: 2
		}]
	};
}
/** Words a user may type to approve. */
const APPROVE_WORDS = [
	"同意",
	"批准",
	"允许",
	"可以",
	"approve",
	"allow",
	"yes",
	"y"
];
/** Words a user may type to reject. */
const REJECT_WORDS = [
	"拒绝",
	"不同意",
	"不允许",
	"不行",
	"reject",
	"deny",
	"no",
	"n"
];
/**
* Parse a plain-text approval reply such as `同意 3` or `拒绝`.
*
* A bare word is only accepted when `solePendingId` is given, so an ambiguous
* "同意" never decides the wrong request.
* @param text - inbound message text (already trimmed of bot mentions).
* @param solePendingId - id to use when the message names none.
* @returns the decision plus the request id, or undefined when unrelated.
*/
function parseApprovalReply(text, solePendingId) {
	const normalized = oneLine(text).toLowerCase();
	if (normalized === "") return void 0;
	const match = /^(同意|批准|允许|可以|approve|allow|yes|y|拒绝|不同意|不允许|不行|reject|deny|no|n)\s*#?\s*([A-Za-z0-9_-]{1,16})?$/i.exec(normalized);
	if (match === null) return void 0;
	const word = (match[1] ?? "").toLowerCase();
	const explicitId = match[2];
	const decision = APPROVE_WORDS.includes(word) ? "allowed-once" : "rejected";
	if (!REJECT_WORDS.includes(word) && !APPROVE_WORDS.includes(word)) return void 0;
	const id = explicitId ?? solePendingId;
	if (id === void 0) return void 0;
	return {
		id,
		decision
	};
}
/** Parse a card button key into a decision plus request id. */
function parseButtonKey(key) {
	if (key.startsWith("approve:")) {
		const id = key.slice(8);
		return id === "" ? void 0 : {
			id,
			decision: "allowed-once"
		};
	}
	if (key.startsWith("reject:")) {
		const id = key.slice(7);
		return id === "" ? void 0 : {
			id,
			decision: "rejected"
		};
	}
}
/**
* Serial queue for pending approvals.
*
* Only one prompt is on the wire at a time: a row of cards in WeCom is easy to
* mis-click, and a mis-click here grants one out-of-sandbox operation. The next
* prompt is sent as soon as the active one settles.
*/
var ApprovalQueue = class {
	waiting = [];
	active;
	hooks;
	constructor(hooks) {
		this.hooks = hooks;
	}
	/** Number of prompts not yet decided (including the active one). */
	get size() {
		return this.waiting.length + (this.active === void 0 ? 0 : 1);
	}
	/** The id of the prompt currently on the wire, if any. */
	get activeId() {
		return this.active?.id;
	}
	/** Look up a pending entry without removing it. */
	get(id) {
		if (this.active?.id === id) return this.active;
		return this.waiting.find((entry) => entry.id === id);
	}
	/** Queue one approval and start it when the wire is free. */
	add(entry) {
		this.waiting.push(entry);
		this.pump();
	}
	/**
	* Decide one request.
	* @param id - request id from a button key or text reply.
	* @param decision - what the user chose.
	* @param outcome - how it left the queue (defaults to the decision).
	* @returns true when a pending request matched.
	*/
	settle(id, decision, outcome = decision) {
		const index = this.waiting.findIndex((entry) => entry.id === id);
		if (index >= 0) {
			const [entry] = this.waiting.splice(index, 1);
			if (entry === void 0) return false;
			this.hooks.done(entry, outcome);
			entry.settle(decision);
			return true;
		}
		if (this.active?.id !== id) return false;
		const entry = this.active;
		this.active = void 0;
		this.hooks.done(entry, outcome);
		entry.settle(decision);
		this.pump();
		return true;
	}
	/** Drop every pending prompt (used on shutdown) without deciding them. */
	clear() {
		for (const entry of this.waiting.splice(0)) this.hooks.done(entry, "unavailable");
		const active = this.active;
		this.active = void 0;
		if (active !== void 0) this.hooks.done(active, "unavailable");
	}
	/** Send the next prompt when nothing is on the wire. */
	async pump() {
		if (this.active !== void 0) return;
		const next = this.waiting.shift();
		if (next === void 0) return;
		this.active = next;
		try {
			await this.hooks.send(next, {
				index: 1,
				total: this.waiting.length + 1
			});
		} catch (error) {
			this.active = void 0;
			this.hooks.done(next, "unavailable");
			next.settle("rejected");
			this.pump();
		}
	}
};
/** PNG signature (first 8 bytes). */
const PNG_MAGIC = Buffer.from([
	137,
	80,
	78,
	71,
	13,
	10,
	26,
	10
]);
/** `![alt](url)` or `[text](url)`, capturing the destination. */
const MARKDOWN_LINK = /!?\[(?:[^\]]*?)\]\(\s*(<[^>]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
/**
* Pull destination URLs from Markdown images and links, in order.
* @param text - assistant reply body.
* @returns raw destinations (angle brackets already stripped).
*/
function extractMarkdownUrls(text) {
	const urls = [];
	for (const match of text.matchAll(MARKDOWN_LINK)) {
		const raw = match[1];
		if (raw === void 0) continue;
		const dest = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
		if (dest !== "") urls.push(dest);
	}
	return urls;
}
/**
* Chat id for `sendMediaMessage`: group `chatid`, otherwise the sender userid.
* @param frame - inbound WeCom frame.
* @param sender - userid used for 1:1 chats.
*/
function resolveChatId(frame, sender) {
	const chattype = frame.body?.chattype;
	const chatid = frame.body?.chatid;
	if ((chattype === "group" || chattype === 2 || chattype === "2") && chatid) return chatid;
	if (!(chattype === "single" || chattype === 1 || chattype === "1") && chatid) return chatid;
	return sender;
}
function stripQueryHash(url) {
	const noHash = url.split("#")[0] ?? url;
	return noHash.split("?")[0] ?? noHash;
}
function isRemote(url) {
	return /^(?:https?:|data:|mailto:|file:)/i.test(url);
}
function isPngPath(url) {
	return /\.png$/i.test(url);
}
function containedIn(root, target) {
	const rel = relative(root, target);
	if (rel === "") return false;
	if (isAbsolute(rel)) return false;
	if (rel === ".." || rel.startsWith(`..${sep}`)) return false;
	return true;
}
function tryRealpath(path) {
	try {
		return realpathSync(path);
	} catch {
		return;
	}
}
/**
* Resolve Markdown destinations to workspace PNG files.
* @param text - untruncated assistant reply.
* @param workspace - Agent cwd / plugin `workspace`.
* @param options - optional size/count caps.
*/
function collectReplyPngs(text, workspace, options) {
	const maxBytes = options?.maxBytes ?? 10485760;
	const maxCount = options?.maxCount ?? 10;
	const images = [];
	const skipped = [];
	const seen = /* @__PURE__ */ new Set();
	const root = tryRealpath(workspace);
	if (root === void 0) {
		skipped.push(`工作区不可读: ${workspace}`);
		return {
			images,
			skipped
		};
	}
	for (const raw of extractMarkdownUrls(text)) {
		const url = stripQueryHash(raw.trim());
		if (url === "" || isRemote(url)) continue;
		if (!isPngPath(url)) continue;
		if (images.length >= maxCount) {
			skipped.push(`超过 ${maxCount} 张上限，忽略后续图片`);
			break;
		}
		const real = tryRealpath(resolve(root, url));
		if (real === void 0) {
			skipped.push(`文件不存在: ${url}`);
			continue;
		}
		if (!containedIn(root, real)) {
			skipped.push(`越出工作区: ${url}`);
			continue;
		}
		if (seen.has(real)) continue;
		let size;
		try {
			size = statSync(real).size;
		} catch {
			skipped.push(`无法读取: ${url}`);
			continue;
		}
		if (size > maxBytes) {
			skipped.push(`超过 ${maxBytes} 字节: ${url}`);
			continue;
		}
		let buffer;
		try {
			buffer = readFileSync(real);
		} catch {
			skipped.push(`无法读取: ${url}`);
			continue;
		}
		if (buffer.subarray(0, PNG_MAGIC.length).compare(PNG_MAGIC) !== 0) {
			skipped.push(`不是 PNG: ${url}`);
			continue;
		}
		seen.add(real);
		images.push({
			absPath: real,
			filename: basename(real),
			buffer
		});
	}
	return {
		images,
		skipped
	};
}
function mediaIdOf(result) {
	const id = result.media_id ?? result.mediaId;
	return id !== void 0 && id !== "" ? id : void 0;
}
/**
* Upload each PNG then push it as a WeCom image message.
* Failures are logged and do not abort the remaining files.
* @param ws - WeCom client.
* @param chatid - 1:1 userid or group chatid.
* @param images - files from {@link collectReplyPngs}.
* @returns counts of sent vs failed filenames.
*/
async function sendCollectedPngs(ws, chatid, images) {
	const failed = [];
	let sent = 0;
	for (const image of images) try {
		const mediaId = mediaIdOf(await ws.uploadMedia(image.buffer, {
			type: "image",
			filename: image.filename
		}));
		if (mediaId === void 0) {
			failed.push(image.filename);
			console.error(`[im-bridge] 上传成功但无 media_id: ${image.filename}`);
			continue;
		}
		await ws.sendMediaMessage(chatid, "image", mediaId);
		sent++;
		console.log(`[im-bridge] 已发送图片 ${image.filename} (${image.buffer.length}B)`);
	} catch (error) {
		failed.push(image.filename);
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[im-bridge] 发送图片失败 ${image.filename}: ${message}`);
	}
	return {
		sent,
		failed
	};
}
// src/session-key.ts
/**
* Route WeCom inbound frames onto one DSH session per chat window:
* 1:1 by userid, groups by chatid.
*/
/** Single-chat frame with no userid — caller must refuse, not merge. */
var WecomSessionReject = class extends Error {
	/** Short WeCom reply when the frame cannot be routed. */
	reply;
	/**
	* @param reply - text sent back on the inbound frame.
	*/
	constructor(reply) {
		super(reply);
		this.name = "WecomSessionReject";
		this.reply = reply;
	}
};
/**
* Sender userid from official `from.userid`, then `body.userid`.
* Does not read `sender` (not on the SDK message type).
*/
function senderUserid(frame) {
	const from = frame.body?.from?.userid?.trim();
	if (from) return from;
	const body = frame.body?.userid?.trim();
	if (body) return body;
	return "";
}
function isGroupChat(chattype, chatid) {
	if (chattype === "group" || chattype === 2 || chattype === "2") return true;
	if (chatid !== "" && chattype !== "single" && chattype !== 1 && chattype !== "1") return true;
	return false;
}
/** GUI channel prefix by window kind (no userid / chatid). */
const WECOM_TITLE_PREFIX = {
	single: "企微·私聊",
	group: "企微·群"
};
/** Leading `企微·` / previously used `企业微信·` channel labels. */
const CHANNEL_PREFIX = /^(?:企业微信|企微)·(?:私聊|群)(?:·[^\s·]+)?\s*/u;
/**
* Sidebar title: channel kind plus first-prompt text, never an id.
* @param kind - {@link WecomSessionRef.kind}.
* @param raw - automatic or previously prefixed title.
*/
function wecomDisplayTitle(kind, raw, who) {
	const base = WECOM_TITLE_PREFIX[kind];
	const label = who !== void 0 && who !== "" ? `${base}·${who}` : base;
	const stripped = raw.replace(CHANNEL_PREFIX, "").trim();
	return stripped === "" ? label : `${label} ${stripped}`;
}
/** One leading `@nickname` and its separator; JS `\s` covers WeCom's U+00A0 and U+2005. */
const LEADING_MENTION = /^@[^\s@]+(?:\s+|$)/u;
/**
* Drop the `@bot` mentions WeCom prepends to a group message, so the model
* input and the generated title both start at the actual request. Mentions
* later in the text stay; a message that is nothing but mentions is returned
* unchanged rather than emptied.
* @param text - trimmed inbound message text.
*/
function stripBotMention(text) {
	let rest = text;
	for (let match = LEADING_MENTION.exec(rest); match !== null; match = LEADING_MENTION.exec(rest)) rest = rest.slice(match[0].length);
	const stripped = rest.trim();
	return stripped === "" ? text : stripped;
}
/** Previously pinned `企微·私聊/群 <id>` titles from the id-based rename. */
function isLegacyPinnedWecomTitle(title) {
	return /^(?:企微·(?:私聊|群))\s+[A-Za-z0-9][A-Za-z0-9_-]*$/.test(title.trim());
}
function singleRef(sender) {
	return {
		key: `single:${sender}`,
		kind: "single",
		sender
	};
}
/**
* Stable DSH session id for one epoch of a WeCom window (survives process
* restart). Epoch 1 carries no suffix, so ids minted before archiving support
* keep resolving to the same session.
* @param key - {@link WecomSessionRef.key}.
* @param epoch - 1-based session generation for this window.
*/
function wecomSessionId(key, epoch = 1) {
	const hex = createHash("sha256").update(key).digest("hex").slice(0, 16);
	return epoch <= 1 ? `wecom-${hex}` : `wecom-${hex}-${epoch}`;
}
/**
* Bind a WeCom window to its first non-archived epoch. Archiving a session in
* the GUI hides it everywhere with no way back, so its epoch is skipped and
* the window continues in the next one; the chosen id adopts a live Agent,
* resumes a persisted session, or starts a new one.
* @param key - {@link WecomSessionRef.key}.
* @param state - live / persisted / archived knowledge per candidate id.
*/
function planWecomBind(key, state) {
	const limit = state.archived.size + 1;
	for (let epoch = 1; epoch <= limit; epoch += 1) {
		const sessionId = wecomSessionId(key, epoch);
		if (state.archived.has(sessionId)) continue;
		if (state.live(sessionId)) return {
			sessionId,
			bind: "adopt",
			epoch
		};
		if (state.stored.has(sessionId)) return {
			sessionId,
			bind: "resume",
			epoch
		};
		return {
			sessionId,
			bind: "create",
			epoch
		};
	}
	throw new Error(`im-bridge: no free session epoch for ${key} within ${String(limit)} candidates`);
}
/**
* Map one inbound frame to a chat-window session.
* Group without `chatid` falls back to 1:1 when userid is present.
* 1:1 without userid throws {@link WecomSessionReject}.
*/
function resolveWecomSession(frame) {
	const sender = senderUserid(frame);
	const chattype = frame.body?.chattype;
	const chatid = frame.body?.chatid?.trim() ?? "";
	if (isGroupChat(chattype, chatid)) {
		if (chatid === "") {
			if (sender === "") throw new WecomSessionReject("无法识别会话，已忽略");
			console.error(`[im-bridge] 群消息缺少 chatid, 退回单聊 key from=${sender}`);
			return singleRef(sender);
		}
		return {
			key: `group:${chatid}`,
			kind: "group",
			sender,
			chatid
		};
	}
	if (sender === "") throw new WecomSessionReject("无法识别发送者，已忽略");
	return singleRef(sender);
}
// src/prompt-variable.ts
/**
* Register one prompt variable, best effort: an older host without
* `variable()` (or one that rejects a duplicate name) must not break the
* channel install, so failures only warn.
*/
function registerPromptVariable(prompt, name, provider) {
	try {
		prompt.variable(name, provider);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[im-bridge] 注册 {{${name}}} 提示词变量失败: ${message}`);
	}
}
// src/persistence-compat.ts
/**
* Convert stored-session list entries into flat headers.
* @param entries - raw `sessionPersistence.list()` result.
* @returns headers with a string id, in input order.
*/
function persistedSessionHeaders(entries) {
	const headers = [];
	for (const entry of entries) {
		if (entry === null || typeof entry !== "object") continue;
		const snapshot = entry;
		const header = snapshot.header !== null && typeof snapshot.header === "object" ? snapshot.header : entry;
		if (typeof header.id === "string" && header.id !== "") headers.push(header);
	}
	return headers;
}
// src/workspace-router.ts
/**
* Command heads the bridge handles itself: `/ws`, `/workspace`, `/workspaces`
* and `/工作区`, followed by optional arguments. A head glued to more letters
* (`/wss`, `/workspacex`) must not match, hence the argument group requires
* whitespace.
*/
const COMMAND_PATTERN$1 = /^\/(ws|workspace|workspaces|工作区)(?:\s+([\s\S]*))?$/i;
/** Arguments that map onto a dedicated command kind. */
const ADD_PATTERN = /^add(?:\s+([\s\S]*))?$/i;
/**
* Parse one inbound text message as a workspace command.
* @param text - trimmed message text after the bot mention is stripped.
* @returns the parsed command, or `undefined` when the text is ordinary chat.
*/
function parseWorkspaceCommand(text) {
	const match = COMMAND_PATTERN$1.exec(text.trim());
	if (match === null) return void 0;
	const args = (match[2] ?? "").trim();
	if (args === "") return { kind: "list" };
	const lower = args.toLowerCase();
	if (lower === "help" || lower === "?" || args === "帮助") return { kind: "help" };
	if (lower === "reset" || lower === "default") return { kind: "reset" };
	if (lower === "list") return { kind: "list" };
	const add = ADD_PATTERN.exec(args);
	if (add !== null) return {
		kind: "add",
		path: (add[1] ?? "").trim()
	};
	return {
		kind: "switch",
		selector: args
	};
}
/**
* Session key backing one window's Agent, per workspace.
*
* The default workspace keeps the bare window key so windows created before
* multi-workspace support keep their `wecom-*` session ids; every other
* workspace appends its registry id, giving each workspace an independent
* session that is resumed when the window switches back.
* @param windowKey - {@link WecomSessionRef.key}-style `single:<userid>` / `group:<chatid>`.
* @param binding - workspace the window is bound to.
* @param defaultWorkspacePath - path of the configured default workspace.
* @returns the session key to look the chat state up under.
*/
function sessionKeyForWorkspace(windowKey, binding, defaultWorkspacePath) {
	return binding.path === defaultWorkspacePath ? windowKey : `${windowKey}#ws=${binding.id}`;
}
/** Drop trailing separators so `/path` and `/path/` compare equal. */
function trimTrailingSlash(path) {
	const trimmed = path.replace(/\/+$/u, "");
	return trimmed === "" ? path : trimmed;
}
/** Final path segment without importing `node:path` (keeps this module pure). */
function pathBasename(path) {
	const trimmed = path.replace(/\/+$/u, "");
	const index = trimmed.lastIndexOf("/");
	return index === -1 ? trimmed : trimmed.slice(index + 1);
}
/**
* Pick one workspace out of an ordered list.
*
* Accepted spellings, in order: a 1-based decimal index, an exact path
* (trailing slashes ignored), an exact registry id, an exact title
* (case-insensitive), and finally a unique directory basename. Ambiguous
* titles are refused rather than guessed, so a switch never lands on the
* wrong directory.
* @param entries - workspaces in registry display order (the `/ws` list order).
* @param selector - what the user typed after `/ws`.
* @returns the matched entry, or the reason to reply with.
*/
function resolveWorkspaceSelector(entries, selector) {
	const key = selector.trim();
	if (key === "") return {
		ok: false,
		reason: "未提供工作区选择器。用法：/ws <序号|title|路径|id>"
	};
	if (/^\d+$/u.test(key)) {
		const index = Number(key);
		if (index < 1 || index > entries.length) return {
			ok: false,
			reason: `序号 ${key} 超出范围（当前共 ${String(entries.length)} 个工作区，序号 1-${String(entries.length)}）`
		};
		const entry = entries[index - 1];
		if (entry === void 0) return {
			ok: false,
			reason: `序号 ${key} 超出范围`
		};
		return {
			ok: true,
			entry
		};
	}
	const keyPath = trimTrailingSlash(key);
	const byPath = entries.find((entry) => trimTrailingSlash(entry.path) === keyPath);
	if (byPath !== void 0) return {
		ok: true,
		entry: byPath
	};
	const byId = entries.find((entry) => entry.id === key);
	if (byId !== void 0) return {
		ok: true,
		entry: byId
	};
	const lower = key.toLowerCase();
	const byTitle = entries.filter((entry) => entry.title.toLowerCase() === lower);
	if (byTitle.length === 1) return {
		ok: true,
		entry: byTitle[0]
	};
	if (byTitle.length > 1) return {
		ok: false,
		reason: `标题「${key}」对应 ${String(byTitle.length)} 个工作区，请改用路径或 id 指定`
	};
	const byBasename = entries.filter((entry) => pathBasename(entry.path).toLowerCase() === lower);
	if (byBasename.length === 1) return {
		ok: true,
		entry: byBasename[0]
	};
	if (byBasename.length > 1) return {
		ok: false,
		reason: `路径末段「${key}」对应 ${String(byBasename.length)} 个工作区，请改用完整路径或 id 指定`
	};
	return {
		ok: false,
		reason: `未找到匹配的工作区：${key}。发 /ws 查看列表`
	};
}
// src/workspace-compat.ts
/**
* Read a workspace's canonical main directory from either shape.
* @param workspace - workspace record or its directory-bearing subset.
* @param environments - registry's environment store (`undefined` before 0.4).
* @returns the directory path, or `undefined` when neither shape yields one.
*/
function workspaceDirectory(workspace, environments) {
	if (typeof workspace.path === "string") return workspace.path;
	const id = workspace.defaultEnvironmentId;
	if (typeof id !== "string" || id === "" || environments === void 0) return void 0;
	try {
		return environments.mainDirectory(id);
	} catch {
		return;
	}
}
/**
* Report whether a workspace's directory still exists: use the legacy
* `status()` when the host still provides it, otherwise check the resolved
* directory on the filesystem.
* @param workspace - workspace record, optionally carrying `status()`.
* @param directory - directory path resolved by {@link workspaceDirectory}.
* @param isDirectory - filesystem check supplied by the host side.
* @returns `'ok'` or `'missing-dir'`.
*/
async function workspaceDirectoryStatus(workspace, directory, isDirectory) {
	if (typeof workspace.status === "function") return workspace.status();
	return directory !== void 0 && isDirectory(directory) ? "ok" : "missing-dir";
}
// src/session-router.ts
/**
* Command heads the bridge handles itself: `/s`, `/session` and `/会话`,
* followed by optional arguments. A head glued to more letters (`/sx`,
* `/sessionx`) must not match, hence the argument group requires whitespace.
*/
const COMMAND_PATTERN = /^\/(s|session|会话)(?:\s+([\s\S]*))?$/i;
/**
* Session ids are DSH-shaped identifiers: letters and digits first, then
* letters, digits and `._:-`. Anything else (spaces, CJK, leading `-`) means
* the message was ordinary chat that merely started with `/s`.
*/
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
/**
* A list index is pure digits, 1–3 wide (`/s 1` … `/s 999`); digits glued to
* anything else (`1a`) are not one.
*/
const BIND_INDEX_PATTERN = /^[0-9]{1,3}$/;
/**
* Digit-led arguments are index attempts only — real session ids start with a
* letter — so anything digit-led that is not a valid index is plain chat.
*/
const DIGIT_LED_PATTERN = /^[0-9]/;
/**
* Parse one inbound text message as a session command.
* @param text - trimmed message text after the bot mention is stripped.
* @returns the parsed command, or `undefined` when the text is ordinary chat.
*/
function parseSessionCommand(text) {
	const match = COMMAND_PATTERN.exec(text.trim());
	if (match === null) return void 0;
	const args = (match[2] ?? "").trim();
	if (args === "") return { kind: "list" };
	const lower = args.toLowerCase();
	if (lower === "list") return { kind: "list" };
	if (lower === "more" || args === "更多") return { kind: "more" };
	if (lower === "help" || lower === "?" || args === "帮助") return { kind: "help" };
	if (lower === "reset" || lower === "default") return { kind: "reset" };
	if (DIGIT_LED_PATTERN.test(args)) {
		if (!BIND_INDEX_PATTERN.test(args)) return void 0;
		const index = Number.parseInt(args, 10);
		if (index < 1) return void 0;
		return {
			kind: "bindIndex",
			index
		};
	}
	if (!SESSION_ID_PATTERN.test(args)) return void 0;
	return {
		kind: "bind",
		sessionId: args
	};
}
/**
* Session key backing one window's Agent for a pinned session.
*
* Appends the pinned session id to the bare window key so every pinned session
* gets its own state slot while unpinned windows keep their legacy ids.
* @param windowKey - {@link WecomSessionRef.key}-style `single:<userid>` / `group:<chatid>`.
* @param sessionId - the pinned DSH session id.
* @returns the session key to look the chat state up under.
*/
function sessionKeyForPinnedSession(windowKey, sessionId) {
	return `${windowKey}#sid=${sessionId}`;
}
// node_modules/.pnpm/fflate@0.8.3/node_modules/fflate/esm/index.mjs
var require$1 = createRequire$1("/");
var _a;
try {
	_a = require$1("worker_threads"), _a.Worker, _a.isMarkedAsUntransferable;
} catch (e) {}
var u8 = Uint8Array;
var u16 = Uint16Array;
var i32 = Int32Array;
var fleb = new u8([
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	0,
	1,
	1,
	1,
	1,
	2,
	2,
	2,
	2,
	3,
	3,
	3,
	3,
	4,
	4,
	4,
	4,
	5,
	5,
	5,
	5,
	0,
	0,
	0,
	0
]);
var fdeb = new u8([
	0,
	0,
	0,
	0,
	1,
	1,
	2,
	2,
	3,
	3,
	4,
	4,
	5,
	5,
	6,
	6,
	7,
	7,
	8,
	8,
	9,
	9,
	10,
	10,
	11,
	11,
	12,
	12,
	13,
	13,
	0,
	0
]);
var clim = new u8([
	16,
	17,
	18,
	0,
	8,
	7,
	9,
	6,
	10,
	5,
	11,
	4,
	12,
	3,
	13,
	2,
	14,
	1,
	15
]);
var freb = function(eb, start) {
	var b = new u16(31);
	for (var i = 0; i < 31; ++i) b[i] = start += 1 << eb[i - 1];
	var r = new i32(b[30]);
	for (var i = 1; i < 30; ++i) for (var j = b[i]; j < b[i + 1]; ++j) r[j] = j - b[i] << 5 | i;
	return {
		b,
		r
	};
};
var _a = freb(fleb, 2);
var fl = _a.b;
var revfl = _a.r;
fl[28] = 258, revfl[258] = 28;
var _b = freb(fdeb, 0);
var fd = _b.b;
_b.r;
var rev = new u16(32768);
for (var i = 0; i < 32768; ++i) {
	var x = (i & 43690) >> 1 | (i & 21845) << 1;
	x = (x & 52428) >> 2 | (x & 13107) << 2;
	x = (x & 61680) >> 4 | (x & 3855) << 4;
	rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
}
var hMap = (function(cd, mb, r) {
	var s = cd.length;
	var i = 0;
	var l = new u16(mb);
	for (; i < s; ++i) if (cd[i]) ++l[cd[i] - 1];
	var le = new u16(mb);
	for (i = 1; i < mb; ++i) le[i] = le[i - 1] + l[i - 1] << 1;
	var co;
	if (r) {
		co = new u16(1 << mb);
		var rvb = 15 - mb;
		for (i = 0; i < s; ++i) if (cd[i]) {
			var sv = i << 4 | cd[i];
			var r_1 = mb - cd[i];
			var v = le[cd[i] - 1]++ << r_1;
			for (var m = v | (1 << r_1) - 1; v <= m; ++v) co[rev[v] >> rvb] = sv;
		}
	} else {
		co = new u16(s);
		for (i = 0; i < s; ++i) if (cd[i]) co[i] = rev[le[cd[i] - 1]++] >> 15 - cd[i];
	}
	return co;
});
var flt = new u8(288);
for (var i = 0; i < 144; ++i) flt[i] = 8;
for (var i = 144; i < 256; ++i) flt[i] = 9;
for (var i = 256; i < 280; ++i) flt[i] = 7;
for (var i = 280; i < 288; ++i) flt[i] = 8;
var fdt = new u8(32);
for (var i = 0; i < 32; ++i) fdt[i] = 5;
var flrm = /*#__PURE__*/ hMap(flt, 9, 1);
var fdrm = /*#__PURE__*/ hMap(fdt, 5, 1);
var max = function(a) {
	var m = a[0];
	for (var i = 1; i < a.length; ++i) if (a[i] > m) m = a[i];
	return m;
};
var bits = function(d, p, m) {
	var o = p / 8 | 0;
	return (d[o] | d[o + 1] << 8) >> (p & 7) & m;
};
var bits16 = function(d, p) {
	var o = p / 8 | 0;
	return (d[o] | d[o + 1] << 8 | d[o + 2] << 16) >> (p & 7);
};
var shft = function(p) {
	return (p + 7) / 8 | 0;
};
var slc = function(v, s, e) {
	if (s == null || s < 0) s = 0;
	if (e == null || e > v.length) e = v.length;
	return new u8(v.subarray(s, e));
};
var ec = [
	"unexpected EOF",
	"invalid block type",
	"invalid length/literal",
	"invalid distance",
	"stream finished",
	"no stream handler",
	,
	"no callback",
	"invalid UTF-8 data",
	"extra field too long",
	"date not in range 1980-2099",
	"filename too long",
	"stream finishing",
	"invalid zip data"
];
var err = function(ind, msg, nt) {
	var e = new Error(msg || ec[ind]);
	e.code = ind;
	if (Error.captureStackTrace) Error.captureStackTrace(e, err);
	if (!nt) throw e;
	return e;
};
var inflt = function(dat, st, buf, dict) {
	var sl = dat.length, dl = dict ? dict.length : 0;
	if (!sl || st.f && !st.l) return buf || new u8(0);
	var noBuf = !buf;
	var resize = noBuf || st.i != 2;
	var noSt = st.i;
	if (noBuf) buf = new u8(sl * 3);
	var cbuf = function(l) {
		var bl = buf.length;
		if (l > bl) {
			var nbuf = new u8(Math.max(bl * 2, l));
			nbuf.set(buf);
			buf = nbuf;
		}
	};
	var final = st.f || 0, pos = st.p || 0, bt = st.b || 0, lm = st.l, dm = st.d, lbt = st.m, dbt = st.n;
	var tbts = sl * 8;
	do {
		if (!lm) {
			final = bits(dat, pos, 1);
			var type = bits(dat, pos + 1, 3);
			pos += 3;
			if (!type) {
				var s = shft(pos) + 4, l = dat[s - 4] | dat[s - 3] << 8, t = s + l;
				if (t > sl) {
					if (noSt) err(0);
					break;
				}
				if (resize) cbuf(bt + l);
				buf.set(dat.subarray(s, t), bt);
				st.b = bt += l, st.p = pos = t * 8, st.f = final;
				continue;
			} else if (type == 1) lm = flrm, dm = fdrm, lbt = 9, dbt = 5;
			else if (type == 2) {
				var hLit = bits(dat, pos, 31) + 257, hcLen = bits(dat, pos + 10, 15) + 4;
				var tl = hLit + bits(dat, pos + 5, 31) + 1;
				pos += 14;
				var ldt = new u8(tl);
				var clt = new u8(19);
				for (var i = 0; i < hcLen; ++i) clt[clim[i]] = bits(dat, pos + i * 3, 7);
				pos += hcLen * 3;
				var clb = max(clt), clbmsk = (1 << clb) - 1;
				var clm = hMap(clt, clb, 1);
				for (var i = 0; i < tl;) {
					var r = clm[bits(dat, pos, clbmsk)];
					pos += r & 15;
					var s = r >> 4;
					if (s < 16) ldt[i++] = s;
					else {
						var c = 0, n = 0;
						if (s == 16) n = 3 + bits(dat, pos, 3), pos += 2, c = ldt[i - 1];
						else if (s == 17) n = 3 + bits(dat, pos, 7), pos += 3;
						else if (s == 18) n = 11 + bits(dat, pos, 127), pos += 7;
						while (n--) ldt[i++] = c;
					}
				}
				var lt = ldt.subarray(0, hLit), dt = ldt.subarray(hLit);
				lbt = max(lt);
				dbt = max(dt);
				lm = hMap(lt, lbt, 1);
				dm = hMap(dt, dbt, 1);
			} else err(1);
			if (pos > tbts) {
				if (noSt) err(0);
				break;
			}
		}
		if (resize) cbuf(bt + 131072);
		var lms = (1 << lbt) - 1, dms = (1 << dbt) - 1;
		var lpos = pos;
		for (;; lpos = pos) {
			var c = lm[bits16(dat, pos) & lms], sym = c >> 4;
			pos += c & 15;
			if (pos > tbts) {
				if (noSt) err(0);
				break;
			}
			if (!c) err(2);
			if (sym < 256) buf[bt++] = sym;
			else if (sym == 256) {
				lpos = pos, lm = null;
				break;
			} else {
				var add = sym - 254;
				if (sym > 264) {
					var i = sym - 257, b = fleb[i];
					add = bits(dat, pos, (1 << b) - 1) + fl[i];
					pos += b;
				}
				var d = dm[bits16(dat, pos) & dms], dsym = d >> 4;
				if (!d) err(3);
				pos += d & 15;
				var dt = fd[dsym];
				if (dsym > 3) {
					var b = fdeb[dsym];
					dt += bits16(dat, pos) & (1 << b) - 1, pos += b;
				}
				if (pos > tbts) {
					if (noSt) err(0);
					break;
				}
				if (resize) cbuf(bt + 131072);
				var end = bt + add;
				if (bt < dt) {
					var shift = dl - dt, dend = Math.min(dt, end);
					if (shift + bt < 0) err(3);
					for (; bt < dend; ++bt) buf[bt] = dict[shift + bt];
				}
				for (; bt < end; ++bt) buf[bt] = buf[bt - dt];
			}
		}
		st.l = lm, st.p = lpos, st.b = bt, st.f = final;
		if (lm) final = 1, st.m = lbt, st.d = dm, st.n = dbt;
	} while (!final);
	return bt != buf.length && noBuf ? slc(buf, 0, bt) : buf.subarray(0, bt);
};
var et = /*#__PURE__*/ new u8(0);
var b2 = function(d, b) {
	return d[b] | d[b + 1] << 8;
};
var b4 = function(d, b) {
	return (d[b] | d[b + 1] << 8 | d[b + 2] << 16 | d[b + 3] << 24) >>> 0;
};
var b8 = function(d, b) {
	return b4(d, b) + b4(d, b + 4) * 4294967296;
};
function inflateSync(data, opts) {
	return inflt(data, { i: 2 }, opts && opts.out, opts && opts.dictionary);
}
var td = typeof TextDecoder != "undefined" && /*#__PURE__*/ new TextDecoder();
try {
	td.decode(et, { stream: true });
} catch (e) {}
var dutf8 = function(d) {
	for (var r = "", i = 0;;) {
		var c = d[i++];
		var eb = (c > 127) + (c > 223) + (c > 239);
		if (i + eb > d.length) return {
			s: r,
			r: slc(d, i - 1)
		};
		if (!eb) r += String.fromCharCode(c);
		else if (eb == 3) c = ((c & 15) << 18 | (d[i++] & 63) << 12 | (d[i++] & 63) << 6 | d[i++] & 63) - 65536, r += String.fromCharCode(55296 | c >> 10, 56320 | c & 1023);
		else if (eb & 1) r += String.fromCharCode((c & 31) << 6 | d[i++] & 63);
		else r += String.fromCharCode((c & 15) << 12 | (d[i++] & 63) << 6 | d[i++] & 63);
	}
};
/**
* Converts a Uint8Array to a string
* @param dat The data to decode to string
* @param latin1 Whether or not to interpret the data as Latin-1. This should
*               not need to be true unless encoding to binary string.
* @returns The original UTF-8/Latin-1 string
*/
function strFromU8(dat, latin1) {
	if (latin1) {
		var r = "";
		for (var i = 0; i < dat.length; i += 16384) r += String.fromCharCode.apply(null, dat.subarray(i, i + 16384));
		return r;
	} else if (td) return td.decode(dat);
	else {
		var _a = dutf8(dat), s = _a.s, r = _a.r;
		if (r.length) err(8);
		return s;
	}
}
var slzh = function(d, b) {
	return b + 30 + b2(d, b + 26) + b2(d, b + 28);
};
var zh = function(d, b, z) {
	var fnl = b2(d, b + 28), efl = b2(d, b + 30), fn = strFromU8(d.subarray(b + 46, b + 46 + fnl), !(b2(d, b + 8) & 2048)), es = b + 46 + fnl;
	var _a = z64hs(d, es, efl, z, b4(d, b + 20), b4(d, b + 24), b4(d, b + 42)), sc = _a[0], su = _a[1], off = _a[2];
	return [
		b2(d, b + 10),
		sc,
		su,
		fn,
		es + efl + b2(d, b + 32),
		off
	];
};
var z64hs = function(d, b, l, z, sc, su, off) {
	var nsc = sc == 4294967295, nsu = su == 4294967295, noff = off == 4294967295, e = b + l;
	var nf = nsc + nsu + noff;
	if (z && nf) {
		for (; b + 4 < e; b += 4 + b2(d, b + 2)) if (b2(d, b) == 1) return [
			nsc ? b8(d, b + 4 + 8 * nsu) : sc,
			nsu ? b8(d, b + 4) : su,
			noff ? b8(d, b + 4 + 8 * (nsu + nsc)) : off,
			1
		];
		if (z < 2) err(13);
	}
	return [
		sc,
		su,
		off,
		0
	];
};
/**
* Synchronously decompresses a ZIP archive. Prefer using `unzip` for better
* performance with more than one file.
* @param data The raw compressed ZIP file
* @param opts The ZIP extraction options
* @returns The decompressed files
*/
function unzipSync(data, opts) {
	var files = {};
	var e = data.length - 22;
	for (; b4(data, e) != 101010256; --e) if (!e || data.length - e > 65558) err(13);
	var c = b2(data, e + 8);
	if (!c) return {};
	var o = b4(data, e + 16);
	var z = b4(data, e - 20) == 117853008;
	if (z) {
		var ze = b4(data, e - 12);
		z = b4(data, ze) == 101075792;
		if (z) {
			c = b4(data, ze + 32);
			o = b4(data, ze + 48);
		}
	}
	var fltr = opts && opts.filter;
	for (var i = 0; i < c; ++i) {
		var _a = zh(data, o, z), c_2 = _a[0], sc = _a[1], su = _a[2], fn = _a[3], no = _a[4], off = _a[5], b = slzh(data, off);
		o = no;
		if (!fltr || fltr({
			name: fn,
			size: sc,
			originalSize: su,
			compression: c_2
		})) {
			if (!c_2) files[fn] = slc(data, b, b + sc);
			else if (c_2 == 8) files[fn] = inflateSync(data.subarray(b, b + sc), { out: new u8(su) });
			else err(14, "unknown compression type " + c_2);
		}
	}
	return files;
}
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/identity.js
var require_identity = /* @__PURE__ */ __commonJSMin(((exports) => {
	const ALIAS = Symbol.for("yaml.alias");
	const DOC = Symbol.for("yaml.document");
	const MAP = Symbol.for("yaml.map");
	const PAIR = Symbol.for("yaml.pair");
	const SCALAR = Symbol.for("yaml.scalar");
	const SEQ = Symbol.for("yaml.seq");
	const NODE_TYPE = Symbol.for("yaml.node.type");
	const isAlias = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === ALIAS;
	const isDocument = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === DOC;
	const isMap = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === MAP;
	const isPair = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === PAIR;
	const isScalar = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === SCALAR;
	const isSeq = (node) => !!node && typeof node === "object" && node[NODE_TYPE] === SEQ;
	function isCollection(node) {
		if (node && typeof node === "object") switch (node[NODE_TYPE]) {
			case MAP:
			case SEQ: return true;
		}
		return false;
	}
	function isNode(node) {
		if (node && typeof node === "object") switch (node[NODE_TYPE]) {
			case ALIAS:
			case MAP:
			case SCALAR:
			case SEQ: return true;
		}
		return false;
	}
	const hasAnchor = (node) => (isScalar(node) || isCollection(node)) && !!node.anchor;
	exports.ALIAS = ALIAS;
	exports.DOC = DOC;
	exports.MAP = MAP;
	exports.NODE_TYPE = NODE_TYPE;
	exports.PAIR = PAIR;
	exports.SCALAR = SCALAR;
	exports.SEQ = SEQ;
	exports.hasAnchor = hasAnchor;
	exports.isAlias = isAlias;
	exports.isCollection = isCollection;
	exports.isDocument = isDocument;
	exports.isMap = isMap;
	exports.isNode = isNode;
	exports.isPair = isPair;
	exports.isScalar = isScalar;
	exports.isSeq = isSeq;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/visit.js
var require_visit = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	const BREAK = Symbol("break visit");
	const SKIP = Symbol("skip children");
	const REMOVE = Symbol("remove node");
	/**
	* Apply a visitor to an AST node or document.
	*
	* Walks through the tree (depth-first) starting from `node`, calling a
	* `visitor` function with three arguments:
	*   - `key`: For sequence values and map `Pair`, the node's index in the
	*     collection. Within a `Pair`, `'key'` or `'value'`, correspondingly.
	*     `null` for the root node.
	*   - `node`: The current node.
	*   - `path`: The ancestry of the current node.
	*
	* The return value of the visitor may be used to control the traversal:
	*   - `undefined` (default): Do nothing and continue
	*   - `visit.SKIP`: Do not visit the children of this node, continue with next
	*     sibling
	*   - `visit.BREAK`: Terminate traversal completely
	*   - `visit.REMOVE`: Remove the current node, then continue with the next one
	*   - `Node`: Replace the current node, then continue by visiting it
	*   - `number`: While iterating the items of a sequence or map, set the index
	*     of the next step. This is useful especially if the index of the current
	*     node has changed.
	*
	* If `visitor` is a single function, it will be called with all values
	* encountered in the tree, including e.g. `null` values. Alternatively,
	* separate visitor functions may be defined for each `Map`, `Pair`, `Seq`,
	* `Alias` and `Scalar` node. To define the same visitor function for more than
	* one node type, use the `Collection` (map and seq), `Value` (map, seq & scalar)
	* and `Node` (alias, map, seq & scalar) targets. Of all these, only the most
	* specific defined one will be used for each node.
	*/
	function visit(node, visitor) {
		const visitor_ = initVisitor(visitor);
		if (identity.isDocument(node)) {
			if (visit_(null, node.contents, visitor_, Object.freeze([node])) === REMOVE) node.contents = null;
		} else visit_(null, node, visitor_, Object.freeze([]));
	}
	/** Terminate visit traversal completely */
	visit.BREAK = BREAK;
	/** Do not visit the children of the current node */
	visit.SKIP = SKIP;
	/** Remove the current node */
	visit.REMOVE = REMOVE;
	function visit_(key, node, visitor, path) {
		const ctrl = callVisitor(key, node, visitor, path);
		if (identity.isNode(ctrl) || identity.isPair(ctrl)) {
			replaceNode(key, path, ctrl);
			return visit_(key, ctrl, visitor, path);
		}
		if (typeof ctrl !== "symbol") {
			if (identity.isCollection(node)) {
				path = Object.freeze(path.concat(node));
				for (let i = 0; i < node.items.length; ++i) {
					const ci = visit_(i, node.items[i], visitor, path);
					if (typeof ci === "number") i = ci - 1;
					else if (ci === BREAK) return BREAK;
					else if (ci === REMOVE) {
						node.items.splice(i, 1);
						i -= 1;
					}
				}
			} else if (identity.isPair(node)) {
				path = Object.freeze(path.concat(node));
				const ck = visit_("key", node.key, visitor, path);
				if (ck === BREAK) return BREAK;
				else if (ck === REMOVE) node.key = null;
				const cv = visit_("value", node.value, visitor, path);
				if (cv === BREAK) return BREAK;
				else if (cv === REMOVE) node.value = null;
			}
		}
		return ctrl;
	}
	/**
	* Apply an async visitor to an AST node or document.
	*
	* Walks through the tree (depth-first) starting from `node`, calling a
	* `visitor` function with three arguments:
	*   - `key`: For sequence values and map `Pair`, the node's index in the
	*     collection. Within a `Pair`, `'key'` or `'value'`, correspondingly.
	*     `null` for the root node.
	*   - `node`: The current node.
	*   - `path`: The ancestry of the current node.
	*
	* The return value of the visitor may be used to control the traversal:
	*   - `Promise`: Must resolve to one of the following values
	*   - `undefined` (default): Do nothing and continue
	*   - `visit.SKIP`: Do not visit the children of this node, continue with next
	*     sibling
	*   - `visit.BREAK`: Terminate traversal completely
	*   - `visit.REMOVE`: Remove the current node, then continue with the next one
	*   - `Node`: Replace the current node, then continue by visiting it
	*   - `number`: While iterating the items of a sequence or map, set the index
	*     of the next step. This is useful especially if the index of the current
	*     node has changed.
	*
	* If `visitor` is a single function, it will be called with all values
	* encountered in the tree, including e.g. `null` values. Alternatively,
	* separate visitor functions may be defined for each `Map`, `Pair`, `Seq`,
	* `Alias` and `Scalar` node. To define the same visitor function for more than
	* one node type, use the `Collection` (map and seq), `Value` (map, seq & scalar)
	* and `Node` (alias, map, seq & scalar) targets. Of all these, only the most
	* specific defined one will be used for each node.
	*/
	async function visitAsync(node, visitor) {
		const visitor_ = initVisitor(visitor);
		if (identity.isDocument(node)) {
			if (await visitAsync_(null, node.contents, visitor_, Object.freeze([node])) === REMOVE) node.contents = null;
		} else await visitAsync_(null, node, visitor_, Object.freeze([]));
	}
	/** Terminate visit traversal completely */
	visitAsync.BREAK = BREAK;
	/** Do not visit the children of the current node */
	visitAsync.SKIP = SKIP;
	/** Remove the current node */
	visitAsync.REMOVE = REMOVE;
	async function visitAsync_(key, node, visitor, path) {
		const ctrl = await callVisitor(key, node, visitor, path);
		if (identity.isNode(ctrl) || identity.isPair(ctrl)) {
			replaceNode(key, path, ctrl);
			return visitAsync_(key, ctrl, visitor, path);
		}
		if (typeof ctrl !== "symbol") {
			if (identity.isCollection(node)) {
				path = Object.freeze(path.concat(node));
				for (let i = 0; i < node.items.length; ++i) {
					const ci = await visitAsync_(i, node.items[i], visitor, path);
					if (typeof ci === "number") i = ci - 1;
					else if (ci === BREAK) return BREAK;
					else if (ci === REMOVE) {
						node.items.splice(i, 1);
						i -= 1;
					}
				}
			} else if (identity.isPair(node)) {
				path = Object.freeze(path.concat(node));
				const ck = await visitAsync_("key", node.key, visitor, path);
				if (ck === BREAK) return BREAK;
				else if (ck === REMOVE) node.key = null;
				const cv = await visitAsync_("value", node.value, visitor, path);
				if (cv === BREAK) return BREAK;
				else if (cv === REMOVE) node.value = null;
			}
		}
		return ctrl;
	}
	function initVisitor(visitor) {
		if (typeof visitor === "object" && (visitor.Collection || visitor.Node || visitor.Value)) return Object.assign({
			Alias: visitor.Node,
			Map: visitor.Node,
			Scalar: visitor.Node,
			Seq: visitor.Node
		}, visitor.Value && {
			Map: visitor.Value,
			Scalar: visitor.Value,
			Seq: visitor.Value
		}, visitor.Collection && {
			Map: visitor.Collection,
			Seq: visitor.Collection
		}, visitor);
		return visitor;
	}
	function callVisitor(key, node, visitor, path) {
		if (typeof visitor === "function") return visitor(key, node, path);
		if (identity.isMap(node)) return visitor.Map?.(key, node, path);
		if (identity.isSeq(node)) return visitor.Seq?.(key, node, path);
		if (identity.isPair(node)) return visitor.Pair?.(key, node, path);
		if (identity.isScalar(node)) return visitor.Scalar?.(key, node, path);
		if (identity.isAlias(node)) return visitor.Alias?.(key, node, path);
	}
	function replaceNode(key, path, node) {
		const parent = path[path.length - 1];
		if (identity.isCollection(parent)) parent.items[key] = node;
		else if (identity.isPair(parent)) {
			if (key === "key") parent.key = node;
			else parent.value = node;
		} else if (identity.isDocument(parent)) parent.contents = node;
		else {
			const pt = identity.isAlias(parent) ? "alias" : "scalar";
			throw new Error(`Cannot replace node with ${pt} parent`);
		}
	}
	exports.visit = visit;
	exports.visitAsync = visitAsync;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/doc/directives.js
var require_directives = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var visit = require_visit();
	const escapeChars = {
		"!": "%21",
		",": "%2C",
		"[": "%5B",
		"]": "%5D",
		"{": "%7B",
		"}": "%7D"
	};
	const escapeTagName = (tn) => tn.replace(/[!,[\]{}]/g, (ch) => escapeChars[ch]);
	var Directives = class Directives {
		constructor(yaml, tags) {
			/**
			* The directives-end/doc-start marker `---`. If `null`, a marker may still be
			* included in the document's stringified representation.
			*/
			this.docStart = null;
			/** The doc-end marker `...`.  */
			this.docEnd = false;
			this.yaml = Object.assign({}, Directives.defaultYaml, yaml);
			this.tags = Object.assign({}, Directives.defaultTags, tags);
		}
		clone() {
			const copy = new Directives(this.yaml, this.tags);
			copy.docStart = this.docStart;
			return copy;
		}
		/**
		* During parsing, get a Directives instance for the current document and
		* update the stream state according to the current version's spec.
		*/
		atDocument() {
			const res = new Directives(this.yaml, this.tags);
			switch (this.yaml.version) {
				case "1.1":
					this.atNextDocument = true;
					break;
				case "1.2":
					this.atNextDocument = false;
					this.yaml = {
						explicit: Directives.defaultYaml.explicit,
						version: "1.2"
					};
					this.tags = Object.assign({}, Directives.defaultTags);
			}
			return res;
		}
		/**
		* @param onError - May be called even if the action was successful
		* @returns `true` on success
		*/
		add(line, onError) {
			if (this.atNextDocument) {
				this.yaml = {
					explicit: Directives.defaultYaml.explicit,
					version: "1.1"
				};
				this.tags = Object.assign({}, Directives.defaultTags);
				this.atNextDocument = false;
			}
			const parts = line.trim().split(/[ \t]+/);
			const name = parts.shift();
			switch (name) {
				case "%TAG": {
					if (parts.length !== 2) {
						onError(0, "%TAG directive should contain exactly two parts");
						if (parts.length < 2) return false;
					}
					const [handle, prefix] = parts;
					this.tags[handle] = prefix;
					return true;
				}
				case "%YAML": {
					this.yaml.explicit = true;
					if (parts.length !== 1) {
						onError(0, "%YAML directive should contain exactly one part");
						return false;
					}
					const [version] = parts;
					if (version === "1.1" || version === "1.2") {
						this.yaml.version = version;
						return true;
					} else {
						const isValid = /^\d+\.\d+$/.test(version);
						onError(6, `Unsupported YAML version ${version}`, isValid);
						return false;
					}
				}
				default:
					onError(0, `Unknown directive ${name}`, true);
					return false;
			}
		}
		/**
		* Resolves a tag, matching handles to those defined in %TAG directives.
		*
		* @returns Resolved tag, which may also be the non-specific tag `'!'` or a
		*   `'!local'` tag, or `null` if unresolvable.
		*/
		tagName(source, onError) {
			if (source === "!") return "!";
			if (source[0] !== "!") {
				onError(`Not a valid tag: ${source}`);
				return null;
			}
			if (source[1] === "<") {
				const verbatim = source.slice(2, -1);
				if (verbatim === "!" || verbatim === "!!") {
					onError(`Verbatim tags aren't resolved, so ${source} is invalid.`);
					return null;
				}
				if (source[source.length - 1] !== ">") onError("Verbatim tags must end with a >");
				return verbatim;
			}
			const [, handle, suffix] = source.match(/^(.*!)([^!]*)$/s);
			if (!suffix) onError(`The ${source} tag has no suffix`);
			const prefix = this.tags[handle];
			if (prefix) try {
				return prefix + decodeURIComponent(suffix);
			} catch (error) {
				onError(String(error));
				return null;
			}
			if (handle === "!") return source;
			onError(`Could not resolve tag: ${source}`);
			return null;
		}
		/**
		* Given a fully resolved tag, returns its printable string form,
		* taking into account current tag prefixes and defaults.
		*/
		tagString(tag) {
			for (const [handle, prefix] of Object.entries(this.tags)) if (tag.startsWith(prefix)) return handle + escapeTagName(tag.substring(prefix.length));
			return tag[0] === "!" ? tag : `!<${tag}>`;
		}
		toString(doc) {
			const lines = this.yaml.explicit ? [`%YAML ${this.yaml.version || "1.2"}`] : [];
			const tagEntries = Object.entries(this.tags);
			let tagNames;
			if (doc && tagEntries.length > 0 && identity.isNode(doc.contents)) {
				const tags = {};
				visit.visit(doc.contents, (_key, node) => {
					if (identity.isNode(node) && node.tag) tags[node.tag] = true;
				});
				tagNames = Object.keys(tags);
			} else tagNames = [];
			for (const [handle, prefix] of tagEntries) {
				if (handle === "!!" && prefix === "tag:yaml.org,2002:") continue;
				if (!doc || tagNames.some((tn) => tn.startsWith(prefix))) lines.push(`%TAG ${handle} ${prefix}`);
			}
			return lines.join("\n");
		}
	};
	Directives.defaultYaml = {
		explicit: false,
		version: "1.2"
	};
	Directives.defaultTags = { "!!": "tag:yaml.org,2002:" };
	exports.Directives = Directives;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/doc/anchors.js
var require_anchors = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var visit = require_visit();
	/**
	* Verify that the input string is a valid anchor.
	*
	* Will throw on errors.
	*/
	function anchorIsValid(anchor) {
		if (/[\x00-\x19\s,[\]{}]/.test(anchor)) {
			const msg = `Anchor must not contain whitespace or control characters: ${JSON.stringify(anchor)}`;
			throw new Error(msg);
		}
		return true;
	}
	function anchorNames(root) {
		const anchors = /* @__PURE__ */ new Set();
		visit.visit(root, { Value(_key, node) {
			if (node.anchor) anchors.add(node.anchor);
		} });
		return anchors;
	}
	/** Find a new anchor name with the given `prefix` and a one-indexed suffix. */
	function findNewAnchor(prefix, exclude) {
		for (let i = 1;; ++i) {
			const name = `${prefix}${i}`;
			if (!exclude.has(name)) return name;
		}
	}
	function createNodeAnchors(doc, prefix) {
		const aliasObjects = [];
		const sourceObjects = /* @__PURE__ */ new Map();
		let prevAnchors = null;
		return {
			onAnchor: (source) => {
				aliasObjects.push(source);
				prevAnchors ?? (prevAnchors = anchorNames(doc));
				const anchor = findNewAnchor(prefix, prevAnchors);
				prevAnchors.add(anchor);
				return anchor;
			},
			/**
			* With circular references, the source node is only resolved after all
			* of its child nodes are. This is why anchors are set only after all of
			* the nodes have been created.
			*/
			setAnchors: () => {
				for (const source of aliasObjects) {
					const ref = sourceObjects.get(source);
					if (typeof ref === "object" && ref.anchor && (identity.isScalar(ref.node) || identity.isCollection(ref.node))) ref.node.anchor = ref.anchor;
					else {
						const error = /* @__PURE__ */ new Error("Failed to resolve repeated object (this should not happen)");
						error.source = source;
						throw error;
					}
				}
			},
			sourceObjects
		};
	}
	exports.anchorIsValid = anchorIsValid;
	exports.anchorNames = anchorNames;
	exports.createNodeAnchors = createNodeAnchors;
	exports.findNewAnchor = findNewAnchor;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/doc/applyReviver.js
var require_applyReviver = /* @__PURE__ */ __commonJSMin(((exports) => {
	/**
	* Applies the JSON.parse reviver algorithm as defined in the ECMA-262 spec,
	* in section 24.5.1.1 "Runtime Semantics: InternalizeJSONProperty" of the
	* 2021 edition: https://tc39.es/ecma262/#sec-json.parse
	*
	* Includes extensions for handling Map and Set objects.
	*/
	function applyReviver(reviver, obj, key, val) {
		if (val && typeof val === "object") {
			if (Array.isArray(val)) for (let i = 0, len = val.length; i < len; ++i) {
				const v0 = val[i];
				const v1 = applyReviver(reviver, val, String(i), v0);
				if (v1 === void 0) delete val[i];
				else if (v1 !== v0) val[i] = v1;
			}
			else if (val instanceof Map) for (const k of Array.from(val.keys())) {
				const v0 = val.get(k);
				const v1 = applyReviver(reviver, val, k, v0);
				if (v1 === void 0) val.delete(k);
				else if (v1 !== v0) val.set(k, v1);
			}
			else if (val instanceof Set) for (const v0 of Array.from(val)) {
				const v1 = applyReviver(reviver, val, v0, v0);
				if (v1 === void 0) val.delete(v0);
				else if (v1 !== v0) {
					val.delete(v0);
					val.add(v1);
				}
			}
			else for (const [k, v0] of Object.entries(val)) {
				const v1 = applyReviver(reviver, val, k, v0);
				if (v1 === void 0) delete val[k];
				else if (v1 !== v0) val[k] = v1;
			}
		}
		return reviver.call(obj, key, val);
	}
	exports.applyReviver = applyReviver;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/toJS.js
var require_toJS = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	/**
	* Recursively convert any node or its contents to native JavaScript
	*
	* @param value - The input value
	* @param arg - If `value` defines a `toJSON()` method, use this
	*   as its first argument
	* @param ctx - Conversion context, originally set in Document#toJS(). If
	*   `{ keep: true }` is not set, output should be suitable for JSON
	*   stringification.
	*/
	function toJS(value, arg, ctx) {
		if (Array.isArray(value)) return value.map((v, i) => toJS(v, String(i), ctx));
		if (value && typeof value.toJSON === "function") {
			if (!ctx || !identity.hasAnchor(value)) return value.toJSON(arg, ctx);
			const data = {
				aliasCount: 0,
				count: 1,
				res: void 0
			};
			ctx.anchors.set(value, data);
			ctx.onCreate = (res) => {
				data.res = res;
				delete ctx.onCreate;
			};
			const res = value.toJSON(arg, ctx);
			if (ctx.onCreate) ctx.onCreate(res);
			return res;
		}
		if (typeof value === "bigint" && !ctx?.keep) return Number(value);
		return value;
	}
	exports.toJS = toJS;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/Node.js
var require_Node = /* @__PURE__ */ __commonJSMin(((exports) => {
	var applyReviver = require_applyReviver();
	var identity = require_identity();
	var toJS = require_toJS();
	var NodeBase = class {
		constructor(type) {
			Object.defineProperty(this, identity.NODE_TYPE, { value: type });
		}
		/** Create a copy of this node.  */
		clone() {
			const copy = Object.create(Object.getPrototypeOf(this), Object.getOwnPropertyDescriptors(this));
			if (this.range) copy.range = this.range.slice();
			return copy;
		}
		/** A plain JavaScript representation of this node. */
		toJS(doc, { mapAsMap, maxAliasCount, onAnchor, reviver } = {}) {
			if (!identity.isDocument(doc)) throw new TypeError("A document argument is required");
			const ctx = {
				anchors: /* @__PURE__ */ new Map(),
				doc,
				keep: true,
				mapAsMap: mapAsMap === true,
				mapKeyWarned: false,
				maxAliasCount: typeof maxAliasCount === "number" ? maxAliasCount : 100
			};
			const res = toJS.toJS(this, "", ctx);
			if (typeof onAnchor === "function") for (const { count, res } of ctx.anchors.values()) onAnchor(res, count);
			return typeof reviver === "function" ? applyReviver.applyReviver(reviver, { "": res }, "", res) : res;
		}
	};
	exports.NodeBase = NodeBase;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/Alias.js
var require_Alias = /* @__PURE__ */ __commonJSMin(((exports) => {
	var anchors = require_anchors();
	var visit = require_visit();
	var identity = require_identity();
	var Node = require_Node();
	var toJS = require_toJS();
	var Alias = class extends Node.NodeBase {
		constructor(source) {
			super(identity.ALIAS);
			this.source = source;
			Object.defineProperty(this, "tag", { set() {
				throw new Error("Alias nodes cannot have tags");
			} });
		}
		/**
		* Resolve the value of this alias within `doc`, finding the last
		* instance of the `source` anchor before this node.
		*/
		resolve(doc, ctx) {
			if (ctx?.maxAliasCount === 0) throw new ReferenceError("Alias resolution is disabled");
			let nodes;
			if (ctx?.aliasResolveCache) nodes = ctx.aliasResolveCache;
			else {
				nodes = [];
				visit.visit(doc, { Node: (_key, node) => {
					if (identity.isAlias(node) || identity.hasAnchor(node)) nodes.push(node);
				} });
				if (ctx) ctx.aliasResolveCache = nodes;
			}
			let found = void 0;
			for (const node of nodes) {
				if (node === this) break;
				if (node.anchor === this.source) found = node;
			}
			if (found && ctx) {
				const { anchors, doc, maxAliasCount } = ctx;
				let data = anchors.get(found);
				if (!data) {
					toJS.toJS(found, null, ctx);
					data = anchors.get(found);
				}
				/* istanbul ignore if */
				if (data?.res === void 0) throw new ReferenceError("This should not happen: Alias anchor was not resolved?");
				if (maxAliasCount >= 0) {
					data.count += 1;
					if (data.aliasCount === 0) data.aliasCount = getAliasCount(doc, found, anchors);
					if (data.count * data.aliasCount > maxAliasCount) throw new ReferenceError("Excessive alias count indicates a resource exhaustion attack");
				}
			}
			return found;
		}
		toJSON(_arg, ctx) {
			if (!ctx) return { source: this.source };
			const source = this.resolve(ctx.doc, ctx);
			if (!source) {
				const msg = `Unresolved alias (the anchor must be set before the alias): ${this.source}`;
				throw new ReferenceError(msg);
			}
			return ctx.anchors.get(source).res;
		}
		toString(ctx, _onComment, _onChompKeep) {
			const src = `*${this.source}`;
			if (ctx) {
				anchors.anchorIsValid(this.source);
				if (ctx.options.verifyAliasOrder && !ctx.anchors.has(this.source)) {
					const msg = `Unresolved alias (the anchor must be set before the alias): ${this.source}`;
					throw new Error(msg);
				}
				if (ctx.implicitKey) return `${src} `;
			}
			return src;
		}
	};
	function getAliasCount(doc, node, anchors) {
		if (identity.isAlias(node)) {
			const source = node.resolve(doc);
			const anchor = anchors && source && anchors.get(source);
			return anchor ? anchor.count * anchor.aliasCount : 0;
		} else if (identity.isCollection(node)) {
			let count = 0;
			for (const item of node.items) {
				const c = getAliasCount(doc, item, anchors);
				if (c > count) count = c;
			}
			return count;
		} else if (identity.isPair(node)) {
			const kc = getAliasCount(doc, node.key, anchors);
			const vc = getAliasCount(doc, node.value, anchors);
			return Math.max(kc, vc);
		}
		return 1;
	}
	exports.Alias = Alias;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/Scalar.js
var require_Scalar = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Node = require_Node();
	var toJS = require_toJS();
	const isScalarValue = (value) => !value || typeof value !== "function" && typeof value !== "object";
	var Scalar = class extends Node.NodeBase {
		constructor(value) {
			super(identity.SCALAR);
			this.value = value;
		}
		toJSON(arg, ctx) {
			return ctx?.keep ? this.value : toJS.toJS(this.value, arg, ctx);
		}
		toString() {
			return String(this.value);
		}
	};
	Scalar.BLOCK_FOLDED = "BLOCK_FOLDED";
	Scalar.BLOCK_LITERAL = "BLOCK_LITERAL";
	Scalar.PLAIN = "PLAIN";
	Scalar.QUOTE_DOUBLE = "QUOTE_DOUBLE";
	Scalar.QUOTE_SINGLE = "QUOTE_SINGLE";
	exports.Scalar = Scalar;
	exports.isScalarValue = isScalarValue;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/doc/createNode.js
var require_createNode = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Alias = require_Alias();
	var identity = require_identity();
	var Scalar = require_Scalar();
	const defaultTagPrefix = "tag:yaml.org,2002:";
	function findTagObject(value, tagName, tags) {
		if (tagName) {
			const match = tags.filter((t) => t.tag === tagName);
			const tagObj = match.find((t) => !t.format) ?? match[0];
			if (!tagObj) throw new Error(`Tag ${tagName} not found`);
			return tagObj;
		}
		return tags.find((t) => t.identify?.(value) && !t.format);
	}
	function createNode(value, tagName, ctx) {
		if (identity.isDocument(value)) value = value.contents;
		if (identity.isNode(value)) return value;
		if (identity.isPair(value)) {
			const map = ctx.schema[identity.MAP].createNode?.(ctx.schema, null, ctx);
			map.items.push(value);
			return map;
		}
		if (value instanceof String || value instanceof Number || value instanceof Boolean || typeof BigInt !== "undefined" && value instanceof BigInt) value = value.valueOf();
		const { aliasDuplicateObjects, onAnchor, onTagObj, schema, sourceObjects } = ctx;
		let ref = void 0;
		if (aliasDuplicateObjects && value && typeof value === "object") {
			ref = sourceObjects.get(value);
			if (ref) {
				ref.anchor ?? (ref.anchor = onAnchor(value));
				return new Alias.Alias(ref.anchor);
			} else {
				ref = {
					anchor: null,
					node: null
				};
				sourceObjects.set(value, ref);
			}
		}
		if (tagName?.startsWith("!!")) tagName = defaultTagPrefix + tagName.slice(2);
		let tagObj = findTagObject(value, tagName, schema.tags);
		if (!tagObj) {
			if (value && typeof value.toJSON === "function") value = value.toJSON();
			if (!value || typeof value !== "object") {
				const node = new Scalar.Scalar(value);
				if (ref) ref.node = node;
				return node;
			}
			tagObj = value instanceof Map ? schema[identity.MAP] : Symbol.iterator in Object(value) ? schema[identity.SEQ] : schema[identity.MAP];
		}
		if (onTagObj) {
			onTagObj(tagObj);
			delete ctx.onTagObj;
		}
		const node = tagObj?.createNode ? tagObj.createNode(ctx.schema, value, ctx) : typeof tagObj?.nodeClass?.from === "function" ? tagObj.nodeClass.from(ctx.schema, value, ctx) : new Scalar.Scalar(value);
		if (tagName) node.tag = tagName;
		else if (!tagObj.default) node.tag = tagObj.tag;
		if (ref) ref.node = node;
		return node;
	}
	exports.createNode = createNode;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/Collection.js
var require_Collection = /* @__PURE__ */ __commonJSMin(((exports) => {
	var createNode = require_createNode();
	var identity = require_identity();
	var Node = require_Node();
	function collectionFromPath(schema, path, value) {
		let v = value;
		for (let i = path.length - 1; i >= 0; --i) {
			const k = path[i];
			if (typeof k === "number" && Number.isInteger(k) && k >= 0) {
				const a = [];
				a[k] = v;
				v = a;
			} else v = /* @__PURE__ */ new Map([[k, v]]);
		}
		return createNode.createNode(v, void 0, {
			aliasDuplicateObjects: false,
			keepUndefined: false,
			onAnchor: () => {
				throw new Error("This should not happen, please report a bug.");
			},
			schema,
			sourceObjects: /* @__PURE__ */ new Map()
		});
	}
	const isEmptyPath = (path) => path == null || typeof path === "object" && !!path[Symbol.iterator]().next().done;
	var Collection = class extends Node.NodeBase {
		constructor(type, schema) {
			super(type);
			Object.defineProperty(this, "schema", {
				value: schema,
				configurable: true,
				enumerable: false,
				writable: true
			});
		}
		/**
		* Create a copy of this collection.
		*
		* @param schema - If defined, overwrites the original's schema
		*/
		clone(schema) {
			const copy = Object.create(Object.getPrototypeOf(this), Object.getOwnPropertyDescriptors(this));
			if (schema) copy.schema = schema;
			copy.items = copy.items.map((it) => identity.isNode(it) || identity.isPair(it) ? it.clone(schema) : it);
			if (this.range) copy.range = this.range.slice();
			return copy;
		}
		/**
		* Adds a value to the collection. For `!!map` and `!!omap` the value must
		* be a Pair instance or a `{ key, value }` object, which may not have a key
		* that already exists in the map.
		*/
		addIn(path, value) {
			if (isEmptyPath(path)) this.add(value);
			else {
				const [key, ...rest] = path;
				const node = this.get(key, true);
				if (identity.isCollection(node)) node.addIn(rest, value);
				else if (node === void 0 && this.schema) this.set(key, collectionFromPath(this.schema, rest, value));
				else throw new Error(`Expected YAML collection at ${key}. Remaining path: ${rest}`);
			}
		}
		/**
		* Removes a value from the collection.
		* @returns `true` if the item was found and removed.
		*/
		deleteIn(path) {
			const [key, ...rest] = path;
			if (rest.length === 0) return this.delete(key);
			const node = this.get(key, true);
			if (identity.isCollection(node)) return node.deleteIn(rest);
			else throw new Error(`Expected YAML collection at ${key}. Remaining path: ${rest}`);
		}
		/**
		* Returns item at `key`, or `undefined` if not found. By default unwraps
		* scalar values from their surrounding node; to disable set `keepScalar` to
		* `true` (collections are always returned intact).
		*/
		getIn(path, keepScalar) {
			const [key, ...rest] = path;
			const node = this.get(key, true);
			if (rest.length === 0) return !keepScalar && identity.isScalar(node) ? node.value : node;
			else return identity.isCollection(node) ? node.getIn(rest, keepScalar) : void 0;
		}
		hasAllNullValues(allowScalar) {
			return this.items.every((node) => {
				if (!identity.isPair(node)) return false;
				const n = node.value;
				return n == null || allowScalar && identity.isScalar(n) && n.value == null && !n.commentBefore && !n.comment && !n.tag;
			});
		}
		/**
		* Checks if the collection includes a value with the key `key`.
		*/
		hasIn(path) {
			const [key, ...rest] = path;
			if (rest.length === 0) return this.has(key);
			const node = this.get(key, true);
			return identity.isCollection(node) ? node.hasIn(rest) : false;
		}
		/**
		* Sets a value in this collection. For `!!set`, `value` needs to be a
		* boolean to add/remove the item from the set.
		*/
		setIn(path, value) {
			const [key, ...rest] = path;
			if (rest.length === 0) this.set(key, value);
			else {
				const node = this.get(key, true);
				if (identity.isCollection(node)) node.setIn(rest, value);
				else if (node === void 0 && this.schema) this.set(key, collectionFromPath(this.schema, rest, value));
				else throw new Error(`Expected YAML collection at ${key}. Remaining path: ${rest}`);
			}
		}
	};
	exports.Collection = Collection;
	exports.collectionFromPath = collectionFromPath;
	exports.isEmptyPath = isEmptyPath;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringifyComment.js
var require_stringifyComment = /* @__PURE__ */ __commonJSMin(((exports) => {
	/**
	* Stringifies a comment.
	*
	* Empty comment lines are left empty,
	* lines consisting of a single space are replaced by `#`,
	* and all other lines are prefixed with a `#`.
	*/
	const stringifyComment = (str) => str.replace(/^(?!$)(?: $)?/gm, "#");
	function indentComment(comment, indent) {
		if (/^\n+$/.test(comment)) return comment.substring(1);
		return indent ? comment.replace(/^(?! *$)/gm, indent) : comment;
	}
	const lineComment = (str, indent, comment) => str.endsWith("\n") ? indentComment(comment, indent) : comment.includes("\n") ? "\n" + indentComment(comment, indent) : (str.endsWith(" ") ? "" : " ") + comment;
	exports.indentComment = indentComment;
	exports.lineComment = lineComment;
	exports.stringifyComment = stringifyComment;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/foldFlowLines.js
var require_foldFlowLines = /* @__PURE__ */ __commonJSMin(((exports) => {
	const FOLD_FLOW = "flow";
	const FOLD_BLOCK = "block";
	const FOLD_QUOTED = "quoted";
	/**
	* Tries to keep input at up to `lineWidth` characters, splitting only on spaces
	* not followed by newlines or spaces unless `mode` is `'quoted'`. Lines are
	* terminated with `\n` and started with `indent`.
	*/
	function foldFlowLines(text, indent, mode = "flow", { indentAtStart, lineWidth = 80, minContentWidth = 20, onFold, onOverflow } = {}) {
		if (!lineWidth || lineWidth < 0) return text;
		if (lineWidth < minContentWidth) minContentWidth = 0;
		const endStep = Math.max(1 + minContentWidth, 1 + lineWidth - indent.length);
		if (text.length <= endStep) return text;
		const folds = [];
		const escapedFolds = {};
		let end = lineWidth - indent.length;
		if (typeof indentAtStart === "number") {
			if (indentAtStart > lineWidth - Math.max(2, minContentWidth)) folds.push(0);
			else end = lineWidth - indentAtStart;
		}
		let split = void 0;
		let prev = void 0;
		let overflow = false;
		let i = -1;
		let escStart = -1;
		let escEnd = -1;
		if (mode === FOLD_BLOCK) {
			i = consumeMoreIndentedLines(text, i, indent.length);
			if (i !== -1) end = i + endStep;
		}
		for (let ch; ch = text[i += 1];) {
			if (mode === FOLD_QUOTED && ch === "\\") {
				escStart = i;
				switch (text[i + 1]) {
					case "x":
						i += 3;
						break;
					case "u":
						i += 5;
						break;
					case "U":
						i += 9;
						break;
					default: i += 1;
				}
				escEnd = i;
			}
			if (ch === "\n") {
				if (mode === FOLD_BLOCK) i = consumeMoreIndentedLines(text, i, indent.length);
				end = i + indent.length + endStep;
				split = void 0;
			} else {
				if (ch === " " && prev && prev !== " " && prev !== "\n" && prev !== "	") {
					const next = text[i + 1];
					if (next && next !== " " && next !== "\n" && next !== "	") split = i;
				}
				if (i >= end) {
					if (split) {
						folds.push(split);
						end = split + endStep;
						split = void 0;
					} else if (mode === FOLD_QUOTED) {
						while (prev === " " || prev === "	") {
							prev = ch;
							ch = text[i += 1];
							overflow = true;
						}
						const j = i > escEnd + 1 ? i - 2 : escStart - 1;
						if (escapedFolds[j]) return text;
						folds.push(j);
						escapedFolds[j] = true;
						end = j + endStep;
						split = void 0;
					} else overflow = true;
				}
			}
			prev = ch;
		}
		if (overflow && onOverflow) onOverflow();
		if (folds.length === 0) return text;
		if (onFold) onFold();
		let res = text.slice(0, folds[0]);
		for (let i = 0; i < folds.length; ++i) {
			const fold = folds[i];
			const end = folds[i + 1] || text.length;
			if (fold === 0) res = `\n${indent}${text.slice(0, end)}`;
			else {
				if (mode === FOLD_QUOTED && escapedFolds[fold]) res += `${text[fold]}\\`;
				res += `\n${indent}${text.slice(fold + 1, end)}`;
			}
		}
		return res;
	}
	/**
	* Presumes `i + 1` is at the start of a line
	* @returns index of last newline in more-indented block
	*/
	function consumeMoreIndentedLines(text, i, indent) {
		let end = i;
		let start = i + 1;
		let ch = text[start];
		while (ch === " " || ch === "	") if (i < start + indent) ch = text[++i];
		else {
			do
				ch = text[++i];
			while (ch && ch !== "\n");
			end = i;
			start = i + 1;
			ch = text[start];
		}
		return end;
	}
	exports.FOLD_BLOCK = FOLD_BLOCK;
	exports.FOLD_FLOW = FOLD_FLOW;
	exports.FOLD_QUOTED = FOLD_QUOTED;
	exports.foldFlowLines = foldFlowLines;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringifyString.js
var require_stringifyString = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	var foldFlowLines = require_foldFlowLines();
	const getFoldOptions = (ctx, isBlock) => ({
		indentAtStart: isBlock ? ctx.indent.length : ctx.indentAtStart,
		lineWidth: ctx.options.lineWidth,
		minContentWidth: ctx.options.minContentWidth
	});
	const containsDocumentMarker = (str) => /^(%|---|\.\.\.)/m.test(str);
	function lineLengthOverLimit(str, lineWidth, indentLength) {
		if (!lineWidth || lineWidth < 0) return false;
		const limit = lineWidth - indentLength;
		const strLen = str.length;
		if (strLen <= limit) return false;
		for (let i = 0, start = 0; i < strLen; ++i) if (str[i] === "\n") {
			if (i - start > limit) return true;
			start = i + 1;
			if (strLen - start <= limit) return false;
		}
		return true;
	}
	function doubleQuotedString(value, ctx) {
		const json = JSON.stringify(value);
		if (ctx.options.doubleQuotedAsJSON) return json;
		const { implicitKey } = ctx;
		const minMultiLineLength = ctx.options.doubleQuotedMinMultiLineLength;
		const indent = ctx.indent || (containsDocumentMarker(value) ? "  " : "");
		let str = "";
		let start = 0;
		for (let i = 0, ch = json[i]; ch; ch = json[++i]) {
			if (ch === " " && json[i + 1] === "\\" && json[i + 2] === "n") {
				str += json.slice(start, i) + "\\ ";
				i += 1;
				start = i;
				ch = "\\";
			}
			if (ch === "\\") switch (json[i + 1]) {
				case "u":
					{
						str += json.slice(start, i);
						const code = json.substr(i + 2, 4);
						switch (code) {
							case "0000":
								str += "\\0";
								break;
							case "0007":
								str += "\\a";
								break;
							case "000b":
								str += "\\v";
								break;
							case "001b":
								str += "\\e";
								break;
							case "0085":
								str += "\\N";
								break;
							case "00a0":
								str += "\\_";
								break;
							case "2028":
								str += "\\L";
								break;
							case "2029":
								str += "\\P";
								break;
							default: if (code.substr(0, 2) === "00") str += "\\x" + code.substr(2);
							else str += json.substr(i, 6);
						}
						i += 5;
						start = i + 1;
					}
					break;
				case "n":
					if (implicitKey || json[i + 2] === "\"" || json.length < minMultiLineLength) i += 1;
					else {
						str += json.slice(start, i) + "\n\n";
						while (json[i + 2] === "\\" && json[i + 3] === "n" && json[i + 4] !== "\"") {
							str += "\n";
							i += 2;
						}
						str += indent;
						if (json[i + 2] === " ") str += "\\";
						i += 1;
						start = i + 1;
					}
					break;
				default: i += 1;
			}
		}
		str = start ? str + json.slice(start) : json;
		return implicitKey ? str : foldFlowLines.foldFlowLines(str, indent, foldFlowLines.FOLD_QUOTED, getFoldOptions(ctx, false));
	}
	function singleQuotedString(value, ctx) {
		if (ctx.options.singleQuote === false || ctx.implicitKey && value.includes("\n") || /[ \t]\n|\n[ \t]/.test(value)) return doubleQuotedString(value, ctx);
		const indent = ctx.indent || (containsDocumentMarker(value) ? "  " : "");
		const res = "'" + value.replace(/'/g, "''").replace(/\n+/g, `$&\n${indent}`) + "'";
		return ctx.implicitKey ? res : foldFlowLines.foldFlowLines(res, indent, foldFlowLines.FOLD_FLOW, getFoldOptions(ctx, false));
	}
	function quotedString(value, ctx) {
		const { singleQuote } = ctx.options;
		let qs;
		if (singleQuote === false) qs = doubleQuotedString;
		else {
			const hasDouble = value.includes("\"");
			const hasSingle = value.includes("'");
			if (hasDouble && !hasSingle) qs = singleQuotedString;
			else if (hasSingle && !hasDouble) qs = doubleQuotedString;
			else qs = singleQuote ? singleQuotedString : doubleQuotedString;
		}
		return qs(value, ctx);
	}
	let blockEndNewlines;
	try {
		blockEndNewlines = /* @__PURE__ */ new RegExp("(^|(?<!\n))\n+(?!\n|$)", "g");
	} catch {
		blockEndNewlines = /\n+(?!\n|$)/g;
	}
	function blockString({ comment, type, value }, ctx, onComment, onChompKeep) {
		const { blockQuote, commentString, lineWidth } = ctx.options;
		if (!blockQuote || /\n[\t ]+$/.test(value)) return quotedString(value, ctx);
		const indent = ctx.indent || (ctx.forceBlockIndent || containsDocumentMarker(value) ? "  " : "");
		const literal = blockQuote === "literal" ? true : blockQuote === "folded" || type === Scalar.Scalar.BLOCK_FOLDED ? false : type === Scalar.Scalar.BLOCK_LITERAL ? true : !lineLengthOverLimit(value, lineWidth, indent.length);
		if (!value) return literal ? "|\n" : ">\n";
		let chomp;
		let endStart;
		for (endStart = value.length; endStart > 0; --endStart) {
			const ch = value[endStart - 1];
			if (ch !== "\n" && ch !== "	" && ch !== " ") break;
		}
		let end = value.substring(endStart);
		const endNlPos = end.indexOf("\n");
		if (endNlPos === -1) chomp = "-";
		else if (value === end || endNlPos !== end.length - 1) {
			chomp = "+";
			if (onChompKeep) onChompKeep();
		} else chomp = "";
		if (end) {
			value = value.slice(0, -end.length);
			if (end[end.length - 1] === "\n") end = end.slice(0, -1);
			end = end.replace(blockEndNewlines, `$&${indent}`);
		}
		let startWithSpace = false;
		let startEnd;
		let startNlPos = -1;
		for (startEnd = 0; startEnd < value.length; ++startEnd) {
			const ch = value[startEnd];
			if (ch === " ") startWithSpace = true;
			else if (ch === "\n") startNlPos = startEnd;
			else break;
		}
		let start = value.substring(0, startNlPos < startEnd ? startNlPos + 1 : startEnd);
		if (start) {
			value = value.substring(start.length);
			start = start.replace(/\n+/g, `$&${indent}`);
		}
		let header = (startWithSpace ? indent ? "2" : "1" : "") + chomp;
		if (comment) {
			header += " " + commentString(comment.replace(/ ?[\r\n]+/g, " "));
			if (onComment) onComment();
		}
		if (!literal) {
			const foldedValue = value.replace(/\n+/g, "\n$&").replace(/(?:^|\n)([\t ].*)(?:([\n\t ]*)\n(?![\n\t ]))?/g, "$1$2").replace(/\n+/g, `$&${indent}`);
			let literalFallback = false;
			const foldOptions = getFoldOptions(ctx, true);
			if (blockQuote !== "folded" && type !== Scalar.Scalar.BLOCK_FOLDED) foldOptions.onOverflow = () => {
				literalFallback = true;
			};
			const body = foldFlowLines.foldFlowLines(`${start}${foldedValue}${end}`, indent, foldFlowLines.FOLD_BLOCK, foldOptions);
			if (!literalFallback) return `>${header}\n${indent}${body}`;
		}
		value = value.replace(/\n+/g, `$&${indent}`);
		return `|${header}\n${indent}${start}${value}${end}`;
	}
	function plainString(item, ctx, onComment, onChompKeep) {
		const { type, value } = item;
		const { actualString, implicitKey, indent, indentStep, inFlow } = ctx;
		if (implicitKey && value.includes("\n") || inFlow && /[[\]{},]/.test(value)) return quotedString(value, ctx);
		if (/^[\n\t ,[\]{}#&*!|>'"%@`]|^[?-]$|^[?-][ \t]|[\n:][ \t]|[ \t]\n|[\n\t ]#|[\n\t :]$/.test(value)) return implicitKey || inFlow || !value.includes("\n") ? quotedString(value, ctx) : blockString(item, ctx, onComment, onChompKeep);
		if (!implicitKey && !inFlow && type !== Scalar.Scalar.PLAIN && value.includes("\n")) return blockString(item, ctx, onComment, onChompKeep);
		if (containsDocumentMarker(value)) {
			if (indent === "") {
				ctx.forceBlockIndent = true;
				return blockString(item, ctx, onComment, onChompKeep);
			} else if (implicitKey && indent === indentStep) return quotedString(value, ctx);
		}
		const str = value.replace(/\n+/g, `$&\n${indent}`);
		if (actualString) {
			const test = (tag) => tag.default && tag.tag !== "tag:yaml.org,2002:str" && tag.test?.test(str);
			const { compat, tags } = ctx.doc.schema;
			if (tags.some(test) || compat?.some(test)) return quotedString(value, ctx);
		}
		return implicitKey ? str : foldFlowLines.foldFlowLines(str, indent, foldFlowLines.FOLD_FLOW, getFoldOptions(ctx, false));
	}
	function stringifyString(item, ctx, onComment, onChompKeep) {
		const { implicitKey, inFlow } = ctx;
		const ss = typeof item.value === "string" ? item : Object.assign({}, item, { value: String(item.value) });
		let { type } = item;
		if (type !== Scalar.Scalar.QUOTE_DOUBLE) {
			if (/[\x00-\x08\x0b-\x1f\x7f-\x9f\u{D800}-\u{DFFF}]/u.test(ss.value)) type = Scalar.Scalar.QUOTE_DOUBLE;
		}
		const _stringify = (_type) => {
			switch (_type) {
				case Scalar.Scalar.BLOCK_FOLDED:
				case Scalar.Scalar.BLOCK_LITERAL: return implicitKey || inFlow ? quotedString(ss.value, ctx) : blockString(ss, ctx, onComment, onChompKeep);
				case Scalar.Scalar.QUOTE_DOUBLE: return doubleQuotedString(ss.value, ctx);
				case Scalar.Scalar.QUOTE_SINGLE: return singleQuotedString(ss.value, ctx);
				case Scalar.Scalar.PLAIN: return plainString(ss, ctx, onComment, onChompKeep);
				default: return null;
			}
		};
		let res = _stringify(type);
		if (res === null) {
			const { defaultKeyType, defaultStringType } = ctx.options;
			const t = implicitKey && defaultKeyType || defaultStringType;
			res = _stringify(t);
			if (res === null) throw new Error(`Unsupported default string type ${t}`);
		}
		return res;
	}
	exports.stringifyString = stringifyString;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringify.js
var require_stringify = /* @__PURE__ */ __commonJSMin(((exports) => {
	var anchors = require_anchors();
	var identity = require_identity();
	var stringifyComment = require_stringifyComment();
	var stringifyString = require_stringifyString();
	function createStringifyContext(doc, options) {
		const opt = Object.assign({
			blockQuote: true,
			commentString: stringifyComment.stringifyComment,
			defaultKeyType: null,
			defaultStringType: "PLAIN",
			directives: null,
			doubleQuotedAsJSON: false,
			doubleQuotedMinMultiLineLength: 40,
			falseStr: "false",
			flowCollectionPadding: true,
			indentSeq: true,
			lineWidth: 80,
			minContentWidth: 20,
			nullStr: "null",
			simpleKeys: false,
			singleQuote: null,
			trailingComma: false,
			trueStr: "true",
			verifyAliasOrder: true
		}, doc.schema.toStringOptions, options);
		let inFlow;
		switch (opt.collectionStyle) {
			case "block":
				inFlow = false;
				break;
			case "flow":
				inFlow = true;
				break;
			default: inFlow = null;
		}
		return {
			anchors: /* @__PURE__ */ new Set(),
			doc,
			flowCollectionPadding: opt.flowCollectionPadding ? " " : "",
			indent: "",
			indentStep: typeof opt.indent === "number" ? " ".repeat(opt.indent) : "  ",
			inFlow,
			options: opt
		};
	}
	function getTagObject(tags, item) {
		if (item.tag) {
			const match = tags.filter((t) => t.tag === item.tag);
			if (match.length > 0) return match.find((t) => t.format === item.format) ?? match[0];
		}
		let tagObj = void 0;
		let obj;
		if (identity.isScalar(item)) {
			obj = item.value;
			let match = tags.filter((t) => t.identify?.(obj));
			if (match.length > 1) {
				const testMatch = match.filter((t) => t.test);
				if (testMatch.length > 0) match = testMatch;
			}
			tagObj = match.find((t) => t.format === item.format) ?? match.find((t) => !t.format);
		} else {
			obj = item;
			tagObj = tags.find((t) => t.nodeClass && obj instanceof t.nodeClass);
		}
		if (!tagObj) {
			const name = obj?.constructor?.name ?? (obj === null ? "null" : typeof obj);
			throw new Error(`Tag not resolved for ${name} value`);
		}
		return tagObj;
	}
	function stringifyProps(node, tagObj, { anchors: anchors$1, doc }) {
		if (!doc.directives) return "";
		const props = [];
		const anchor = (identity.isScalar(node) || identity.isCollection(node)) && node.anchor;
		if (anchor && anchors.anchorIsValid(anchor)) {
			anchors$1.add(anchor);
			props.push(`&${anchor}`);
		}
		const tag = node.tag ?? (tagObj.default ? null : tagObj.tag);
		if (tag) props.push(doc.directives.tagString(tag));
		return props.join(" ");
	}
	function stringify(item, ctx, onComment, onChompKeep) {
		if (identity.isPair(item)) return item.toString(ctx, onComment, onChompKeep);
		if (identity.isAlias(item)) {
			if (ctx.doc.directives) return item.toString(ctx);
			if (ctx.resolvedAliases?.has(item)) throw new TypeError(`Cannot stringify circular structure without alias nodes`);
			else {
				if (ctx.resolvedAliases) ctx.resolvedAliases.add(item);
				else ctx.resolvedAliases = /* @__PURE__ */ new Set([item]);
				item = item.resolve(ctx.doc);
			}
		}
		let tagObj = void 0;
		const node = identity.isNode(item) ? item : ctx.doc.createNode(item, { onTagObj: (o) => tagObj = o });
		tagObj ?? (tagObj = getTagObject(ctx.doc.schema.tags, node));
		const props = stringifyProps(node, tagObj, ctx);
		if (props.length > 0) ctx.indentAtStart = (ctx.indentAtStart ?? 0) + props.length + 1;
		const str = typeof tagObj.stringify === "function" ? tagObj.stringify(node, ctx, onComment, onChompKeep) : identity.isScalar(node) ? stringifyString.stringifyString(node, ctx, onComment, onChompKeep) : node.toString(ctx, onComment, onChompKeep);
		if (!props) return str;
		return identity.isScalar(node) || str[0] === "{" || str[0] === "[" ? `${props} ${str}` : `${props}\n${ctx.indent}${str}`;
	}
	exports.createStringifyContext = createStringifyContext;
	exports.stringify = stringify;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringifyPair.js
var require_stringifyPair = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Scalar = require_Scalar();
	var stringify = require_stringify();
	var stringifyComment = require_stringifyComment();
	function stringifyPair({ key, value }, ctx, onComment, onChompKeep) {
		const { allNullValues, doc, indent, indentStep, options: { commentString, indentSeq, simpleKeys } } = ctx;
		let keyComment = identity.isNode(key) && key.comment || null;
		if (simpleKeys) {
			if (keyComment) throw new Error("With simple keys, key nodes cannot have comments");
			if (identity.isCollection(key) || !identity.isNode(key) && typeof key === "object") throw new Error("With simple keys, collection cannot be used as a key value");
		}
		let explicitKey = !simpleKeys && (!key || keyComment && value == null && !ctx.inFlow || identity.isCollection(key) || (identity.isScalar(key) ? key.type === Scalar.Scalar.BLOCK_FOLDED || key.type === Scalar.Scalar.BLOCK_LITERAL : typeof key === "object"));
		ctx = Object.assign({}, ctx, {
			allNullValues: false,
			implicitKey: !explicitKey && (simpleKeys || !allNullValues),
			indent: indent + indentStep
		});
		let keyCommentDone = false;
		let chompKeep = false;
		let str = stringify.stringify(key, ctx, () => keyCommentDone = true, () => chompKeep = true);
		if (!explicitKey && !ctx.inFlow && str.length > 1024) {
			if (simpleKeys) throw new Error("With simple keys, single line scalar must not span more than 1024 characters");
			explicitKey = true;
		}
		if (ctx.inFlow) {
			if (allNullValues || value == null) {
				if (keyCommentDone && onComment) onComment();
				return str === "" ? "?" : explicitKey ? `? ${str}` : str;
			}
		} else if (allNullValues && !simpleKeys || value == null && explicitKey) {
			str = `? ${str}`;
			if (keyComment && !keyCommentDone) str += stringifyComment.lineComment(str, ctx.indent, commentString(keyComment));
			else if (chompKeep && onChompKeep) onChompKeep();
			return str;
		}
		if (keyCommentDone) keyComment = null;
		if (explicitKey) {
			if (keyComment) str += stringifyComment.lineComment(str, ctx.indent, commentString(keyComment));
			str = `? ${str}\n${indent}:`;
		} else {
			str = `${str}:`;
			if (keyComment) str += stringifyComment.lineComment(str, ctx.indent, commentString(keyComment));
		}
		let vsb, vcb, valueComment;
		if (identity.isNode(value)) {
			vsb = !!value.spaceBefore;
			vcb = value.commentBefore;
			valueComment = value.comment;
		} else {
			vsb = false;
			vcb = null;
			valueComment = null;
			if (value && typeof value === "object") value = doc.createNode(value);
		}
		ctx.implicitKey = false;
		if (!explicitKey && !keyComment && identity.isScalar(value)) ctx.indentAtStart = str.length + 1;
		chompKeep = false;
		if (!indentSeq && indentStep.length >= 2 && !ctx.inFlow && !explicitKey && identity.isSeq(value) && !value.flow && !value.tag && !value.anchor) ctx.indent = ctx.indent.substring(2);
		let valueCommentDone = false;
		const valueStr = stringify.stringify(value, ctx, () => valueCommentDone = true, () => chompKeep = true);
		let ws = " ";
		if (keyComment || vsb || vcb) {
			ws = vsb ? "\n" : "";
			if (vcb) {
				const cs = commentString(vcb);
				ws += `\n${stringifyComment.indentComment(cs, ctx.indent)}`;
			}
			if (valueStr === "" && !ctx.inFlow) {
				if (ws === "\n" && valueComment) ws = "\n\n";
			} else ws += `\n${ctx.indent}`;
		} else if (!explicitKey && identity.isCollection(value)) {
			const vs0 = valueStr[0];
			const nl0 = valueStr.indexOf("\n");
			const hasNewline = nl0 !== -1;
			const flow = ctx.inFlow ?? value.flow ?? value.items.length === 0;
			if (hasNewline || !flow) {
				let hasPropsLine = false;
				if (hasNewline && (vs0 === "&" || vs0 === "!")) {
					let sp0 = valueStr.indexOf(" ");
					if (vs0 === "&" && sp0 !== -1 && sp0 < nl0 && valueStr[sp0 + 1] === "!") sp0 = valueStr.indexOf(" ", sp0 + 1);
					if (sp0 === -1 || nl0 < sp0) hasPropsLine = true;
				}
				if (!hasPropsLine) ws = `\n${ctx.indent}`;
			}
		} else if (valueStr === "" || valueStr[0] === "\n") ws = "";
		str += ws + valueStr;
		if (ctx.inFlow) {
			if (valueCommentDone && onComment) onComment();
		} else if (valueComment && !valueCommentDone) str += stringifyComment.lineComment(str, ctx.indent, commentString(valueComment));
		else if (chompKeep && onChompKeep) onChompKeep();
		return str;
	}
	exports.stringifyPair = stringifyPair;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/log.js
var require_log = /* @__PURE__ */ __commonJSMin(((exports) => {
	var node_process = __require("process");
	function debug(logLevel, ...messages) {
		if (logLevel === "debug") console.log(...messages);
	}
	function warn(logLevel, warning) {
		if (logLevel === "debug" || logLevel === "warn") {
			if (typeof node_process.emitWarning === "function") node_process.emitWarning(warning);
			else console.warn(warning);
		}
	}
	exports.debug = debug;
	exports.warn = warn;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/merge.js
var require_merge = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Scalar = require_Scalar();
	const MERGE_KEY = "<<";
	const merge = {
		identify: (value) => value === MERGE_KEY || typeof value === "symbol" && value.description === MERGE_KEY,
		default: "key",
		tag: "tag:yaml.org,2002:merge",
		test: /^<<$/,
		resolve: () => Object.assign(new Scalar.Scalar(Symbol(MERGE_KEY)), { addToJSMap: addMergeToJSMap }),
		stringify: () => MERGE_KEY
	};
	const isMergeKey = (ctx, key) => (merge.identify(key) || identity.isScalar(key) && (!key.type || key.type === Scalar.Scalar.PLAIN) && merge.identify(key.value)) && ctx?.doc.schema.tags.some((tag) => tag.tag === merge.tag && tag.default);
	function addMergeToJSMap(ctx, map, value) {
		const source = resolveAliasValue(ctx, value);
		if (identity.isSeq(source)) for (const it of source.items) mergeValue(ctx, map, it);
		else if (Array.isArray(source)) for (const it of source) mergeValue(ctx, map, it);
		else mergeValue(ctx, map, source);
	}
	function mergeValue(ctx, map, value) {
		const source = resolveAliasValue(ctx, value);
		if (!identity.isMap(source)) throw new Error("Merge sources must be maps or map aliases");
		const srcMap = source.toJSON(null, ctx, Map);
		for (const [key, value] of srcMap) if (map instanceof Map) {
			if (!map.has(key)) map.set(key, value);
		} else if (map instanceof Set) map.add(key);
		else if (!Object.prototype.hasOwnProperty.call(map, key)) Object.defineProperty(map, key, {
			value,
			writable: true,
			enumerable: true,
			configurable: true
		});
		return map;
	}
	function resolveAliasValue(ctx, value) {
		return ctx && identity.isAlias(value) ? value.resolve(ctx.doc, ctx) : value;
	}
	exports.addMergeToJSMap = addMergeToJSMap;
	exports.isMergeKey = isMergeKey;
	exports.merge = merge;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/addPairToJSMap.js
var require_addPairToJSMap = /* @__PURE__ */ __commonJSMin(((exports) => {
	var log = require_log();
	var merge = require_merge();
	var stringify = require_stringify();
	var identity = require_identity();
	var toJS = require_toJS();
	function addPairToJSMap(ctx, map, { key, value }) {
		if (identity.isNode(key) && key.addToJSMap) key.addToJSMap(ctx, map, value);
		else if (merge.isMergeKey(ctx, key)) merge.addMergeToJSMap(ctx, map, value);
		else {
			const jsKey = toJS.toJS(key, "", ctx);
			if (map instanceof Map) map.set(jsKey, toJS.toJS(value, jsKey, ctx));
			else if (map instanceof Set) map.add(jsKey);
			else {
				const stringKey = stringifyKey(key, jsKey, ctx);
				const jsValue = toJS.toJS(value, stringKey, ctx);
				if (stringKey in map) Object.defineProperty(map, stringKey, {
					value: jsValue,
					writable: true,
					enumerable: true,
					configurable: true
				});
				else map[stringKey] = jsValue;
			}
		}
		return map;
	}
	function stringifyKey(key, jsKey, ctx) {
		if (jsKey === null) return "";
		if (typeof jsKey !== "object") return String(jsKey);
		if (identity.isNode(key) && ctx?.doc) {
			const strCtx = stringify.createStringifyContext(ctx.doc, {});
			strCtx.anchors = /* @__PURE__ */ new Set();
			for (const node of ctx.anchors.keys()) strCtx.anchors.add(node.anchor);
			strCtx.inFlow = true;
			strCtx.inStringifyKey = true;
			const strKey = key.toString(strCtx);
			if (!ctx.mapKeyWarned) {
				let jsonStr = JSON.stringify(strKey);
				if (jsonStr.length > 40) jsonStr = jsonStr.substring(0, 36) + "...\"";
				log.warn(ctx.doc.options.logLevel, `Keys with collection values will be stringified due to JS Object restrictions: ${jsonStr}. Set mapAsMap: true to use object keys.`);
				ctx.mapKeyWarned = true;
			}
			return strKey;
		}
		return JSON.stringify(jsKey);
	}
	exports.addPairToJSMap = addPairToJSMap;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/Pair.js
var require_Pair = /* @__PURE__ */ __commonJSMin(((exports) => {
	var createNode = require_createNode();
	var stringifyPair = require_stringifyPair();
	var addPairToJSMap = require_addPairToJSMap();
	var identity = require_identity();
	function createPair(key, value, ctx) {
		return new Pair(createNode.createNode(key, void 0, ctx), createNode.createNode(value, void 0, ctx));
	}
	var Pair = class Pair {
		constructor(key, value = null) {
			Object.defineProperty(this, identity.NODE_TYPE, { value: identity.PAIR });
			this.key = key;
			this.value = value;
		}
		clone(schema) {
			let { key, value } = this;
			if (identity.isNode(key)) key = key.clone(schema);
			if (identity.isNode(value)) value = value.clone(schema);
			return new Pair(key, value);
		}
		toJSON(_, ctx) {
			const pair = ctx?.mapAsMap ? /* @__PURE__ */ new Map() : {};
			return addPairToJSMap.addPairToJSMap(ctx, pair, this);
		}
		toString(ctx, onComment, onChompKeep) {
			return ctx?.doc ? stringifyPair.stringifyPair(this, ctx, onComment, onChompKeep) : JSON.stringify(this);
		}
	};
	exports.Pair = Pair;
	exports.createPair = createPair;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringifyCollection.js
var require_stringifyCollection = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var stringify = require_stringify();
	var stringifyComment = require_stringifyComment();
	function stringifyCollection(collection, ctx, options) {
		return (ctx.inFlow ?? collection.flow ? stringifyFlowCollection : stringifyBlockCollection)(collection, ctx, options);
	}
	function stringifyBlockCollection({ comment, items }, ctx, { blockItemPrefix, flowChars, itemIndent, onChompKeep, onComment }) {
		const { indent, options: { commentString } } = ctx;
		const itemCtx = Object.assign({}, ctx, {
			indent: itemIndent,
			type: null
		});
		let chompKeep = false;
		const lines = [];
		for (let i = 0; i < items.length; ++i) {
			const item = items[i];
			let comment = null;
			if (identity.isNode(item)) {
				if (!chompKeep && item.spaceBefore) lines.push("");
				addCommentBefore(ctx, lines, item.commentBefore, chompKeep);
				if (item.comment) comment = item.comment;
			} else if (identity.isPair(item)) {
				const ik = identity.isNode(item.key) ? item.key : null;
				if (ik) {
					if (!chompKeep && ik.spaceBefore) lines.push("");
					addCommentBefore(ctx, lines, ik.commentBefore, chompKeep);
				}
			}
			chompKeep = false;
			let str = stringify.stringify(item, itemCtx, () => comment = null, () => chompKeep = true);
			if (comment) str += stringifyComment.lineComment(str, itemIndent, commentString(comment));
			if (chompKeep && comment) chompKeep = false;
			lines.push(blockItemPrefix + str);
		}
		let str;
		if (lines.length === 0) str = flowChars.start + flowChars.end;
		else {
			str = lines[0];
			for (let i = 1; i < lines.length; ++i) {
				const line = lines[i];
				str += line ? `\n${indent}${line}` : "\n";
			}
		}
		if (comment) {
			str += "\n" + stringifyComment.indentComment(commentString(comment), indent);
			if (onComment) onComment();
		} else if (chompKeep && onChompKeep) onChompKeep();
		return str;
	}
	function stringifyFlowCollection({ items }, ctx, { flowChars, itemIndent }) {
		const { indent, indentStep, flowCollectionPadding: fcPadding, options: { commentString } } = ctx;
		itemIndent += indentStep;
		const itemCtx = Object.assign({}, ctx, {
			indent: itemIndent,
			inFlow: true,
			type: null
		});
		let reqNewline = false;
		let linesAtValue = 0;
		const lines = [];
		for (let i = 0; i < items.length; ++i) {
			const item = items[i];
			let comment = null;
			if (identity.isNode(item)) {
				if (item.spaceBefore) lines.push("");
				addCommentBefore(ctx, lines, item.commentBefore, false);
				if (item.comment) comment = item.comment;
			} else if (identity.isPair(item)) {
				const ik = identity.isNode(item.key) ? item.key : null;
				if (ik) {
					if (ik.spaceBefore) lines.push("");
					addCommentBefore(ctx, lines, ik.commentBefore, false);
					if (ik.comment) reqNewline = true;
				}
				const iv = identity.isNode(item.value) ? item.value : null;
				if (iv) {
					if (iv.comment) comment = iv.comment;
					if (iv.commentBefore) reqNewline = true;
				} else if (item.value == null && ik?.comment) comment = ik.comment;
			}
			if (comment) reqNewline = true;
			let str = stringify.stringify(item, itemCtx, () => comment = null);
			reqNewline || (reqNewline = lines.length > linesAtValue || str.includes("\n"));
			if (i < items.length - 1) str += ",";
			else if (ctx.options.trailingComma) {
				if (ctx.options.lineWidth > 0) reqNewline || (reqNewline = lines.reduce((sum, line) => sum + line.length + 2, 2) + (str.length + 2) > ctx.options.lineWidth);
				if (reqNewline) str += ",";
			}
			if (comment) str += stringifyComment.lineComment(str, itemIndent, commentString(comment));
			lines.push(str);
			linesAtValue = lines.length;
		}
		const { start, end } = flowChars;
		if (lines.length === 0) return start + end;
		else {
			if (!reqNewline) {
				const len = lines.reduce((sum, line) => sum + line.length + 2, 2);
				reqNewline = ctx.options.lineWidth > 0 && len > ctx.options.lineWidth;
			}
			if (reqNewline) {
				let str = start;
				for (const line of lines) str += line ? `\n${indentStep}${indent}${line}` : "\n";
				return `${str}\n${indent}${end}`;
			} else return `${start}${fcPadding}${lines.join(" ")}${fcPadding}${end}`;
		}
	}
	function addCommentBefore({ indent, options: { commentString } }, lines, comment, chompKeep) {
		if (comment && chompKeep) comment = comment.replace(/^\n+/, "");
		if (comment) {
			const ic = stringifyComment.indentComment(commentString(comment), indent);
			lines.push(ic.trimStart());
		}
	}
	exports.stringifyCollection = stringifyCollection;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/YAMLMap.js
var require_YAMLMap = /* @__PURE__ */ __commonJSMin(((exports) => {
	var stringifyCollection = require_stringifyCollection();
	var addPairToJSMap = require_addPairToJSMap();
	var Collection = require_Collection();
	var identity = require_identity();
	var Pair = require_Pair();
	var Scalar = require_Scalar();
	function findPair(items, key) {
		const k = identity.isScalar(key) ? key.value : key;
		for (const it of items) if (identity.isPair(it)) {
			if (it.key === key || it.key === k) return it;
			if (identity.isScalar(it.key) && it.key.value === k) return it;
		}
	}
	var YAMLMap = class extends Collection.Collection {
		static get tagName() {
			return "tag:yaml.org,2002:map";
		}
		constructor(schema) {
			super(identity.MAP, schema);
			this.items = [];
		}
		/**
		* A generic collection parsing method that can be extended
		* to other node classes that inherit from YAMLMap
		*/
		static from(schema, obj, ctx) {
			const { keepUndefined, replacer } = ctx;
			const map = new this(schema);
			const add = (key, value) => {
				if (typeof replacer === "function") value = replacer.call(obj, key, value);
				else if (Array.isArray(replacer) && !replacer.includes(key)) return;
				if (value !== void 0 || keepUndefined) map.items.push(Pair.createPair(key, value, ctx));
			};
			if (obj instanceof Map) for (const [key, value] of obj) add(key, value);
			else if (obj && typeof obj === "object") for (const key of Object.keys(obj)) add(key, obj[key]);
			if (typeof schema.sortMapEntries === "function") map.items.sort(schema.sortMapEntries);
			return map;
		}
		/**
		* Adds a value to the collection.
		*
		* @param overwrite - If not set `true`, using a key that is already in the
		*   collection will throw. Otherwise, overwrites the previous value.
		*/
		add(pair, overwrite) {
			let _pair;
			if (identity.isPair(pair)) _pair = pair;
			else if (!pair || typeof pair !== "object" || !("key" in pair)) _pair = new Pair.Pair(pair, pair?.value);
			else _pair = new Pair.Pair(pair.key, pair.value);
			const prev = findPair(this.items, _pair.key);
			const sortEntries = this.schema?.sortMapEntries;
			if (prev) {
				if (!overwrite) throw new Error(`Key ${_pair.key} already set`);
				if (identity.isScalar(prev.value) && Scalar.isScalarValue(_pair.value)) prev.value.value = _pair.value;
				else prev.value = _pair.value;
			} else if (sortEntries) {
				const i = this.items.findIndex((item) => sortEntries(_pair, item) < 0);
				if (i === -1) this.items.push(_pair);
				else this.items.splice(i, 0, _pair);
			} else this.items.push(_pair);
		}
		delete(key) {
			const it = findPair(this.items, key);
			if (!it) return false;
			return this.items.splice(this.items.indexOf(it), 1).length > 0;
		}
		get(key, keepScalar) {
			const node = findPair(this.items, key)?.value;
			return (!keepScalar && identity.isScalar(node) ? node.value : node) ?? void 0;
		}
		has(key) {
			return !!findPair(this.items, key);
		}
		set(key, value) {
			this.add(new Pair.Pair(key, value), true);
		}
		/**
		* @param ctx - Conversion context, originally set in Document#toJS()
		* @param {Class} Type - If set, forces the returned collection type
		* @returns Instance of Type, Map, or Object
		*/
		toJSON(_, ctx, Type) {
			const map = Type ? new Type() : ctx?.mapAsMap ? /* @__PURE__ */ new Map() : {};
			if (ctx?.onCreate) ctx.onCreate(map);
			for (const item of this.items) addPairToJSMap.addPairToJSMap(ctx, map, item);
			return map;
		}
		toString(ctx, onComment, onChompKeep) {
			if (!ctx) return JSON.stringify(this);
			for (const item of this.items) if (!identity.isPair(item)) throw new Error(`Map items must all be pairs; found ${JSON.stringify(item)} instead`);
			if (!ctx.allNullValues && this.hasAllNullValues(false)) ctx = Object.assign({}, ctx, { allNullValues: true });
			return stringifyCollection.stringifyCollection(this, ctx, {
				blockItemPrefix: "",
				flowChars: {
					start: "{",
					end: "}"
				},
				itemIndent: ctx.indent || "",
				onChompKeep,
				onComment
			});
		}
	};
	exports.YAMLMap = YAMLMap;
	exports.findPair = findPair;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/common/map.js
var require_map = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var YAMLMap = require_YAMLMap();
	exports.map = {
		collection: "map",
		default: true,
		nodeClass: YAMLMap.YAMLMap,
		tag: "tag:yaml.org,2002:map",
		resolve(map, onError) {
			if (!identity.isMap(map)) onError("Expected a mapping for this tag");
			return map;
		},
		createNode: (schema, obj, ctx) => YAMLMap.YAMLMap.from(schema, obj, ctx)
	};
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/nodes/YAMLSeq.js
var require_YAMLSeq = /* @__PURE__ */ __commonJSMin(((exports) => {
	var createNode = require_createNode();
	var stringifyCollection = require_stringifyCollection();
	var Collection = require_Collection();
	var identity = require_identity();
	var Scalar = require_Scalar();
	var toJS = require_toJS();
	var YAMLSeq = class extends Collection.Collection {
		static get tagName() {
			return "tag:yaml.org,2002:seq";
		}
		constructor(schema) {
			super(identity.SEQ, schema);
			this.items = [];
		}
		add(value) {
			this.items.push(value);
		}
		/**
		* Removes a value from the collection.
		*
		* `key` must contain a representation of an integer for this to succeed.
		* It may be wrapped in a `Scalar`.
		*
		* @returns `true` if the item was found and removed.
		*/
		delete(key) {
			const idx = asItemIndex(key);
			if (typeof idx !== "number") return false;
			return this.items.splice(idx, 1).length > 0;
		}
		get(key, keepScalar) {
			const idx = asItemIndex(key);
			if (typeof idx !== "number") return void 0;
			const it = this.items[idx];
			return !keepScalar && identity.isScalar(it) ? it.value : it;
		}
		/**
		* Checks if the collection includes a value with the key `key`.
		*
		* `key` must contain a representation of an integer for this to succeed.
		* It may be wrapped in a `Scalar`.
		*/
		has(key) {
			const idx = asItemIndex(key);
			return typeof idx === "number" && idx < this.items.length;
		}
		/**
		* Sets a value in this collection. For `!!set`, `value` needs to be a
		* boolean to add/remove the item from the set.
		*
		* If `key` does not contain a representation of an integer, this will throw.
		* It may be wrapped in a `Scalar`.
		*/
		set(key, value) {
			const idx = asItemIndex(key);
			if (typeof idx !== "number") throw new Error(`Expected a valid index, not ${key}.`);
			const prev = this.items[idx];
			if (identity.isScalar(prev) && Scalar.isScalarValue(value)) prev.value = value;
			else this.items[idx] = value;
		}
		toJSON(_, ctx) {
			const seq = [];
			if (ctx?.onCreate) ctx.onCreate(seq);
			let i = 0;
			for (const item of this.items) seq.push(toJS.toJS(item, String(i++), ctx));
			return seq;
		}
		toString(ctx, onComment, onChompKeep) {
			if (!ctx) return JSON.stringify(this);
			return stringifyCollection.stringifyCollection(this, ctx, {
				blockItemPrefix: "- ",
				flowChars: {
					start: "[",
					end: "]"
				},
				itemIndent: (ctx.indent || "") + "  ",
				onChompKeep,
				onComment
			});
		}
		static from(schema, obj, ctx) {
			const { replacer } = ctx;
			const seq = new this(schema);
			if (obj && Symbol.iterator in Object(obj)) {
				let i = 0;
				for (let it of obj) {
					if (typeof replacer === "function") {
						const key = obj instanceof Set ? it : String(i++);
						it = replacer.call(obj, key, it);
					}
					seq.items.push(createNode.createNode(it, void 0, ctx));
				}
			}
			return seq;
		}
	};
	function asItemIndex(key) {
		let idx = identity.isScalar(key) ? key.value : key;
		if (idx && typeof idx === "string") idx = Number(idx);
		return typeof idx === "number" && Number.isInteger(idx) && idx >= 0 ? idx : null;
	}
	exports.YAMLSeq = YAMLSeq;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/common/seq.js
var require_seq = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var YAMLSeq = require_YAMLSeq();
	exports.seq = {
		collection: "seq",
		default: true,
		nodeClass: YAMLSeq.YAMLSeq,
		tag: "tag:yaml.org,2002:seq",
		resolve(seq, onError) {
			if (!identity.isSeq(seq)) onError("Expected a sequence for this tag");
			return seq;
		},
		createNode: (schema, obj, ctx) => YAMLSeq.YAMLSeq.from(schema, obj, ctx)
	};
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/common/string.js
var require_string = /* @__PURE__ */ __commonJSMin(((exports) => {
	var stringifyString = require_stringifyString();
	exports.string = {
		identify: (value) => typeof value === "string",
		default: true,
		tag: "tag:yaml.org,2002:str",
		resolve: (str) => str,
		stringify(item, ctx, onComment, onChompKeep) {
			ctx = Object.assign({ actualString: true }, ctx);
			return stringifyString.stringifyString(item, ctx, onComment, onChompKeep);
		}
	};
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/common/null.js
var require_null = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	const nullTag = {
		identify: (value) => value == null,
		createNode: () => new Scalar.Scalar(null),
		default: true,
		tag: "tag:yaml.org,2002:null",
		test: /^(?:~|[Nn]ull|NULL)?$/,
		resolve: () => new Scalar.Scalar(null),
		stringify: ({ source }, ctx) => typeof source === "string" && nullTag.test.test(source) ? source : ctx.options.nullStr
	};
	exports.nullTag = nullTag;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/core/bool.js
var require_bool$1 = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	const boolTag = {
		identify: (value) => typeof value === "boolean",
		default: true,
		tag: "tag:yaml.org,2002:bool",
		test: /^(?:[Tt]rue|TRUE|[Ff]alse|FALSE)$/,
		resolve: (str) => new Scalar.Scalar(str[0] === "t" || str[0] === "T"),
		stringify({ source, value }, ctx) {
			if (source && boolTag.test.test(source)) {
				if (value === (source[0] === "t" || source[0] === "T")) return source;
			}
			return value ? ctx.options.trueStr : ctx.options.falseStr;
		}
	};
	exports.boolTag = boolTag;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringifyNumber.js
var require_stringifyNumber = /* @__PURE__ */ __commonJSMin(((exports) => {
	function stringifyNumber({ format, minFractionDigits, tag, value }) {
		if (typeof value === "bigint") return String(value);
		const num = typeof value === "number" ? value : Number(value);
		if (!isFinite(num)) return isNaN(num) ? ".nan" : num < 0 ? "-.inf" : ".inf";
		let n = Object.is(value, -0) ? "-0" : JSON.stringify(value);
		if (!format && minFractionDigits && (!tag || tag === "tag:yaml.org,2002:float") && /^-?\d/.test(n) && !n.includes("e")) {
			let i = n.indexOf(".");
			if (i < 0) {
				i = n.length;
				n += ".";
			}
			let d = minFractionDigits - (n.length - i - 1);
			while (d-- > 0) n += "0";
		}
		return n;
	}
	exports.stringifyNumber = stringifyNumber;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/core/float.js
var require_float$1 = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	var stringifyNumber = require_stringifyNumber();
	const floatNaN = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		test: /^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$/,
		resolve: (str) => str.slice(-3).toLowerCase() === "nan" ? NaN : str[0] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
		stringify: stringifyNumber.stringifyNumber
	};
	const floatExp = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		format: "EXP",
		test: /^[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)[eE][-+]?[0-9]+$/,
		resolve: (str) => parseFloat(str),
		stringify(node) {
			const num = Number(node.value);
			return isFinite(num) ? num.toExponential() : stringifyNumber.stringifyNumber(node);
		}
	};
	exports.float = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		test: /^[-+]?(?:\.[0-9]+|[0-9]+\.[0-9]*)$/,
		resolve(str) {
			const node = new Scalar.Scalar(parseFloat(str));
			const dot = str.indexOf(".");
			if (dot !== -1 && str[str.length - 1] === "0") node.minFractionDigits = str.length - dot - 1;
			return node;
		},
		stringify: stringifyNumber.stringifyNumber
	};
	exports.floatExp = floatExp;
	exports.floatNaN = floatNaN;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/core/int.js
var require_int$1 = /* @__PURE__ */ __commonJSMin(((exports) => {
	var stringifyNumber = require_stringifyNumber();
	const intIdentify = (value) => typeof value === "bigint" || Number.isInteger(value);
	const intResolve = (str, offset, radix, { intAsBigInt }) => intAsBigInt ? BigInt(str) : parseInt(str.substring(offset), radix);
	function intStringify(node, radix, prefix) {
		const { value } = node;
		if (intIdentify(value) && value >= 0) return prefix + value.toString(radix);
		return stringifyNumber.stringifyNumber(node);
	}
	const intOct = {
		identify: (value) => intIdentify(value) && value >= 0,
		default: true,
		tag: "tag:yaml.org,2002:int",
		format: "OCT",
		test: /^0o[0-7]+$/,
		resolve: (str, _onError, opt) => intResolve(str, 2, 8, opt),
		stringify: (node) => intStringify(node, 8, "0o")
	};
	const int = {
		identify: intIdentify,
		default: true,
		tag: "tag:yaml.org,2002:int",
		test: /^[-+]?[0-9]+$/,
		resolve: (str, _onError, opt) => intResolve(str, 0, 10, opt),
		stringify: stringifyNumber.stringifyNumber
	};
	const intHex = {
		identify: (value) => intIdentify(value) && value >= 0,
		default: true,
		tag: "tag:yaml.org,2002:int",
		format: "HEX",
		test: /^0x[0-9a-fA-F]+$/,
		resolve: (str, _onError, opt) => intResolve(str, 2, 16, opt),
		stringify: (node) => intStringify(node, 16, "0x")
	};
	exports.int = int;
	exports.intHex = intHex;
	exports.intOct = intOct;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/core/schema.js
var require_schema$2 = /* @__PURE__ */ __commonJSMin(((exports) => {
	var map = require_map();
	var _null = require_null();
	var seq = require_seq();
	var string = require_string();
	var bool = require_bool$1();
	var float = require_float$1();
	var int = require_int$1();
	exports.schema = [
		map.map,
		seq.seq,
		string.string,
		_null.nullTag,
		bool.boolTag,
		int.intOct,
		int.int,
		int.intHex,
		float.floatNaN,
		float.floatExp,
		float.float
	];
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/json/schema.js
var require_schema$1 = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	var map = require_map();
	var seq = require_seq();
	function intIdentify(value) {
		return typeof value === "bigint" || Number.isInteger(value);
	}
	const stringifyJSON = ({ value }) => JSON.stringify(value);
	const jsonScalars = [
		{
			identify: (value) => typeof value === "string",
			default: true,
			tag: "tag:yaml.org,2002:str",
			resolve: (str) => str,
			stringify: stringifyJSON
		},
		{
			identify: (value) => value == null,
			createNode: () => new Scalar.Scalar(null),
			default: true,
			tag: "tag:yaml.org,2002:null",
			test: /^null$/,
			resolve: () => null,
			stringify: stringifyJSON
		},
		{
			identify: (value) => typeof value === "boolean",
			default: true,
			tag: "tag:yaml.org,2002:bool",
			test: /^true$|^false$/,
			resolve: (str) => str === "true",
			stringify: stringifyJSON
		},
		{
			identify: intIdentify,
			default: true,
			tag: "tag:yaml.org,2002:int",
			test: /^-?(?:0|[1-9][0-9]*)$/,
			resolve: (str, _onError, { intAsBigInt }) => intAsBigInt ? BigInt(str) : parseInt(str, 10),
			stringify: ({ value }) => intIdentify(value) ? value.toString() : JSON.stringify(value)
		},
		{
			identify: (value) => typeof value === "number",
			default: true,
			tag: "tag:yaml.org,2002:float",
			test: /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]*)?(?:[eE][-+]?[0-9]+)?$/,
			resolve: (str) => parseFloat(str),
			stringify: stringifyJSON
		}
	];
	exports.schema = [map.map, seq.seq].concat(jsonScalars, {
		default: true,
		tag: "",
		test: /^/,
		resolve(str, onError) {
			onError(`Unresolved plain scalar ${JSON.stringify(str)}`);
			return str;
		}
	});
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/binary.js
var require_binary = /* @__PURE__ */ __commonJSMin(((exports) => {
	var node_buffer = __require("buffer");
	var Scalar = require_Scalar();
	var stringifyString = require_stringifyString();
	exports.binary = {
		identify: (value) => value instanceof Uint8Array,
		default: false,
		tag: "tag:yaml.org,2002:binary",
		/**
		* Returns a Buffer in node and an Uint8Array in browsers
		*
		* To use the resulting buffer as an image, you'll want to do something like:
		*
		*   const blob = new Blob([buffer], { type: 'image/jpeg' })
		*   document.querySelector('#photo').src = URL.createObjectURL(blob)
		*/
		resolve(src, onError) {
			if (typeof node_buffer.Buffer === "function") return node_buffer.Buffer.from(src, "base64");
			else if (typeof atob === "function") {
				const str = atob(src.replace(/[\n\r]/g, ""));
				const buffer = new Uint8Array(str.length);
				for (let i = 0; i < str.length; ++i) buffer[i] = str.charCodeAt(i);
				return buffer;
			} else {
				onError("This environment does not support reading binary tags; either Buffer or atob is required");
				return src;
			}
		},
		stringify({ comment, type, value }, ctx, onComment, onChompKeep) {
			if (!value) return "";
			const buf = value;
			let str;
			if (typeof node_buffer.Buffer === "function") str = buf instanceof node_buffer.Buffer ? buf.toString("base64") : node_buffer.Buffer.from(buf.buffer).toString("base64");
			else if (typeof btoa === "function") {
				let s = "";
				for (let i = 0; i < buf.length; ++i) s += String.fromCharCode(buf[i]);
				str = btoa(s);
			} else throw new Error("This environment does not support writing binary tags; either Buffer or btoa is required");
			type ?? (type = Scalar.Scalar.BLOCK_LITERAL);
			if (type !== Scalar.Scalar.QUOTE_DOUBLE) {
				const lineWidth = Math.max(ctx.options.lineWidth - ctx.indent.length, ctx.options.minContentWidth);
				const n = Math.ceil(str.length / lineWidth);
				const lines = new Array(n);
				for (let i = 0, o = 0; i < n; ++i, o += lineWidth) lines[i] = str.substr(o, lineWidth);
				str = lines.join(type === Scalar.Scalar.BLOCK_LITERAL ? "\n" : " ");
			}
			return stringifyString.stringifyString({
				comment,
				type,
				value: str
			}, ctx, onComment, onChompKeep);
		}
	};
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/pairs.js
var require_pairs = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Pair = require_Pair();
	var Scalar = require_Scalar();
	var YAMLSeq = require_YAMLSeq();
	function resolvePairs(seq, onError) {
		if (identity.isSeq(seq)) for (let i = 0; i < seq.items.length; ++i) {
			let item = seq.items[i];
			if (identity.isPair(item)) continue;
			else if (identity.isMap(item)) {
				if (item.items.length > 1) onError("Each pair must have its own sequence indicator");
				const pair = item.items[0] || new Pair.Pair(new Scalar.Scalar(null));
				if (item.commentBefore) pair.key.commentBefore = pair.key.commentBefore ? `${item.commentBefore}\n${pair.key.commentBefore}` : item.commentBefore;
				if (item.comment) {
					const cn = pair.value ?? pair.key;
					cn.comment = cn.comment ? `${item.comment}\n${cn.comment}` : item.comment;
				}
				item = pair;
			}
			seq.items[i] = identity.isPair(item) ? item : new Pair.Pair(item);
		}
		else onError("Expected a sequence for this tag");
		return seq;
	}
	function createPairs(schema, iterable, ctx) {
		const { replacer } = ctx;
		const pairs = new YAMLSeq.YAMLSeq(schema);
		pairs.tag = "tag:yaml.org,2002:pairs";
		let i = 0;
		if (iterable && Symbol.iterator in Object(iterable)) for (let it of iterable) {
			if (typeof replacer === "function") it = replacer.call(iterable, String(i++), it);
			let key, value;
			if (Array.isArray(it)) {
				if (it.length === 2) {
					key = it[0];
					value = it[1];
				} else throw new TypeError(`Expected [key, value] tuple: ${it}`);
			} else if (it && it instanceof Object) {
				const keys = Object.keys(it);
				if (keys.length === 1) {
					key = keys[0];
					value = it[key];
				} else throw new TypeError(`Expected tuple with one key, not ${keys.length} keys`);
			} else key = it;
			pairs.items.push(Pair.createPair(key, value, ctx));
		}
		return pairs;
	}
	const pairs = {
		collection: "seq",
		default: false,
		tag: "tag:yaml.org,2002:pairs",
		resolve: resolvePairs,
		createNode: createPairs
	};
	exports.createPairs = createPairs;
	exports.pairs = pairs;
	exports.resolvePairs = resolvePairs;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/omap.js
var require_omap = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var toJS = require_toJS();
	var YAMLMap = require_YAMLMap();
	var YAMLSeq = require_YAMLSeq();
	var pairs = require_pairs();
	var YAMLOMap = class YAMLOMap extends YAMLSeq.YAMLSeq {
		constructor() {
			super();
			this.add = YAMLMap.YAMLMap.prototype.add.bind(this);
			this.delete = YAMLMap.YAMLMap.prototype.delete.bind(this);
			this.get = YAMLMap.YAMLMap.prototype.get.bind(this);
			this.has = YAMLMap.YAMLMap.prototype.has.bind(this);
			this.set = YAMLMap.YAMLMap.prototype.set.bind(this);
			this.tag = YAMLOMap.tag;
		}
		/**
		* If `ctx` is given, the return type is actually `Map<unknown, unknown>`,
		* but TypeScript won't allow widening the signature of a child method.
		*/
		toJSON(_, ctx) {
			if (!ctx) return super.toJSON(_);
			const map = /* @__PURE__ */ new Map();
			if (ctx?.onCreate) ctx.onCreate(map);
			for (const pair of this.items) {
				let key, value;
				if (identity.isPair(pair)) {
					key = toJS.toJS(pair.key, "", ctx);
					value = toJS.toJS(pair.value, key, ctx);
				} else key = toJS.toJS(pair, "", ctx);
				if (map.has(key)) throw new Error("Ordered maps must not include duplicate keys");
				map.set(key, value);
			}
			return map;
		}
		static from(schema, iterable, ctx) {
			const pairs$1 = pairs.createPairs(schema, iterable, ctx);
			const omap = new this();
			omap.items = pairs$1.items;
			return omap;
		}
	};
	YAMLOMap.tag = "tag:yaml.org,2002:omap";
	const omap = {
		collection: "seq",
		identify: (value) => value instanceof Map,
		nodeClass: YAMLOMap,
		default: false,
		tag: "tag:yaml.org,2002:omap",
		resolve(seq, onError) {
			const pairs$1 = pairs.resolvePairs(seq, onError);
			const seenKeys = [];
			for (const { key } of pairs$1.items) if (identity.isScalar(key)) {
				if (seenKeys.includes(key.value)) onError(`Ordered maps must not include duplicate keys: ${key.value}`);
				else seenKeys.push(key.value);
			}
			return Object.assign(new YAMLOMap(), pairs$1);
		},
		createNode: (schema, iterable, ctx) => YAMLOMap.from(schema, iterable, ctx)
	};
	exports.YAMLOMap = YAMLOMap;
	exports.omap = omap;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/bool.js
var require_bool = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	function boolStringify({ value, source }, ctx) {
		if (source && (value ? trueTag : falseTag).test.test(source)) return source;
		return value ? ctx.options.trueStr : ctx.options.falseStr;
	}
	const trueTag = {
		identify: (value) => value === true,
		default: true,
		tag: "tag:yaml.org,2002:bool",
		test: /^(?:Y|y|[Yy]es|YES|[Tt]rue|TRUE|[Oo]n|ON)$/,
		resolve: () => new Scalar.Scalar(true),
		stringify: boolStringify
	};
	const falseTag = {
		identify: (value) => value === false,
		default: true,
		tag: "tag:yaml.org,2002:bool",
		test: /^(?:N|n|[Nn]o|NO|[Ff]alse|FALSE|[Oo]ff|OFF)$/,
		resolve: () => new Scalar.Scalar(false),
		stringify: boolStringify
	};
	exports.falseTag = falseTag;
	exports.trueTag = trueTag;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/float.js
var require_float = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	var stringifyNumber = require_stringifyNumber();
	const floatNaN = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		test: /^(?:[-+]?\.(?:inf|Inf|INF)|\.nan|\.NaN|\.NAN)$/,
		resolve: (str) => str.slice(-3).toLowerCase() === "nan" ? NaN : str[0] === "-" ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY,
		stringify: stringifyNumber.stringifyNumber
	};
	const floatExp = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		format: "EXP",
		test: /^[-+]?(?:[0-9][0-9_]*)?(?:\.[0-9_]*)?[eE][-+]?[0-9]+$/,
		resolve: (str) => parseFloat(str.replace(/_/g, "")),
		stringify(node) {
			const num = Number(node.value);
			return isFinite(num) ? num.toExponential() : stringifyNumber.stringifyNumber(node);
		}
	};
	exports.float = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		test: /^[-+]?(?:[0-9][0-9_]*)?\.[0-9_]*$/,
		resolve(str) {
			const node = new Scalar.Scalar(parseFloat(str.replace(/_/g, "")));
			const dot = str.indexOf(".");
			if (dot !== -1) {
				const f = str.substring(dot + 1).replace(/_/g, "");
				if (f[f.length - 1] === "0") node.minFractionDigits = f.length;
			}
			return node;
		},
		stringify: stringifyNumber.stringifyNumber
	};
	exports.floatExp = floatExp;
	exports.floatNaN = floatNaN;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/int.js
var require_int = /* @__PURE__ */ __commonJSMin(((exports) => {
	var stringifyNumber = require_stringifyNumber();
	const intIdentify = (value) => typeof value === "bigint" || Number.isInteger(value);
	function intResolve(str, offset, radix, { intAsBigInt }) {
		const sign = str[0];
		if (sign === "-" || sign === "+") offset += 1;
		str = str.substring(offset).replace(/_/g, "");
		if (intAsBigInt) {
			switch (radix) {
				case 2:
					str = `0b${str}`;
					break;
				case 8:
					str = `0o${str}`;
					break;
				case 16: str = `0x${str}`;
			}
			const n = BigInt(str);
			return sign === "-" ? BigInt(-1) * n : n;
		}
		const n = parseInt(str, radix);
		return sign === "-" ? -1 * n : n;
	}
	function intStringify(node, radix, prefix) {
		const { value } = node;
		if (intIdentify(value)) {
			const str = value.toString(radix);
			return value < 0 ? "-" + prefix + str.substr(1) : prefix + str;
		}
		return stringifyNumber.stringifyNumber(node);
	}
	const intBin = {
		identify: intIdentify,
		default: true,
		tag: "tag:yaml.org,2002:int",
		format: "BIN",
		test: /^[-+]?0b[0-1_]+$/,
		resolve: (str, _onError, opt) => intResolve(str, 2, 2, opt),
		stringify: (node) => intStringify(node, 2, "0b")
	};
	const intOct = {
		identify: intIdentify,
		default: true,
		tag: "tag:yaml.org,2002:int",
		format: "OCT",
		test: /^[-+]?0[0-7_]+$/,
		resolve: (str, _onError, opt) => intResolve(str, 1, 8, opt),
		stringify: (node) => intStringify(node, 8, "0")
	};
	const int = {
		identify: intIdentify,
		default: true,
		tag: "tag:yaml.org,2002:int",
		test: /^[-+]?[0-9][0-9_]*$/,
		resolve: (str, _onError, opt) => intResolve(str, 0, 10, opt),
		stringify: stringifyNumber.stringifyNumber
	};
	const intHex = {
		identify: intIdentify,
		default: true,
		tag: "tag:yaml.org,2002:int",
		format: "HEX",
		test: /^[-+]?0x[0-9a-fA-F_]+$/,
		resolve: (str, _onError, opt) => intResolve(str, 2, 16, opt),
		stringify: (node) => intStringify(node, 16, "0x")
	};
	exports.int = int;
	exports.intBin = intBin;
	exports.intHex = intHex;
	exports.intOct = intOct;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/set.js
var require_set = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Pair = require_Pair();
	var YAMLMap = require_YAMLMap();
	var YAMLSet = class YAMLSet extends YAMLMap.YAMLMap {
		constructor(schema) {
			super(schema);
			this.tag = YAMLSet.tag;
		}
		add(key) {
			let pair;
			if (identity.isPair(key)) pair = key;
			else if (key && typeof key === "object" && "key" in key && "value" in key && key.value === null) pair = new Pair.Pair(key.key, null);
			else pair = new Pair.Pair(key, null);
			if (!YAMLMap.findPair(this.items, pair.key)) this.items.push(pair);
		}
		/**
		* If `keepPair` is `true`, returns the Pair matching `key`.
		* Otherwise, returns the value of that Pair's key.
		*/
		get(key, keepPair) {
			const pair = YAMLMap.findPair(this.items, key);
			return !keepPair && identity.isPair(pair) ? identity.isScalar(pair.key) ? pair.key.value : pair.key : pair;
		}
		set(key, value) {
			if (typeof value !== "boolean") throw new Error(`Expected boolean value for set(key, value) in a YAML set, not ${typeof value}`);
			const prev = YAMLMap.findPair(this.items, key);
			if (prev && !value) this.items.splice(this.items.indexOf(prev), 1);
			else if (!prev && value) this.items.push(new Pair.Pair(key));
		}
		toJSON(_, ctx) {
			return super.toJSON(_, ctx, Set);
		}
		toString(ctx, onComment, onChompKeep) {
			if (!ctx) return JSON.stringify(this);
			if (this.hasAllNullValues(true)) return super.toString(Object.assign({}, ctx, { allNullValues: true }), onComment, onChompKeep);
			else throw new Error("Set items must all have null values");
		}
		static from(schema, iterable, ctx) {
			const { replacer } = ctx;
			const set = new this(schema);
			if (iterable && Symbol.iterator in Object(iterable)) for (let value of iterable) {
				if (typeof replacer === "function") value = replacer.call(iterable, value, value);
				set.items.push(Pair.createPair(value, null, ctx));
			}
			return set;
		}
	};
	YAMLSet.tag = "tag:yaml.org,2002:set";
	const set = {
		collection: "map",
		identify: (value) => value instanceof Set,
		nodeClass: YAMLSet,
		default: false,
		tag: "tag:yaml.org,2002:set",
		createNode: (schema, iterable, ctx) => YAMLSet.from(schema, iterable, ctx),
		resolve(map, onError) {
			if (identity.isMap(map)) {
				if (map.hasAllNullValues(true)) return Object.assign(new YAMLSet(), map);
				else onError("Set items must all have null values");
			} else onError("Expected a mapping for this tag");
			return map;
		}
	};
	exports.YAMLSet = YAMLSet;
	exports.set = set;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/timestamp.js
var require_timestamp = /* @__PURE__ */ __commonJSMin(((exports) => {
	var stringifyNumber = require_stringifyNumber();
	/** Internal types handle bigint as number, because TS can't figure it out. */
	function parseSexagesimal(str, asBigInt) {
		const sign = str[0];
		const parts = sign === "-" || sign === "+" ? str.substring(1) : str;
		const num = (n) => asBigInt ? BigInt(n) : Number(n);
		const res = parts.replace(/_/g, "").split(":").reduce((res, p) => res * num(60) + num(p), num(0));
		return sign === "-" ? num(-1) * res : res;
	}
	/**
	* hhhh:mm:ss.sss
	*
	* Internal types handle bigint as number, because TS can't figure it out.
	*/
	function stringifySexagesimal(node) {
		let { value } = node;
		let num = (n) => n;
		if (typeof value === "bigint") num = (n) => BigInt(n);
		else if (isNaN(value) || !isFinite(value)) return stringifyNumber.stringifyNumber(node);
		let sign = "";
		if (value < 0) {
			sign = "-";
			value *= num(-1);
		}
		const _60 = num(60);
		const parts = [value % _60];
		if (value < 60) parts.unshift(0);
		else {
			value = (value - parts[0]) / _60;
			parts.unshift(value % _60);
			if (value >= 60) {
				value = (value - parts[0]) / _60;
				parts.unshift(value);
			}
		}
		return sign + parts.map((n) => String(n).padStart(2, "0")).join(":").replace(/000000\d*$/, "");
	}
	const intTime = {
		identify: (value) => typeof value === "bigint" || Number.isInteger(value),
		default: true,
		tag: "tag:yaml.org,2002:int",
		format: "TIME",
		test: /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+$/,
		resolve: (str, _onError, { intAsBigInt }) => parseSexagesimal(str, intAsBigInt),
		stringify: stringifySexagesimal
	};
	const floatTime = {
		identify: (value) => typeof value === "number",
		default: true,
		tag: "tag:yaml.org,2002:float",
		format: "TIME",
		test: /^[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*$/,
		resolve: (str) => parseSexagesimal(str, false),
		stringify: stringifySexagesimal
	};
	const timestamp = {
		identify: (value) => value instanceof Date,
		default: true,
		tag: "tag:yaml.org,2002:timestamp",
		test: RegExp("^([0-9]{4})-([0-9]{1,2})-([0-9]{1,2})(?:(?:t|T|[ \\t]+)([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2}(\\.[0-9]+)?)(?:[ \\t]*(Z|[-+][012]?[0-9](?::[0-9]{2})?))?)?$"),
		resolve(str) {
			const match = str.match(timestamp.test);
			if (!match) throw new Error("!!timestamp expects a date, starting with yyyy-mm-dd");
			const [, year, month, day, hour, minute, second] = match.map(Number);
			const millisec = match[7] ? Number((match[7] + "00").substr(1, 3)) : 0;
			let date = Date.UTC(year, month - 1, day, hour || 0, minute || 0, second || 0, millisec);
			const tz = match[8];
			if (tz && tz !== "Z") {
				let d = parseSexagesimal(tz, false);
				if (Math.abs(d) < 30) d *= 60;
				date -= 6e4 * d;
			}
			return new Date(date);
		},
		stringify: ({ value }) => value?.toISOString().replace(/(T00:00:00)?\.000Z$/, "") ?? ""
	};
	exports.floatTime = floatTime;
	exports.intTime = intTime;
	exports.timestamp = timestamp;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/yaml-1.1/schema.js
var require_schema = /* @__PURE__ */ __commonJSMin(((exports) => {
	var map = require_map();
	var _null = require_null();
	var seq = require_seq();
	var string = require_string();
	var binary = require_binary();
	var bool = require_bool();
	var float = require_float();
	var int = require_int();
	var merge = require_merge();
	var omap = require_omap();
	var pairs = require_pairs();
	var set = require_set();
	var timestamp = require_timestamp();
	exports.schema = [
		map.map,
		seq.seq,
		string.string,
		_null.nullTag,
		bool.trueTag,
		bool.falseTag,
		int.intBin,
		int.intOct,
		int.int,
		int.intHex,
		float.floatNaN,
		float.floatExp,
		float.float,
		binary.binary,
		merge.merge,
		omap.omap,
		pairs.pairs,
		set.set,
		timestamp.intTime,
		timestamp.floatTime,
		timestamp.timestamp
	];
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/tags.js
var require_tags = /* @__PURE__ */ __commonJSMin(((exports) => {
	var map = require_map();
	var _null = require_null();
	var seq = require_seq();
	var string = require_string();
	var bool = require_bool$1();
	var float = require_float$1();
	var int = require_int$1();
	var schema = require_schema$2();
	var schema$1 = require_schema$1();
	var binary = require_binary();
	var merge = require_merge();
	var omap = require_omap();
	var pairs = require_pairs();
	var schema$2 = require_schema();
	var set = require_set();
	var timestamp = require_timestamp();
	const schemas = /* @__PURE__ */ new Map([
		["core", schema.schema],
		["failsafe", [
			map.map,
			seq.seq,
			string.string
		]],
		["json", schema$1.schema],
		["yaml11", schema$2.schema],
		["yaml-1.1", schema$2.schema]
	]);
	const tagsByName = {
		binary: binary.binary,
		bool: bool.boolTag,
		float: float.float,
		floatExp: float.floatExp,
		floatNaN: float.floatNaN,
		floatTime: timestamp.floatTime,
		int: int.int,
		intHex: int.intHex,
		intOct: int.intOct,
		intTime: timestamp.intTime,
		map: map.map,
		merge: merge.merge,
		null: _null.nullTag,
		omap: omap.omap,
		pairs: pairs.pairs,
		seq: seq.seq,
		set: set.set,
		timestamp: timestamp.timestamp
	};
	const coreKnownTags = {
		"tag:yaml.org,2002:binary": binary.binary,
		"tag:yaml.org,2002:merge": merge.merge,
		"tag:yaml.org,2002:omap": omap.omap,
		"tag:yaml.org,2002:pairs": pairs.pairs,
		"tag:yaml.org,2002:set": set.set,
		"tag:yaml.org,2002:timestamp": timestamp.timestamp
	};
	function getTags(customTags, schemaName, addMergeTag) {
		const schemaTags = schemas.get(schemaName);
		if (schemaTags && !customTags) return addMergeTag && !schemaTags.includes(merge.merge) ? schemaTags.concat(merge.merge) : schemaTags.slice();
		let tags = schemaTags;
		if (!tags) {
			if (Array.isArray(customTags)) tags = [];
			else {
				const keys = Array.from(schemas.keys()).filter((key) => key !== "yaml11").map((key) => JSON.stringify(key)).join(", ");
				throw new Error(`Unknown schema "${schemaName}"; use one of ${keys} or define customTags array`);
			}
		}
		if (Array.isArray(customTags)) for (const tag of customTags) tags = tags.concat(tag);
		else if (typeof customTags === "function") tags = customTags(tags.slice());
		if (addMergeTag) tags = tags.concat(merge.merge);
		return tags.reduce((tags, tag) => {
			const tagObj = typeof tag === "string" ? tagsByName[tag] : tag;
			if (!tagObj) {
				const tagName = JSON.stringify(tag);
				const keys = Object.keys(tagsByName).map((key) => JSON.stringify(key)).join(", ");
				throw new Error(`Unknown custom tag ${tagName}; use one of ${keys}`);
			}
			if (!tags.includes(tagObj)) tags.push(tagObj);
			return tags;
		}, []);
	}
	exports.coreKnownTags = coreKnownTags;
	exports.getTags = getTags;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/schema/Schema.js
var require_Schema = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var map = require_map();
	var seq = require_seq();
	var string = require_string();
	var tags = require_tags();
	const sortMapEntriesByKey = (a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
	exports.Schema = class Schema {
		constructor({ compat, customTags, merge, resolveKnownTags, schema, sortMapEntries, toStringDefaults }) {
			this.compat = Array.isArray(compat) ? tags.getTags(compat, "compat") : compat ? tags.getTags(null, compat) : null;
			this.name = typeof schema === "string" && schema || "core";
			this.knownTags = resolveKnownTags ? tags.coreKnownTags : {};
			this.tags = tags.getTags(customTags, this.name, merge);
			this.toStringOptions = toStringDefaults ?? null;
			Object.defineProperty(this, identity.MAP, { value: map.map });
			Object.defineProperty(this, identity.SCALAR, { value: string.string });
			Object.defineProperty(this, identity.SEQ, { value: seq.seq });
			this.sortMapEntries = typeof sortMapEntries === "function" ? sortMapEntries : sortMapEntries === true ? sortMapEntriesByKey : null;
		}
		clone() {
			const copy = Object.create(Schema.prototype, Object.getOwnPropertyDescriptors(this));
			copy.tags = this.tags.slice();
			return copy;
		}
	};
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/stringify/stringifyDocument.js
var require_stringifyDocument = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var stringify = require_stringify();
	var stringifyComment = require_stringifyComment();
	function stringifyDocument(doc, options) {
		const lines = [];
		let hasDirectives = options.directives === true;
		if (options.directives !== false && doc.directives) {
			const dir = doc.directives.toString(doc);
			if (dir) {
				lines.push(dir);
				hasDirectives = true;
			} else if (doc.directives.docStart) hasDirectives = true;
		}
		if (hasDirectives) lines.push("---");
		const ctx = stringify.createStringifyContext(doc, options);
		const { commentString } = ctx.options;
		if (doc.commentBefore) {
			if (lines.length !== 1) lines.unshift("");
			const cs = commentString(doc.commentBefore);
			lines.unshift(stringifyComment.indentComment(cs, ""));
		}
		let chompKeep = false;
		let contentComment = null;
		if (doc.contents) {
			if (identity.isNode(doc.contents)) {
				if (doc.contents.spaceBefore && hasDirectives) lines.push("");
				if (doc.contents.commentBefore) {
					const cs = commentString(doc.contents.commentBefore);
					lines.push(stringifyComment.indentComment(cs, ""));
				}
				ctx.forceBlockIndent = !!doc.comment;
				contentComment = doc.contents.comment;
			}
			const onChompKeep = contentComment ? void 0 : () => chompKeep = true;
			let body = stringify.stringify(doc.contents, ctx, () => contentComment = null, onChompKeep);
			if (contentComment) body += stringifyComment.lineComment(body, "", commentString(contentComment));
			if ((body[0] === "|" || body[0] === ">") && lines[lines.length - 1] === "---") lines[lines.length - 1] = `--- ${body}`;
			else lines.push(body);
		} else lines.push(stringify.stringify(doc.contents, ctx));
		if (doc.directives?.docEnd) {
			if (doc.comment) {
				const cs = commentString(doc.comment);
				if (cs.includes("\n")) {
					lines.push("...");
					lines.push(stringifyComment.indentComment(cs, ""));
				} else lines.push(`... ${cs}`);
			} else lines.push("...");
		} else {
			let dc = doc.comment;
			if (dc && chompKeep) dc = dc.replace(/^\n+/, "");
			if (dc) {
				if ((!chompKeep || contentComment) && lines[lines.length - 1] !== "") lines.push("");
				lines.push(stringifyComment.indentComment(commentString(dc), ""));
			}
		}
		return lines.join("\n") + "\n";
	}
	exports.stringifyDocument = stringifyDocument;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/doc/Document.js
var require_Document = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Alias = require_Alias();
	var Collection = require_Collection();
	var identity = require_identity();
	var Pair = require_Pair();
	var toJS = require_toJS();
	var Schema = require_Schema();
	var stringifyDocument = require_stringifyDocument();
	var anchors = require_anchors();
	var applyReviver = require_applyReviver();
	var createNode = require_createNode();
	var directives = require_directives();
	var Document = class Document {
		constructor(value, replacer, options) {
			/** A comment before this Document */
			this.commentBefore = null;
			/** A comment immediately after this Document */
			this.comment = null;
			/** Errors encountered during parsing. */
			this.errors = [];
			/** Warnings encountered during parsing. */
			this.warnings = [];
			Object.defineProperty(this, identity.NODE_TYPE, { value: identity.DOC });
			let _replacer = null;
			if (typeof replacer === "function" || Array.isArray(replacer)) _replacer = replacer;
			else if (options === void 0 && replacer) {
				options = replacer;
				replacer = void 0;
			}
			const opt = Object.assign({
				intAsBigInt: false,
				keepSourceTokens: false,
				logLevel: "warn",
				prettyErrors: true,
				strict: true,
				stringKeys: false,
				uniqueKeys: true,
				version: "1.2"
			}, options);
			this.options = opt;
			let { version } = opt;
			if (options?._directives) {
				this.directives = options._directives.atDocument();
				if (this.directives.yaml.explicit) version = this.directives.yaml.version;
			} else this.directives = new directives.Directives({ version });
			this.setSchema(version, options);
			this.contents = value === void 0 ? null : this.createNode(value, _replacer, options);
		}
		/**
		* Create a deep copy of this Document and its contents.
		*
		* Custom Node values that inherit from `Object` still refer to their original instances.
		*/
		clone() {
			const copy = Object.create(Document.prototype, { [identity.NODE_TYPE]: { value: identity.DOC } });
			copy.commentBefore = this.commentBefore;
			copy.comment = this.comment;
			copy.errors = this.errors.slice();
			copy.warnings = this.warnings.slice();
			copy.options = Object.assign({}, this.options);
			if (this.directives) copy.directives = this.directives.clone();
			copy.schema = this.schema.clone();
			copy.contents = identity.isNode(this.contents) ? this.contents.clone(copy.schema) : this.contents;
			if (this.range) copy.range = this.range.slice();
			return copy;
		}
		/** Adds a value to the document. */
		add(value) {
			if (assertCollection(this.contents)) this.contents.add(value);
		}
		/** Adds a value to the document. */
		addIn(path, value) {
			if (assertCollection(this.contents)) this.contents.addIn(path, value);
		}
		/**
		* Create a new `Alias` node, ensuring that the target `node` has the required anchor.
		*
		* If `node` already has an anchor, `name` is ignored.
		* Otherwise, the `node.anchor` value will be set to `name`,
		* or if an anchor with that name is already present in the document,
		* `name` will be used as a prefix for a new unique anchor.
		* If `name` is undefined, the generated anchor will use 'a' as a prefix.
		*/
		createAlias(node, name) {
			if (!node.anchor) {
				const prev = anchors.anchorNames(this);
				node.anchor = !name || prev.has(name) ? anchors.findNewAnchor(name || "a", prev) : name;
			}
			return new Alias.Alias(node.anchor);
		}
		createNode(value, replacer, options) {
			let _replacer = void 0;
			if (typeof replacer === "function") {
				value = replacer.call({ "": value }, "", value);
				_replacer = replacer;
			} else if (Array.isArray(replacer)) {
				const keyToStr = (v) => typeof v === "number" || v instanceof String || v instanceof Number;
				const asStr = replacer.filter(keyToStr).map(String);
				if (asStr.length > 0) replacer = replacer.concat(asStr);
				_replacer = replacer;
			} else if (options === void 0 && replacer) {
				options = replacer;
				replacer = void 0;
			}
			const { aliasDuplicateObjects, anchorPrefix, flow, keepUndefined, onTagObj, tag } = options ?? {};
			const { onAnchor, setAnchors, sourceObjects } = anchors.createNodeAnchors(this, anchorPrefix || "a");
			const ctx = {
				aliasDuplicateObjects: aliasDuplicateObjects ?? true,
				keepUndefined: keepUndefined ?? false,
				onAnchor,
				onTagObj,
				replacer: _replacer,
				schema: this.schema,
				sourceObjects
			};
			const node = createNode.createNode(value, tag, ctx);
			if (flow && identity.isCollection(node)) node.flow = true;
			setAnchors();
			return node;
		}
		/**
		* Convert a key and a value into a `Pair` using the current schema,
		* recursively wrapping all values as `Scalar` or `Collection` nodes.
		*/
		createPair(key, value, options = {}) {
			const k = this.createNode(key, null, options);
			const v = this.createNode(value, null, options);
			return new Pair.Pair(k, v);
		}
		/**
		* Removes a value from the document.
		* @returns `true` if the item was found and removed.
		*/
		delete(key) {
			return assertCollection(this.contents) ? this.contents.delete(key) : false;
		}
		/**
		* Removes a value from the document.
		* @returns `true` if the item was found and removed.
		*/
		deleteIn(path) {
			if (Collection.isEmptyPath(path)) {
				if (this.contents == null) return false;
				this.contents = null;
				return true;
			}
			return assertCollection(this.contents) ? this.contents.deleteIn(path) : false;
		}
		/**
		* Returns item at `key`, or `undefined` if not found. By default unwraps
		* scalar values from their surrounding node; to disable set `keepScalar` to
		* `true` (collections are always returned intact).
		*/
		get(key, keepScalar) {
			return identity.isCollection(this.contents) ? this.contents.get(key, keepScalar) : void 0;
		}
		/**
		* Returns item at `path`, or `undefined` if not found. By default unwraps
		* scalar values from their surrounding node; to disable set `keepScalar` to
		* `true` (collections are always returned intact).
		*/
		getIn(path, keepScalar) {
			if (Collection.isEmptyPath(path)) return !keepScalar && identity.isScalar(this.contents) ? this.contents.value : this.contents;
			return identity.isCollection(this.contents) ? this.contents.getIn(path, keepScalar) : void 0;
		}
		/**
		* Checks if the document includes a value with the key `key`.
		*/
		has(key) {
			return identity.isCollection(this.contents) ? this.contents.has(key) : false;
		}
		/**
		* Checks if the document includes a value at `path`.
		*/
		hasIn(path) {
			if (Collection.isEmptyPath(path)) return this.contents !== void 0;
			return identity.isCollection(this.contents) ? this.contents.hasIn(path) : false;
		}
		/**
		* Sets a value in this document. For `!!set`, `value` needs to be a
		* boolean to add/remove the item from the set.
		*/
		set(key, value) {
			if (this.contents == null) this.contents = Collection.collectionFromPath(this.schema, [key], value);
			else if (assertCollection(this.contents)) this.contents.set(key, value);
		}
		/**
		* Sets a value in this document. For `!!set`, `value` needs to be a
		* boolean to add/remove the item from the set.
		*/
		setIn(path, value) {
			if (Collection.isEmptyPath(path)) this.contents = value;
			else if (this.contents == null) this.contents = Collection.collectionFromPath(this.schema, Array.from(path), value);
			else if (assertCollection(this.contents)) this.contents.setIn(path, value);
		}
		/**
		* Change the YAML version and schema used by the document.
		* A `null` version disables support for directives, explicit tags, anchors, and aliases.
		* It also requires the `schema` option to be given as a `Schema` instance value.
		*
		* Overrides all previously set schema options.
		*/
		setSchema(version, options = {}) {
			if (typeof version === "number") version = String(version);
			let opt;
			switch (version) {
				case "1.1":
					if (this.directives) this.directives.yaml.version = "1.1";
					else this.directives = new directives.Directives({ version: "1.1" });
					opt = {
						resolveKnownTags: false,
						schema: "yaml-1.1"
					};
					break;
				case "1.2":
				case "next":
					if (this.directives) this.directives.yaml.version = version;
					else this.directives = new directives.Directives({ version });
					opt = {
						resolveKnownTags: true,
						schema: "core"
					};
					break;
				case null:
					if (this.directives) delete this.directives;
					opt = null;
					break;
				default: {
					const sv = JSON.stringify(version);
					throw new Error(`Expected '1.1', '1.2' or null as first argument, but found: ${sv}`);
				}
			}
			if (options.schema instanceof Object) this.schema = options.schema;
			else if (opt) this.schema = new Schema.Schema(Object.assign(opt, options));
			else throw new Error(`With a null YAML version, the { schema: Schema } option is required`);
		}
		toJS({ json, jsonArg, mapAsMap, maxAliasCount, onAnchor, reviver } = {}) {
			const ctx = {
				anchors: /* @__PURE__ */ new Map(),
				doc: this,
				keep: !json,
				mapAsMap: mapAsMap === true,
				mapKeyWarned: false,
				maxAliasCount: typeof maxAliasCount === "number" ? maxAliasCount : 100
			};
			const res = toJS.toJS(this.contents, jsonArg ?? "", ctx);
			if (typeof onAnchor === "function") for (const { count, res } of ctx.anchors.values()) onAnchor(res, count);
			return typeof reviver === "function" ? applyReviver.applyReviver(reviver, { "": res }, "", res) : res;
		}
		/**
		* A JSON representation of the document `contents`.
		*
		* @param jsonArg Used by `JSON.stringify` to indicate the array index or
		*   property name.
		*/
		toJSON(jsonArg, onAnchor) {
			return this.toJS({
				json: true,
				jsonArg,
				mapAsMap: false,
				onAnchor
			});
		}
		/** A YAML representation of the document. */
		toString(options = {}) {
			if (this.errors.length > 0) throw new Error("Document with errors cannot be stringified");
			if ("indent" in options && (!Number.isInteger(options.indent) || Number(options.indent) <= 0)) {
				const s = JSON.stringify(options.indent);
				throw new Error(`"indent" option must be a positive integer, not ${s}`);
			}
			return stringifyDocument.stringifyDocument(this, options);
		}
	};
	function assertCollection(contents) {
		if (identity.isCollection(contents)) return true;
		throw new Error("Expected a YAML collection as document contents");
	}
	exports.Document = Document;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/errors.js
var require_errors = /* @__PURE__ */ __commonJSMin(((exports) => {
	var YAMLError = class extends Error {
		constructor(name, pos, code, message) {
			super();
			this.name = name;
			this.code = code;
			this.message = message;
			this.pos = pos;
		}
	};
	var YAMLParseError = class extends YAMLError {
		constructor(pos, code, message) {
			super("YAMLParseError", pos, code, message);
		}
	};
	var YAMLWarning = class extends YAMLError {
		constructor(pos, code, message) {
			super("YAMLWarning", pos, code, message);
		}
	};
	const prettifyError = (src, lc) => (error) => {
		if (error.pos[0] === -1) return;
		error.linePos = error.pos.map((pos) => lc.linePos(pos));
		const { line, col } = error.linePos[0];
		error.message += ` at line ${line}, column ${col}`;
		let ci = col - 1;
		let lineStr = src.substring(lc.lineStarts[line - 1], lc.lineStarts[line]).replace(/[\n\r]+$/, "");
		if (ci >= 60 && lineStr.length > 80) {
			const trimStart = Math.min(ci - 39, lineStr.length - 79);
			lineStr = "…" + lineStr.substring(trimStart);
			ci -= trimStart - 1;
		}
		if (lineStr.length > 80) lineStr = lineStr.substring(0, 79) + "…";
		if (line > 1 && /^ *$/.test(lineStr.substring(0, ci))) {
			let prev = src.substring(lc.lineStarts[line - 2], lc.lineStarts[line - 1]);
			if (prev.length > 80) prev = prev.substring(0, 79) + "…\n";
			lineStr = prev + lineStr;
		}
		if (/[^ ]/.test(lineStr)) {
			let count = 1;
			const end = error.linePos[1];
			if (end?.line === line && end.col > col) count = Math.max(1, Math.min(end.col - col, 80 - ci));
			const pointer = " ".repeat(ci) + "^".repeat(count);
			error.message += `:\n\n${lineStr}\n${pointer}\n`;
		}
	};
	exports.YAMLError = YAMLError;
	exports.YAMLParseError = YAMLParseError;
	exports.YAMLWarning = YAMLWarning;
	exports.prettifyError = prettifyError;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-props.js
var require_resolve_props = /* @__PURE__ */ __commonJSMin(((exports) => {
	function resolveProps(tokens, { flow, indicator, next, offset, onError, parentIndent, startOnNewline }) {
		let spaceBefore = false;
		let atNewline = startOnNewline;
		let hasSpace = startOnNewline;
		let comment = "";
		let commentSep = "";
		let hasNewline = false;
		let reqSpace = false;
		let tab = null;
		let anchor = null;
		let tag = null;
		let newlineAfterProp = null;
		let comma = null;
		let found = null;
		let start = null;
		for (const token of tokens) {
			if (reqSpace) {
				if (token.type !== "space" && token.type !== "newline" && token.type !== "comma") onError(token.offset, "MISSING_CHAR", "Tags and anchors must be separated from the next token by white space");
				reqSpace = false;
			}
			if (tab) {
				if (atNewline && token.type !== "comment" && token.type !== "newline") onError(tab, "TAB_AS_INDENT", "Tabs are not allowed as indentation");
				tab = null;
			}
			switch (token.type) {
				case "space":
					if (!flow && (indicator !== "doc-start" || next?.type !== "flow-collection") && token.source.includes("	")) tab = token;
					hasSpace = true;
					break;
				case "comment": {
					if (!hasSpace) onError(token, "MISSING_CHAR", "Comments must be separated from other tokens by white space characters");
					const cb = token.source.substring(1) || " ";
					if (!comment) comment = cb;
					else comment += commentSep + cb;
					commentSep = "";
					atNewline = false;
					break;
				}
				case "newline":
					if (atNewline) {
						if (comment) comment += token.source;
						else if (!found || indicator !== "seq-item-ind") spaceBefore = true;
					} else commentSep += token.source;
					atNewline = true;
					hasNewline = true;
					if (anchor || tag) newlineAfterProp = token;
					hasSpace = true;
					break;
				case "anchor":
					if (anchor) onError(token, "MULTIPLE_ANCHORS", "A node can have at most one anchor");
					if (token.source.endsWith(":")) onError(token.offset + token.source.length - 1, "BAD_ALIAS", "Anchor ending in : is ambiguous", true);
					anchor = token;
					start ?? (start = token.offset);
					atNewline = false;
					hasSpace = false;
					reqSpace = true;
					break;
				case "tag":
					if (tag) onError(token, "MULTIPLE_TAGS", "A node can have at most one tag");
					tag = token;
					start ?? (start = token.offset);
					atNewline = false;
					hasSpace = false;
					reqSpace = true;
					break;
				case indicator:
					if (anchor || tag) onError(token, "BAD_PROP_ORDER", `Anchors and tags must be after the ${token.source} indicator`);
					if (found) onError(token, "UNEXPECTED_TOKEN", `Unexpected ${token.source} in ${flow ?? "collection"}`);
					found = token;
					atNewline = indicator === "seq-item-ind" || indicator === "explicit-key-ind";
					hasSpace = false;
					break;
				case "comma": if (flow) {
					if (comma) onError(token, "UNEXPECTED_TOKEN", `Unexpected , in ${flow}`);
					comma = token;
					atNewline = false;
					hasSpace = false;
					break;
				}
				default:
					onError(token, "UNEXPECTED_TOKEN", `Unexpected ${token.type} token`);
					atNewline = false;
					hasSpace = false;
			}
		}
		const last = tokens[tokens.length - 1];
		const end = last ? last.offset + last.source.length : offset;
		if (reqSpace && next && next.type !== "space" && next.type !== "newline" && next.type !== "comma" && (next.type !== "scalar" || next.source !== "")) onError(next.offset, "MISSING_CHAR", "Tags and anchors must be separated from the next token by white space");
		if (tab && (atNewline && tab.indent <= parentIndent || next?.type === "block-map" || next?.type === "block-seq")) onError(tab, "TAB_AS_INDENT", "Tabs are not allowed as indentation");
		return {
			comma,
			found,
			spaceBefore,
			comment,
			hasNewline,
			anchor,
			tag,
			newlineAfterProp,
			end,
			start: start ?? end
		};
	}
	exports.resolveProps = resolveProps;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/util-contains-newline.js
var require_util_contains_newline = /* @__PURE__ */ __commonJSMin(((exports) => {
	function containsNewline(key) {
		if (!key) return null;
		switch (key.type) {
			case "alias":
			case "scalar":
			case "double-quoted-scalar":
			case "single-quoted-scalar":
				if (key.source.includes("\n")) return true;
				if (key.end) {
					for (const st of key.end) if (st.type === "newline") return true;
				}
				return false;
			case "flow-collection":
				for (const it of key.items) {
					for (const st of it.start) if (st.type === "newline") return true;
					if (it.sep) {
						for (const st of it.sep) if (st.type === "newline") return true;
					}
					if (containsNewline(it.key) || containsNewline(it.value)) return true;
				}
				return false;
			default: return true;
		}
	}
	exports.containsNewline = containsNewline;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/util-flow-indent-check.js
var require_util_flow_indent_check = /* @__PURE__ */ __commonJSMin(((exports) => {
	var utilContainsNewline = require_util_contains_newline();
	function flowIndentCheck(indent, fc, onError) {
		if (fc?.type === "flow-collection") {
			const end = fc.end[0];
			if (end.indent === indent && (end.source === "]" || end.source === "}") && utilContainsNewline.containsNewline(fc)) onError(end, "BAD_INDENT", "Flow end indicator should be more indented than parent", true);
		}
	}
	exports.flowIndentCheck = flowIndentCheck;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/util-map-includes.js
var require_util_map_includes = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	function mapIncludes(ctx, items, search) {
		const { uniqueKeys } = ctx.options;
		if (uniqueKeys === false) return false;
		const isEqual = typeof uniqueKeys === "function" ? uniqueKeys : (a, b) => a === b || identity.isScalar(a) && identity.isScalar(b) && a.value === b.value;
		return items.some((pair) => isEqual(pair.key, search));
	}
	exports.mapIncludes = mapIncludes;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-block-map.js
var require_resolve_block_map = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Pair = require_Pair();
	var YAMLMap = require_YAMLMap();
	var resolveProps = require_resolve_props();
	var utilContainsNewline = require_util_contains_newline();
	var utilFlowIndentCheck = require_util_flow_indent_check();
	var utilMapIncludes = require_util_map_includes();
	const startColMsg = "All mapping items must start at the same column";
	function resolveBlockMap({ composeNode, composeEmptyNode }, ctx, bm, onError, tag) {
		const map = new ((tag?.nodeClass) ?? YAMLMap.YAMLMap)(ctx.schema);
		if (ctx.atRoot) ctx.atRoot = false;
		let offset = bm.offset;
		let commentEnd = null;
		for (const collItem of bm.items) {
			const { start, key, sep, value } = collItem;
			const keyProps = resolveProps.resolveProps(start, {
				indicator: "explicit-key-ind",
				next: key ?? sep?.[0],
				offset,
				onError,
				parentIndent: bm.indent,
				startOnNewline: true
			});
			const implicitKey = !keyProps.found;
			if (implicitKey) {
				if (key) {
					if (key.type === "block-seq") onError(offset, "BLOCK_AS_IMPLICIT_KEY", "A block sequence may not be used as an implicit map key");
					else if ("indent" in key && key.indent !== bm.indent) onError(offset, "BAD_INDENT", startColMsg);
				}
				if (!keyProps.anchor && !keyProps.tag && !sep) {
					commentEnd = keyProps.end;
					if (keyProps.comment) {
						if (map.comment) map.comment += "\n" + keyProps.comment;
						else map.comment = keyProps.comment;
					}
					continue;
				}
				if (keyProps.newlineAfterProp || utilContainsNewline.containsNewline(key)) onError(key ?? start[start.length - 1], "MULTILINE_IMPLICIT_KEY", "Implicit keys need to be on a single line");
			} else if (keyProps.found?.indent !== bm.indent) onError(offset, "BAD_INDENT", startColMsg);
			ctx.atKey = true;
			const keyStart = keyProps.end;
			const keyNode = key ? composeNode(ctx, key, keyProps, onError) : composeEmptyNode(ctx, keyStart, start, null, keyProps, onError);
			if (ctx.schema.compat) utilFlowIndentCheck.flowIndentCheck(bm.indent, key, onError);
			ctx.atKey = false;
			if (utilMapIncludes.mapIncludes(ctx, map.items, keyNode)) onError(keyStart, "DUPLICATE_KEY", "Map keys must be unique");
			const valueProps = resolveProps.resolveProps(sep ?? [], {
				indicator: "map-value-ind",
				next: value,
				offset: keyNode.range[2],
				onError,
				parentIndent: bm.indent,
				startOnNewline: !key || key.type === "block-scalar"
			});
			offset = valueProps.end;
			if (valueProps.found) {
				if (implicitKey) {
					if (value?.type === "block-map" && !valueProps.hasNewline) onError(offset, "BLOCK_AS_IMPLICIT_KEY", "Nested mappings are not allowed in compact mappings");
					if (ctx.options.strict && keyProps.start < valueProps.found.offset - 1024) onError(keyNode.range, "KEY_OVER_1024_CHARS", "The : indicator must be at most 1024 chars after the start of an implicit block mapping key");
				}
				const valueNode = value ? composeNode(ctx, value, valueProps, onError) : composeEmptyNode(ctx, offset, sep, null, valueProps, onError);
				if (ctx.schema.compat) utilFlowIndentCheck.flowIndentCheck(bm.indent, value, onError);
				offset = valueNode.range[2];
				const pair = new Pair.Pair(keyNode, valueNode);
				if (ctx.options.keepSourceTokens) pair.srcToken = collItem;
				map.items.push(pair);
			} else {
				if (implicitKey) onError(keyNode.range, "MISSING_CHAR", "Implicit map keys need to be followed by map values");
				if (valueProps.comment) {
					if (keyNode.comment) keyNode.comment += "\n" + valueProps.comment;
					else keyNode.comment = valueProps.comment;
				}
				const pair = new Pair.Pair(keyNode);
				if (ctx.options.keepSourceTokens) pair.srcToken = collItem;
				map.items.push(pair);
			}
		}
		if (commentEnd && commentEnd < offset) onError(commentEnd, "IMPOSSIBLE", "Map comment with trailing content");
		map.range = [
			bm.offset,
			offset,
			commentEnd ?? offset
		];
		return map;
	}
	exports.resolveBlockMap = resolveBlockMap;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-block-seq.js
var require_resolve_block_seq = /* @__PURE__ */ __commonJSMin(((exports) => {
	var YAMLSeq = require_YAMLSeq();
	var resolveProps = require_resolve_props();
	var utilFlowIndentCheck = require_util_flow_indent_check();
	function resolveBlockSeq({ composeNode, composeEmptyNode }, ctx, bs, onError, tag) {
		const seq = new ((tag?.nodeClass) ?? YAMLSeq.YAMLSeq)(ctx.schema);
		if (ctx.atRoot) ctx.atRoot = false;
		if (ctx.atKey) ctx.atKey = false;
		let offset = bs.offset;
		let commentEnd = null;
		for (const { start, value } of bs.items) {
			const props = resolveProps.resolveProps(start, {
				indicator: "seq-item-ind",
				next: value,
				offset,
				onError,
				parentIndent: bs.indent,
				startOnNewline: true
			});
			if (!props.found) {
				if (props.anchor || props.tag || value) {
					if (value?.type === "block-seq") onError(props.end, "BAD_INDENT", "All sequence items must start at the same column");
					else onError(offset, "MISSING_CHAR", "Sequence item without - indicator");
				} else {
					commentEnd = props.end;
					if (props.comment) seq.comment = props.comment;
					continue;
				}
			}
			const node = value ? composeNode(ctx, value, props, onError) : composeEmptyNode(ctx, props.end, start, null, props, onError);
			if (ctx.schema.compat) utilFlowIndentCheck.flowIndentCheck(bs.indent, value, onError);
			offset = node.range[2];
			seq.items.push(node);
		}
		seq.range = [
			bs.offset,
			offset,
			commentEnd ?? offset
		];
		return seq;
	}
	exports.resolveBlockSeq = resolveBlockSeq;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-end.js
var require_resolve_end = /* @__PURE__ */ __commonJSMin(((exports) => {
	function resolveEnd(end, offset, reqSpace, onError) {
		let comment = "";
		if (end) {
			let hasSpace = false;
			let sep = "";
			for (const token of end) {
				const { source, type } = token;
				switch (type) {
					case "space":
						hasSpace = true;
						break;
					case "comment": {
						if (reqSpace && !hasSpace) onError(token, "MISSING_CHAR", "Comments must be separated from other tokens by white space characters");
						const cb = source.substring(1) || " ";
						if (!comment) comment = cb;
						else comment += sep + cb;
						sep = "";
						break;
					}
					case "newline":
						if (comment) sep += source;
						hasSpace = true;
						break;
					default: onError(token, "UNEXPECTED_TOKEN", `Unexpected ${type} at node end`);
				}
				offset += source.length;
			}
		}
		return {
			comment,
			offset
		};
	}
	exports.resolveEnd = resolveEnd;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-flow-collection.js
var require_resolve_flow_collection = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Pair = require_Pair();
	var YAMLMap = require_YAMLMap();
	var YAMLSeq = require_YAMLSeq();
	var resolveEnd = require_resolve_end();
	var resolveProps = require_resolve_props();
	var utilContainsNewline = require_util_contains_newline();
	var utilMapIncludes = require_util_map_includes();
	const blockMsg = "Block collections are not allowed within flow collections";
	const isBlock = (token) => token && (token.type === "block-map" || token.type === "block-seq");
	function resolveFlowCollection({ composeNode, composeEmptyNode }, ctx, fc, onError, tag) {
		const isMap = fc.start.source === "{";
		const fcName = isMap ? "flow map" : "flow sequence";
		const coll = new ((tag?.nodeClass) ?? (isMap ? YAMLMap.YAMLMap : YAMLSeq.YAMLSeq))(ctx.schema);
		coll.flow = true;
		const atRoot = ctx.atRoot;
		if (atRoot) ctx.atRoot = false;
		if (ctx.atKey) ctx.atKey = false;
		let offset = fc.offset + fc.start.source.length;
		for (let i = 0; i < fc.items.length; ++i) {
			const collItem = fc.items[i];
			const { start, key, sep, value } = collItem;
			const props = resolveProps.resolveProps(start, {
				flow: fcName,
				indicator: "explicit-key-ind",
				next: key ?? sep?.[0],
				offset,
				onError,
				parentIndent: fc.indent,
				startOnNewline: false
			});
			if (!props.found) {
				if (!props.anchor && !props.tag && !sep && !value) {
					if (i === 0 && props.comma) onError(props.comma, "UNEXPECTED_TOKEN", `Unexpected , in ${fcName}`);
					else if (i < fc.items.length - 1) onError(props.start, "UNEXPECTED_TOKEN", `Unexpected empty item in ${fcName}`);
					if (props.comment) {
						if (coll.comment) coll.comment += "\n" + props.comment;
						else coll.comment = props.comment;
					}
					offset = props.end;
					continue;
				}
				if (!isMap && ctx.options.strict && utilContainsNewline.containsNewline(key)) onError(key, "MULTILINE_IMPLICIT_KEY", "Implicit keys of flow sequence pairs need to be on a single line");
			}
			if (i === 0) {
				if (props.comma) onError(props.comma, "UNEXPECTED_TOKEN", `Unexpected , in ${fcName}`);
			} else {
				if (!props.comma) onError(props.start, "MISSING_CHAR", `Missing , between ${fcName} items`);
				if (props.comment) {
					let prevItemComment = "";
					loop: for (const st of start) switch (st.type) {
						case "comma":
						case "space": break;
						case "comment":
							prevItemComment = st.source.substring(1);
							break loop;
						default: break loop;
					}
					if (prevItemComment) {
						let prev = coll.items[coll.items.length - 1];
						if (identity.isPair(prev)) prev = prev.value ?? prev.key;
						if (prev.comment) prev.comment += "\n" + prevItemComment;
						else prev.comment = prevItemComment;
						props.comment = props.comment.substring(prevItemComment.length + 1);
					}
				}
			}
			if (!isMap && !sep && !props.found) {
				const valueNode = value ? composeNode(ctx, value, props, onError) : composeEmptyNode(ctx, props.end, sep, null, props, onError);
				coll.items.push(valueNode);
				offset = valueNode.range[2];
				if (isBlock(value)) onError(valueNode.range, "BLOCK_IN_FLOW", blockMsg);
			} else {
				ctx.atKey = true;
				const keyStart = props.end;
				const keyNode = key ? composeNode(ctx, key, props, onError) : composeEmptyNode(ctx, keyStart, start, null, props, onError);
				if (isBlock(key)) onError(keyNode.range, "BLOCK_IN_FLOW", blockMsg);
				ctx.atKey = false;
				const valueProps = resolveProps.resolveProps(sep ?? [], {
					flow: fcName,
					indicator: "map-value-ind",
					next: value,
					offset: keyNode.range[2],
					onError,
					parentIndent: fc.indent,
					startOnNewline: false
				});
				if (valueProps.found) {
					if (!isMap && !props.found && ctx.options.strict) {
						if (sep) for (const st of sep) {
							if (st === valueProps.found) break;
							if (st.type === "newline") {
								onError(st, "MULTILINE_IMPLICIT_KEY", "Implicit keys of flow sequence pairs need to be on a single line");
								break;
							}
						}
						if (props.start < valueProps.found.offset - 1024) onError(valueProps.found, "KEY_OVER_1024_CHARS", "The : indicator must be at most 1024 chars after the start of an implicit flow sequence key");
					}
				} else if (value) {
					if ("source" in value && value.source?.[0] === ":") onError(value, "MISSING_CHAR", `Missing space after : in ${fcName}`);
					else onError(valueProps.start, "MISSING_CHAR", `Missing , or : between ${fcName} items`);
				}
				const valueNode = value ? composeNode(ctx, value, valueProps, onError) : valueProps.found ? composeEmptyNode(ctx, valueProps.end, sep, null, valueProps, onError) : null;
				if (valueNode) {
					if (isBlock(value)) onError(valueNode.range, "BLOCK_IN_FLOW", blockMsg);
				} else if (valueProps.comment) {
					if (keyNode.comment) keyNode.comment += "\n" + valueProps.comment;
					else keyNode.comment = valueProps.comment;
				}
				const pair = new Pair.Pair(keyNode, valueNode);
				if (ctx.options.keepSourceTokens) pair.srcToken = collItem;
				if (isMap) {
					const map = coll;
					if (utilMapIncludes.mapIncludes(ctx, map.items, keyNode)) onError(keyStart, "DUPLICATE_KEY", "Map keys must be unique");
					map.items.push(pair);
				} else {
					const map = new YAMLMap.YAMLMap(ctx.schema);
					map.flow = true;
					map.items.push(pair);
					const endRange = (valueNode ?? keyNode).range;
					map.range = [
						keyNode.range[0],
						endRange[1],
						endRange[2]
					];
					coll.items.push(map);
				}
				offset = valueNode ? valueNode.range[2] : valueProps.end;
			}
		}
		const expectedEnd = isMap ? "}" : "]";
		const [ce, ...ee] = fc.end;
		let cePos = offset;
		if (ce?.source === expectedEnd) cePos = ce.offset + ce.source.length;
		else {
			const name = fcName[0].toUpperCase() + fcName.substring(1);
			const msg = atRoot ? `${name} must end with a ${expectedEnd}` : `${name} in block collection must be sufficiently indented and end with a ${expectedEnd}`;
			onError(offset, atRoot ? "MISSING_CHAR" : "BAD_INDENT", msg);
			if (ce && ce.source.length !== 1) ee.unshift(ce);
		}
		if (ee.length > 0) {
			const end = resolveEnd.resolveEnd(ee, cePos, ctx.options.strict, onError);
			if (end.comment) {
				if (coll.comment) coll.comment += "\n" + end.comment;
				else coll.comment = end.comment;
			}
			coll.range = [
				fc.offset,
				cePos,
				end.offset
			];
		} else coll.range = [
			fc.offset,
			cePos,
			cePos
		];
		return coll;
	}
	exports.resolveFlowCollection = resolveFlowCollection;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/compose-collection.js
var require_compose_collection = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Scalar = require_Scalar();
	var YAMLMap = require_YAMLMap();
	var YAMLSeq = require_YAMLSeq();
	var resolveBlockMap = require_resolve_block_map();
	var resolveBlockSeq = require_resolve_block_seq();
	var resolveFlowCollection = require_resolve_flow_collection();
	function resolveCollection(CN, ctx, token, onError, tagName, tag) {
		const coll = token.type === "block-map" ? resolveBlockMap.resolveBlockMap(CN, ctx, token, onError, tag) : token.type === "block-seq" ? resolveBlockSeq.resolveBlockSeq(CN, ctx, token, onError, tag) : resolveFlowCollection.resolveFlowCollection(CN, ctx, token, onError, tag);
		const Coll = coll.constructor;
		if (tagName === "!" || tagName === Coll.tagName) {
			coll.tag = Coll.tagName;
			return coll;
		}
		if (tagName) coll.tag = tagName;
		return coll;
	}
	function composeCollection(CN, ctx, token, props, onError) {
		const tagToken = props.tag;
		const tagName = !tagToken ? null : ctx.directives.tagName(tagToken.source, (msg) => onError(tagToken, "TAG_RESOLVE_FAILED", msg));
		if (token.type === "block-seq") {
			const { anchor, newlineAfterProp: nl } = props;
			const lastProp = anchor && tagToken ? anchor.offset > tagToken.offset ? anchor : tagToken : anchor ?? tagToken;
			if (lastProp && (!nl || nl.offset < lastProp.offset)) onError(lastProp, "MISSING_CHAR", "Missing newline after block sequence props");
		}
		const expType = token.type === "block-map" ? "map" : token.type === "block-seq" ? "seq" : token.start.source === "{" ? "map" : "seq";
		if (!tagToken || !tagName || tagName === "!" || tagName === YAMLMap.YAMLMap.tagName && expType === "map" || tagName === YAMLSeq.YAMLSeq.tagName && expType === "seq") return resolveCollection(CN, ctx, token, onError, tagName);
		let tag = ctx.schema.tags.find((t) => t.tag === tagName && t.collection === expType);
		if (!tag) {
			const kt = ctx.schema.knownTags[tagName];
			if (kt?.collection === expType) {
				ctx.schema.tags.push(Object.assign({}, kt, { default: false }));
				tag = kt;
			} else {
				if (kt) onError(tagToken, "BAD_COLLECTION_TYPE", `${kt.tag} used for ${expType} collection, but expects ${kt.collection ?? "scalar"}`, true);
				else onError(tagToken, "TAG_RESOLVE_FAILED", `Unresolved tag: ${tagName}`, true);
				return resolveCollection(CN, ctx, token, onError, tagName);
			}
		}
		const coll = resolveCollection(CN, ctx, token, onError, tagName, tag);
		const res = tag.resolve?.(coll, (msg) => onError(tagToken, "TAG_RESOLVE_FAILED", msg), ctx.options) ?? coll;
		const node = identity.isNode(res) ? res : new Scalar.Scalar(res);
		node.range = coll.range;
		node.tag = tagName;
		if (tag?.format) node.format = tag.format;
		return node;
	}
	exports.composeCollection = composeCollection;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-block-scalar.js
var require_resolve_block_scalar = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	function resolveBlockScalar(ctx, scalar, onError) {
		const start = scalar.offset;
		const header = parseBlockScalarHeader(scalar, ctx.options.strict, onError);
		if (!header) return {
			value: "",
			type: null,
			comment: "",
			range: [
				start,
				start,
				start
			]
		};
		const type = header.mode === ">" ? Scalar.Scalar.BLOCK_FOLDED : Scalar.Scalar.BLOCK_LITERAL;
		const lines = scalar.source ? splitLines(scalar.source) : [];
		let chompStart = lines.length;
		for (let i = lines.length - 1; i >= 0; --i) {
			const content = lines[i][1];
			if (content === "" || content === "\r") chompStart = i;
			else break;
		}
		if (chompStart === 0) {
			const value = header.chomp === "+" && lines.length > 0 ? "\n".repeat(Math.max(1, lines.length - 1)) : "";
			let end = start + header.length;
			if (scalar.source) end += scalar.source.length;
			return {
				value,
				type,
				comment: header.comment,
				range: [
					start,
					end,
					end
				]
			};
		}
		let trimIndent = scalar.indent + header.indent;
		let offset = scalar.offset + header.length;
		let contentStart = 0;
		for (let i = 0; i < chompStart; ++i) {
			const [indent, content] = lines[i];
			if (content === "" || content === "\r") {
				if (header.indent === 0 && indent.length > trimIndent) trimIndent = indent.length;
			} else {
				if (indent.length < trimIndent) onError(offset + indent.length, "MISSING_CHAR", "Block scalars with more-indented leading empty lines must use an explicit indentation indicator");
				if (header.indent === 0) trimIndent = indent.length;
				contentStart = i;
				if (trimIndent === 0 && !ctx.atRoot) onError(offset, "BAD_INDENT", "Block scalar values in collections must be indented");
				break;
			}
			offset += indent.length + content.length + 1;
		}
		for (let i = lines.length - 1; i >= chompStart; --i) if (lines[i][0].length > trimIndent) chompStart = i + 1;
		let value = "";
		let sep = "";
		let prevMoreIndented = false;
		for (let i = 0; i < contentStart; ++i) value += lines[i][0].slice(trimIndent) + "\n";
		for (let i = contentStart; i < chompStart; ++i) {
			let [indent, content] = lines[i];
			offset += indent.length + content.length + 1;
			const crlf = content[content.length - 1] === "\r";
			if (crlf) content = content.slice(0, -1);
			/* istanbul ignore if already caught in lexer */
			if (content && indent.length < trimIndent) {
				const message = `Block scalar lines must not be less indented than their ${header.indent ? "explicit indentation indicator" : "first line"}`;
				onError(offset - content.length - (crlf ? 2 : 1), "BAD_INDENT", message);
				indent = "";
			}
			if (type === Scalar.Scalar.BLOCK_LITERAL) {
				value += sep + indent.slice(trimIndent) + content;
				sep = "\n";
			} else if (indent.length > trimIndent || content[0] === "	") {
				if (sep === " ") sep = "\n";
				else if (!prevMoreIndented && sep === "\n") sep = "\n\n";
				value += sep + indent.slice(trimIndent) + content;
				sep = "\n";
				prevMoreIndented = true;
			} else if (content === "") {
				if (sep === "\n") value += "\n";
				else sep = "\n";
			} else {
				value += sep + content;
				sep = " ";
				prevMoreIndented = false;
			}
		}
		switch (header.chomp) {
			case "-": break;
			case "+":
				for (let i = chompStart; i < lines.length; ++i) value += "\n" + lines[i][0].slice(trimIndent);
				if (value[value.length - 1] !== "\n") value += "\n";
				break;
			default: value += "\n";
		}
		const end = start + header.length + scalar.source.length;
		return {
			value,
			type,
			comment: header.comment,
			range: [
				start,
				end,
				end
			]
		};
	}
	function parseBlockScalarHeader({ offset, props }, strict, onError) {
		/* istanbul ignore if should not happen */
		if (props[0].type !== "block-scalar-header") {
			onError(props[0], "IMPOSSIBLE", "Block scalar header not found");
			return null;
		}
		const { source } = props[0];
		const mode = source[0];
		let indent = 0;
		let chomp = "";
		let error = -1;
		for (let i = 1; i < source.length; ++i) {
			const ch = source[i];
			if (!chomp && (ch === "-" || ch === "+")) chomp = ch;
			else {
				const n = Number(ch);
				if (!indent && n) indent = n;
				else if (error === -1) error = offset + i;
			}
		}
		if (error !== -1) onError(error, "UNEXPECTED_TOKEN", `Block scalar header includes extra characters: ${source}`);
		let hasSpace = false;
		let comment = "";
		let length = source.length;
		for (let i = 1; i < props.length; ++i) {
			const token = props[i];
			switch (token.type) {
				case "space": hasSpace = true;
				case "newline":
					length += token.source.length;
					break;
				case "comment":
					if (strict && !hasSpace) onError(token, "MISSING_CHAR", "Comments must be separated from other tokens by white space characters");
					length += token.source.length;
					comment = token.source.substring(1);
					break;
				case "error":
					onError(token, "UNEXPECTED_TOKEN", token.message);
					length += token.source.length;
					break;
				/* istanbul ignore next should not happen */
				default: {
					onError(token, "UNEXPECTED_TOKEN", `Unexpected token in block scalar header: ${token.type}`);
					const ts = token.source;
					if (ts && typeof ts === "string") length += ts.length;
				}
			}
		}
		return {
			mode,
			indent,
			chomp,
			comment,
			length
		};
	}
	/** @returns Array of lines split up as `[indent, content]` */
	function splitLines(source) {
		const split = source.split(/\n( *)/);
		const first = split[0];
		const m = first.match(/^( *)/);
		const lines = [m?.[1] ? [m[1], first.slice(m[1].length)] : ["", first]];
		for (let i = 1; i < split.length; i += 2) lines.push([split[i], split[i + 1]]);
		return lines;
	}
	exports.resolveBlockScalar = resolveBlockScalar;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/resolve-flow-scalar.js
var require_resolve_flow_scalar = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Scalar = require_Scalar();
	var resolveEnd = require_resolve_end();
	function resolveFlowScalar(scalar, strict, onError) {
		const { offset, type, source, end } = scalar;
		let _type;
		let value;
		const _onError = (rel, code, msg) => onError(offset + rel, code, msg);
		switch (type) {
			case "scalar":
				_type = Scalar.Scalar.PLAIN;
				value = plainValue(source, _onError);
				break;
			case "single-quoted-scalar":
				_type = Scalar.Scalar.QUOTE_SINGLE;
				value = singleQuotedValue(source, _onError);
				break;
			case "double-quoted-scalar":
				_type = Scalar.Scalar.QUOTE_DOUBLE;
				value = doubleQuotedValue(source, _onError);
				break;
			/* istanbul ignore next should not happen */
			default:
				onError(scalar, "UNEXPECTED_TOKEN", `Expected a flow scalar value, but found: ${type}`);
				return {
					value: "",
					type: null,
					comment: "",
					range: [
						offset,
						offset + source.length,
						offset + source.length
					]
				};
		}
		const valueEnd = offset + source.length;
		const re = resolveEnd.resolveEnd(end, valueEnd, strict, onError);
		return {
			value,
			type: _type,
			comment: re.comment,
			range: [
				offset,
				valueEnd,
				re.offset
			]
		};
	}
	function plainValue(source, onError) {
		let badChar = "";
		switch (source[0]) {
			/* istanbul ignore next should not happen */
			case "	":
				badChar = "a tab character";
				break;
			case ",":
				badChar = "flow indicator character ,";
				break;
			case "%":
				badChar = "directive indicator character %";
				break;
			case "|":
			case ">":
				badChar = `block scalar indicator ${source[0]}`;
				break;
			case "@":
			case "`": badChar = `reserved character ${source[0]}`;
		}
		if (badChar) onError(0, "BAD_SCALAR_START", `Plain value cannot start with ${badChar}`);
		return unfoldLines(source);
	}
	function singleQuotedValue(source, onError) {
		if (source[source.length - 1] !== "'" || source.length === 1) onError(source.length, "MISSING_CHAR", "Missing closing 'quote");
		return unfoldLines(source.slice(1, -1)).replace(/''/g, "'");
	}
	function unfoldLines(source) {
		const line = /(.*?)\r?\n/sy;
		let match = line.exec(source);
		if (!match) return source;
		/**
		* The negative lookbehinds in these RegExps are to
		* prevent causing a polynomial search time in certain cases.
		*
		* The try-catch is for Safari < 16.4 and other old browsers:
		* https://caniuse.com/js-regexp-lookbehind
		*/
		let trimEnd, trimBoth;
		try {
			trimEnd = /* @__PURE__ */ new RegExp("(?<![ 	])[ 	]+$");
			trimBoth = /* @__PURE__ */ new RegExp("^[ 	]+|(?<![ 	])[ 	]+$", "g");
		} catch {
			trimEnd = /[ \t]+$/;
			trimBoth = /^[ \t]+|[ \t]+$/g;
		}
		let res = match[1].replace(trimEnd, "");
		let sep = " ";
		let pos = line.lastIndex;
		while (match = line.exec(source)) {
			const lm = match[1].replace(trimBoth, "");
			if (lm === "") {
				if (sep === "\n") res += sep;
				else sep = "\n";
			} else {
				res += sep + lm;
				sep = " ";
			}
			pos = line.lastIndex;
		}
		const last = /[ \t]*(.*)/sy;
		last.lastIndex = pos;
		match = last.exec(source);
		return res + sep + (match?.[1] ?? "");
	}
	function doubleQuotedValue(source, onError) {
		let res = "";
		for (let i = 1; i < source.length - 1; ++i) {
			const ch = source[i];
			if (ch === "\r" && source[i + 1] === "\n") continue;
			if (ch === "\n") {
				const { fold, offset } = foldNewline(source, i);
				res += fold;
				i = offset;
			} else if (ch === "\\") {
				let next = source[++i];
				const cc = escapeCodes[next];
				if (cc) res += cc;
				else if (next === "\n") {
					next = source[i + 1];
					while (next === " " || next === "	") next = source[++i + 1];
				} else if (next === "\r" && source[i + 1] === "\n") {
					next = source[++i + 1];
					while (next === " " || next === "	") next = source[++i + 1];
				} else if (next === "x" || next === "u" || next === "U") {
					const length = next === "x" ? 2 : next === "u" ? 4 : 8;
					res += parseCharCode(source, i + 1, length, onError);
					i += length;
				} else {
					const raw = source.substr(i - 1, 2);
					onError(i - 1, "BAD_DQ_ESCAPE", `Invalid escape sequence ${raw}`);
					res += raw;
				}
			} else if (ch === " " || ch === "	") {
				const wsStart = i;
				let next = source[i + 1];
				while (next === " " || next === "	") next = source[++i + 1];
				if (next !== "\n" && !(next === "\r" && source[i + 2] === "\n")) res += i > wsStart ? source.slice(wsStart, i + 1) : ch;
			} else res += ch;
		}
		if (source[source.length - 1] !== "\"" || source.length === 1) onError(source.length, "MISSING_CHAR", "Missing closing \"quote");
		return res;
	}
	/**
	* Fold a single newline into a space, multiple newlines to N - 1 newlines.
	* Presumes `source[offset] === '\n'`
	*/
	function foldNewline(source, offset) {
		let fold = "";
		let ch = source[offset + 1];
		while (ch === " " || ch === "	" || ch === "\n" || ch === "\r") {
			if (ch === "\r" && source[offset + 2] !== "\n") break;
			if (ch === "\n") fold += "\n";
			offset += 1;
			ch = source[offset + 1];
		}
		if (!fold) fold = " ";
		return {
			fold,
			offset
		};
	}
	const escapeCodes = {
		"0": "\0",
		a: "\x07",
		b: "\b",
		e: "\x1B",
		f: "\f",
		n: "\n",
		r: "\r",
		t: "	",
		v: "\v",
		N: "",
		_: "\xA0",
		L: "\u2028",
		P: "\u2029",
		" ": " ",
		"\"": "\"",
		"/": "/",
		"\\": "\\",
		"	": "	"
	};
	function parseCharCode(source, offset, length, onError) {
		const cc = source.substr(offset, length);
		const code = cc.length === length && /^[0-9a-fA-F]+$/.test(cc) ? parseInt(cc, 16) : NaN;
		try {
			return String.fromCodePoint(code);
		} catch {
			const raw = source.substr(offset - 2, length + 2);
			onError(offset - 2, "BAD_DQ_ESCAPE", `Invalid escape sequence ${raw}`);
			return raw;
		}
	}
	exports.resolveFlowScalar = resolveFlowScalar;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/compose-scalar.js
var require_compose_scalar = /* @__PURE__ */ __commonJSMin(((exports) => {
	var identity = require_identity();
	var Scalar = require_Scalar();
	var resolveBlockScalar = require_resolve_block_scalar();
	var resolveFlowScalar = require_resolve_flow_scalar();
	function composeScalar(ctx, token, tagToken, onError) {
		const { value, type, comment, range } = token.type === "block-scalar" ? resolveBlockScalar.resolveBlockScalar(ctx, token, onError) : resolveFlowScalar.resolveFlowScalar(token, ctx.options.strict, onError);
		const tagName = tagToken ? ctx.directives.tagName(tagToken.source, (msg) => onError(tagToken, "TAG_RESOLVE_FAILED", msg)) : null;
		let tag;
		if (ctx.options.stringKeys && ctx.atKey) tag = ctx.schema[identity.SCALAR];
		else if (tagName) tag = findScalarTagByName(ctx.schema, value, tagName, tagToken, onError);
		else if (token.type === "scalar") tag = findScalarTagByTest(ctx, value, token, onError);
		else tag = ctx.schema[identity.SCALAR];
		let scalar;
		try {
			const res = tag.resolve(value, (msg) => onError(tagToken ?? token, "TAG_RESOLVE_FAILED", msg), ctx.options);
			scalar = identity.isScalar(res) ? res : new Scalar.Scalar(res);
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			onError(tagToken ?? token, "TAG_RESOLVE_FAILED", msg);
			scalar = new Scalar.Scalar(value);
		}
		scalar.range = range;
		scalar.source = value;
		if (type) scalar.type = type;
		if (tagName) scalar.tag = tagName;
		if (tag.format) scalar.format = tag.format;
		if (comment) scalar.comment = comment;
		return scalar;
	}
	function findScalarTagByName(schema, value, tagName, tagToken, onError) {
		if (tagName === "!") return schema[identity.SCALAR];
		const matchWithTest = [];
		for (const tag of schema.tags) if (!tag.collection && tag.tag === tagName) {
			if (tag.default && tag.test) matchWithTest.push(tag);
			else return tag;
		}
		for (const tag of matchWithTest) if (tag.test?.test(value)) return tag;
		const kt = schema.knownTags[tagName];
		if (kt && !kt.collection) {
			schema.tags.push(Object.assign({}, kt, {
				default: false,
				test: void 0
			}));
			return kt;
		}
		onError(tagToken, "TAG_RESOLVE_FAILED", `Unresolved tag: ${tagName}`, tagName !== "tag:yaml.org,2002:str");
		return schema[identity.SCALAR];
	}
	function findScalarTagByTest({ atKey, directives, schema }, value, token, onError) {
		const tag = schema.tags.find((tag) => (tag.default === true || atKey && tag.default === "key") && tag.test?.test(value)) || schema[identity.SCALAR];
		if (schema.compat) {
			const compat = schema.compat.find((tag) => tag.default && tag.test?.test(value)) ?? schema[identity.SCALAR];
			if (tag.tag !== compat.tag) onError(token, "TAG_RESOLVE_FAILED", `Value may be parsed as either ${directives.tagString(tag.tag)} or ${directives.tagString(compat.tag)}`, true);
		}
		return tag;
	}
	exports.composeScalar = composeScalar;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/util-empty-scalar-position.js
var require_util_empty_scalar_position = /* @__PURE__ */ __commonJSMin(((exports) => {
	function emptyScalarPosition(offset, before, pos) {
		if (before) {
			pos ?? (pos = before.length);
			for (let i = pos - 1; i >= 0; --i) {
				let st = before[i];
				switch (st.type) {
					case "space":
					case "comment":
					case "newline":
						offset -= st.source.length;
						continue;
				}
				st = before[++i];
				while (st?.type === "space") {
					offset += st.source.length;
					st = before[++i];
				}
				break;
			}
		}
		return offset;
	}
	exports.emptyScalarPosition = emptyScalarPosition;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/compose-node.js
var require_compose_node = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Alias = require_Alias();
	var identity = require_identity();
	var composeCollection = require_compose_collection();
	var composeScalar = require_compose_scalar();
	var resolveEnd = require_resolve_end();
	var utilEmptyScalarPosition = require_util_empty_scalar_position();
	const CN = {
		composeNode,
		composeEmptyNode
	};
	function composeNode(ctx, token, props, onError) {
		const atKey = ctx.atKey;
		const { spaceBefore, comment, anchor, tag } = props;
		let node;
		let isSrcToken = true;
		switch (token.type) {
			case "alias":
				node = composeAlias(ctx, token, onError);
				if (anchor || tag) onError(token, "ALIAS_PROPS", "An alias node must not specify any properties");
				break;
			case "scalar":
			case "single-quoted-scalar":
			case "double-quoted-scalar":
			case "block-scalar":
				node = composeScalar.composeScalar(ctx, token, tag, onError);
				if (anchor) node.anchor = anchor.source.substring(1);
				break;
			case "block-map":
			case "block-seq":
			case "flow-collection":
				try {
					node = composeCollection.composeCollection(CN, ctx, token, props, onError);
					if (anchor) node.anchor = anchor.source.substring(1);
				} catch (error) {
					onError(token, "RESOURCE_EXHAUSTION", error instanceof Error ? error.message : String(error));
				}
				break;
			default:
				onError(token, "UNEXPECTED_TOKEN", token.type === "error" ? token.message : `Unsupported token (type: ${token.type})`);
				isSrcToken = false;
		}
		node ?? (node = composeEmptyNode(ctx, token.offset, void 0, null, props, onError));
		if (anchor && node.anchor === "") onError(anchor, "BAD_ALIAS", "Anchor cannot be an empty string");
		if (atKey && ctx.options.stringKeys && (!identity.isScalar(node) || typeof node.value !== "string" || node.tag && node.tag !== "tag:yaml.org,2002:str")) onError(tag ?? token, "NON_STRING_KEY", "With stringKeys, all keys must be strings");
		if (spaceBefore) node.spaceBefore = true;
		if (comment) {
			if (token.type === "scalar" && token.source === "") node.comment = comment;
			else node.commentBefore = comment;
		}
		if (ctx.options.keepSourceTokens && isSrcToken) node.srcToken = token;
		return node;
	}
	function composeEmptyNode(ctx, offset, before, pos, { spaceBefore, comment, anchor, tag, end }, onError) {
		const token = {
			type: "scalar",
			offset: utilEmptyScalarPosition.emptyScalarPosition(offset, before, pos),
			indent: -1,
			source: ""
		};
		const node = composeScalar.composeScalar(ctx, token, tag, onError);
		if (anchor) {
			node.anchor = anchor.source.substring(1);
			if (node.anchor === "") onError(anchor, "BAD_ALIAS", "Anchor cannot be an empty string");
		}
		if (spaceBefore) node.spaceBefore = true;
		if (comment) {
			node.comment = comment;
			node.range[2] = end;
		}
		return node;
	}
	function composeAlias({ options }, { offset, source, end }, onError) {
		const alias = new Alias.Alias(source.substring(1));
		if (alias.source === "") onError(offset, "BAD_ALIAS", "Alias cannot be an empty string");
		if (alias.source.endsWith(":")) onError(offset + source.length - 1, "BAD_ALIAS", "Alias ending in : is ambiguous", true);
		const valueEnd = offset + source.length;
		const re = resolveEnd.resolveEnd(end, valueEnd, options.strict, onError);
		alias.range = [
			offset,
			valueEnd,
			re.offset
		];
		if (re.comment) alias.comment = re.comment;
		return alias;
	}
	exports.composeEmptyNode = composeEmptyNode;
	exports.composeNode = composeNode;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/compose-doc.js
var require_compose_doc = /* @__PURE__ */ __commonJSMin(((exports) => {
	var Document = require_Document();
	var composeNode = require_compose_node();
	var resolveEnd = require_resolve_end();
	var resolveProps = require_resolve_props();
	function composeDoc(options, directives, { offset, start, value, end }, onError) {
		const opts = Object.assign({ _directives: directives }, options);
		const doc = new Document.Document(void 0, opts);
		const ctx = {
			atKey: false,
			atRoot: true,
			directives: doc.directives,
			options: doc.options,
			schema: doc.schema
		};
		const props = resolveProps.resolveProps(start, {
			indicator: "doc-start",
			next: value ?? end?.[0],
			offset,
			onError,
			parentIndent: 0,
			startOnNewline: true
		});
		if (props.found) {
			doc.directives.docStart = true;
			if (value && (value.type === "block-map" || value.type === "block-seq") && !props.hasNewline) onError(props.end, "MISSING_CHAR", "Block collection cannot start on same line with directives-end marker");
		}
		doc.contents = value ? composeNode.composeNode(ctx, value, props, onError) : composeNode.composeEmptyNode(ctx, props.end, start, null, props, onError);
		const contentEnd = doc.contents.range[2];
		const re = resolveEnd.resolveEnd(end, contentEnd, false, onError);
		if (re.comment) doc.comment = re.comment;
		doc.range = [
			offset,
			contentEnd,
			re.offset
		];
		return doc;
	}
	exports.composeDoc = composeDoc;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/compose/composer.js
var require_composer = /* @__PURE__ */ __commonJSMin(((exports) => {
	var node_process = __require("process");
	var directives = require_directives();
	var Document = require_Document();
	var errors = require_errors();
	var identity = require_identity();
	var composeDoc = require_compose_doc();
	var resolveEnd = require_resolve_end();
	function getErrorPos(src) {
		if (typeof src === "number") return [src, src + 1];
		if (Array.isArray(src)) return src.length === 2 ? src : [src[0], src[1]];
		const { offset, source } = src;
		return [offset, offset + (typeof source === "string" ? source.length : 1)];
	}
	function parsePrelude(prelude) {
		let comment = "";
		let atComment = false;
		let afterEmptyLine = false;
		for (let i = 0; i < prelude.length; ++i) {
			const source = prelude[i];
			switch (source[0]) {
				case "#":
					comment += (comment === "" ? "" : afterEmptyLine ? "\n\n" : "\n") + (source.substring(1) || " ");
					atComment = true;
					afterEmptyLine = false;
					break;
				case "%":
					if (prelude[i + 1]?.[0] !== "#") i += 1;
					atComment = false;
					break;
				default:
					if (!atComment) afterEmptyLine = true;
					atComment = false;
			}
		}
		return {
			comment,
			afterEmptyLine
		};
	}
	/**
	* Compose a stream of CST nodes into a stream of YAML Documents.
	*
	* ```ts
	* import { Composer, Parser } from 'yaml'
	*
	* const src: string = ...
	* const tokens = new Parser().parse(src)
	* const docs = new Composer().compose(tokens)
	* ```
	*/
	var Composer = class {
		constructor(options = {}) {
			this.doc = null;
			this.atDirectives = false;
			this.prelude = [];
			this.errors = [];
			this.warnings = [];
			this.onError = (source, code, message, warning) => {
				const pos = getErrorPos(source);
				if (warning) this.warnings.push(new errors.YAMLWarning(pos, code, message));
				else this.errors.push(new errors.YAMLParseError(pos, code, message));
			};
			this.directives = new directives.Directives({ version: options.version || "1.2" });
			this.options = options;
		}
		decorate(doc, afterDoc) {
			const { comment, afterEmptyLine } = parsePrelude(this.prelude);
			if (comment) {
				const dc = doc.contents;
				if (afterDoc) doc.comment = doc.comment ? `${doc.comment}\n${comment}` : comment;
				else if (afterEmptyLine || doc.directives.docStart || !dc) doc.commentBefore = comment;
				else if (identity.isCollection(dc) && !dc.flow && dc.items.length > 0) {
					let it = dc.items[0];
					if (identity.isPair(it)) it = it.key;
					const cb = it.commentBefore;
					it.commentBefore = cb ? `${comment}\n${cb}` : comment;
				} else {
					const cb = dc.commentBefore;
					dc.commentBefore = cb ? `${comment}\n${cb}` : comment;
				}
			}
			if (afterDoc) {
				for (let i = 0; i < this.errors.length; ++i) doc.errors.push(this.errors[i]);
				for (let i = 0; i < this.warnings.length; ++i) doc.warnings.push(this.warnings[i]);
			} else {
				doc.errors = this.errors;
				doc.warnings = this.warnings;
			}
			this.prelude = [];
			this.errors = [];
			this.warnings = [];
		}
		/**
		* Current stream status information.
		*
		* Mostly useful at the end of input for an empty stream.
		*/
		streamInfo() {
			return {
				comment: parsePrelude(this.prelude).comment,
				directives: this.directives,
				errors: this.errors,
				warnings: this.warnings
			};
		}
		/**
		* Compose tokens into documents.
		*
		* @param forceDoc - If the stream contains no document, still emit a final document including any comments and directives that would be applied to a subsequent document.
		* @param endOffset - Should be set if `forceDoc` is also set, to set the document range end and to indicate errors correctly.
		*/
		*compose(tokens, forceDoc = false, endOffset = -1) {
			for (const token of tokens) yield* this.next(token);
			yield* this.end(forceDoc, endOffset);
		}
		/** Advance the composer by one CST token. */
		*next(token) {
			if (node_process.env.LOG_STREAM) console.dir(token, { depth: null });
			switch (token.type) {
				case "directive":
					this.directives.add(token.source, (offset, message, warning) => {
						const pos = getErrorPos(token);
						pos[0] += offset;
						this.onError(pos, "BAD_DIRECTIVE", message, warning);
					});
					this.prelude.push(token.source);
					this.atDirectives = true;
					break;
				case "document": {
					const doc = composeDoc.composeDoc(this.options, this.directives, token, this.onError);
					if (this.atDirectives && !doc.directives.docStart) this.onError(token, "MISSING_CHAR", "Missing directives-end/doc-start indicator line");
					this.decorate(doc, false);
					if (this.doc) yield this.doc;
					this.doc = doc;
					this.atDirectives = false;
					break;
				}
				case "byte-order-mark":
				case "space": break;
				case "comment":
				case "newline":
					this.prelude.push(token.source);
					break;
				case "error": {
					const msg = token.source ? `${token.message}: ${JSON.stringify(token.source)}` : token.message;
					const error = new errors.YAMLParseError(getErrorPos(token), "UNEXPECTED_TOKEN", msg);
					if (this.atDirectives || !this.doc) this.errors.push(error);
					else this.doc.errors.push(error);
					break;
				}
				case "doc-end": {
					if (!this.doc) {
						this.errors.push(new errors.YAMLParseError(getErrorPos(token), "UNEXPECTED_TOKEN", "Unexpected doc-end without preceding document"));
						break;
					}
					this.doc.directives.docEnd = true;
					const end = resolveEnd.resolveEnd(token.end, token.offset + token.source.length, this.doc.options.strict, this.onError);
					this.decorate(this.doc, true);
					if (end.comment) {
						const dc = this.doc.comment;
						this.doc.comment = dc ? `${dc}\n${end.comment}` : end.comment;
					}
					this.doc.range[2] = end.offset;
					break;
				}
				default: this.errors.push(new errors.YAMLParseError(getErrorPos(token), "UNEXPECTED_TOKEN", `Unsupported token ${token.type}`));
			}
		}
		/**
		* Call at end of input to yield any remaining document.
		*
		* @param forceDoc - If the stream contains no document, still emit a final document including any comments and directives that would be applied to a subsequent document.
		* @param endOffset - Should be set if `forceDoc` is also set, to set the document range end and to indicate errors correctly.
		*/
		*end(forceDoc = false, endOffset = -1) {
			if (this.doc) {
				this.decorate(this.doc, true);
				yield this.doc;
				this.doc = null;
			} else if (forceDoc) {
				const opts = Object.assign({ _directives: this.directives }, this.options);
				const doc = new Document.Document(void 0, opts);
				if (this.atDirectives) this.onError(endOffset, "MISSING_CHAR", "Missing directives-end indicator line");
				doc.range = [
					0,
					endOffset,
					endOffset
				];
				this.decorate(doc, false);
				yield doc;
			}
		}
	};
	exports.Composer = Composer;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/cst-scalar.js
var require_cst_scalar = /* @__PURE__ */ __commonJSMin(((exports) => {
	var resolveBlockScalar = require_resolve_block_scalar();
	var resolveFlowScalar = require_resolve_flow_scalar();
	var errors = require_errors();
	var stringifyString = require_stringifyString();
	function resolveAsScalar(token, strict = true, onError) {
		if (token) {
			const _onError = (pos, code, message) => {
				const offset = typeof pos === "number" ? pos : Array.isArray(pos) ? pos[0] : pos.offset;
				if (onError) onError(offset, code, message);
				else throw new errors.YAMLParseError([offset, offset + 1], code, message);
			};
			switch (token.type) {
				case "scalar":
				case "single-quoted-scalar":
				case "double-quoted-scalar": return resolveFlowScalar.resolveFlowScalar(token, strict, _onError);
				case "block-scalar": return resolveBlockScalar.resolveBlockScalar({ options: { strict } }, token, _onError);
			}
		}
		return null;
	}
	/**
	* Create a new scalar token with `value`
	*
	* Values that represent an actual string but may be parsed as a different type should use a `type` other than `'PLAIN'`,
	* as this function does not support any schema operations and won't check for such conflicts.
	*
	* @param value The string representation of the value, which will have its content properly indented.
	* @param context.end Comments and whitespace after the end of the value, or after the block scalar header. If undefined, a newline will be added.
	* @param context.implicitKey Being within an implicit key may affect the resolved type of the token's value.
	* @param context.indent The indent level of the token.
	* @param context.inFlow Is this scalar within a flow collection? This may affect the resolved type of the token's value.
	* @param context.offset The offset position of the token.
	* @param context.type The preferred type of the scalar token. If undefined, the previous type of the `token` will be used, defaulting to `'PLAIN'`.
	*/
	function createScalarToken(value, context) {
		const { implicitKey = false, indent, inFlow = false, offset = -1, type = "PLAIN" } = context;
		const source = stringifyString.stringifyString({
			type,
			value
		}, {
			implicitKey,
			indent: indent > 0 ? " ".repeat(indent) : "",
			inFlow,
			options: {
				blockQuote: true,
				lineWidth: -1
			}
		});
		const end = context.end ?? [{
			type: "newline",
			offset: -1,
			indent,
			source: "\n"
		}];
		switch (source[0]) {
			case "|":
			case ">": {
				const he = source.indexOf("\n");
				const head = source.substring(0, he);
				const body = source.substring(he + 1) + "\n";
				const props = [{
					type: "block-scalar-header",
					offset,
					indent,
					source: head
				}];
				if (!addEndtoBlockProps(props, end)) props.push({
					type: "newline",
					offset: -1,
					indent,
					source: "\n"
				});
				return {
					type: "block-scalar",
					offset,
					indent,
					props,
					source: body
				};
			}
			case "\"": return {
				type: "double-quoted-scalar",
				offset,
				indent,
				source,
				end
			};
			case "'": return {
				type: "single-quoted-scalar",
				offset,
				indent,
				source,
				end
			};
			default: return {
				type: "scalar",
				offset,
				indent,
				source,
				end
			};
		}
	}
	/**
	* Set the value of `token` to the given string `value`, overwriting any previous contents and type that it may have.
	*
	* Best efforts are made to retain any comments previously associated with the `token`,
	* though all contents within a collection's `items` will be overwritten.
	*
	* Values that represent an actual string but may be parsed as a different type should use a `type` other than `'PLAIN'`,
	* as this function does not support any schema operations and won't check for such conflicts.
	*
	* @param token Any token. If it does not include an `indent` value, the value will be stringified as if it were an implicit key.
	* @param value The string representation of the value, which will have its content properly indented.
	* @param context.afterKey In most cases, values after a key should have an additional level of indentation.
	* @param context.implicitKey Being within an implicit key may affect the resolved type of the token's value.
	* @param context.inFlow Being within a flow collection may affect the resolved type of the token's value.
	* @param context.type The preferred type of the scalar token. If undefined, the previous type of the `token` will be used, defaulting to `'PLAIN'`.
	*/
	function setScalarValue(token, value, context = {}) {
		let { afterKey = false, implicitKey = false, inFlow = false, type } = context;
		let indent = "indent" in token ? token.indent : null;
		if (afterKey && typeof indent === "number") indent += 2;
		if (!type) switch (token.type) {
			case "single-quoted-scalar":
				type = "QUOTE_SINGLE";
				break;
			case "double-quoted-scalar":
				type = "QUOTE_DOUBLE";
				break;
			case "block-scalar": {
				const header = token.props[0];
				if (header.type !== "block-scalar-header") throw new Error("Invalid block scalar header");
				type = header.source[0] === ">" ? "BLOCK_FOLDED" : "BLOCK_LITERAL";
				break;
			}
			default: type = "PLAIN";
		}
		const source = stringifyString.stringifyString({
			type,
			value
		}, {
			implicitKey: implicitKey || indent === null,
			indent: indent !== null && indent > 0 ? " ".repeat(indent) : "",
			inFlow,
			options: {
				blockQuote: true,
				lineWidth: -1
			}
		});
		switch (source[0]) {
			case "|":
			case ">":
				setBlockScalarValue(token, source);
				break;
			case "\"":
				setFlowScalarValue(token, source, "double-quoted-scalar");
				break;
			case "'":
				setFlowScalarValue(token, source, "single-quoted-scalar");
				break;
			default: setFlowScalarValue(token, source, "scalar");
		}
	}
	function setBlockScalarValue(token, source) {
		const he = source.indexOf("\n");
		const head = source.substring(0, he);
		const body = source.substring(he + 1) + "\n";
		if (token.type === "block-scalar") {
			const header = token.props[0];
			if (header.type !== "block-scalar-header") throw new Error("Invalid block scalar header");
			header.source = head;
			token.source = body;
		} else {
			const { offset } = token;
			const indent = "indent" in token ? token.indent : -1;
			const props = [{
				type: "block-scalar-header",
				offset,
				indent,
				source: head
			}];
			if (!addEndtoBlockProps(props, "end" in token ? token.end : void 0)) props.push({
				type: "newline",
				offset: -1,
				indent,
				source: "\n"
			});
			for (const key of Object.keys(token)) if (key !== "type" && key !== "offset") delete token[key];
			Object.assign(token, {
				type: "block-scalar",
				indent,
				props,
				source: body
			});
		}
	}
	/** @returns `true` if last token is a newline */
	function addEndtoBlockProps(props, end) {
		if (end) for (const st of end) switch (st.type) {
			case "space":
			case "comment":
				props.push(st);
				break;
			case "newline":
				props.push(st);
				return true;
		}
		return false;
	}
	function setFlowScalarValue(token, source, type) {
		switch (token.type) {
			case "scalar":
			case "double-quoted-scalar":
			case "single-quoted-scalar":
				token.type = type;
				token.source = source;
				break;
			case "block-scalar": {
				const end = token.props.slice(1);
				let oa = source.length;
				if (token.props[0].type === "block-scalar-header") oa -= token.props[0].source.length;
				for (const tok of end) tok.offset += oa;
				delete token.props;
				Object.assign(token, {
					type,
					source,
					end
				});
				break;
			}
			case "block-map":
			case "block-seq": {
				const nl = {
					type: "newline",
					offset: token.offset + source.length,
					indent: token.indent,
					source: "\n"
				};
				delete token.items;
				Object.assign(token, {
					type,
					source,
					end: [nl]
				});
				break;
			}
			default: {
				const indent = "indent" in token ? token.indent : -1;
				const end = "end" in token && Array.isArray(token.end) ? token.end.filter((st) => st.type === "space" || st.type === "comment" || st.type === "newline") : [];
				for (const key of Object.keys(token)) if (key !== "type" && key !== "offset") delete token[key];
				Object.assign(token, {
					type,
					indent,
					source,
					end
				});
			}
		}
	}
	exports.createScalarToken = createScalarToken;
	exports.resolveAsScalar = resolveAsScalar;
	exports.setScalarValue = setScalarValue;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/cst-stringify.js
var require_cst_stringify = /* @__PURE__ */ __commonJSMin(((exports) => {
	/**
	* Stringify a CST document, token, or collection item
	*
	* Fair warning: This applies no validation whatsoever, and
	* simply concatenates the sources in their logical order.
	*/
	const stringify = (cst) => "type" in cst ? stringifyToken(cst) : stringifyItem(cst);
	function stringifyToken(token) {
		switch (token.type) {
			case "block-scalar": {
				let res = "";
				for (const tok of token.props) res += stringifyToken(tok);
				return res + token.source;
			}
			case "block-map":
			case "block-seq": {
				let res = "";
				for (const item of token.items) res += stringifyItem(item);
				return res;
			}
			case "flow-collection": {
				let res = token.start.source;
				for (const item of token.items) res += stringifyItem(item);
				for (const st of token.end) res += st.source;
				return res;
			}
			case "document": {
				let res = stringifyItem(token);
				if (token.end) for (const st of token.end) res += st.source;
				return res;
			}
			default: {
				let res = token.source;
				if ("end" in token && token.end) for (const st of token.end) res += st.source;
				return res;
			}
		}
	}
	function stringifyItem({ start, key, sep, value }) {
		let res = "";
		for (const st of start) res += st.source;
		if (key) res += stringifyToken(key);
		if (sep) for (const st of sep) res += st.source;
		if (value) res += stringifyToken(value);
		return res;
	}
	exports.stringify = stringify;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/cst-visit.js
var require_cst_visit = /* @__PURE__ */ __commonJSMin(((exports) => {
	const BREAK = Symbol("break visit");
	const SKIP = Symbol("skip children");
	const REMOVE = Symbol("remove item");
	/**
	* Apply a visitor to a CST document or item.
	*
	* Walks through the tree (depth-first) starting from the root, calling a
	* `visitor` function with two arguments when entering each item:
	*   - `item`: The current item, which included the following members:
	*     - `start: SourceToken[]` – Source tokens before the key or value,
	*       possibly including its anchor or tag.
	*     - `key?: Token | null` – Set for pair values. May then be `null`, if
	*       the key before the `:` separator is empty.
	*     - `sep?: SourceToken[]` – Source tokens between the key and the value,
	*       which should include the `:` map value indicator if `value` is set.
	*     - `value?: Token` – The value of a sequence item, or of a map pair.
	*   - `path`: The steps from the root to the current node, as an array of
	*     `['key' | 'value', number]` tuples.
	*
	* The return value of the visitor may be used to control the traversal:
	*   - `undefined` (default): Do nothing and continue
	*   - `visit.SKIP`: Do not visit the children of this token, continue with
	*      next sibling
	*   - `visit.BREAK`: Terminate traversal completely
	*   - `visit.REMOVE`: Remove the current item, then continue with the next one
	*   - `number`: Set the index of the next step. This is useful especially if
	*     the index of the current token has changed.
	*   - `function`: Define the next visitor for this item. After the original
	*     visitor is called on item entry, next visitors are called after handling
	*     a non-empty `key` and when exiting the item.
	*/
	function visit(cst, visitor) {
		if ("type" in cst && cst.type === "document") cst = {
			start: cst.start,
			value: cst.value
		};
		_visit(Object.freeze([]), cst, visitor);
	}
	/** Terminate visit traversal completely */
	visit.BREAK = BREAK;
	/** Do not visit the children of the current item */
	visit.SKIP = SKIP;
	/** Remove the current item */
	visit.REMOVE = REMOVE;
	/** Find the item at `path` from `cst` as the root */
	visit.itemAtPath = (cst, path) => {
		let item = cst;
		for (const [field, index] of path) {
			const tok = item?.[field];
			if (tok && "items" in tok) item = tok.items[index];
			else return void 0;
		}
		return item;
	};
	/**
	* Get the immediate parent collection of the item at `path` from `cst` as the root.
	*
	* Throws an error if the collection is not found, which should never happen if the item itself exists.
	*/
	visit.parentCollection = (cst, path) => {
		const parent = visit.itemAtPath(cst, path.slice(0, -1));
		const field = path[path.length - 1][0];
		const coll = parent?.[field];
		if (coll && "items" in coll) return coll;
		throw new Error("Parent collection not found");
	};
	function _visit(path, item, visitor) {
		let ctrl = visitor(item, path);
		if (typeof ctrl === "symbol") return ctrl;
		for (const field of ["key", "value"]) {
			const token = item[field];
			if (token && "items" in token) {
				for (let i = 0; i < token.items.length; ++i) {
					const ci = _visit(Object.freeze(path.concat([[field, i]])), token.items[i], visitor);
					if (typeof ci === "number") i = ci - 1;
					else if (ci === BREAK) return BREAK;
					else if (ci === REMOVE) {
						token.items.splice(i, 1);
						i -= 1;
					}
				}
				if (typeof ctrl === "function" && field === "key") ctrl = ctrl(item, path);
			}
		}
		return typeof ctrl === "function" ? ctrl(item, path) : ctrl;
	}
	exports.visit = visit;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/cst.js
var require_cst = /* @__PURE__ */ __commonJSMin(((exports) => {
	var cstScalar = require_cst_scalar();
	var cstStringify = require_cst_stringify();
	var cstVisit = require_cst_visit();
	/** The byte order mark */
	const BOM = "﻿";
	/** Start of doc-mode */
	const DOCUMENT = "";
	/** Unexpected end of flow-mode */
	const FLOW_END = "";
	/** Next token is a scalar value */
	const SCALAR = "";
	/** @returns `true` if `token` is a flow or block collection */
	const isCollection = (token) => !!token && "items" in token;
	/** @returns `true` if `token` is a flow or block scalar; not an alias */
	const isScalar = (token) => !!token && (token.type === "scalar" || token.type === "single-quoted-scalar" || token.type === "double-quoted-scalar" || token.type === "block-scalar");
	/* istanbul ignore next */
	/** Get a printable representation of a lexer token */
	function prettyToken(token) {
		switch (token) {
			case BOM: return "<BOM>";
			case DOCUMENT: return "<DOC>";
			case FLOW_END: return "<FLOW_END>";
			case SCALAR: return "<SCALAR>";
			default: return JSON.stringify(token);
		}
	}
	/** Identify the type of a lexer token. May return `null` for unknown tokens. */
	function tokenType(source) {
		switch (source) {
			case BOM: return "byte-order-mark";
			case DOCUMENT: return "doc-mode";
			case FLOW_END: return "flow-error-end";
			case SCALAR: return "scalar";
			case "---": return "doc-start";
			case "...": return "doc-end";
			case "":
			case "\n":
			case "\r\n": return "newline";
			case "-": return "seq-item-ind";
			case "?": return "explicit-key-ind";
			case ":": return "map-value-ind";
			case "{": return "flow-map-start";
			case "}": return "flow-map-end";
			case "[": return "flow-seq-start";
			case "]": return "flow-seq-end";
			case ",": return "comma";
		}
		switch (source[0]) {
			case " ":
			case "	": return "space";
			case "#": return "comment";
			case "%": return "directive-line";
			case "*": return "alias";
			case "&": return "anchor";
			case "!": return "tag";
			case "'": return "single-quoted-scalar";
			case "\"": return "double-quoted-scalar";
			case "|":
			case ">": return "block-scalar-header";
		}
		return null;
	}
	exports.createScalarToken = cstScalar.createScalarToken;
	exports.resolveAsScalar = cstScalar.resolveAsScalar;
	exports.setScalarValue = cstScalar.setScalarValue;
	exports.stringify = cstStringify.stringify;
	exports.visit = cstVisit.visit;
	exports.BOM = BOM;
	exports.DOCUMENT = DOCUMENT;
	exports.FLOW_END = FLOW_END;
	exports.SCALAR = SCALAR;
	exports.isCollection = isCollection;
	exports.isScalar = isScalar;
	exports.prettyToken = prettyToken;
	exports.tokenType = tokenType;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/lexer.js
var require_lexer = /* @__PURE__ */ __commonJSMin(((exports) => {
	var cst = require_cst();
	function isEmpty(ch) {
		switch (ch) {
			case void 0:
			case " ":
			case "\n":
			case "\r":
			case "	": return true;
			default: return false;
		}
	}
	const hexDigits = /* @__PURE__ */ new Set("0123456789ABCDEFabcdef");
	const tagChars = /* @__PURE__ */ new Set("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-#;/?:@&=+$_.!~*'()");
	const flowIndicatorChars = /* @__PURE__ */ new Set(",[]{}");
	const invalidAnchorChars = /* @__PURE__ */ new Set(" ,[]{}\n\r	");
	const isNotAnchorChar = (ch) => !ch || invalidAnchorChars.has(ch);
	/**
	* Splits an input string into lexical tokens, i.e. smaller strings that are
	* easily identifiable by `tokens.tokenType()`.
	*
	* Lexing starts always in a "stream" context. Incomplete input may be buffered
	* until a complete token can be emitted.
	*
	* In addition to slices of the original input, the following control characters
	* may also be emitted:
	*
	* - `\x02` (Start of Text): A document starts with the next token
	* - `\x18` (Cancel): Unexpected end of flow-mode (indicates an error)
	* - `\x1f` (Unit Separator): Next token is a scalar value
	* - `\u{FEFF}` (Byte order mark): Emitted separately outside documents
	*/
	var Lexer = class {
		constructor() {
			/**
			* Flag indicating whether the end of the current buffer marks the end of
			* all input
			*/
			this.atEnd = false;
			/**
			* Explicit indent set in block scalar header, as an offset from the current
			* minimum indent, so e.g. set to 1 from a header `|2+`. Set to -1 if not
			* explicitly set.
			*/
			this.blockScalarIndent = -1;
			/**
			* Block scalars that include a + (keep) chomping indicator in their header
			* include trailing empty lines, which are otherwise excluded from the
			* scalar's contents.
			*/
			this.blockScalarKeep = false;
			/** Current input */
			this.buffer = "";
			/**
			* Flag noting whether the map value indicator : can immediately follow this
			* node within a flow context.
			*/
			this.flowKey = false;
			/** Count of surrounding flow collection levels. */
			this.flowLevel = 0;
			/**
			* Minimum level of indentation required for next lines to be parsed as a
			* part of the current scalar value.
			*/
			this.indentNext = 0;
			/** Indentation level of the current line. */
			this.indentValue = 0;
			/** Position of the next \n character. */
			this.lineEndPos = null;
			/** Stores the state of the lexer if reaching the end of incpomplete input */
			this.next = null;
			/** A pointer to `buffer`; the current position of the lexer. */
			this.pos = 0;
		}
		/**
		* Generate YAML tokens from the `source` string. If `incomplete`,
		* a part of the last line may be left as a buffer for the next call.
		*
		* @returns A generator of lexical tokens
		*/
		*lex(source, incomplete = false) {
			if (source) {
				if (typeof source !== "string") throw TypeError("source is not a string");
				this.buffer = this.buffer ? this.buffer + source : source;
				this.lineEndPos = null;
			}
			this.atEnd = !incomplete;
			let next = this.next ?? "stream";
			while (next && (incomplete || this.hasChars(1))) next = yield* this.parseNext(next);
		}
		atLineEnd() {
			let i = this.pos;
			let ch = this.buffer[i];
			while (ch === " " || ch === "	") ch = this.buffer[++i];
			if (!ch || ch === "#" || ch === "\n") return true;
			if (ch === "\r") return this.buffer[i + 1] === "\n";
			return false;
		}
		charAt(n) {
			return this.buffer[this.pos + n];
		}
		continueScalar(offset) {
			let ch = this.buffer[offset];
			if (this.indentNext > 0) {
				let indent = 0;
				while (ch === " ") ch = this.buffer[++indent + offset];
				if (ch === "\r") {
					const next = this.buffer[indent + offset + 1];
					if (next === "\n" || !next && !this.atEnd) return offset + indent + 1;
				}
				return ch === "\n" || indent >= this.indentNext || !ch && !this.atEnd ? offset + indent : -1;
			}
			if (ch === "-" || ch === ".") {
				const dt = this.buffer.substr(offset, 3);
				if ((dt === "---" || dt === "...") && isEmpty(this.buffer[offset + 3])) return -1;
			}
			return offset;
		}
		getLine() {
			let end = this.lineEndPos;
			if (typeof end !== "number" || end !== -1 && end < this.pos) {
				end = this.buffer.indexOf("\n", this.pos);
				this.lineEndPos = end;
			}
			if (end === -1) return this.atEnd ? this.buffer.substring(this.pos) : null;
			if (this.buffer[end - 1] === "\r") end -= 1;
			return this.buffer.substring(this.pos, end);
		}
		hasChars(n) {
			return this.pos + n <= this.buffer.length;
		}
		setNext(state) {
			this.buffer = this.buffer.substring(this.pos);
			this.pos = 0;
			this.lineEndPos = null;
			this.next = state;
			return null;
		}
		peek(n) {
			return this.buffer.substr(this.pos, n);
		}
		*parseNext(next) {
			switch (next) {
				case "stream": return yield* this.parseStream();
				case "line-start": return yield* this.parseLineStart();
				case "block-start": return yield* this.parseBlockStart();
				case "doc": return yield* this.parseDocument();
				case "flow": return yield* this.parseFlowCollection();
				case "quoted-scalar": return yield* this.parseQuotedScalar();
				case "block-scalar": return yield* this.parseBlockScalar();
				case "plain-scalar": return yield* this.parsePlainScalar();
			}
		}
		*parseStream() {
			let line = this.getLine();
			if (line === null) return this.setNext("stream");
			if (line[0] === cst.BOM) {
				yield* this.pushCount(1);
				line = line.substring(1);
			}
			if (line[0] === "%") {
				let dirEnd = line.length;
				let cs = line.indexOf("#");
				while (cs !== -1) {
					const ch = line[cs - 1];
					if (ch === " " || ch === "	") {
						dirEnd = cs - 1;
						break;
					} else cs = line.indexOf("#", cs + 1);
				}
				while (true) {
					const ch = line[dirEnd - 1];
					if (ch === " " || ch === "	") dirEnd -= 1;
					else break;
				}
				const n = (yield* this.pushCount(dirEnd)) + (yield* this.pushSpaces(true));
				yield* this.pushCount(line.length - n);
				this.pushNewline();
				return "stream";
			}
			if (this.atLineEnd()) {
				const sp = yield* this.pushSpaces(true);
				yield* this.pushCount(line.length - sp);
				yield* this.pushNewline();
				return "stream";
			}
			yield cst.DOCUMENT;
			return yield* this.parseLineStart();
		}
		*parseLineStart() {
			const ch = this.charAt(0);
			if (!ch && !this.atEnd) return this.setNext("line-start");
			if (ch === "-" || ch === ".") {
				if (!this.atEnd && !this.hasChars(4)) return this.setNext("line-start");
				const s = this.peek(3);
				if ((s === "---" || s === "...") && isEmpty(this.charAt(3))) {
					yield* this.pushCount(3);
					this.indentValue = 0;
					this.indentNext = 0;
					return s === "---" ? "doc" : "stream";
				}
			}
			this.indentValue = yield* this.pushSpaces(false);
			if (this.indentNext > this.indentValue && !isEmpty(this.charAt(1))) this.indentNext = this.indentValue;
			return yield* this.parseBlockStart();
		}
		*parseBlockStart() {
			const [ch0, ch1] = this.peek(2);
			if (!ch1 && !this.atEnd) return this.setNext("block-start");
			if ((ch0 === "-" || ch0 === "?" || ch0 === ":") && isEmpty(ch1)) {
				const n = (yield* this.pushCount(1)) + (yield* this.pushSpaces(true));
				this.indentNext = this.indentValue + 1;
				this.indentValue += n;
				return "block-start";
			}
			return "doc";
		}
		*parseDocument() {
			yield* this.pushSpaces(true);
			const line = this.getLine();
			if (line === null) return this.setNext("doc");
			let n = yield* this.pushIndicators();
			switch (line[n]) {
				case "#": yield* this.pushCount(line.length - n);
				case void 0:
					yield* this.pushNewline();
					return yield* this.parseLineStart();
				case "{":
				case "[":
					yield* this.pushCount(1);
					this.flowKey = false;
					this.flowLevel = 1;
					return "flow";
				case "}":
				case "]":
					yield* this.pushCount(1);
					return "doc";
				case "*":
					yield* this.pushUntil(isNotAnchorChar);
					return "doc";
				case "\"":
				case "'": return yield* this.parseQuotedScalar();
				case "|":
				case ">":
					n += yield* this.parseBlockScalarHeader();
					n += yield* this.pushSpaces(true);
					yield* this.pushCount(line.length - n);
					yield* this.pushNewline();
					return yield* this.parseBlockScalar();
				default: return yield* this.parsePlainScalar();
			}
		}
		*parseFlowCollection() {
			let nl, sp;
			let indent = -1;
			do {
				nl = yield* this.pushNewline();
				if (nl > 0) {
					sp = yield* this.pushSpaces(false);
					this.indentValue = indent = sp;
				} else sp = 0;
				sp += yield* this.pushSpaces(true);
			} while (nl + sp > 0);
			const line = this.getLine();
			if (line === null) return this.setNext("flow");
			if (indent !== -1 && indent < this.indentNext && line[0] !== "#" || indent === 0 && (line.startsWith("---") || line.startsWith("...")) && isEmpty(line[3])) {
				if (!(indent === this.indentNext - 1 && this.flowLevel === 1 && (line[0] === "]" || line[0] === "}"))) {
					this.flowLevel = 0;
					yield cst.FLOW_END;
					return yield* this.parseLineStart();
				}
			}
			let n = 0;
			while (line[n] === ",") {
				n += yield* this.pushCount(1);
				n += yield* this.pushSpaces(true);
				this.flowKey = false;
			}
			n += yield* this.pushIndicators();
			switch (line[n]) {
				case void 0: return "flow";
				case "#":
					yield* this.pushCount(line.length - n);
					return "flow";
				case "{":
				case "[":
					yield* this.pushCount(1);
					this.flowKey = false;
					this.flowLevel += 1;
					return "flow";
				case "}":
				case "]":
					yield* this.pushCount(1);
					this.flowKey = true;
					this.flowLevel -= 1;
					return this.flowLevel ? "flow" : "doc";
				case "*":
					yield* this.pushUntil(isNotAnchorChar);
					return "flow";
				case "\"":
				case "'":
					this.flowKey = true;
					return yield* this.parseQuotedScalar();
				case ":": {
					const next = this.charAt(1);
					if (this.flowKey || isEmpty(next) || next === ",") {
						this.flowKey = false;
						yield* this.pushCount(1);
						yield* this.pushSpaces(true);
						return "flow";
					}
				}
				default:
					this.flowKey = false;
					return yield* this.parsePlainScalar();
			}
		}
		*parseQuotedScalar() {
			const quote = this.charAt(0);
			let end = this.buffer.indexOf(quote, this.pos + 1);
			if (quote === "'") while (end !== -1 && this.buffer[end + 1] === "'") end = this.buffer.indexOf("'", end + 2);
			else while (end !== -1) {
				let n = 0;
				while (this.buffer[end - 1 - n] === "\\") n += 1;
				if (n % 2 === 0) break;
				end = this.buffer.indexOf("\"", end + 1);
			}
			const qb = this.buffer.substring(0, end);
			let nl = qb.indexOf("\n", this.pos);
			if (nl !== -1) {
				while (nl !== -1) {
					const cs = this.continueScalar(nl + 1);
					if (cs === -1) break;
					nl = qb.indexOf("\n", cs);
				}
				if (nl !== -1) end = nl - (qb[nl - 1] === "\r" ? 2 : 1);
			}
			if (end === -1) {
				if (!this.atEnd) return this.setNext("quoted-scalar");
				end = this.buffer.length;
			}
			yield* this.pushToIndex(end + 1, false);
			return this.flowLevel ? "flow" : "doc";
		}
		*parseBlockScalarHeader() {
			this.blockScalarIndent = -1;
			this.blockScalarKeep = false;
			let i = this.pos;
			while (true) {
				const ch = this.buffer[++i];
				if (ch === "+") this.blockScalarKeep = true;
				else if (ch > "0" && ch <= "9") this.blockScalarIndent = Number(ch) - 1;
				else if (ch !== "-") break;
			}
			return yield* this.pushUntil((ch) => isEmpty(ch) || ch === "#");
		}
		*parseBlockScalar() {
			let nl = this.pos - 1;
			let indent = 0;
			let ch;
			loop: for (let i = this.pos; ch = this.buffer[i]; ++i) switch (ch) {
				case " ":
					indent += 1;
					break;
				case "\n":
					nl = i;
					indent = 0;
					break;
				case "\r": {
					const next = this.buffer[i + 1];
					if (!next && !this.atEnd) return this.setNext("block-scalar");
					if (next === "\n") break;
				}
				default: break loop;
			}
			if (!ch && !this.atEnd) return this.setNext("block-scalar");
			if (indent >= this.indentNext) {
				if (this.blockScalarIndent === -1) this.indentNext = indent;
				else this.indentNext = this.blockScalarIndent + (this.indentNext === 0 ? 1 : this.indentNext);
				do {
					const cs = this.continueScalar(nl + 1);
					if (cs === -1) break;
					nl = this.buffer.indexOf("\n", cs);
				} while (nl !== -1);
				if (nl === -1) {
					if (!this.atEnd) return this.setNext("block-scalar");
					nl = this.buffer.length;
				}
			}
			let i = nl + 1;
			ch = this.buffer[i];
			while (ch === " ") ch = this.buffer[++i];
			if (ch === "	") {
				while (ch === "	" || ch === " " || ch === "\r" || ch === "\n") ch = this.buffer[++i];
				nl = i - 1;
			} else if (!this.blockScalarKeep) do {
				let i = nl - 1;
				let ch = this.buffer[i];
				if (ch === "\r") ch = this.buffer[--i];
				const lastChar = i;
				while (ch === " ") ch = this.buffer[--i];
				if (ch === "\n" && i >= this.pos && i + 1 + indent > lastChar) nl = i;
				else break;
			} while (true);
			yield cst.SCALAR;
			yield* this.pushToIndex(nl + 1, true);
			return yield* this.parseLineStart();
		}
		*parsePlainScalar() {
			const inFlow = this.flowLevel > 0;
			let end = this.pos - 1;
			let i = this.pos - 1;
			let ch;
			while (ch = this.buffer[++i]) if (ch === ":") {
				const next = this.buffer[i + 1];
				if (isEmpty(next) || inFlow && flowIndicatorChars.has(next)) break;
				end = i;
			} else if (isEmpty(ch)) {
				let next = this.buffer[i + 1];
				if (ch === "\r") {
					if (next === "\n") {
						i += 1;
						ch = "\n";
						next = this.buffer[i + 1];
					} else end = i;
				}
				if (next === "#" || inFlow && flowIndicatorChars.has(next)) break;
				if (ch === "\n") {
					const cs = this.continueScalar(i + 1);
					if (cs === -1) break;
					i = Math.max(i, cs - 2);
				}
			} else {
				if (inFlow && flowIndicatorChars.has(ch)) break;
				end = i;
			}
			if (!ch && !this.atEnd) return this.setNext("plain-scalar");
			yield cst.SCALAR;
			yield* this.pushToIndex(end + 1, true);
			return inFlow ? "flow" : "doc";
		}
		*pushCount(n) {
			if (n > 0) {
				yield this.buffer.substr(this.pos, n);
				this.pos += n;
				return n;
			}
			return 0;
		}
		*pushToIndex(i, allowEmpty) {
			const s = this.buffer.slice(this.pos, i);
			if (s) {
				yield s;
				this.pos += s.length;
				return s.length;
			} else if (allowEmpty) yield "";
			return 0;
		}
		*pushIndicators() {
			let n = 0;
			loop: while (true) {
				switch (this.charAt(0)) {
					case "!":
						n += yield* this.pushTag();
						n += yield* this.pushSpaces(true);
						continue loop;
					case "&":
						n += yield* this.pushUntil(isNotAnchorChar);
						n += yield* this.pushSpaces(true);
						continue loop;
					case "-":
					case "?":
					case ":": {
						const inFlow = this.flowLevel > 0;
						const ch1 = this.charAt(1);
						if (isEmpty(ch1) || inFlow && flowIndicatorChars.has(ch1)) {
							if (!inFlow) this.indentNext = this.indentValue + 1;
							else if (this.flowKey) this.flowKey = false;
							n += yield* this.pushCount(1);
							n += yield* this.pushSpaces(true);
							continue loop;
						}
					}
				}
				break loop;
			}
			return n;
		}
		*pushTag() {
			if (this.charAt(1) === "<") {
				let i = this.pos + 2;
				let ch = this.buffer[i];
				while (!isEmpty(ch) && ch !== ">") ch = this.buffer[++i];
				return yield* this.pushToIndex(ch === ">" ? i + 1 : i, false);
			} else {
				let i = this.pos + 1;
				let ch = this.buffer[i];
				while (ch) if (tagChars.has(ch)) ch = this.buffer[++i];
				else if (ch === "%" && hexDigits.has(this.buffer[i + 1]) && hexDigits.has(this.buffer[i + 2])) ch = this.buffer[i += 3];
				else break;
				return yield* this.pushToIndex(i, false);
			}
		}
		*pushNewline() {
			const ch = this.buffer[this.pos];
			if (ch === "\n") return yield* this.pushCount(1);
			else if (ch === "\r" && this.charAt(1) === "\n") return yield* this.pushCount(2);
			else return 0;
		}
		*pushSpaces(allowTabs) {
			let i = this.pos - 1;
			let ch;
			do
				ch = this.buffer[++i];
			while (ch === " " || allowTabs && ch === "	");
			const n = i - this.pos;
			if (n > 0) {
				yield this.buffer.substr(this.pos, n);
				this.pos = i;
			}
			return n;
		}
		*pushUntil(test) {
			let i = this.pos;
			let ch = this.buffer[i];
			while (!test(ch)) ch = this.buffer[++i];
			return yield* this.pushToIndex(i, false);
		}
	};
	exports.Lexer = Lexer;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/line-counter.js
var require_line_counter = /* @__PURE__ */ __commonJSMin(((exports) => {
	/**
	* Tracks newlines during parsing in order to provide an efficient API for
	* determining the one-indexed `{ line, col }` position for any offset
	* within the input.
	*/
	var LineCounter = class {
		constructor() {
			this.lineStarts = [];
			/**
			* Should be called in ascending order. Otherwise, call
			* `lineCounter.lineStarts.sort()` before calling `linePos()`.
			*/
			this.addNewLine = (offset) => this.lineStarts.push(offset);
			/**
			* Performs a binary search and returns the 1-indexed { line, col }
			* position of `offset`. If `line === 0`, `addNewLine` has never been
			* called or `offset` is before the first known newline.
			*/
			this.linePos = (offset) => {
				let low = 0;
				let high = this.lineStarts.length;
				while (low < high) {
					const mid = low + high >> 1;
					if (this.lineStarts[mid] < offset) low = mid + 1;
					else high = mid;
				}
				if (this.lineStarts[low] === offset) return {
					line: low + 1,
					col: 1
				};
				if (low === 0) return {
					line: 0,
					col: offset
				};
				const start = this.lineStarts[low - 1];
				return {
					line: low,
					col: offset - start + 1
				};
			};
		}
	};
	exports.LineCounter = LineCounter;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/parse/parser.js
var require_parser = /* @__PURE__ */ __commonJSMin(((exports) => {
	var node_process = __require("process");
	var cst = require_cst();
	var lexer = require_lexer();
	function includesToken(list, type) {
		for (let i = 0; i < list.length; ++i) if (list[i].type === type) return true;
		return false;
	}
	function findNonEmptyIndex(list) {
		for (let i = 0; i < list.length; ++i) switch (list[i].type) {
			case "space":
			case "comment":
			case "newline": break;
			default: return i;
		}
		return -1;
	}
	function isFlowToken(token) {
		switch (token?.type) {
			case "alias":
			case "scalar":
			case "single-quoted-scalar":
			case "double-quoted-scalar":
			case "flow-collection": return true;
			default: return false;
		}
	}
	function getPrevProps(parent) {
		switch (parent.type) {
			case "document": return parent.start;
			case "block-map": {
				const it = parent.items[parent.items.length - 1];
				return it.sep ?? it.start;
			}
			case "block-seq": return parent.items[parent.items.length - 1].start;
			/* istanbul ignore next should not happen */
			default: return [];
		}
	}
	/** Note: May modify input array */
	function getFirstKeyStartProps(prev) {
		if (prev.length === 0) return [];
		let i = prev.length;
		loop: while (--i >= 0) switch (prev[i].type) {
			case "doc-start":
			case "explicit-key-ind":
			case "map-value-ind":
			case "seq-item-ind":
			case "newline": break loop;
		}
		while (prev[++i]?.type === "space");
		return prev.splice(i, prev.length);
	}
	function arrayPushArray(target, source) {
		if (source.length < 1e5) Array.prototype.push.apply(target, source);
		else for (let i = 0; i < source.length; ++i) target.push(source[i]);
	}
	function fixFlowSeqItems(fc) {
		if (fc.start.type === "flow-seq-start") {
			for (const it of fc.items) if (it.sep && !it.value && !includesToken(it.start, "explicit-key-ind") && !includesToken(it.sep, "map-value-ind")) {
				if (it.key) it.value = it.key;
				delete it.key;
				if (isFlowToken(it.value)) {
					if (it.value.end) arrayPushArray(it.value.end, it.sep);
					else it.value.end = it.sep;
				} else arrayPushArray(it.start, it.sep);
				delete it.sep;
			}
		}
	}
	/**
	* A YAML concrete syntax tree (CST) parser
	*
	* ```ts
	* const src: string = ...
	* for (const token of new Parser().parse(src)) {
	*   // token: Token
	* }
	* ```
	*
	* To use the parser with a user-provided lexer:
	*
	* ```ts
	* function* parse(source: string, lexer: Lexer) {
	*   const parser = new Parser()
	*   for (const lexeme of lexer.lex(source))
	*     yield* parser.next(lexeme)
	*   yield* parser.end()
	* }
	*
	* const src: string = ...
	* const lexer = new Lexer()
	* for (const token of parse(src, lexer)) {
	*   // token: Token
	* }
	* ```
	*/
	var Parser = class {
		/**
		* @param onNewLine - If defined, called separately with the start position of
		*   each new line (in `parse()`, including the start of input).
		*/
		constructor(onNewLine) {
			/** If true, space and sequence indicators count as indentation */
			this.atNewLine = true;
			/** If true, next token is a scalar value */
			this.atScalar = false;
			/** Current indentation level */
			this.indent = 0;
			/** Current offset since the start of parsing */
			this.offset = 0;
			/** On the same line with a block map key */
			this.onKeyLine = false;
			/** Top indicates the node that's currently being built */
			this.stack = [];
			/** The source of the current token, set in parse() */
			this.source = "";
			/** The type of the current token, set in parse() */
			this.type = "";
			this.lexer = new lexer.Lexer();
			this.onNewLine = onNewLine;
		}
		/**
		* Parse `source` as a YAML stream.
		* If `incomplete`, a part of the last line may be left as a buffer for the next call.
		*
		* Errors are not thrown, but yielded as `{ type: 'error', message }` tokens.
		*
		* @returns A generator of tokens representing each directive, document, and other structure.
		*/
		*parse(source, incomplete = false) {
			if (this.onNewLine && this.offset === 0) this.onNewLine(0);
			for (const lexeme of this.lexer.lex(source, incomplete)) yield* this.next(lexeme);
			if (!incomplete) yield* this.end();
		}
		/**
		* Advance the parser by the `source` of one lexical token.
		*/
		*next(source) {
			this.source = source;
			if (node_process.env.LOG_TOKENS) console.log("|", cst.prettyToken(source));
			if (this.atScalar) {
				this.atScalar = false;
				yield* this.step();
				this.offset += source.length;
				return;
			}
			const type = cst.tokenType(source);
			if (!type) {
				const message = `Not a YAML token: ${source}`;
				yield* this.pop({
					type: "error",
					offset: this.offset,
					message,
					source
				});
				this.offset += source.length;
			} else if (type === "scalar") {
				this.atNewLine = false;
				this.atScalar = true;
				this.type = "scalar";
			} else {
				this.type = type;
				yield* this.step();
				switch (type) {
					case "newline":
						this.atNewLine = true;
						this.indent = 0;
						if (this.onNewLine) this.onNewLine(this.offset + source.length);
						break;
					case "space":
						if (this.atNewLine && source[0] === " ") this.indent += source.length;
						break;
					case "explicit-key-ind":
					case "map-value-ind":
					case "seq-item-ind":
						if (this.atNewLine) this.indent += source.length;
						break;
					case "doc-mode":
					case "flow-error-end": return;
					default: this.atNewLine = false;
				}
				this.offset += source.length;
			}
		}
		/** Call at end of input to push out any remaining constructions */
		*end() {
			while (this.stack.length > 0) yield* this.pop();
		}
		get sourceToken() {
			return {
				type: this.type,
				offset: this.offset,
				indent: this.indent,
				source: this.source
			};
		}
		*step() {
			const top = this.peek(1);
			if (this.type === "doc-end" && top?.type !== "doc-end") {
				while (this.stack.length > 0) yield* this.pop();
				this.stack.push({
					type: "doc-end",
					offset: this.offset,
					source: this.source
				});
				return;
			}
			if (!top) return yield* this.stream();
			switch (top.type) {
				case "document": return yield* this.document(top);
				case "alias":
				case "scalar":
				case "single-quoted-scalar":
				case "double-quoted-scalar": return yield* this.scalar(top);
				case "block-scalar": return yield* this.blockScalar(top);
				case "block-map": return yield* this.blockMap(top);
				case "block-seq": return yield* this.blockSequence(top);
				case "flow-collection": return yield* this.flowCollection(top);
				case "doc-end": return yield* this.documentEnd(top);
			}
			/* istanbul ignore next should not happen */
			yield* this.pop();
		}
		peek(n) {
			return this.stack[this.stack.length - n];
		}
		*pop(error) {
			const token = error ?? this.stack.pop();
			/* istanbul ignore if should not happen */
			if (!token) yield {
				type: "error",
				offset: this.offset,
				source: "",
				message: "Tried to pop an empty stack"
			};
			else if (this.stack.length === 0) yield token;
			else {
				const top = this.peek(1);
				if (token.type === "block-scalar") token.indent = "indent" in top ? top.indent : 0;
				else if (token.type === "flow-collection" && top.type === "document") token.indent = 0;
				if (token.type === "flow-collection") fixFlowSeqItems(token);
				switch (top.type) {
					case "document":
						top.value = token;
						break;
					case "block-scalar":
						top.props.push(token);
						break;
					case "block-map": {
						const it = top.items[top.items.length - 1];
						if (it.value) {
							top.items.push({
								start: [],
								key: token,
								sep: []
							});
							this.onKeyLine = true;
							return;
						} else if (it.sep) it.value = token;
						else {
							Object.assign(it, {
								key: token,
								sep: []
							});
							this.onKeyLine = !it.explicitKey;
							return;
						}
						break;
					}
					case "block-seq": {
						const it = top.items[top.items.length - 1];
						if (it.value) top.items.push({
							start: [],
							value: token
						});
						else it.value = token;
						break;
					}
					case "flow-collection": {
						const it = top.items[top.items.length - 1];
						if (!it || it.value) top.items.push({
							start: [],
							key: token,
							sep: []
						});
						else if (it.sep) it.value = token;
						else Object.assign(it, {
							key: token,
							sep: []
						});
						return;
					}
					/* istanbul ignore next should not happen */
					default:
						yield* this.pop();
						yield* this.pop(token);
				}
				if ((top.type === "document" || top.type === "block-map" || top.type === "block-seq") && (token.type === "block-map" || token.type === "block-seq")) {
					const last = token.items[token.items.length - 1];
					if (last && !last.sep && !last.value && last.start.length > 0 && findNonEmptyIndex(last.start) === -1 && (token.indent === 0 || last.start.every((st) => st.type !== "comment" || st.indent < token.indent))) {
						if (top.type === "document") top.end = last.start;
						else top.items.push({ start: last.start });
						token.items.splice(-1, 1);
					}
				}
			}
		}
		*stream() {
			switch (this.type) {
				case "directive-line":
					yield {
						type: "directive",
						offset: this.offset,
						source: this.source
					};
					return;
				case "byte-order-mark":
				case "space":
				case "comment":
				case "newline":
					yield this.sourceToken;
					return;
				case "doc-mode":
				case "doc-start": {
					const doc = {
						type: "document",
						offset: this.offset,
						start: []
					};
					if (this.type === "doc-start") doc.start.push(this.sourceToken);
					this.stack.push(doc);
					return;
				}
			}
			yield {
				type: "error",
				offset: this.offset,
				message: `Unexpected ${this.type} token in YAML stream`,
				source: this.source
			};
		}
		*document(doc) {
			if (doc.value) return yield* this.lineEnd(doc);
			switch (this.type) {
				case "doc-start":
					if (findNonEmptyIndex(doc.start) !== -1) {
						yield* this.pop();
						yield* this.step();
					} else doc.start.push(this.sourceToken);
					return;
				case "anchor":
				case "tag":
				case "space":
				case "comment":
				case "newline":
					doc.start.push(this.sourceToken);
					return;
			}
			const bv = this.startBlockValue(doc);
			if (bv) this.stack.push(bv);
			else yield {
				type: "error",
				offset: this.offset,
				message: `Unexpected ${this.type} token in YAML document`,
				source: this.source
			};
		}
		*scalar(scalar) {
			if (this.type === "map-value-ind") {
				const start = getFirstKeyStartProps(getPrevProps(this.peek(2)));
				let sep;
				if (scalar.end) {
					sep = scalar.end;
					sep.push(this.sourceToken);
					delete scalar.end;
				} else sep = [this.sourceToken];
				const map = {
					type: "block-map",
					offset: scalar.offset,
					indent: scalar.indent,
					items: [{
						start,
						key: scalar,
						sep
					}]
				};
				this.onKeyLine = true;
				this.stack[this.stack.length - 1] = map;
			} else yield* this.lineEnd(scalar);
		}
		*blockScalar(scalar) {
			switch (this.type) {
				case "space":
				case "comment":
				case "newline":
					scalar.props.push(this.sourceToken);
					return;
				case "scalar":
					scalar.source = this.source;
					this.atNewLine = true;
					this.indent = 0;
					if (this.onNewLine) {
						let nl = this.source.indexOf("\n") + 1;
						while (nl !== 0) {
							this.onNewLine(this.offset + nl);
							nl = this.source.indexOf("\n", nl) + 1;
						}
					}
					yield* this.pop();
					break;
				/* istanbul ignore next should not happen */
				default:
					yield* this.pop();
					yield* this.step();
			}
		}
		*blockMap(map) {
			const it = map.items[map.items.length - 1];
			switch (this.type) {
				case "newline":
					this.onKeyLine = false;
					if (it.value) {
						const end = "end" in it.value ? it.value.end : void 0;
						if ((Array.isArray(end) ? end[end.length - 1] : void 0)?.type === "comment") end?.push(this.sourceToken);
						else map.items.push({ start: [this.sourceToken] });
					} else if (it.sep) it.sep.push(this.sourceToken);
					else it.start.push(this.sourceToken);
					return;
				case "space":
				case "comment":
					if (it.value) map.items.push({ start: [this.sourceToken] });
					else if (it.sep) it.sep.push(this.sourceToken);
					else {
						if (this.atIndentedComment(it.start, map.indent)) {
							const end = map.items[map.items.length - 2]?.value?.end;
							if (Array.isArray(end)) {
								arrayPushArray(end, it.start);
								end.push(this.sourceToken);
								map.items.pop();
								return;
							}
						}
						it.start.push(this.sourceToken);
					}
					return;
			}
			if (this.indent >= map.indent) {
				const atMapIndent = !this.onKeyLine && this.indent === map.indent;
				const atNextItem = atMapIndent && (it.sep || it.explicitKey) && this.type !== "seq-item-ind";
				let start = [];
				if (atNextItem && it.sep && !it.value) {
					const nl = [];
					for (let i = 0; i < it.sep.length; ++i) {
						const st = it.sep[i];
						switch (st.type) {
							case "newline":
								nl.push(i);
								break;
							case "space": break;
							case "comment":
								if (st.indent > map.indent) nl.length = 0;
								break;
							default: nl.length = 0;
						}
					}
					if (nl.length >= 2) start = it.sep.splice(nl[1]);
				}
				switch (this.type) {
					case "anchor":
					case "tag":
						if (atNextItem || it.value) {
							start.push(this.sourceToken);
							map.items.push({ start });
							this.onKeyLine = true;
						} else if (it.sep) it.sep.push(this.sourceToken);
						else it.start.push(this.sourceToken);
						return;
					case "explicit-key-ind":
						if (!it.sep && !it.explicitKey) {
							it.start.push(this.sourceToken);
							it.explicitKey = true;
						} else if (atNextItem || it.value) {
							start.push(this.sourceToken);
							map.items.push({
								start,
								explicitKey: true
							});
						} else this.stack.push({
							type: "block-map",
							offset: this.offset,
							indent: this.indent,
							items: [{
								start: [this.sourceToken],
								explicitKey: true
							}]
						});
						this.onKeyLine = true;
						return;
					case "map-value-ind":
						if (it.explicitKey) {
							if (!it.sep) {
								if (includesToken(it.start, "newline")) Object.assign(it, {
									key: null,
									sep: [this.sourceToken]
								});
								else {
									const start = getFirstKeyStartProps(it.start);
									this.stack.push({
										type: "block-map",
										offset: this.offset,
										indent: this.indent,
										items: [{
											start,
											key: null,
											sep: [this.sourceToken]
										}]
									});
								}
							} else if (it.value) map.items.push({
								start: [],
								key: null,
								sep: [this.sourceToken]
							});
							else if (includesToken(it.sep, "map-value-ind")) this.stack.push({
								type: "block-map",
								offset: this.offset,
								indent: this.indent,
								items: [{
									start,
									key: null,
									sep: [this.sourceToken]
								}]
							});
							else if (isFlowToken(it.key) && !includesToken(it.sep, "newline")) {
								const start = getFirstKeyStartProps(it.start);
								const key = it.key;
								const sep = it.sep;
								sep.push(this.sourceToken);
								delete it.key;
								delete it.sep;
								this.stack.push({
									type: "block-map",
									offset: this.offset,
									indent: this.indent,
									items: [{
										start,
										key,
										sep
									}]
								});
							} else if (start.length > 0) it.sep = it.sep.concat(start, this.sourceToken);
							else it.sep.push(this.sourceToken);
						} else if (!it.sep) Object.assign(it, {
							key: null,
							sep: [this.sourceToken]
						});
						else if (it.value || atNextItem) map.items.push({
							start,
							key: null,
							sep: [this.sourceToken]
						});
						else if (includesToken(it.sep, "map-value-ind")) this.stack.push({
							type: "block-map",
							offset: this.offset,
							indent: this.indent,
							items: [{
								start: [],
								key: null,
								sep: [this.sourceToken]
							}]
						});
						else it.sep.push(this.sourceToken);
						this.onKeyLine = true;
						return;
					case "alias":
					case "scalar":
					case "single-quoted-scalar":
					case "double-quoted-scalar": {
						const fs = this.flowScalar(this.type);
						if (atNextItem || it.value) {
							map.items.push({
								start,
								key: fs,
								sep: []
							});
							this.onKeyLine = true;
						} else if (it.sep) this.stack.push(fs);
						else {
							Object.assign(it, {
								key: fs,
								sep: []
							});
							this.onKeyLine = true;
						}
						return;
					}
					default: {
						const bv = this.startBlockValue(map);
						if (bv) {
							if (bv.type === "block-seq") {
								if (!it.explicitKey && it.sep && !includesToken(it.sep, "newline")) {
									yield* this.pop({
										type: "error",
										offset: this.offset,
										message: "Unexpected block-seq-ind on same line with key",
										source: this.source
									});
									return;
								}
							} else if (atMapIndent) map.items.push({ start });
							this.stack.push(bv);
							return;
						}
					}
				}
			}
			yield* this.pop();
			yield* this.step();
		}
		*blockSequence(seq) {
			const it = seq.items[seq.items.length - 1];
			switch (this.type) {
				case "newline":
					if (it.value) {
						const end = "end" in it.value ? it.value.end : void 0;
						if ((Array.isArray(end) ? end[end.length - 1] : void 0)?.type === "comment") end?.push(this.sourceToken);
						else seq.items.push({ start: [this.sourceToken] });
					} else it.start.push(this.sourceToken);
					return;
				case "space":
				case "comment":
					if (it.value) seq.items.push({ start: [this.sourceToken] });
					else {
						if (this.atIndentedComment(it.start, seq.indent)) {
							const end = seq.items[seq.items.length - 2]?.value?.end;
							if (Array.isArray(end)) {
								arrayPushArray(end, it.start);
								end.push(this.sourceToken);
								seq.items.pop();
								return;
							}
						}
						it.start.push(this.sourceToken);
					}
					return;
				case "anchor":
				case "tag":
					if (it.value || this.indent <= seq.indent) break;
					it.start.push(this.sourceToken);
					return;
				case "seq-item-ind":
					if (this.indent !== seq.indent) break;
					if (it.value || includesToken(it.start, "seq-item-ind")) seq.items.push({ start: [this.sourceToken] });
					else it.start.push(this.sourceToken);
					return;
			}
			if (this.indent > seq.indent) {
				const bv = this.startBlockValue(seq);
				if (bv) {
					this.stack.push(bv);
					return;
				}
			}
			yield* this.pop();
			yield* this.step();
		}
		*flowCollection(fc) {
			const it = fc.items[fc.items.length - 1];
			if (this.type === "flow-error-end") {
				let top;
				do {
					yield* this.pop();
					top = this.peek(1);
				} while (top?.type === "flow-collection");
			} else if (fc.end.length === 0) {
				switch (this.type) {
					case "comma":
					case "explicit-key-ind":
						if (!it || it.sep) fc.items.push({ start: [this.sourceToken] });
						else it.start.push(this.sourceToken);
						return;
					case "map-value-ind":
						if (!it || it.value) fc.items.push({
							start: [],
							key: null,
							sep: [this.sourceToken]
						});
						else if (it.sep) it.sep.push(this.sourceToken);
						else Object.assign(it, {
							key: null,
							sep: [this.sourceToken]
						});
						return;
					case "space":
					case "comment":
					case "newline":
					case "anchor":
					case "tag":
						if (!it || it.value) fc.items.push({ start: [this.sourceToken] });
						else if (it.sep) it.sep.push(this.sourceToken);
						else it.start.push(this.sourceToken);
						return;
					case "alias":
					case "scalar":
					case "single-quoted-scalar":
					case "double-quoted-scalar": {
						const fs = this.flowScalar(this.type);
						if (!it || it.value) fc.items.push({
							start: [],
							key: fs,
							sep: []
						});
						else if (it.sep) this.stack.push(fs);
						else Object.assign(it, {
							key: fs,
							sep: []
						});
						return;
					}
					case "flow-map-end":
					case "flow-seq-end":
						fc.end.push(this.sourceToken);
						return;
				}
				const bv = this.startBlockValue(fc);
				/* istanbul ignore else should not happen */
				if (bv) this.stack.push(bv);
				else {
					yield* this.pop();
					yield* this.step();
				}
			} else {
				const parent = this.peek(2);
				if (parent.type === "block-map" && (this.type === "map-value-ind" && parent.indent === fc.indent || this.type === "newline" && !parent.items[parent.items.length - 1].sep)) {
					yield* this.pop();
					yield* this.step();
				} else if (this.type === "map-value-ind" && parent.type !== "flow-collection") {
					const start = getFirstKeyStartProps(getPrevProps(parent));
					fixFlowSeqItems(fc);
					const sep = fc.end.splice(1, fc.end.length);
					sep.push(this.sourceToken);
					const map = {
						type: "block-map",
						offset: fc.offset,
						indent: fc.indent,
						items: [{
							start,
							key: fc,
							sep
						}]
					};
					this.onKeyLine = true;
					this.stack[this.stack.length - 1] = map;
				} else yield* this.lineEnd(fc);
			}
		}
		flowScalar(type) {
			if (this.onNewLine) {
				let nl = this.source.indexOf("\n") + 1;
				while (nl !== 0) {
					this.onNewLine(this.offset + nl);
					nl = this.source.indexOf("\n", nl) + 1;
				}
			}
			return {
				type,
				offset: this.offset,
				indent: this.indent,
				source: this.source
			};
		}
		startBlockValue(parent) {
			switch (this.type) {
				case "alias":
				case "scalar":
				case "single-quoted-scalar":
				case "double-quoted-scalar": return this.flowScalar(this.type);
				case "block-scalar-header": return {
					type: "block-scalar",
					offset: this.offset,
					indent: this.indent,
					props: [this.sourceToken],
					source: ""
				};
				case "flow-map-start":
				case "flow-seq-start": return {
					type: "flow-collection",
					offset: this.offset,
					indent: this.indent,
					start: this.sourceToken,
					items: [],
					end: []
				};
				case "seq-item-ind": return {
					type: "block-seq",
					offset: this.offset,
					indent: this.indent,
					items: [{ start: [this.sourceToken] }]
				};
				case "explicit-key-ind": {
					this.onKeyLine = true;
					const start = getFirstKeyStartProps(getPrevProps(parent));
					start.push(this.sourceToken);
					return {
						type: "block-map",
						offset: this.offset,
						indent: this.indent,
						items: [{
							start,
							explicitKey: true
						}]
					};
				}
				case "map-value-ind": {
					this.onKeyLine = true;
					const start = getFirstKeyStartProps(getPrevProps(parent));
					return {
						type: "block-map",
						offset: this.offset,
						indent: this.indent,
						items: [{
							start,
							key: null,
							sep: [this.sourceToken]
						}]
					};
				}
			}
			return null;
		}
		atIndentedComment(start, indent) {
			if (this.type !== "comment") return false;
			if (this.indent <= indent) return false;
			return start.every((st) => st.type === "newline" || st.type === "space");
		}
		*documentEnd(docEnd) {
			if (this.type !== "doc-mode") {
				if (docEnd.end) docEnd.end.push(this.sourceToken);
				else docEnd.end = [this.sourceToken];
				if (this.type === "newline") yield* this.pop();
			}
		}
		*lineEnd(token) {
			switch (this.type) {
				case "comma":
				case "doc-start":
				case "doc-end":
				case "flow-seq-end":
				case "flow-map-end":
				case "map-value-ind":
					yield* this.pop();
					yield* this.step();
					break;
				case "newline": this.onKeyLine = false;
				default:
					if (token.end) token.end.push(this.sourceToken);
					else token.end = [this.sourceToken];
					if (this.type === "newline") yield* this.pop();
			}
		}
	};
	exports.Parser = Parser;
}));
// node_modules/.pnpm/yaml@2.9.1/node_modules/yaml/dist/public-api.js
var require_public_api = /* @__PURE__ */ __commonJSMin(((exports) => {
	var composer = require_composer();
	var Document = require_Document();
	var errors = require_errors();
	var log = require_log();
	var identity = require_identity();
	var lineCounter = require_line_counter();
	var parser = require_parser();
	function parseOptions(options) {
		const prettyErrors = options.prettyErrors !== false;
		return {
			lineCounter: options.lineCounter || prettyErrors && new lineCounter.LineCounter() || null,
			prettyErrors
		};
	}
	/**
	* Parse the input as a stream of YAML documents.
	*
	* Documents should be separated from each other by `...` or `---` marker lines.
	*
	* @returns If an empty `docs` array is returned, it will be of type
	*   EmptyStream and contain additional stream information. In
	*   TypeScript, you should use `'empty' in docs` as a type guard for it.
	*/
	function parseAllDocuments(source, options = {}) {
		const { lineCounter, prettyErrors } = parseOptions(options);
		const parser$1 = new parser.Parser(lineCounter?.addNewLine);
		const composer$1 = new composer.Composer(options);
		const docs = Array.from(composer$1.compose(parser$1.parse(source)));
		if (prettyErrors && lineCounter) for (const doc of docs) {
			doc.errors.forEach(errors.prettifyError(source, lineCounter));
			doc.warnings.forEach(errors.prettifyError(source, lineCounter));
		}
		if (docs.length > 0) return docs;
		return Object.assign([], { empty: true }, composer$1.streamInfo());
	}
	/** Parse an input string into a single YAML.Document */
	function parseDocument(source, options = {}) {
		const { lineCounter, prettyErrors } = parseOptions(options);
		const parser$1 = new parser.Parser(lineCounter?.addNewLine);
		const composer$1 = new composer.Composer(options);
		let doc = null;
		for (const _doc of composer$1.compose(parser$1.parse(source), true, source.length)) if (!doc) doc = _doc;
		else if (doc.options.logLevel !== "silent") {
			doc.errors.push(new errors.YAMLParseError(_doc.range.slice(0, 2), "MULTIPLE_DOCS", "Source contains multiple documents; please use YAML.parseAllDocuments()"));
			break;
		}
		if (prettyErrors && lineCounter) {
			doc.errors.forEach(errors.prettifyError(source, lineCounter));
			doc.warnings.forEach(errors.prettifyError(source, lineCounter));
		}
		return doc;
	}
	function parse(src, reviver, options) {
		let _reviver = void 0;
		if (typeof reviver === "function") _reviver = reviver;
		else if (options === void 0 && reviver && typeof reviver === "object") options = reviver;
		const doc = parseDocument(src, options);
		if (!doc) return null;
		doc.warnings.forEach((warning) => log.warn(doc.options.logLevel, warning));
		if (doc.errors.length > 0) {
			if (doc.options.logLevel !== "silent") throw doc.errors[0];
			else doc.errors = [];
		}
		return doc.toJS(Object.assign({ reviver: _reviver }, options));
	}
	function stringify(value, replacer, options) {
		let _replacer = null;
		if (typeof replacer === "function" || Array.isArray(replacer)) _replacer = replacer;
		else if (options === void 0 && replacer) options = replacer;
		if (typeof options === "string") options = options.length;
		if (typeof options === "number") {
			const indent = Math.round(options);
			options = indent < 1 ? void 0 : indent > 8 ? { indent: 8 } : { indent };
		}
		if (value === void 0) {
			const { keepUndefined } = options ?? replacer ?? {};
			if (!keepUndefined) return void 0;
		}
		if (identity.isDocument(value) && !_replacer) return value.toString(options);
		return new Document.Document(value, _replacer, options).toString(options);
	}
	exports.parse = parse;
	exports.parseAllDocuments = parseAllDocuments;
	exports.parseDocument = parseDocument;
	exports.stringify = stringify;
}));
// src/wecom-cli.ts
/**
* Locate the bundled wecom-cli binary, keep it on PATH, probe auth, and load
* official wecomcli-* SKILL.md files from a managed directory.
*/
var import_dist = (/* @__PURE__ */ __commonJSMin(((exports) => {
	var composer = require_composer();
	var Document = require_Document();
	var Schema = require_Schema();
	var errors = require_errors();
	var Alias = require_Alias();
	var identity = require_identity();
	var Pair = require_Pair();
	var Scalar = require_Scalar();
	var YAMLMap = require_YAMLMap();
	var YAMLSeq = require_YAMLSeq();
	require_cst();
	var lexer = require_lexer();
	var lineCounter = require_line_counter();
	var parser = require_parser();
	var publicApi = require_public_api();
	var visit = require_visit();
	exports.Composer = composer.Composer;
	exports.Document = Document.Document;
	exports.Schema = Schema.Schema;
	exports.YAMLError = errors.YAMLError;
	exports.YAMLParseError = errors.YAMLParseError;
	exports.YAMLWarning = errors.YAMLWarning;
	exports.Alias = Alias.Alias;
	exports.isAlias = identity.isAlias;
	exports.isCollection = identity.isCollection;
	exports.isDocument = identity.isDocument;
	exports.isMap = identity.isMap;
	exports.isNode = identity.isNode;
	exports.isPair = identity.isPair;
	exports.isScalar = identity.isScalar;
	exports.isSeq = identity.isSeq;
	exports.Pair = Pair.Pair;
	exports.Scalar = Scalar.Scalar;
	exports.YAMLMap = YAMLMap.YAMLMap;
	exports.YAMLSeq = YAMLSeq.YAMLSeq;
	exports.Lexer = lexer.Lexer;
	exports.LineCounter = lineCounter.LineCounter;
	exports.Parser = parser.Parser;
	exports.parse = publicApi.parse;
	exports.parseAllDocuments = publicApi.parseAllDocuments;
	exports.parseDocument = publicApi.parseDocument;
	exports.stringify = publicApi.stringify;
	exports.visit = visit.visit;
	exports.visitAsync = visit.visitAsync;
})))();
const execFileAsync = promisify(execFile);
/** Kebab-case skill names accepted by DSH (`wecomcli-shared`). */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Workspace-relative DSH native skills directory (`.dsh/skills`). Used only to detect leftover wecomcli-*. */
const DEFAULT_WORKSPACE_SKILLS_DIR = join(".dsh", "skills");
/** Workspace-relative Cursor/agents skills directory (`.agents/skills`). Used only to detect leftover wecomcli-*. */
const DEFAULT_WORKSPACE_AGENTS_SKILLS_DIR = join(".agents", "skills");
/** Managed wecomcli-* root under `$DSH_HOME` (not `$DSH_HOME/skills`, which skill-filesystem still scans). */
const DEFAULT_MANAGED_SKILLS_DIR = "wecom-cli-skills";
/** Workspace-relative wecom-cli credential directory (writable under sandbox). */
const DEFAULT_WORKSPACE_CONFIG_DIR = join(".dsh", "wecom-cli");
/** Official CLI env that overrides `~/.config/wecom`. */
const WECOM_CLI_CONFIG_DIR_ENV = "WECOM_CLI_CONFIG_DIR";
/** Directory that holds the PATH deny shim. */
const SHIM_DIR_NAME = "wecom-cli-bin";
/** Model-facing name of the gated office tool. */
const WECOM_CLI_TOOL_NAME = "wecom_cli";
/** Wall-clock limit for one gated office command. */
const WECOM_CLI_TOOL_TIMEOUT_MS = 12e4;
/** Byte ceiling applied to each of stdout and stderr before the model sees them. */
const WECOM_CLI_TOOL_MAX_OUTPUT_BYTES = 6e4;
/**
* What the PATH shim prints before exiting 1. ASCII only: a `.cmd` echoes the
* file's bytes, and a console under a non-UTF-8 code page would garble Chinese.
*/
const WECOM_CLI_SHIM_DENY_MESSAGE = "wecom-cli is disabled in this window. Office 1:1 agents must call the wecom_cli tool with an argv array; group chats have no office access.";
/** Timeout for `wecom-cli auth show --status`. */
const AUTH_PROBE_TIMEOUT_MS = 1e4;
/** Timeout for `wecom-cli auth init --bot-id/--secret` (CLI contacts WeCom). */
const AUTH_INIT_TIMEOUT_MS = 3e4;
/** Host TTY fallback command; the credential directory is deployment-specific, so use {@link authInitHint}. */
const AUTH_INIT_COMMAND = "npx --yes @wecom/cli auth init --manual";
/**
* Host-terminal fallback that writes into the credential directory this plugin reads.
* The plugin injects `WECOM_CLI_CONFIG_DIR` per spawn, so a bare terminal would
* otherwise authorize `~/.config/wecom`, which nothing here reads.
* @param configDir - absolute credential directory.
* @param platform - target platform; selects pwsh or POSIX env syntax.
* @returns a one-line command to run on the host.
*/
function authInitHint(configDir, platform = process.platform) {
	return platform === "win32" ? `$env:${WECOM_CLI_CONFIG_DIR_ENV}='${configDir}'; ${AUTH_INIT_COMMAND}` : `${WECOM_CLI_CONFIG_DIR_ENV}='${configDir}' ${AUTH_INIT_COMMAND}`;
}
/** Logged when plugin config has no Bot ID or Secret. Must never include the secret value. */
const AUTH_INIT_MISSING_MESSAGE = "缺少 botId 或密钥，无法写入 wecom-cli 凭据。";
/**
* Logged when automatic seeding exits non-zero. Must never include botId or the secret value.
* @param configDir - absolute credential directory, for the manual fallback.
* @returns the operator-facing failure line.
*/
function authInitFailedMessage(configDir) {
	return `wecom-cli 未能用已有 Bot ID 完成授权。请重启 dsh，或在 host 终端执行 ${authInitHint(configDir)}（输入同一套密钥，不要全局安装）。`;
}
/** Logged when wecomCli is on but wecomCli.allowFrom is empty. */
const ALLOW_FROM_REQUIRED_MESSAGE = "wecomCli 已开启但 wecomCli.allowFrom 为空；已跳过 wecom-cli 的 PATH 与授权检查。聊天仍由根级 allowFrom 控制（空 = 所有人）。请把办公 userid 配进 wecomCli.allowFrom。工作区 .dsh/skills 或 .agents/skills 里残留的 wecomcli-* 仍会被该 cwd 下所有 Agent 发现。";
/** Logged when the Agent context has no skills.register. */
const SKILLS_SERVICE_MISSING_MESSAGE = "当前 Agent 没有 skills 服务，无法注册 wecomcli-*。";
/** Logged when the Agent context has no tools.register. */
const TOOLS_SERVICE_MISSING_MESSAGE = `当前 Agent 没有 tools 服务，无法注册 ${WECOM_CLI_TOOL_NAME}，办公命令不可用。`;
/** Logged when workspace scan roots still contain wecomcli-*. */
const WORKSPACE_WECOMCLI_LEAK_MESSAGE = "工作区 .dsh/skills 或 .agents/skills 仍有 wecomcli-*，同 cwd 的 GUI/群聊仍会发现。请挪到 $DSH_HOME/wecom-cli-skills 后删除工作区副本。";
/** Official GitHub zip of wecom-cli (skills live under `skills/wecomcli-*`). */
const WECOM_CLI_SKILLS_ARCHIVE_URL = "https://github.com/WeComTeam/wecom-cli/archive/refs/heads/main.zip";
/** Connection channel for the Settings install button. */
const IM_BRIDGE_RPC_CHANNEL = "/im-bridge";
/** Logged when the Host has no Connection (no Settings install button). */
const SKILLS_RPC_UNAVAILABLE_MESSAGE = "当前 Host 没有 Connection，Settings 安装按钮不可用。";
/** Zip entry under the GitHub archive: `wecom-cli-<ref>/skills/wecomcli-<name>/...`. */
const ARCHIVE_SKILL_FILE = /^wecom-cli-[^/]+\/skills\/(wecomcli-[a-z0-9]+(?:-[a-z0-9]+)*)\/(.+)$/;
/**
* GitHub zips list directories as empty entries. Writing those as files makes
* a later mkdir of the same path fail with EEXIST.
* @param name - zip path with `/` separators.
* @param data - entry bytes.
* @returns true when this entry must not be written as a file.
*/
function isZipDirectoryEntry(name, data) {
	if (name.endsWith("/")) return true;
	if (data.byteLength > 0) return false;
	return !(name.split("/").filter(Boolean).at(-1) ?? "").includes(".");
}
/** Channel rules for every WeCom Agent: no GUI confirm, so `ask_user_question` hangs. */
const WECOM_CHANNEL_PROMPT = "本通道是企业微信，没有确认框。禁止调用 ask_user_question，它会挂到任务超时；有问题写在回复里问。";
/** Extra system-prompt rules for office 1:1 (gated `wecom_cli` tool). */
const WECOM_CLI_PROMPT = [
	WECOM_CHANNEL_PROMPT,
	`办公只用 ${WECOM_CLI_TOOL_NAME}：argv 为 wecom-cli 之后的参数，例如 ["message","aibot","sessions","list"]。禁止用 pwsh/bash/npx/npm 再跑 wecom-cli。`,
	"发信、取消会议、删待办、覆盖文档：先 --dry-run，回复里说明，等用户下一条确认再执行。",
	`禁止任何 auth init 与扫码（会新建机器人）。凭证由插件维护。报 853004 时用 ${WECOM_CLI_TOOL_NAME} 重试该命令；仍失败则让用户重启 dsh。`
].join("\n");
/** Prompt for group chats, non-office 1:1, and WeCom agents with wecomCli off. */
const WECOM_CLI_NO_OFFICE_PROMPT = [WECOM_CHANNEL_PROMPT, `本通道没有企微办公权限：没有 ${WECOM_CLI_TOOL_NAME}，禁止 wecom-cli / npx @wecom/cli / wecomcli-*。只回答诊断与当前工作区任务。`].join("\n");
/** Prepended to every official skill body: its `wecom-cli ...` lines are not runnable here. */
const WECOM_CLI_SKILL_PREFIX = [
	`执行方式：本机没有可直接运行的 wecom-cli 命令。下文每条 \`wecom-cli ...\` 都改为调用 ${WECOM_CLI_TOOL_NAME} 工具，argv 传命令名之后的参数。`,
	`例如 \`wecom-cli message aibot send --chat-id X\` → ${WECOM_CLI_TOOL_NAME}({"argv":["message","aibot","send","--chat-id","X"]})。`,
	"禁止用 pwsh/bash/npx 运行 wecom-cli。"
].join("\n");
/** Failed download or extract; message is safe to show in Settings. */
var WecomSkillsInstallError = class extends Error {
	/**
	* @param message - short reason with no secrets.
	*/
	constructor(message) {
		super(message);
		this.name = "WecomSkillsInstallError";
	}
};
/**
* DSH home: `$DSH_HOME`, else `~/.dsh`.
* @param env - environment to read; defaults to `process.env`.
* @returns the absolute home directory.
*/
function resolveDshHome(env = process.env) {
	const fromEnv = env.DSH_HOME?.trim();
	return fromEnv !== void 0 && fromEnv !== "" ? fromEnv : join(homedir(), ".dsh");
}
/**
* Skills directory: configured path, else `$DSH_HOME/wecom-cli-skills`.
* Relative `configured` values resolve against `workspace`.
* @param configured - `wecomCli.skillsDir`; empty means the managed home default.
* @param workspace - Agent cwd / plugin `workspace`.
* @param env - environment for `$DSH_HOME`; defaults to `process.env`.
* @returns an absolute directory path.
*/
function resolveSkillsDir(configured, workspace, env = process.env) {
	const trimmed = configured.trim();
	if (trimmed === "") return join(resolveDshHome(env), DEFAULT_MANAGED_SKILLS_DIR);
	return isAbsolute(trimmed) ? trimmed : resolve(workspace, trimmed);
}
/**
* wecom-cli credential directory: configured path, else `<workspace>/.dsh/wecom-cli`.
* Relative `configured` values resolve against `workspace`.
* @param configured - `wecomCli.configDir`; empty means the workspace default.
* @param workspace - Agent cwd / plugin `workspace`.
* @returns an absolute directory path.
*/
function resolveConfigDir(configured, workspace) {
	const trimmed = configured.trim();
	if (trimmed === "") return join(workspace, DEFAULT_WORKSPACE_CONFIG_DIR);
	return isAbsolute(trimmed) ? trimmed : resolve(workspace, trimmed);
}
/**
* Create the credential directory. Deliberately does not touch `process.env`:
* an exported `WECOM_CLI_CONFIG_DIR` would hand the authorized identity to every
* child process, including a group chat's shell reaching a CLI copy some other way.
* @param dir - absolute credential directory.
* @returns `dir`.
*/
function ensureConfigDir(dir) {
	mkdirSync(dir, { recursive: true });
	return dir;
}
/**
* Create the credential directory without throwing. Boot uses this so a missing
* or unwritable workspace path only disables the office layer.
* @param dir - absolute credential directory.
* @returns the created path, or a failure message when mkdir cannot complete.
*/
function tryEnsureConfigDir(dir) {
	try {
		return {
			ok: true,
			dir: ensureConfigDir(dir)
		};
	} catch (error) {
		return {
			ok: false,
			message: error instanceof Error ? error.message : String(error)
		};
	}
}
/**
* Environment for one CLI spawn: `WECOM_CLI_CONFIG_DIR` reaches the CLI only here,
* never `~/.config/wecom` and never the ambient process environment.
* @param configDir - absolute credential directory.
* @param base - environment to extend; defaults to `process.env`.
* @returns a new environment object; `base` is not mutated.
*/
function wecomCliEnv(configDir, base = process.env) {
	return {
		...base,
		[WECOM_CLI_CONFIG_DIR_ENV]: configDir
	};
}
/**
* How to land official skills in `dir`. The skills CLI has no `--dir` and `-g`
* leaks into `~/.agents/skills`.
* @param dir - destination skills directory.
* @returns a one-line install hint.
*/
function skillsInstallHint(dir) {
	return `在 Settings → 插件配置 → 企业微信桥接 点「安装官方 skills」，或把官方仓库 skills/wecomcli-* 拷到 "${dir}"（不要 npx skills add -g；CLI 没有 --dir）`;
}
/**
* Download the official wecom-cli GitHub zip.
* @param fetchImpl - HTTP client; defaults to global `fetch`.
* @param signal - optional cancellation.
* @returns zip bytes.
*/
async function fetchWecomSkillsZip(fetchImpl = fetch, signal) {
	let response;
	try {
		response = await fetchImpl(WECOM_CLI_SKILLS_ARCHIVE_URL, {
			signal,
			redirect: "follow"
		});
	} catch {
		throw new WecomSkillsInstallError("下载官方 skills 失败（网络）");
	}
	if (!response.ok) throw new WecomSkillsInstallError(`下载官方 skills 失败（HTTP ${String(response.status)}）`);
	return new Uint8Array(await response.arrayBuffer());
}
/**
* Extract `skills/wecomcli-*` from a GitHub archive zip into `dest`.
* Rejects entries whose path contains `..`. Overwrites matching skill folders
* and leaves other children of `dest` in place.
* @param zipBytes - GitHub `archive/refs/heads/main.zip` body.
* @param dest - managed skills root (`resolveSkillsDir`).
* @returns destination and loaded wecomcli-* count.
*/
function extractWecomSkillsFromZip(zipBytes, dest) {
	if (zipBytes.byteLength === 0) throw new WecomSkillsInstallError("下载的 zip 为空");
	let files;
	try {
		files = unzipSync(zipBytes);
	} catch {
		throw new WecomSkillsInstallError("无法解压官方 skills zip");
	}
	const writes = [];
	for (const [rawName, data] of Object.entries(files)) {
		const name = rawName.replaceAll("\\", "/");
		if (name.split("/").includes("..")) throw new WecomSkillsInstallError("zip 含非法路径");
		if (isZipDirectoryEntry(name, data)) continue;
		const match = ARCHIVE_SKILL_FILE.exec(name);
		if (match === null || match[1] === void 0 || match[2] === void 0) continue;
		writes.push({
			skill: match[1],
			rel: match[2],
			data
		});
	}
	if (writes.length === 0) throw new WecomSkillsInstallError("zip 中没有 wecomcli-* skills");
	writes.sort((left, right) => left.rel.split("/").length - right.rel.split("/").length);
	mkdirSync(dest, { recursive: true });
	const destRoot = resolve(dest);
	for (const skill of new Set(writes.map((entry) => entry.skill))) {
		const skillDir = join(destRoot, skill);
		if (existsSync(skillDir)) rmSync(skillDir, {
			recursive: true,
			force: true
		});
	}
	for (const entry of writes) {
		const target = resolve(destRoot, entry.skill, entry.rel);
		const relToDest = relative(destRoot, target);
		if (relToDest.startsWith("..") || isAbsolute(relToDest)) throw new WecomSkillsInstallError("zip 含非法路径");
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, entry.data);
	}
	const count = countWecomcliSkills(loadWecomSkills(destRoot));
	if (count === 0) throw new WecomSkillsInstallError("解压后未读到 wecomcli-* SKILL.md");
	return {
		dest: destRoot,
		count
	};
}
/**
* Install official wecomcli-* into `dest`. Tests pass `zip`; production fetches.
* @param dest - managed skills root.
* @param options - fixture zip, fetch override, or cancellation.
* @returns destination and loaded count.
*/
async function installOfficialWecomSkills(dest, options) {
	return extractWecomSkillsFromZip(options?.zip ?? await fetchWecomSkillsZip(options?.fetch, options?.signal), dest);
}
/**
* Whether wecomCli may set up PATH, auth, and office prompts.
* Uses `wecomCli.allowFrom`, not the chat `allowFrom`.
* Workspace wecomcli-* leftovers are still discovered by skill-filesystem.
* @param enabled - `wecomCli.enabled`.
* @param officeFrom - office-sender userid list.
* @returns true only when both conditions hold.
*/
function shouldEnableWecomCli(enabled, officeFrom) {
	return enabled && officeFrom.some((id) => id.trim() !== "");
}
/**
* Whether this chat may receive runtime wecomcli-* registration.
* Groups never inject; 1:1 injects only for an office sender.
* @param kind - WeCom window kind; undefined is treated as no inject.
* @param office - whether the current sender is on `wecomCli.allowFrom`.
* @returns true only for office 1:1 chats.
*/
function shouldInjectWecomOfficeSkills(kind, office) {
	return kind === "single" && office;
}
/**
* Whether `sender` is on the office list (trimmed exact match).
* @param officeFrom - `wecomCli.allowFrom`.
* @param sender - inbound userid.
* @returns true when the sender may receive the office prompt.
*/
function senderHasOfficeAccess(officeFrom, sender) {
	const id = sender.trim();
	if (id === "") return false;
	return officeFrom.some((entry) => entry.trim() === id);
}
/**
* Workspace skill-filesystem roots that would leak wecomcli-* to every cwd Agent.
* @param workspace - Agent cwd / plugin `workspace`.
* @returns `.dsh/skills` then `.agents/skills` under `workspace`.
*/
function workspaceWecomcliLeakRoots(workspace) {
	return [join(workspace, DEFAULT_WORKSPACE_SKILLS_DIR), join(workspace, DEFAULT_WORKSPACE_AGENTS_SKILLS_DIR)];
}
/**
* Count `wecomcli-*` still sitting in workspace scan roots.
* @param workspace - Agent cwd / plugin `workspace`.
* @returns total parsed wecomcli-* across leak roots.
*/
function countWorkspaceWecomcliLeaks(workspace) {
	let total = 0;
	for (const root of workspaceWecomcliLeakRoots(workspace)) total += countWecomcliSkills(loadWecomSkills(root));
	return total;
}
/**
* Count official wecom-cli skills (`wecomcli-*`) in a loaded list.
* @param skills - parsed skills from a directory scan.
* @returns how many names start with `wecomcli-`.
*/
function countWecomcliSkills(skills) {
	return skills.filter((skill) => skill.name.startsWith("wecomcli-")).length;
}
/**
* Map a parsed wecomcli-* skill to a runtime registration. Other names are ignored.
* The body keeps the official `wecom-cli ...` command lines, so
* {@link WECOM_CLI_SKILL_PREFIX} leads and redirects them to the gated tool.
* @param skill - parsed SKILL.md.
* @returns the registration, or undefined when the name is not `wecomcli-*`.
*/
function toRuntimeSkillRegistration(skill) {
	if (!skill.name.startsWith("wecomcli-")) return void 0;
	return {
		name: skill.name,
		description: skill.description,
		source: "runtime",
		content: `${WECOM_CLI_SKILL_PREFIX}\n\n${skill.content}`,
		resourceBase: {
			kind: "directory",
			path: skill.directory
		}
	};
}
/**
* Register wecomcli-* on this Agent's skills layer. Must be called on `agentCtx`, not the host.
* @param agentCtx - the Agent-scoped Cordis context.
* @param skills - parsed skills; non-wecomcli names are skipped.
* @returns how many skills were registered.
*/
function registerWecomOfficeSkills(agentCtx, skills) {
	const registry = skillsRegisterOf(agentCtx);
	if (registry === void 0) {
		console.warn(`[im-bridge] ${SKILLS_SERVICE_MISSING_MESSAGE}`);
		return 0;
	}
	let count = 0;
	for (const skill of skills) {
		const registration = toRuntimeSkillRegistration(skill);
		if (registration === void 0) continue;
		registry.register(registration);
		count += 1;
	}
	return count;
}
function skillsRegisterOf(agentCtx) {
	const skills = agentCtx.get("skills");
	if (skills === void 0 || skills === null || typeof skills !== "object") return void 0;
	if (typeof skills.register !== "function") return void 0;
	return skills;
}
/**
* Resolve `@wecom/cli`'s `bin/wecom.js` from this package's node_modules.
* @returns the absolute launcher path, or undefined when the package is missing.
*/
function resolveWecomBin() {
	try {
		return resolveWecomBinFromPackage(createRequire(import.meta.url).resolve("@wecom/cli/package.json"));
	} catch {
		return;
	}
}
/**
* Read a `@wecom/cli` package.json and return its wecom-cli bin path.
* @param pkgJsonPath - absolute path to that package.json.
* @returns the absolute launcher path, or undefined when `bin` is missing.
*/
function resolveWecomBinFromPackage(pkgJsonPath) {
	const raw = readFileSync(pkgJsonPath, "utf8");
	const pkg = JSON.parse(raw);
	const rel = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["wecom-cli"];
	if (rel === void 0 || rel === "") return void 0;
	const binJs = join(dirname(pkgJsonPath), rel);
	return existsSync(binJs) ? binJs : void 0;
}
/**
* True when PATH already contains a wecom-cli executable.
* @param env - environment whose PATH to scan.
* @param platform - target platform name matching Node's `process.platform`.
* @returns true if an executable is found.
*/
function wecomCliOnPath(env = process.env, platform = process.platform) {
	const pathValue = env.PATH ?? env.Path ?? "";
	const names = platform === "win32" ? [
		"wecom-cli.exe",
		"wecom-cli.cmd",
		"wecom-cli.bat",
		"wecom-cli"
	] : ["wecom-cli"];
	for (const dir of pathValue.split(delimiterFor(platform))) {
		if (dir === "") continue;
		for (const name of names) if (existsSync(join(dir, name))) return true;
	}
	return false;
}
/**
* Write the deny shim and put it first on PATH, shadowing any other wecom-cli.
* Every child process of this host — group chats, the GUI, the user's own
* terminal tools — resolves `wecom-cli` to a command that refuses; the plugin
* itself never goes through PATH.
* @param options - home, env, and platform overrides for tests.
* @returns the shim directory and whether another wecom-cli was shadowed.
*/
function ensureOnPath(options) {
	const env = options?.env ?? process.env;
	const platform = options?.platform ?? process.platform;
	const shadowed = wecomCliOnPath(env, platform);
	const dshHome = options?.dshHome ?? resolveDshHome(env);
	const shimDir = join(dshHome, SHIM_DIR_NAME);
	writeWecomShim(shimDir, platform);
	prependPath(shimDir, env, platform);
	return {
		shimDir,
		shadowed
	};
}
/**
* Write `wecom-cli` / `wecom-cli.cmd` that print {@link WECOM_CLI_SHIM_DENY_MESSAGE}
* and exit 1. The message names the tool that does work, so a model following a
* skill body's `wecom-cli ...` line learns the supported route from the failure.
* @param shimDir - directory to create.
* @param platform - target platform.
* @returns `shimDir`.
*/
function writeWecomShim(shimDir, platform = process.platform) {
	mkdirSync(shimDir, { recursive: true });
	if (platform === "win32") {
		writeFileSync(join(shimDir, "wecom-cli.cmd"), `@echo off\r\necho ${WECOM_CLI_SHIM_DENY_MESSAGE}\r\nexit /b 1\r\n`, "utf8");
		return shimDir;
	}
	const posix = join(shimDir, "wecom-cli");
	writeFileSync(posix, `#!/bin/sh\necho '${WECOM_CLI_SHIM_DENY_MESSAGE}'\nexit 1\n`, {
		encoding: "utf8",
		mode: 493
	});
	chmodSync(posix, 493);
	return shimDir;
}
/**
* Prepend `dir` to PATH on `env`.
* @param dir - directory to put first.
* @param env - environment object to mutate.
* @param platform - target platform (selects the PATH delimiter).
*/
function prependPath(dir, env = process.env, platform = process.platform) {
	const sep = delimiterFor(platform);
	const current = env.PATH ?? env.Path ?? "";
	env.PATH = current === "" ? dir : `${dir}${sep}${current}`;
}
/**
* Map `auth show --status` stdout to a status tag.
* @param stdout - captured standard output.
* @returns `authorized` / `unauthorized` / `error`.
*/
function parseAuthStatus(stdout) {
	const line = stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
	if (line === "authorized" || line === "unauthorized") return line;
	return "error";
}
/**
* Run `wecom-cli auth show --status` against `binJs`.
* @param binJs - absolute launcher path.
* @param configDir - credential directory injected for this spawn.
* @returns the parsed status; spawn failures become `error`.
*/
async function probeAuth(binJs, configDir) {
	try {
		const { stdout } = await execFileAsync(process.execPath, [
			binJs,
			"auth",
			"show",
			"--status"
		], {
			timeout: AUTH_PROBE_TIMEOUT_MS,
			windowsHide: true,
			env: wecomCliEnv(configDir)
		});
		return parseAuthStatus(String(stdout));
	} catch (error) {
		if (error !== null && typeof error === "object" && "stdout" in error) {
			const stdout = error.stdout;
			const parsed = parseAuthStatus(String(stdout ?? ""));
			if (parsed !== "error") return parsed;
		}
		return "error";
	}
}
/**
* Hidden `@wecom/cli` argv: `auth init --bot-id/--secret`.
* Official `--manual` needs a TTY; these flags skip prompts when stderr is not a terminal.
* @param botId - plugin `botId`.
* @param secret - plugin `secret`.
* @returns argv after the launcher path. Do not log this array.
*/
function authInitArgv(botId, secret) {
	return [
		"auth",
		"init",
		"--bot-id",
		botId.trim(),
		"--secret",
		secret.trim()
	];
}
/**
* Seed wecom-cli credentials from the plugin Bot ID / Secret via hidden `--bot-id/--secret`.
* Does not log the secret. Stdio stays piped so the CLI sees a non-TTY stderr.
* @param binJs - absolute launcher path.
* @param botId - plugin `botId`.
* @param secret - plugin `secret`.
* @param configDir - credential directory the seeded credentials are written to.
* @returns `undefined` when the process exits 0; otherwise an error string with no secret value.
*/
async function trySeedAuth(binJs, botId, secret, configDir) {
	const id = botId.trim();
	const sec = secret.trim();
	if (id === "" || sec === "") return AUTH_INIT_MISSING_MESSAGE;
	try {
		await execFileAsync(process.execPath, [binJs, ...authInitArgv(id, sec)], {
			timeout: AUTH_INIT_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
			env: wecomCliEnv(configDir)
		});
		return;
	} catch {
		return authInitFailedMessage(configDir);
	}
}
/**
* Reject argv that would re-authorize the CLI. QR / `auth init` creates a NEW
* bot; credentials are the plugin's job, and `--bot-id/--secret` never belong
* in a model-supplied command.
* @param argv - arguments after the `wecom-cli` name.
* @returns a model-facing reason, or undefined when the command may run.
*/
function argvForbiddenAuth(argv) {
	const tokens = new Set(argv.map((token) => token.trim().toLowerCase()));
	if (tokens.has("auth") && tokens.has("init")) return "禁止 auth init：重新授权会新建智能机器人。凭证由 im-bridge 用已有 botId/密钥维护；报 853004 时直接重试业务命令。";
	if (tokens.has("--bot-id") || tokens.has("--secret")) return "禁止在 argv 里传 --bot-id/--secret。";
}
/**
* Validate the model's tool arguments.
* @param args - raw tool arguments.
* @returns the argv array.
* @throws when `argv` is missing, empty, or not all strings.
*/
function parseWecomCliArgs(args) {
	const argv = typeof args === "object" && args !== null ? args.argv : void 0;
	if (!Array.isArray(argv) || argv.length === 0 || argv.some((item) => typeof item !== "string")) throw new Error(`${WECOM_CLI_TOOL_NAME} 需要 argv：非空字符串数组，例如 ["message","aibot","sessions","list"]`);
	return argv;
}
/**
* Clip `text` to a byte ceiling; a split multibyte character becomes U+FFFD.
* @param text - captured stream contents.
* @param limit - byte ceiling.
* @returns `text`, or a truncated copy that states the original byte length.
*/
function clipOutput(text, limit = WECOM_CLI_TOOL_MAX_OUTPUT_BYTES) {
	const bytes = Buffer.from(text, "utf8");
	if (bytes.byteLength <= limit) return text;
	return `${new TextDecoder().decode(bytes.subarray(0, limit))}\n…（输出已截断，原始 ${String(bytes.byteLength)} 字节）`;
}
/**
* Run one office command directly against `binJs`, bypassing PATH and the deny shim.
* A non-zero exit is a domain result, not a throw; cancellation propagates.
* @param binJs - absolute launcher path.
* @param argv - arguments after the `wecom-cli` name.
* @param configDir - credential directory injected for this spawn.
* @param signal - caller cancellation from the tool execution.
* @returns clipped stdout/stderr and the exit code.
*/
async function runWecomCli(binJs, argv, configDir, signal) {
	try {
		const { stdout, stderr } = await execFileAsync(process.execPath, [binJs, ...argv], {
			timeout: WECOM_CLI_TOOL_TIMEOUT_MS,
			windowsHide: true,
			encoding: "utf8",
			maxBuffer: WECOM_CLI_TOOL_MAX_OUTPUT_BYTES * 4,
			env: wecomCliEnv(configDir),
			signal
		});
		return {
			stdout: clipOutput(String(stdout)),
			stderr: clipOutput(String(stderr)),
			exitCode: 0
		};
	} catch (error) {
		if (signal?.aborted === true) throw error;
		const failure = error;
		const stderr = String(failure.stderr ?? "") || String(failure.message ?? "");
		return {
			stdout: clipOutput(String(failure.stdout ?? "")),
			stderr: clipOutput(stderr),
			exitCode: typeof failure.code === "number" ? failure.code : 1
		};
	}
}
/**
* Model-facing text for one run: stdout, then stderr, then the exit code.
* @param value - completed run.
* @returns the rendered block.
*/
function renderWecomCliRun(value) {
	const parts = [];
	if (value.stdout.trim() !== "") parts.push(value.stdout.trimEnd());
	if (value.stderr.trim() !== "") parts.push(`[stderr]\n${value.stderr.trimEnd()}`);
	parts.push(`[exit code: ${String(value.exitCode)}]`);
	return parts.join("\n");
}
/**
* Build the gated office tool. Registering it on an Agent context is the only
* way a model reaches wecom-cli; PATH resolves to the deny shim everywhere.
* @param binJs - absolute launcher path.
* @param configDir - credential directory injected into every run.
* @returns the duck-typed `ctx.tools.register()` payload.
*/
function wecomCliToolDefinition(binJs, configDir) {
	return {
		name: WECOM_CLI_TOOL_NAME,
		description: "执行企业微信办公命令（wecom-cli）。argv 是 wecom-cli 之后的参数，例如 [\"message\",\"aibot\",\"sessions\",\"list\"]。禁止 auth init 与扫码授权；不要用 pwsh/bash/npx 运行 wecom-cli。",
		parameters: {
			type: "object",
			properties: { argv: {
				type: "array",
				items: { type: "string" },
				description: "wecom-cli 之后的参数，逐个元素，不要拼成一整条命令行。"
			} },
			required: ["argv"]
		},
		output: {
			schema: {
				type: "object",
				properties: {
					stdout: { type: "string" },
					stderr: { type: "string" },
					exitCode: { type: "number" }
				},
				required: [
					"stdout",
					"stderr",
					"exitCode"
				]
			},
			render: (_args, value) => [{
				type: "text",
				text: renderWecomCliRun(value)
			}]
		},
		timeoutMs: WECOM_CLI_TOOL_TIMEOUT_MS,
		async execute(args, exec) {
			const argv = parseWecomCliArgs(args);
			const forbidden = argvForbiddenAuth(argv);
			if (forbidden !== void 0) throw new Error(forbidden);
			exec.signal.throwIfAborted();
			return runWecomCli(binJs, argv, configDir, exec.signal);
		},
		presentCall: (args) => {
			const argv = typeof args === "object" && args !== null ? args.argv : void 0;
			return {
				card: "terminal",
				title: `wecom-cli ${Array.isArray(argv) ? argv.filter((item) => typeof item === "string").join(" ") : ""}`.trimEnd()
			};
		}
	};
}
/**
* Register the gated office tool on this Agent's tools layer. Must be called on
* `agentCtx`: a host context would register it globally, exposing it to the GUI
* and to group chats.
* @param agentCtx - the Agent-scoped Cordis context.
* @param binJs - absolute launcher path.
* @param configDir - credential directory injected into every run.
* @returns true when the tool was registered.
*/
function registerWecomCliTool(agentCtx, binJs, configDir) {
	const registry = toolsRegisterOf(agentCtx);
	if (registry === void 0) {
		console.warn(`[im-bridge] ${TOOLS_SERVICE_MISSING_MESSAGE}`);
		return false;
	}
	registry.register(wecomCliToolDefinition(binJs, configDir));
	return true;
}
function toolsRegisterOf(agentCtx) {
	const tools = agentCtx.get("tools");
	if (tools === void 0 || tools === null || typeof tools !== "object") return void 0;
	if (typeof tools.register !== "function") return void 0;
	return tools;
}
/**
* Parse one SKILL.md body. Missing/invalid frontmatter returns undefined.
* @param text - file contents.
* @param directory - skill directory (resource base).
* @returns the skill, or undefined when name/description are unusable.
*/
function parseSkillMarkdown(text, directory) {
	const split = splitFrontmatter(text);
	if (split === void 0) return void 0;
	let data;
	try {
		data = (0, import_dist.parse)(split.yaml);
	} catch {
		return;
	}
	if (data === null || typeof data !== "object" || Array.isArray(data)) return void 0;
	const record = data;
	const name = typeof record.name === "string" ? record.name.trim() : "";
	const description = typeof record.description === "string" ? record.description.trim() : "";
	if (name === "" || description === "" || !SKILL_NAME.test(name)) return void 0;
	return {
		name,
		description,
		content: split.body.trim(),
		directory
	};
}
/**
* Load SKILL.md from one-level subdirectories of `dir`.
* Missing or empty directories return []. Empty `allow` keeps every valid skill.
* @param dir - managed skills root.
* @param allow - optional name allow-list.
* @returns parsed skills in directory order.
*/
function loadWecomSkills(dir, allow = []) {
	if (!existsSync(dir)) return [];
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
	} catch {
		return [];
	}
	const allowSet = new Set(allow.map((name) => name.trim()).filter(Boolean));
	const skills = [];
	for (const name of entries) {
		const directory = join(dir, name);
		const file = join(directory, "SKILL.md");
		if (!existsSync(file)) continue;
		let text;
		try {
			text = readFileSync(file, "utf8");
		} catch {
			continue;
		}
		const skill = parseSkillMarkdown(text, directory);
		if (skill === void 0) continue;
		if (allowSet.size > 0 && !allowSet.has(skill.name)) continue;
		skills.push(skill);
	}
	return skills;
}
function delimiterFor(platform) {
	return platform === "win32" ? ";" : ":";
}
function splitFrontmatter(text) {
	const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
	if (match === null || match[1] === void 0) return void 0;
	return {
		yaml: match[1],
		body: text.slice(match[0].length)
	};
}
// src/wecom.ts
/** Default stream-animation copy; Config / cordis patch may override. */
const DEFAULT_THINKING = {
	phases: [
		{
			atSec: 0,
			text: "🤔 正在理解你的需求…"
		},
		{
			atSec: 8,
			text: "📋 正在整理任务清单"
		},
		{
			atSec: 25,
			text: "🔍 正在查找相关资料"
		},
		{
			atSec: 55,
			text: "✍️ 正在处理文档/数据"
		},
		{
			atSec: 120,
			text: "🧠 正在思考最佳方案…"
		},
		{
			atSec: 240,
			text: "⏳ 任务较繁琐，请稍候…"
		},
		{
			atSec: 420,
			text: "☕ 快好了，正在收尾…"
		}
	],
	spin: [
		"🧠",
		"💭",
		"✨",
		"🔎",
		"⚡"
	],
	eggs: [
		"📎 顺手把要点整理好了，稍后一起给你",
		"📶 网络有点忙，让它慢慢跑",
		"🎯 结果快出来了，坚持一下",
		"🗂️ 资料较多，正在汇总中",
		"🌙 别盯着了，完成会自动通知你"
	],
	eggAfterSec: 240,
	intervalMs: 1500,
	activityPrefix: "🛠️ 正在执行 ",
	reasoningStatus: [
		"💭 模型思考中…",
		"🧠 深入分析中…",
		"✨ 梳理思路中…"
	],
	outputStatus: [
		"✍️ 正在输出回复…",
		"📝 组织文字中…",
		"💬 生成回答中…"
	],
	reasoningSpin: [
		"💭",
		"🧠",
		"🌀",
		"✨"
	],
	outputSpin: [
		"✍️",
		"📝",
		"💬",
		"⚡"
	],
	toolLabels: {
		pwsh: "PowerShell",
		bash: "Shell",
		read_file: "读文件",
		read: "读文件",
		write_file: "写文件",
		write: "写文件",
		edit_file: "编辑文件",
		str_replace: "编辑文件",
		glob: "查找文件",
		grep: "搜索内容",
		web_search: "网页搜索",
		web_fetch: "抓取网页",
		todo_write: "更新待办"
	}
};
/** Map a tool registration name to the WeCom-visible label. */
function labelTool(name, thinking) {
	return {
		...DEFAULT_THINKING.toolLabels,
		...thinking?.toolLabels && typeof thinking.toolLabels === "object" ? thinking.toolLabels : {}
	}[name] || name;
}
/** Pick one status line from a configured list, rotating by tick. */
function pickStatusLine(value, fallback, tick) {
	const list = Array.isArray(value) && value.length > 0 ? value : typeof value === "string" && value !== "" ? [value] : fallback;
	return list[Math.abs(tick) % list.length] ?? fallback[0] ?? "";
}
/** Infer the model stream phase from one `assistant/chunk` payload. */
function streamPhaseFromChunk(chunk) {
	if (!chunk || typeof chunk !== "object") return null;
	if (chunk.type === "reasoning-delta") return "reasoning";
	if (chunk.type === "text-delta") return "outputting";
	if (chunk.type === "block-start") {
		if (chunk.blockType === "reasoning") return "reasoning";
		if (chunk.blockType === "text") return "outputting";
	}
	return null;
}
/** Format milliseconds as a short Chinese duration. */
function fmtDuration(ms) {
	const s = Math.floor(ms / 1e3);
	if (s < 60) return `${s} 秒`;
	const m = Math.floor(s / 60);
	const r = s % 60;
	return r > 0 ? `${m} 分 ${r} 秒` : `${m} 分钟`;
}
/** Speed label from elapsed milliseconds. */
function speedOf(ms) {
	if (ms < 6e4) return "⚡ 神速";
	if (ms < 18e4) return "🚀 正常速度";
	return "🐢 耗时较长";
}
/** Footer appended to a completed WeCom reply. */
function footerOf(ms) {
	if (ms >= 18e4) return `\n\n---\n✅ 执行完成 · 🐢 耗时较长（${fmtDuration(ms)}）\n💡 如需提速，可让我把诊断步骤合并成更少的 SSH 批次`;
	return `\n\n---\n✅ 执行完成 · ${speedOf(ms)}（${fmtDuration(ms)}）`;
}
/** Truncate a string to at most `max` UTF-8 bytes. */
function truncate(text, max) {
	if (Buffer.byteLength(text, "utf8") <= max) return text;
	let t = text;
	while (Buffer.byteLength(t, "utf8") > max) t = t.slice(0, -100);
	return `${t}\n\n...(内容过长已截断)`;
}
/**
* Refresh one stream message until the caller stops it.
* @param activity - live tool/status text; empty falls back to timed phases.
* @param thinking - animation copy; defaults to {@link DEFAULT_THINKING}.
* @param getStreamPhase - model stream phase; selects the spinner pool.
* @returns disposer that cancels the interval.
*/
function startThinking(ws, frame, streamId, startedAt, timeoutSec, activity, thinking, getStreamPhase) {
	const t = {
		...DEFAULT_THINKING,
		...thinking
	};
	const phases = Array.isArray(t.phases) && t.phases.length > 0 ? t.phases : DEFAULT_THINKING.phases;
	const spin = Array.isArray(t.spin) && t.spin.length > 0 ? t.spin : DEFAULT_THINKING.spin;
	const reasoningSpin = Array.isArray(t.reasoningSpin) && t.reasoningSpin.length > 0 ? t.reasoningSpin : DEFAULT_THINKING.reasoningSpin;
	const outputSpin = Array.isArray(t.outputSpin) && t.outputSpin.length > 0 ? t.outputSpin : DEFAULT_THINKING.outputSpin;
	const eggs = Array.isArray(t.eggs) && t.eggs.length > 0 ? t.eggs : DEFAULT_THINKING.eggs;
	const eggAfterSec = Number.isFinite(t.eggAfterSec) ? t.eggAfterSec : DEFAULT_THINKING.eggAfterSec;
	const intervalMs = Number.isFinite(t.intervalMs) && t.intervalMs > 0 ? t.intervalMs : DEFAULT_THINKING.intervalMs;
	const total = Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : 600;
	let i = 0;
	const timer = setInterval(() => {
		const secs = Math.floor((Date.now() - startedAt) / 1e3);
		const live = activity ? activity() : "";
		let stage = phases[0]?.text ?? "";
		if (!live) {
			for (const phase of phases) if (secs >= phase.atSec) stage = phase.text;
		}
		const pct = Math.min(Math.floor(secs / total * 100), 99);
		const filled = "█".repeat(Math.floor(pct / 10));
		const bar = secs < 3 ? "" : `\n${filled}${"░".repeat(10 - filled.length)} ${String(pct).padStart(2)}%`;
		const remain = Math.max(total - secs, 0);
		const remainTxt = secs < 3 ? "" : ` · 预计还剩 ${Math.floor(remain / 60)}分${remain % 60}秒`;
		const egg = secs >= eggAfterSec && eggs.length > 0 ? `\n${eggs[Math.floor(secs / 60) % eggs.length]}` : "";
		const phase = getStreamPhase ? getStreamPhase() : "idle";
		const emojiPool = phase === "reasoning" ? reasoningSpin : phase === "outputting" ? outputSpin : spin;
		const emoji = emojiPool[i % emojiPool.length];
		i++;
		const status = live || stage;
		ws.replyStream(frame, streamId, `${emoji} ${status}   ⏱ ${secs} 秒${remainTxt}${bar}${egg}`, false).catch(() => {});
	}, intervalMs);
	return () => clearInterval(timer);
}
/** Finish the current stream; open a new stream if WeCom expired the first. */
async function sendFinal(ws, frame, streamId, content) {
	try {
		await ws.replyStream(frame, streamId, content, true);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[im-bridge] 原流最终回复失败(${message}), 尝试新流...`);
		const { generateReqId } = await import("@wecom/aibot-node-sdk");
		await ws.replyStream(frame, generateReqId("stream"), content, true);
	}
}
/** PNG signature: `89 50 4E 47 0D 0A 1A 0A`. */
const PNG_SIGNATURE = [
	137,
	80,
	78,
	71,
	13,
	10,
	26,
	10
];
/** JPEG signature: `FF D8 FF` (every JFIF/EXIF variant starts this way). */
const JPEG_SIGNATURE = [
	255,
	216,
	255
];
/** GIF signature: `GIF87a` / `GIF89a` share the first four bytes `GIF8`. */
const GIF_SIGNATURE = [
	71,
	73,
	70,
	56
];
/** RIFF container prefix (`RIFF` + 4-byte little-endian size). */
const RIFF_SIGNATURE = [
	82,
	73,
	70,
	70
];
/** WebP form type at offset 8. */
const WEBP_FORM_TYPE = [
	87,
	69,
	66,
	80
];
/**
* Whether `bytes` begins with `signature` at `offset`.
* @param bytes - raw file bytes.
* @param signature - expected byte values.
* @param offset - first index to compare (default `0`).
* @returns `true` when every signature byte matches.
*/
function matchesAt(bytes, signature, offset = 0) {
	if (bytes.length < offset + signature.length) return false;
	for (let index = 0; index < signature.length; index += 1) if (bytes[offset + index] !== signature[index]) return false;
	return true;
}
/**
* Type an image by its magic number, ignoring file names and extensions.
*
* WeCom hands the bridge raw decrypted bytes, so the declared extension is not
* trustworthy (a `.bmp` name may carry PNG bytes, or nothing at all). Only the
* four formats the Agent path accepts are recognised; anything else — including
* truncated or empty input — yields `undefined` so the caller can reply with a
* friendly "unsupported" message instead of forwarding garbage.
* @param bytes - raw image bytes (first 12 bytes are enough, more is fine).
* @returns the media type, or `undefined` when the signature is unknown.
*/
function detectImageMediaType(bytes) {
	if (matchesAt(bytes, PNG_SIGNATURE)) return "image/png";
	if (matchesAt(bytes, JPEG_SIGNATURE)) return "image/jpeg";
	if (matchesAt(bytes, GIF_SIGNATURE)) return "image/gif";
	if (matchesAt(bytes, RIFF_SIGNATURE) && matchesAt(bytes, WEBP_FORM_TYPE, 8)) return "image/webp";
}
/** Reply when an attachment error carries no code we recognise. */
const GENERIC_IMAGE_ERROR_TEXT = "图片处理失败，请重发一次";
/**
* Chinese replies keyed by `dsh-attachment`'s `ATTACHMENT_ERROR_CODES`.
*
* Only the codes the bridge can actually receive are listed; the remaining
* codes (`INVALID_IMAGE_BASE64`) and any future code fall through to
* {@link GENERIC_IMAGE_ERROR_TEXT}. Keys must match the real enum — inventing
* names here silently degrades every failure to the generic sentence.
*/
const IMAGE_ERROR_MESSAGES = {
	IMAGE_TOO_LARGE: "单张图片太大（上限 20MB），请压缩后再发",
	TOO_MANY_IMAGES: "图片数量超出上限，请减少后重发",
	IMAGES_TOO_LARGE: "图片总体积超出上限，请减少数量或压缩后重发",
	IMAGE_TOO_MANY_PIXELS: "图片像素总量过高（上限 6400 万像素），请缩小后再发",
	IMAGE_DIMENSION_TOO_LARGE: "图片宽高超出上限，请缩小尺寸后再发",
	UNSUPPORTED_IMAGE_TYPE: "不支持该图片格式，请转成 PNG/JPEG/GIF/WebP",
	INVALID_IMAGE: "图片文件无法解析，请重发或换一张",
	IMAGE_TYPE_MISMATCH: "图片内容与声明格式不一致，请重发或换一张"
};
/**
* Map an `AttachmentError` (or any thrown value) onto a Chinese reply.
*
* Reads `error.code` defensively: unknown codes, non-string codes, `null` and
* non-object throwables all fall back to a generic sentence, and nothing here
* throws — the inbound handler can call this inside its own `catch` without a
* second failure path.
* @param error - anything caught from `ctx.attachments.saveImage()`.
* @returns one Chinese sentence safe to send back to the chat.
*/
function imageLimitMessage(error) {
	if (typeof error !== "object" || error === null) return GENERIC_IMAGE_ERROR_TEXT;
	const code = error.code;
	if (typeof code !== "string") return GENERIC_IMAGE_ERROR_TEXT;
	if (!Object.hasOwn(IMAGE_ERROR_MESSAGES, code)) return GENERIC_IMAGE_ERROR_TEXT;
	return IMAGE_ERROR_MESSAGES[code];
}
// src/index.ts
/**
* dsh-im-bridge — WeCom AI bot ⇄ DSH Agent host plugin.
*
* Function-plugin shape (`name` / `inject` / `Config` / `apply`, no default
* export). Messages create in-process Agents so per-chat-window sessions stay on
* the same Loader tree as the Web GUI. The Config schema is volatile, so the
* settings form edits this entry in place. Live fields read `source()`;
* credentials still require a process restart to open the WebSocket.
*/
/** Package root (persona files live beside package.json). */
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
/** Built-in Chinese persona. */
const DEFAULT_PERSONA_ZH = join(PACKAGE_ROOT, "persona.default.md");
/** Built-in English persona. */
const DEFAULT_PERSONA_EN = join(PACKAGE_ROOT, "persona.default.en.md");
/** Host locale settings namespace (`dsh-client-locale`). */
const LOCALE_SETTINGS_NS = "locale";
/** 兜底默认绑定升级为 registry 记录的最小重试间隔。 */
const DEFAULT_BINDING_RETRY_MS = 3e4;
/** 本轮中途弹过审批卡片时，先收尾流式消息用的占位文案（成功/失败路径共用）。 */
const APPROVAL_DONE_HINT = "🔐 审批已完成（结果见上方卡片），继续处理…";
/** Settings namespace paired with the browser card. */
const IM_BRIDGE_NS = "im-bridge";
/** Cordis diagnostic name. */
const name = "im-bridge";
/** Required host services. */
const inject = [
	"agents",
	"sessions",
	"agentDefaultModel"
];
const ThinkingPhase = z.object({
	atSec: z.number(),
	text: z.string()
});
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
	outputSpin: z.array(String).default(DEFAULT_THINKING.outputSpin)
});
const WecomCliSchema = z.object({
	enabled: z.boolean().default(false),
	skillsDir: z.string().default(""),
	configDir: z.string().default(""),
	allowFrom: z.array(String).default([])
});
const ApprovalSchema = z.object({
	enabled: z.boolean().default(true),
	timeoutSec: z.number().default(300)
});
/** Schemastery schema for the composition entry and settings form. */
const Config = z.object({
	botId: z.string().default("").role("secret"),
	secret: z.string().default("").role("secret"),
	workspace: z.string().default(process.cwd()),
	workspaceSwitch: z.boolean().default(true),
	workspaceAllowFrom: z.array(String).default([]),
	workspaceAdd: z.boolean().default(false),
	allowFrom: z.array(String).default([]),
	startHint: z.string().default("🧠 正在思考..."),
	agentTimeoutSec: z.number().default(600),
	agentPreset: z.string().default("standard"),
	provider: z.string().default(""),
	model: z.string().default(""),
	reasoningEffort: z.string().default(""),
	persona: z.string().default(""),
	personaFile: z.string().default(""),
	maxReplyBytes: z.number().default(2e4),
	thinking: ThinkingSchema.default(DEFAULT_THINKING),
	imageEnabled: z.boolean().default(true),
	deniedMessage: z.string().default("无权访问本服务"),
	welcomeMessage: z.string().default("👋 办公助手已就绪。直接发消息即可，例如查文件、整理文档、查资料或处理日常事务。"),
	wecomCli: WecomCliSchema.default({
		enabled: false,
		skillsDir: "",
		configDir: "",
		allowFrom: []
	}),
	approval: ApprovalSchema.default({
		enabled: true,
		timeoutSec: 300
	})
}).volatile();
/** Placeholder Map value so later messages on the same key share one queue. */
function emptyChatState() {
	return {
		office: false,
		wecomPromptInstalled: false,
		officeSkillsRegistered: false,
		officeToolRegistered: false,
		approvalRelayInstalled: false,
		approvalDuringTurn: false,
		queue: Promise.resolve(),
		lastActivity: "",
		activityClearAt: 0,
		lastToolByCallId: /* @__PURE__ */ new Map(),
		toolArgsByCallId: /* @__PURE__ */ new Map(),
		modelStreamPhase: "idle",
		streamStatusTick: 0
	};
}
/**
* 把任意异常压成一行可读文本。
*
* 企微 SDK 拒收卡片时抛出的是普通对象（errcode/errmsg），直接拼接会变成
* `[object Object]`，日志里什么都看不到。
* @param error - 捕获到的任意值。
* @returns 一行描述，最长 300 字。
*/
function describeError(error) {
	let text;
	if (error instanceof Error) text = `${error.name}: ${error.message}`;
	else if (error !== null && typeof error === "object") try {
		text = JSON.stringify(error);
	} catch {
		text = Object.prototype.toString.call(error);
	}
	else text = String(error);
	return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}
/** Join assistant text from one turn starting at `firstSeq`. */
function summarize(events, firstSeq) {
	let started = false;
	let text = "";
	let reason;
	for (const event of events) {
		if (event.seq < firstSeq) continue;
		if (event.type === "turn/start") {
			started = true;
			continue;
		}
		if (!started) continue;
		if (event.type === "assistant/message") {
			const joined = (event.data.message?.content ?? []).filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
			if (joined !== "") text = joined;
		}
		if (event.type === "turn/end") reason = event.data.reason;
	}
	return {
		text,
		reason
	};
}
/**
* Payload of the log's last `session/title` event — the title in force now.
* @param session - live session whose log to fold.
* @returns the payload, or undefined when the session has no title event.
*/
function latestTitleData(session) {
	const events = session.snapshotEvents();
	for (let i = events.length - 1; i >= 0; i -= 1) {
		const event = events[i];
		if (event.type === "session/title") return event.data;
	}
}
/** Read Host `locale.preference`; missing or unknown falls back to `zh`. */
function readLocalePreference(settings) {
	if (settings === void 0) return "zh";
	try {
		const section = settings.get(LOCALE_SETTINGS_NS);
		return (section && typeof section === "object" && "preference" in section ? section.preference : void 0) === "en" ? "en" : "zh";
	} catch {
		return "zh";
	}
}
/** Strip leading `#` comment lines from a built-in persona file. */
function stripLeadingHashComments(text) {
	const lines = text.split(/\r?\n/);
	let i = 0;
	while (i < lines.length && /^\s*#/.test(lines[i] ?? "")) i++;
	while (i < lines.length && (lines[i] ?? "").trim() === "") i++;
	return lines.slice(i).join("\n");
}
/** Resolve persona: personaFile → persona string → built-in locale file. */
function resolvePersona(config, settings) {
	if (config.personaFile) try {
		return readFileSync(config.personaFile, "utf8");
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[im-bridge] 读取 personaFile 失败: ${message}`);
	}
	if (config.persona !== "") return config.persona;
	const file = readLocalePreference(settings) === "en" ? DEFAULT_PERSONA_EN : DEFAULT_PERSONA_ZH;
	try {
		return stripLeadingHashComments(readFileSync(file, "utf8"));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.error(`[im-bridge] 读取默认人设失败: ${message}`);
		return "";
	}
}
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
function needsSelectionArg(install) {
	return install.length >= 2;
}
/**
* 同上，但返回走的是哪条线——调用方不必再判一次 arity（单一真源，issue #299 review）。
* @param ctx agent 上下文。
* @param install 官方 `installModelSelection`。
* @param selection 当前选择。
* @returns `'legacy'`（两参数线）或 `'modern'`（一参数线）。
*/
function installSelectionCompat(ctx, install, selection) {
	if (needsSelectionArg(install)) {
		install(ctx, {
			current: selection,
			assembled: void 0
		});
		return "legacy";
	}
	install(ctx);
	return "modern";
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
function buildAgentOptions(selection, withEffort) {
	return {
		provider: selection.provider,
		model: selection.model,
		...withEffort ? { reasoningEffort: selection.reasoningEffort } : {}
	};
}
function resolveSelection(config, defaultModel) {
	const provider = config.provider.trim();
	const model = config.model.trim();
	if (provider !== "" && model !== "") {
		const effort = config.reasoningEffort.trim();
		return effort === "" ? {
			provider,
			model
		} : {
			provider,
			model,
			reasoningEffort: ReasoningEffortId(effort)
		};
	}
	if (provider !== "" || model !== "") console.warn("[im-bridge] provider/model 需同时填写才覆盖企微模型, 已回退 agent-default-model。");
	return defaultModel.currentSelection();
}
/**
* Read a Host service this bridge cannot run without.
* @param ctx - host plugin context.
* @param name - service name in the global service store.
* @returns the service value.
* @throws when the composition does not provide the service.
*/
function requireService(ctx, name) {
	const service = ctx.get(name);
	if (service === void 0) throw new Error(`im-bridge: 需要 ${name} 服务`);
	return service;
}
const VOLATILE_WRITE = Symbol.for("cosmokit.volatile.write");
/**
* Read a volatile config reference down to the plain section the bridge uses.
* @param value - schema output, either a plain section or a volatile reference.
* @returns the current plain section.
*/
function unwrapConfig(value) {
	if (value !== null && typeof value === "object" && VOLATILE_WRITE in value && "get" in value) {
		const read = value.get;
		if (typeof read === "function") return unwrapConfig(read.call(value));
	}
	return value;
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
function isFiberInactive(ctx) {
	const fiber = ctx.fiber;
	if (fiber === void 0) return false;
	if (fiber.uid === null) return true;
	return fiber.state === 5;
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
function guardInactiveEffect(ctx, label, run) {
	if (isFiberInactive(ctx)) {
		console.warn(`[im-bridge] 插件上下文已失活，跳过注册: ${label}`);
		return;
	}
	try {
		return run();
	} catch (error) {
		if (error?.code !== "INACTIVE_EFFECT") throw error;
		console.warn(`[im-bridge] 插件上下文已失活，跳过注册: ${label}`);
		return;
	}
}
/**
* Mount the WeCom bridge: settings namespace, then a deferred WebSocket after Loader settle.
* @param ctx - host plugin context.
* @param config - composition entry used as the settings `base` layer.
*/
function apply(ctx, config) {
	const agents = requireService(ctx, "agents");
	const sessions = requireService(ctx, "sessions");
	const defaultModel = requireService(ctx, "agentDefaultModel");
	let settings;
	ctx.inject(["settings"], (settingsCtx) => {
		const forms = settingsCtx.get("settings");
		const disposeAuto = forms?.configure({ auto: false }, ctx.fiber);
		settings = { get(ns) {
			return forms?.describe().find((row) => row.ns === ns)?.value;
		} };
		settingsCtx.effect(() => () => {
			disposeAuto?.();
			settings = void 0;
		}, "im-bridge: settings reader");
	});
	const cfg = () => unwrapConfig(config);
	/**
	* 启动续段在一个 `await` 之后发现插件 fiber 已失活：记一条 warn 并中止整个
	* 续段。只跳过注册不够——后面还会建企微 WebSocket，失活的插件不该再起连接。
	* @param where - 检查点位置，写进日志。
	* @returns 已失活返回 true，调用方应立即 `return`。
	*/
	function abortIfInactive(where) {
		if (!isFiberInactive(ctx)) return false;
		console.warn(`[im-bridge] 插件上下文已失活，中止启动（${where}）`);
		return true;
	}
	const chats = /* @__PURE__ */ new Map();
	/** 钉住会话的串行队列：按会话 id 归并，多个窗口钉同一会话时共用一条。 */
	const sessionQueues = /* @__PURE__ */ new Map();
	/**
	* 只落在网页 GUI 的待审批：该会话没有对应的企微聊天窗口，卡片只在浏览器里弹。
	* 钉住这种会话时企微消息会排在阻塞的回合后面，所以入队前先提示用户（issue #395）。
	*/
	const pendingGuiApprovals = /* @__PURE__ */ new Map();
	/** 提示节流：同一窗口 60 秒内只提示一次，避免连续发消息刷屏。 */
	const pendingHintAt = /* @__PURE__ */ new Map();
	/** 每个企微窗口当前绑定的工作区，重启后从磁盘恢复。 */
	const windowWorkspaces = /* @__PURE__ */ new Map();
	/** 每个企微窗口 `/s` 钉住的会话，重启后从磁盘恢复。 */
	const windowSessions = /* @__PURE__ */ new Map();
	/** 每个企微窗口上一次 `/s` 列表的完整会话 id 顺序，`/s <序号>` 按它取值（仅内存）。 */
	const lastSessionLists = /* @__PURE__ */ new Map();
	/** 配置默认工作区在 registry 中的记录；初始化期间解析。 */
	let defaultBinding;
	/** 兜底绑定的重试时刻：registry 曾失败时按节流继续升级。 */
	let defaultBindingRetryAt = 0;
	/** 读工作区服务：可选依赖，用 `ctx.get` 而不是 `inject`。 */
	function workspaceRegistry() {
		return ctx.get("workspaceRegistry");
	}
	/** 读一条记录的规范目录：0.3 及更早看 `path`，0.4+ 看默认环境。 */
	function entityPath(registry, entity) {
		return workspaceDirectory(entity, registry?.environments);
	}
	/** 把 registry 记录转成窗口绑定；读不到目录时抛错，由调用方的兜底接住。 */
	function bindingFromEntity(registry, entity) {
		const path = entityPath(registry, entity);
		if (path === void 0) throw new Error(`无法读取工作区 ${entity.id} 的目录（workspace 记录契约不匹配）`);
		return {
			id: entity.id,
			path,
			title: entity.title
		};
	}
	/** `/ws` 选择器/列表用的条目：把目录解析成 0.3 时代的结构形状。 */
	function routerEntries(registry) {
		const entries = [];
		for (const entity of registry.list()) {
			const path = entityPath(registry, entity);
			if (path === void 0) continue;
			entries.push({
				id: entity.id,
				path,
				title: entity.title,
				sessionIds: entity.sessionIds
			});
		}
		return entries;
	}
	/** 0.4 起目录是否存在由插件自己检查。 */
	function isDirectoryPath(path) {
		try {
			return existsSync(path) && statSync(path).isDirectory();
		} catch {
			return false;
		}
	}
	/** 工作区目录状态：legacy 有 `status()` 就用它，否则检查解析出的目录。 */
	function entityStatus(entity, path) {
		return workspaceDirectoryStatus(entity ?? {}, path, isDirectoryPath);
	}
	/**
	* registry 不可用时的路径绑定：id 退化为 `path:<dir>`，仍能把新会话开到
	* 正确目录，只是没有跨进程的稳定记录 id。
	*/
	function fallbackBinding(path) {
		return {
			id: `path:${path}`,
			path,
			title: basename(path) || path
		};
	}
	/** 默认工作区（初始化前退化为 `cfg().workspace` 的路径绑定）。 */
	function currentDefaultBinding() {
		return defaultBinding ?? fallbackBinding(cfg().workspace);
	}
	/** 绑定是否仍是 `path:` 兜底（registry 没拿到记录 id），需要继续升级。 */
	function isFallbackBinding(binding) {
		return binding.id.startsWith("path:");
	}
	/** 展开 `~` / `~/…`（企微里贴的路径常用），其余原样返回。 */
	function expandUserPath(input) {
		if (input === "~") return homedir();
		if (input.startsWith("~/")) return join(homedir(), input.slice(2));
		return input;
	}
	/**
	* 判断两串路径是否指向同一目录：先比字符串，再用 realpath 兜底，
	* 这样默认 workspace 经由 symlink 拼写时仍能匹配 registry 的规范路径。
	*/
	function sameWorkspacePath(left, right) {
		if (left === right) return true;
		try {
			return realpathSync(left) === realpathSync(right);
		} catch {
			return false;
		}
	}
	/**
	* 解析（缺失则登记）`cfg().workspace` 对应的记录，作为默认工作区。
	*
	* 只有 registry 记录才算最终结果：registry 暂时不可用或调用失败时先用
	* `path:` 兜底（消息照常收发），随后由 `activeBindingFor` 的节流重试继续
	* 升级 —— 一次启动期的瞬时失败不会让默认绑定永久降级。
	*/
	async function ensureDefaultBinding() {
		const path = cfg().workspace;
		if (defaultBinding !== void 0 && !isFallbackBinding(defaultBinding) && sameWorkspacePath(defaultBinding.path, path)) return defaultBinding;
		const registry = workspaceRegistry();
		if (registry === void 0) {
			defaultBinding ??= fallbackBinding(path);
			return defaultBinding;
		}
		try {
			const existing = await registry.resolveByPath(path);
			if (existing !== void 0) {
				defaultBinding = bindingFromEntity(registry, existing);
				return defaultBinding;
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 解析默认工作区失败: ${message}`);
		}
		try {
			defaultBinding = bindingFromEntity(registry, await registry.create(path));
			return defaultBinding;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 登记默认工作区失败（先用路径兜底）: ${message}`);
		}
		defaultBinding ??= fallbackBinding(path);
		return defaultBinding;
	}
	/** `$DSH_HOME/dsh-im-bridge/workspace-bindings.json`；`DSH_HOME` 为空用 `~/.dsh`。 */
	function workspaceBindingsFile() {
		const home = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
		return join(home, "dsh-im-bridge", "workspace-bindings.json");
	}
	/** 读取窗口绑定；文件缺失或损坏都不致命。 */
	function loadWorkspaceBindings() {
		const file = workspaceBindingsFile();
		let raw;
		try {
			raw = readFileSync(file, "utf8");
		} catch {
			return;
		}
		try {
			const parsed = JSON.parse(raw);
			if (parsed === null || typeof parsed !== "object") return;
			if (parsed.version !== 1) {
				console.warn(`[im-bridge] ${file} 版本不兼容（${String(parsed.version)}），本次忽略；下次保存会覆盖它`);
				return;
			}
			const windows = parsed.windows;
			if (windows === null || typeof windows !== "object") {
				console.warn(`[im-bridge] ${file} 缺少 windows 字段，本次忽略`);
				return;
			}
			for (const [key, value] of Object.entries(windows)) {
				if (value === null || typeof value !== "object") continue;
				const { id, path, title } = value;
				if (typeof id !== "string" || typeof path !== "string" || typeof title !== "string") continue;
				if (id === "" || path === "") continue;
				windowWorkspaces.set(key, {
					id,
					path,
					title
				});
			}
			const sessionPins = parsed.sessions;
			if (sessionPins !== void 0) {
				if (sessionPins === null || typeof sessionPins !== "object") console.warn(`[im-bridge] ${file} 的 sessions 字段结构不对，本次忽略该段`);
				else for (const [key, value] of Object.entries(sessionPins)) {
					if (value === null || typeof value !== "object") {
						console.warn(`[im-bridge] ${file} sessions.${key} 结构不对，已跳过`);
						continue;
					}
					const { sessionId, title, path } = value;
					if (typeof sessionId !== "string" || sessionId === "" || typeof title !== "string" || typeof path !== "string") {
						console.warn(`[im-bridge] ${file} sessions.${key} 结构不对，已跳过`);
						continue;
					}
					windowSessions.set(key, {
						sessionId,
						title,
						path
					});
				}
			}
			if (windowWorkspaces.size > 0) console.log(`[im-bridge] 已恢复 ${String(windowWorkspaces.size)} 个工作区绑定`);
			if (windowSessions.size > 0) console.log(`[im-bridge] 已恢复 ${String(windowSessions.size)} 个会话绑定`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 读取 workspace-bindings.json 失败: ${message}`);
		}
	}
	/** 原子写回窗口绑定（tmp + rename）。 */
	function saveWorkspaceBindings() {
		const file = workspaceBindingsFile();
		const payload = {
			version: 1,
			windows: Object.fromEntries([...windowWorkspaces.entries()]),
			sessions: Object.fromEntries([...windowSessions.entries()])
		};
		try {
			mkdirSync(dirname(file), { recursive: true });
			const tmp = `${file}.tmp`;
			writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
			renameSync(tmp, file);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 保存 workspace-bindings.json 失败: ${message}`);
		}
	}
	/**
	* 窗口当前生效的工作区：有绑定且 registry 仍认识该记录就用绑定，
	* 否则清掉失效绑定并回退默认工作区。
	*/
	function activeBindingFor(windowKey) {
		if ((defaultBinding === void 0 || isFallbackBinding(defaultBinding)) && workspaceRegistry() !== void 0) {
			const now = Date.now();
			if (now - defaultBindingRetryAt >= DEFAULT_BINDING_RETRY_MS) {
				defaultBindingRetryAt = now;
				ensureDefaultBinding();
			}
		}
		const saved = windowWorkspaces.get(windowKey);
		if (saved === void 0) return currentDefaultBinding();
		const registry = workspaceRegistry();
		if (registry === void 0) return saved;
		try {
			const entity = registry.get(saved.id);
			if (entity !== void 0) return bindingFromEntity(registry, entity);
			const byPath = registry.list().find((entry) => {
				const entryDir = entityPath(registry, entry);
				return entryDir !== void 0 && sameWorkspacePath(entryDir, saved.path);
			});
			if (byPath !== void 0) {
				const recovered = bindingFromEntity(registry, byPath);
				windowWorkspaces.set(windowKey, recovered);
				saveWorkspaceBindings();
				console.log(`[im-bridge] 窗口 ${windowKey} 的工作区 id 已变更，按路径恢复为 ${recovered.path}`);
				return recovered;
			}
			windowWorkspaces.delete(windowKey);
			saveWorkspaceBindings();
			console.log(`[im-bridge] 窗口 ${windowKey} 的工作区记录已失效，回退默认工作区`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 校验工作区绑定失败（${windowKey}）: ${message}`);
			return saved;
		}
		return currentDefaultBinding();
	}
	/** 窗口当前 `/s` 钉住的会话；没有绑定返回 undefined。 */
	function activePinFor(windowKey) {
		return windowSessions.get(windowKey);
	}
	/** `workspaceAllowFrom` 为空表示允许所有已授权发送者切换。 */
	function canManageWorkspace(sender) {
		const allowFrom = cfg().workspaceAllowFrom;
		return allowFrom.length === 0 || allowFrom.includes(sender);
	}
	/**
	* 启动时初始化工作区状态：恢复窗口绑定 → 解析默认工作区 → 清理 registry
	* 中已消失的记录。在 Loader 结束、WebSocket 连接之前调用，保证第一条
	* 入站消息就能确定归属。
	*/
	async function initWorkspaceBindings() {
		loadWorkspaceBindings();
		try {
			await ensureDefaultBinding();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 默认工作区初始化失败: ${message}`);
		}
		const registry = workspaceRegistry();
		if (registry === void 0) {
			console.warn("[im-bridge] workspaceRegistry 不可用，/ws 列表与切换降级为路径绑定");
			return;
		}
		let dirty = false;
		for (const [key, saved] of [...windowWorkspaces.entries()]) {
			let entity;
			try {
				entity = registry.get(saved.id);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 读取工作区记录失败（${key}）: ${message}`);
			}
			if (entity !== void 0) {
				const fresh = bindingFromEntity(registry, entity);
				if (fresh.path !== saved.path || fresh.title !== saved.title) {
					windowWorkspaces.set(key, fresh);
					dirty = true;
				}
				continue;
			}
			try {
				const byPath = await registry.resolveByPath(saved.path);
				if (byPath !== void 0) {
					windowWorkspaces.set(key, bindingFromEntity(registry, byPath));
					dirty = true;
					continue;
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 按路径恢复工作区绑定失败（${key}）: ${message}`);
				continue;
			}
			windowWorkspaces.delete(key);
			dirty = true;
			console.log(`[im-bridge] 窗口 ${key} 的工作区已不存在，回退默认工作区`);
		}
		if (dirty) saveWorkspaceBindings();
		const current = currentDefaultBinding();
		console.log(`[im-bridge] 默认工作区: ${current.title} (${current.path})`);
	}
	let wecomCliReady = false;
	let officeSkills = [];
	/** Launcher and credential directory the gated tool spawns with; set once wecom-cli is usable. */
	let officeCli;
	/**
	* Install the office layer on one Agent: wecomcli-* skills and the gated
	* `wecom_cli` tool. Both register through the Agent's own context, so a group
	* chat or the GUI never sees them. Idempotent per Agent, and retried on each
	* inbound message because skills can arrive from the Settings button later.
	*/
	function installOfficeLayer(agentCtx, st) {
		if (st.pinned) return;
		if (!wecomCliReady) return;
		if (!shouldInjectWecomOfficeSkills(st.kind, st.office)) return;
		if (!st.officeSkillsRegistered) {
			const count = registerWecomOfficeSkills(agentCtx, officeSkills);
			if (count > 0) {
				st.officeSkillsRegistered = true;
				console.log(`[im-bridge] 已在该 Agent 注册 ${String(count)} 个 wecomcli-*`);
			}
		}
		if (st.officeToolRegistered || officeCli === void 0) return;
		try {
			st.officeToolRegistered = registerWecomCliTool(agentCtx, officeCli.binJs, officeCli.configDir);
			if (st.officeToolRegistered) console.log(`[im-bridge] 已在该 Agent 注册 ${WECOM_CLI_TOOL_NAME} 工具`);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.error(`[im-bridge] 注册 ${WECOM_CLI_TOOL_NAME} 失败: ${message}`);
		}
	}
	ctx.inject(["connection"], (bound) => {
		const rpc = bound.get("connection")?.rpc;
		if (rpc === void 0) {
			console.warn(`[im-bridge] ${SKILLS_RPC_UNAVAILABLE_MESSAGE}`);
			return;
		}
		bound.effect(() => rpc.handle(IM_BRIDGE_RPC_CHANNEL, async (endpoint, _payload, signal) => {
			if (endpoint !== "wecomcli.installSkills") return {
				ok: false,
				error: {
					code: "internal",
					message: `unknown endpoint ${endpoint}`,
					details: {}
				}
			};
			if (signal.aborted) return {
				ok: false,
				error: {
					code: "cancelled",
					message: "安装已取消",
					details: {}
				}
			};
			try {
				const result = await installOfficialWecomSkills(resolveSkillsDir(cfg().wecomCli.skillsDir, cfg().workspace), { signal });
				officeSkills = loadWecomSkills(result.dest).filter((skill) => skill.name.startsWith("wecomcli-"));
				for (const st of chats.values()) {
					if (st.agent === void 0) continue;
					installOfficeLayer(st.agent.ctx, st);
				}
				console.log(`[im-bridge] 已安装 ${String(result.count)} 个 wecomcli-* 到 ${result.dest}`);
				return {
					ok: true,
					value: result
				};
			} catch (error) {
				return {
					ok: false,
					error: {
						code: "internal",
						message: error instanceof Error ? error.message : String(error),
						details: {}
					}
				};
			}
		}, { authority: "loopback" }), "im-bridge: wecomcli.installSkills");
	});
	(async () => {
		const loader = ctx.get("loader");
		let loaderTimer;
		const loaderTimeout = new Promise((done) => {
			const timer = setTimeout(() => {
				console.warn("[im-bridge] 等待 loader 超时（10s），先连企微，其余按需补齐");
				done();
			}, 1e4);
			timer.unref();
			loaderTimer = timer;
		});
		await Promise.race([loader?.await(), loaderTimeout]);
		if (loaderTimer !== void 0) clearTimeout(loaderTimer);
		const workspaceInit = initWorkspaceBindings().catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[im-bridge] 工作区初始化异常: ${message}`);
		});
		let workspaceTimer;
		const workspaceInitTimeout = new Promise((done) => {
			const timer = setTimeout(() => {
				console.warn("[im-bridge] 工作区初始化超时，改为按需完成（不阻塞消息收发）");
				done();
			}, 5e3);
			timer.unref();
			workspaceTimer = timer;
		});
		await Promise.race([workspaceInit, workspaceInitTimeout]);
		if (workspaceTimer !== void 0) clearTimeout(workspaceTimer);
		if (abortIfInactive("工作区初始化后")) return;
		const { botId, secret } = cfg();
		if (!botId || !secret) {
			console.warn("[im-bridge] 跳过启动: 缺少 botId/secret。请在 profile cordis.patch.yml 或 Settings → 插件配置中填写后重启。");
			return;
		}
		const wecomCli = cfg().wecomCli;
		if (wecomCli.enabled) {
			const skillsDir = resolveSkillsDir(wecomCli.skillsDir, cfg().workspace);
			officeSkills = loadWecomSkills(skillsDir).filter((skill) => skill.name.startsWith("wecomcli-"));
			const wecomcliCount = countWecomcliSkills(officeSkills);
			if (wecomcliCount === 0) console.warn(`[im-bridge] 未找到 wecomcli-* skills（${skillsDir}）。${skillsInstallHint(skillsDir)}`);
			else console.log(`[im-bridge] 已从 ${skillsDir} 加载 ${String(wecomcliCount)} 个 wecomcli-*，将在办公单聊 Agent 上注册`);
			const leakCount = countWorkspaceWecomcliLeaks(cfg().workspace);
			if (leakCount > 0) console.warn(`[im-bridge] ${WORKSPACE_WECOMCLI_LEAK_MESSAGE}（${String(leakCount)}）`);
			if (wecomcliCount > 0) {
				if (!shouldEnableWecomCli(true, wecomCli.allowFrom)) console.warn(`[im-bridge] ${ALLOW_FROM_REQUIRED_MESSAGE}`);
				else {
					const binJs = resolveWecomBin();
					if (binJs === void 0) console.warn("[im-bridge] 未找到 @wecom/cli 二进制，办公命令不可用。请确认插件依赖已安装。");
					else try {
						const ensured = tryEnsureConfigDir(resolveConfigDir(wecomCli.configDir, cfg().workspace));
						if (!ensured.ok) console.warn(`[im-bridge] wecom-cli 凭证目录不可用（${ensured.message}），已跳过办公层。dsh web 继续运行。`);
						else {
							const { dir: configDir } = ensured;
							wecomCliReady = true;
							officeCli = {
								binJs,
								configDir
							};
							console.log(`[im-bridge] wecom-cli 凭证目录: ${configDir}`);
							const pathResult = ensureOnPath();
							console.log(`[im-bridge] PATH 上的 wecom-cli 已改为拒绝执行: ${pathResult.shimDir}${pathResult.shadowed ? "（已遮蔽另一个 wecom-cli）" : ""}`);
							let status = await probeAuth(binJs, configDir);
							if (status === "unauthorized") {
								if (await trySeedAuth(binJs, cfg().botId, cfg().secret, configDir) === void 0) status = await probeAuth(binJs, configDir);
							}
							if (status === "authorized") console.log("[im-bridge] wecom-cli 已授权");
							else if (status === "unauthorized") console.warn(`[im-bridge] wecom-cli 未能用 botId/secret 完成授权。请在 host 上执行 ${authInitHint(configDir)}（输入同一套密钥，不要全局安装）。`);
							else console.warn("[im-bridge] wecom-cli auth show 失败。");
						}
					} catch (error) {
						wecomCliReady = false;
						officeCli = void 0;
						const message = error instanceof Error ? error.message : String(error);
						console.warn(`[im-bridge] wecom-cli 办公层初始化失败（${message}），已跳过。dsh web 继续运行。`);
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
		function prefixWecomTitle(session, st) {
			if (st.pinned) return;
			const kind = st.kind;
			if (kind === void 0) return;
			queueMicrotask(() => {
				const data = latestTitleData(session);
				if (data === void 0) return;
				if (data.source?.kind === "user") return;
				const raw = typeof data.title === "string" ? data.title : "";
				const next = wecomDisplayTitle(kind, raw, kind === "single" ? st.sender : void 0);
				if (next === raw) return;
				const messageSeqs = Array.isArray(data.messageSeqs) ? data.messageSeqs.filter((seq) => typeof seq === "number") : [];
				if (messageSeqs.length === 0) return;
				try {
					session.append("session/title", {
						title: next,
						messageSeqs,
						source: data.source ?? { kind: "fallback" }
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					console.error(`[im-bridge] 加标题前缀失败: ${message}`);
				}
			});
		}
		/**
		* Sessions the GUI archived. Archiving is the workspace registry's global
		* set, not session state, and it has no inverse: an archived session is
		* invisible in every list, so this plugin must stop writing to it.
		*/
		function archivedSessions() {
			const registry = ctx.get("workspaceRegistry");
			if (registry === void 0) return /* @__PURE__ */ new Set();
			try {
				return new Set(registry.archivedSessionIds);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 读归档会话失败: ${message}`);
				return /* @__PURE__ */ new Set();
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
		async function attachToWorkspace(sessionId, binding) {
			const registry = workspaceRegistry();
			if (registry === void 0) return;
			try {
				await (await registry.create(binding.path)).attachSession(sessionId);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 会话归入工作区失败（${binding.path}）: ${message}`);
			}
		}
		async function unpinLegacyWecomTitle(agent) {
			const titles = ctx.get("sessionTitle");
			if (titles === void 0) return;
			try {
				const snapshot = titles.get(agent.session);
				if (snapshot?.source?.kind !== "user") return;
				if (!isLegacyPinnedWecomTitle(snapshot.title)) return;
				await titles.refresh(agent.session);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] 解开旧标题失败: ${message}`);
			}
		}
		/**
		* Register persona + wecom prompt on this Agent's layer, synchronously.
		* Must use `agentCtx.systemPrompt` (caller-bound). `inject()` without await
		* yields a microtask and can publish the Agent before the section exists;
		* `adopt` never re-runs setup.
		*/
		function installWecomChannel(agentCtx, st, cwdOf) {
			if (st.wecomPromptInstalled) return;
			const host = agentCtx;
			if (host.get("systemPrompt") === void 0 || host.systemPrompt === void 0) {
				console.warn("[im-bridge] 当前 Agent 没有 systemPrompt，企微提示词未注入");
				return;
			}
			const prompt = host.systemPrompt;
			registerPromptVariable(prompt, "cwd", () => cwdOf());
			try {
				prompt.section({
					name: "deployment:persona",
					order: 0,
					text: () => resolvePersona(cfg(), settings)
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 人设段未覆盖（可能已由 preset 注册）: ${message}`);
			}
			try {
				prompt.section({
					name: "channel:wecom-cli",
					order: 1,
					text: () => wecomCliReady && shouldInjectWecomOfficeSkills(st.kind, st.office) ? WECOM_CLI_PROMPT : WECOM_CLI_NO_OFFICE_PROMPT
				});
				console.log(`[im-bridge] 已注入企微提示词 office=${String(st.office)} kind=${st.kind ?? "?"}`);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] 注入企微提示词失败: ${message}`);
			}
			st.wecomPromptInstalled = true;
		}
		/**
		* Resolve (or create) the Agent behind one *window × workspace* pair.
		* `sessionKey` already carries the workspace suffix for non-default
		* bindings, so each workspace keeps its own independent session and
		* switching back resumes the old one.
		* `pin`（`/s` 钉住的会话）优先于一切：不走 `planWecomBind` 的 epoch 推演，
		* 只按字面 id adopt / resume，并跳过会改到 GUI 那个会话的副作用。
		*/
		async function ensureAgent(ref, binding, sessionKey, pin) {
			let st = chats.get(sessionKey);
			if (st === void 0) {
				st = emptyChatState();
				chats.set(sessionKey, st);
			}
			st.kind = ref.kind;
			st.pinned = pin !== void 0;
			if (st.agent !== void 0) {
				if (st.sessionId === void 0 || !archivedSessions().has(st.sessionId)) {
					installOfficeLayer(st.agent.ctx, st);
					return st;
				}
				console.log(`[im-bridge] 会话 ${st.sessionId} 已归档，改开新会话`);
				st.agent = void 0;
				st.sessionId = void 0;
				st.wecomPromptInstalled = false;
				st.officeSkillsRegistered = false;
				st.officeToolRegistered = false;
			}
			const persistence = ctx.get("sessionPersistence");
			const headers = persistedSessionHeaders(persistence === void 0 ? [] : await persistence.list());
			let plan;
			let stored;
			if (pin !== void 0) {
				if (archivedSessions().has(pin.sessionId)) {
					windowSessions.delete(ref.key);
					saveWorkspaceBindings();
					throw new Error(`会话已归档，已解除绑定: ${pin.sessionId}`);
				}
				const pinnedLive = agents.get(SessionId(pin.sessionId)) !== void 0;
				const pinnedStored = headers.some((header) => header.id === pin.sessionId);
				if (!pinnedLive && !pinnedStored) throw new Error(`会话不存在: ${pin.sessionId}`);
				plan = {
					sessionId: pin.sessionId,
					bind: pinnedLive ? "adopt" : "resume",
					epoch: 1
				};
				stored = headers.find((header) => header.id === pin.sessionId);
			} else {
				const ownedHeaders = sameWorkspacePath(binding.path, currentDefaultBinding().path) ? headers : headers.filter((header) => header.cwd !== void 0 && sameWorkspacePath(header.cwd, binding.path));
				plan = planWecomBind(sessionKey, {
					live: (id) => agents.get(SessionId(id)) !== void 0,
					stored: new Set(ownedHeaders.map((header) => header.id)),
					archived: archivedSessions()
				});
				stored = ownedHeaders.find((header) => header.id === plan.sessionId);
			}
			const sessionId = SessionId(plan.sessionId);
			const attach = (agent, how) => {
				st.agent = agent;
				st.sessionId = sessionId;
				st.kind = ref.kind;
				if (agent.ctx === void 0) console.warn("[im-bridge] Agent 没有 ctx，无法注入企微提示词");
				else {
					if (!st.pinned) {
						installWecomChannel(agent.ctx, st, () => agent.session.header?.cwd ?? stored?.cwd ?? binding.path);
						installOfficeLayer(agent.ctx, st);
					}
					installApprovalRelay(agent.ctx, st);
				}
				unpinLegacyWecomTitle(agent);
				const cwd = agent.session.header?.cwd ?? stored?.cwd;
				if (pin === void 0 && cwd !== void 0 && !sameWorkspacePath(cwd, binding.path)) console.warn(`[im-bridge] 会话 ${sessionId} 仍使用存档目录 ${cwd}，当前 workspace=${binding.path}`);
				const epoch = plan.epoch > 1 ? ` 第${String(plan.epoch)}段` : "";
				console.log(`[im-bridge] 为 ${ref.key} @${binding.title} ${how}会话 ${sessionId}${epoch} userid=${ref.sender} chattype=${ref.kind} chatid=${ref.chatid ?? ""}`);
				if (!st.pinned) attachToWorkspace(sessionId, binding);
			};
			const live = agents.get(sessionId);
			if (plan.bind === "adopt" && live !== void 0) {
				attach(live, "adopt");
				return st;
			}
			const selection = resolveSelection(cfg(), defaultModel);
			const selectionArgRequired = needsSelectionArg(installModelSelection);
			const installLegacy = installModelSelection;
			const presets = ctx.get("agentPresets");
			const presetId = plan.bind === "resume" && stored?.agentPreset ? stored.agentPreset : cfg().agentPreset;
			let resolvedId = presetId;
			if (presets !== void 0) resolvedId = (await presets.resolve(presetId)).id;
			const setup = async (agentCtx) => {
				installSelectionCompat(agentCtx, installLegacy, selection);
				if (presets !== void 0) await presets.mount(agentCtx, resolvedId);
				if (!st.pinned) installWecomChannel(agentCtx, st, () => binding.path);
			};
			const agentOptions = buildAgentOptions(selection, !selectionArgRequired);
			try {
				if (plan.bind === "resume") {
					const { agent } = await agents.resume({
						resumeSessionId: sessionId,
						agentOptions,
						setup
					});
					attach(agent, "resume");
					return st;
				}
				const { agent } = await agents.create({
					sessionId,
					meta: {
						cwd: binding.path,
						agentPreset: resolvedId
					},
					agentOptions,
					setup
				});
				attach(agent, "create");
				return st;
			} catch (error) {
				const raced = agents.get(sessionId);
				if (raced !== void 0) {
					attach(raced, "adopt");
					return st;
				}
				if ((error instanceof Error ? error.message : String(error)).includes("already exists")) try {
					const { agent } = await agents.resume({
						resumeSessionId: sessionId,
						agentOptions,
						setup
					});
					attach(agent, "resume");
					console.log(`[im-bridge] 会话 ${sessionId} 已存在，改用 resume 复用`);
					return st;
				} catch (retryError) {
					const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
					console.error(`[im-bridge] 会话 ${sessionId} resume 兜底也失败: ${retryMessage}`);
				}
				throw error;
			}
		}
		if (abortIfInactive("session/event 注册前")) return;
		ctx.on("session/event", (session, event) => {
			const thinking = cfg().thinking;
			const prefix = thinking?.activityPrefix ?? DEFAULT_THINKING.activityPrefix;
			const flashMs = Number.isFinite(thinking?.intervalMs) && thinking.intervalMs > 0 ? thinking.intervalMs : DEFAULT_THINKING.intervalMs;
			for (const st of chats.values()) {
				if (st.sessionId !== session.id) continue;
				if (event.type === "session/title") {
					prefixWecomTitle(session, st);
					continue;
				}
				if (event.type === "assistant/chunk") {
					const next = streamPhaseFromChunk(event.data.chunk);
					if (next !== null) st.modelStreamPhase = next;
					continue;
				}
				if (event.type === "tool/call") {
					const data = event.data;
					const toolName = data.name ?? "";
					const callId = data.callId;
					if (callId !== void 0) {
						st.lastToolByCallId.set(callId, toolName);
						if (data.arguments !== void 0) st.toolArgsByCallId.set(callId, data.arguments);
					}
					st.activityClearAt = 0;
					st.lastActivity = `${prefix}${labelTool(toolName, thinking)}`;
					return;
				}
				if (event.type === "tool/result") {
					const data = event.data;
					const callId = data.message?.source?.callId;
					const rawName = callId !== void 0 && st.lastToolByCallId.get(callId) || [...st.lastToolByCallId.values()].at(-1) || "";
					if (callId !== void 0) st.lastToolByCallId.delete(callId);
					if (callId !== void 0) st.toolArgsByCallId.delete(callId);
					const label = labelTool(rawName || "工具", thinking);
					st.lastActivity = data.error !== void 0 ? `❌ ${label} 失败` : `✅ ${label} 完成`;
					st.activityClearAt = Date.now() + flashMs;
					st.modelStreamPhase = "idle";
				}
			}
		});
		const { default: AiBot, generateReqId } = await import("@wecom/aibot-node-sdk");
		if (abortIfInactive("WebSocket 创建前")) return;
		/**
		* Gate image input on the configured model's declared input modalities.
		* Absent metadata means "unknown", which stays allowed; an explicit list
		* without `image` is negative capability and must not reach the model.
		* @returns the Chinese reply, or undefined when the image may be forwarded.
		*/
		async function imageCapabilityBlocker() {
			const llm = ctx.get("llm");
			if (llm === void 0) {
				console.warn("[im-bridge] llm 服务不可用，无法校验看图能力");
				return "模型服务不可用，暂时无法接收图片";
			}
			const selection = resolveSelection(cfg(), defaultModel);
			try {
				const info = await llm.resolveModelInfo(selection.provider, selection.model);
				if (info.inputModalities !== void 0 && !info.inputModalities.includes("image")) return `当前模型 ${selection.model} 不支持看图，请切换模型后重试`;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 读取模型能力失败: ${message}`);
				return "无法确认当前模型是否支持看图，请稍后重试";
			}
		}
		/**
		* Turn one already-started image download into a durable attachment:
		* await → magic-number check → capability gate → `attachments.saveImage`.
		* Never throws; every failure becomes a Chinese reply.
		* @param image - download promise started by the event callback.
		* @returns the durable reference or the reply to send instead.
		*/
		async function prepareInboundImage(image) {
			let buffer;
			let filename;
			try {
				({buffer, filename} = await image.download);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 图片下载失败: ${message}`);
				return {
					ok: false,
					reply: "图片下载失败，请重发一次"
				};
			}
			const mediaType = detectImageMediaType(buffer);
			if (mediaType === void 0) {
				console.warn("[im-bridge] 收到不支持的图片格式，已拒绝");
				return {
					ok: false,
					reply: "不支持该图片格式，请转成 PNG/JPEG/GIF/WebP 后重发"
				};
			}
			const blocker = await imageCapabilityBlocker();
			if (blocker !== void 0) return {
				ok: false,
				reply: blocker
			};
			const attachments = ctx.get("attachments");
			if (attachments === void 0) {
				console.warn("[im-bridge] attachments 服务不可用，无法接收图片");
				return {
					ok: false,
					reply: "附件服务不可用，暂时无法接收图片"
				};
			}
			try {
				return {
					ok: true,
					ref: await attachments.saveImage({
						data: buffer,
						mediaType,
						name: filename
					})
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 保存图片失败: ${message}`);
				return {
					ok: false,
					reply: imageLimitMessage(error)
				};
			}
		}
		async function handle(frame, ref, content, binding, sessionKey, image, pin) {
			let st = chats.get(sessionKey);
			if (st === void 0) {
				st = emptyChatState();
				chats.set(sessionKey, st);
			}
			st.office = senderHasOfficeAccess(cfg().wecomCli.allowFrom, ref.sender);
			st.sender = ref.sender;
			st.chatid = ref.chatid;
			let imageRef;
			if (image !== void 0) {
				const prepared = await prepareInboundImage(image);
				if (!prepared.ok) {
					await replyCommand(frame, prepared.reply);
					return;
				}
				imageRef = prepared.ref;
			}
			st = await ensureAgent(ref, binding, sessionKey, pin);
			const startedAt = Date.now();
			const streamId = generateReqId("stream");
			let stopThinking = null;
			st.lastActivity = "";
			st.activityClearAt = 0;
			st.lastToolByCallId.clear();
			st.modelStreamPhase = "idle";
			st.streamStatusTick = 0;
			st.approvalDuringTurn = false;
			try {
				await ws.replyStream(frame, streamId, cfg().startHint, false);
				stopThinking = startThinking(ws, frame, streamId, startedAt, cfg().agentTimeoutSec, () => {
					if (st.activityClearAt > 0 && Date.now() >= st.activityClearAt) {
						st.lastActivity = "";
						st.activityClearAt = 0;
					}
					if (st.lastActivity) return st.lastActivity;
					const thinking = cfg().thinking;
					const tick = st.streamStatusTick++;
					if (st.modelStreamPhase === "reasoning") return pickStatusLine(thinking?.reasoningStatus, DEFAULT_THINKING.reasoningStatus, tick);
					if (st.modelStreamPhase === "outputting") return pickStatusLine(thinking?.outputStatus, DEFAULT_THINKING.outputStatus, tick);
					return "";
				}, cfg().thinking, () => st.lastActivity ? "idle" : st.modelStreamPhase);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] 占位回复失败: ${message}`);
			}
			try {
				if (st.agent === void 0) throw new Error("im-bridge: chat agent missing");
				await st.agent.whenIdle();
				const firstSeq = st.agent.session.seq;
				const blocks = [{
					type: "text",
					text: content || "（用户发送了图片，请结合图片回答）"
				}];
				if (imageRef !== void 0) blocks.push({
					type: "image",
					attachment: imageRef
				});
				st.agent.followup(createUserMessage({
					content: blocks,
					source: { kind: "user" }
				}));
				await st.agent.whenIdle();
				await sessions.flush(st.agent.session);
				const outcome = summarize(st.agent.session.snapshotEvents(), firstSeq);
				if (stopThinking) stopThinking();
				const ms = Date.now() - startedAt;
				const body = outcome.text || "(agent 无输出)";
				const collected = collectReplyPngs(body, st.agent?.session.header?.cwd ?? binding.path);
				for (const reason of collected.skipped) console.warn(`[im-bridge] 跳过图片: ${reason}`);
				let reply = truncate(body, (cfg().maxReplyBytes || 2e4) - 200) + footerOf(ms);
				if (collected.skipped.length > 0) reply = truncate(`${reply}\n⚠️ ${collected.skipped.length} 张图片未发送（过大、越权或不存在）`, cfg().maxReplyBytes || 2e4);
				console.log(`[im-bridge] ${ref.key} 完成 (${Buffer.byteLength(reply, "utf8")}B, ${fmtDuration(ms)})`);
				if (st.approvalDuringTurn) {
					await sendFinal(ws, frame, streamId, APPROVAL_DONE_HINT);
					await sendFinal(ws, frame, generateReqId("stream"), reply);
				} else await sendFinal(ws, frame, streamId, reply);
				if (collected.images.length > 0) await sendCollectedPngs(ws, resolveChatId(frame, ref.sender), collected.images);
			} catch (error) {
				if (stopThinking) stopThinking();
				const ms = Date.now() - startedAt;
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] agent 失败: ${message}`);
				try {
					const failure = `处理失败: ${truncate(message, 400)}\n\n---\n❌ 耗时 ${fmtDuration(ms)}`;
					if (st.approvalDuringTurn) {
						await sendFinal(ws, frame, streamId, APPROVAL_DONE_HINT);
						await sendFinal(ws, frame, generateReqId("stream"), failure);
					} else await sendFinal(ws, frame, streamId, failure);
				} catch (retryError) {
					const retryMessage = retryError instanceof Error ? retryError.message : String(retryError);
					console.error(`[im-bridge] 错误回复也失败: ${retryMessage}`);
				}
			}
		}
		/**
		* `/ws` 帮助文本：命令一律由插件直接回复，不进入模型。
		*/
		const workspaceHelpText = [
			"📖 企微工作区命令",
			"/ws（/workspaces、/workspace、/工作区）— 列出所有工作区并标出当前",
			"/ws <序号|title|路径|id> — 切换本窗口的工作区",
			"/ws reset — 回到默认工作区",
			"/ws add <路径> — 登记已有目录并切换（需 workspaceAdd=true）",
			"/ws help — 显示本帮助",
			"普通文本仍交给 Agent；以上命令不会发给模型。"
		].join("\n");
		/** 直接把命令结果发回当前会话帧，不占用 Agent 流。 */
		async function replyCommand(frame, text) {
			try {
				await ws.replyStream(frame, generateReqId("stream"), truncate(text, 1800), true);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] 工作区命令回复失败: ${message}`);
			}
		}
		/** `/ws` 列表：序号、当前标记、title、路径、会话数与目录缺失警告。 */
		async function workspaceListText(windowKey) {
			const current = activeBindingFor(windowKey);
			const registry = workspaceRegistry();
			if (registry === void 0) return [
				`📂 当前工作区：${current.title}`,
				`路径：${current.path}`,
				"⚠️ workspaceRegistry 不可用，暂时无法列出全部工作区"
			].join("\n");
			const entities = registry.list();
			const lines = [`📂 工作区列表（共 ${String(entities.length)} 个）`];
			for (let index = 0; index < entities.length; index += 1) {
				const entity = entities[index];
				const dir = entityPath(registry, entity);
				const marked = entity.id === current.id || dir !== void 0 && sameWorkspacePath(dir, current.path);
				let warn = "";
				try {
					if (await entityStatus(entity, dir) !== "ok") warn = " ⚠️ 目录不存在";
				} catch {
					warn = " ⚠️ 状态未知";
				}
				const sessions = entity.sessionIds?.length ?? 0;
				lines.push(`${String(index + 1)}. ${marked ? "← 当前 " : ""}${entity.title} · ${dir ?? "（目录未知）"} · ${String(sessions)} 个会话${warn}`);
			}
			const footer = "切换：/ws <序号|title|路径|id>　回默认：/ws reset　帮助：/ws help";
			return `${truncate(lines.join("\n"), 1600 - Buffer.byteLength(`${footer}\n`, "utf8"))}\n${footer}`;
		}
		/**
		* Handle one `/ws …` command: every branch replies directly on the frame,
		* so a command never reaches the model and never burns a turn.
		*/
		async function handleWorkspaceCommand(frame, ref, command) {
			console.log(`[im-bridge] 工作区命令 key=${ref.key} kind=${command.kind}`);
			if (command.kind === "list") {
				await replyCommand(frame, await workspaceListText(ref.key));
				return;
			}
			if (!canManageWorkspace(ref.sender)) {
				await replyCommand(frame, "你没有切换工作区的权限（workspaceAllowFrom 未包含你的 userid）");
				return;
			}
			if (command.kind === "help") {
				await replyCommand(frame, workspaceHelpText);
				return;
			}
			if (!cfg().workspaceSwitch) {
				await replyCommand(frame, "工作区切换已关闭（workspaceSwitch=false）");
				return;
			}
			if (command.kind === "add") {
				if (!cfg().workspaceAdd) {
					await replyCommand(frame, "「/ws add」未启用（workspaceAdd=false）");
					return;
				}
				if (command.path === "") {
					await replyCommand(frame, "用法：/ws add <目录路径>");
					return;
				}
				const registry = workspaceRegistry();
				if (registry === void 0) {
					await replyCommand(frame, "workspaceRegistry 不可用，无法登记新工作区");
					return;
				}
				const base = activeBindingFor(ref.key).path;
				const requested = expandUserPath(command.path);
				const target = isAbsolute(requested) ? resolve(requested) : resolve(base, requested);
				if (!existsSync(target) || !statSync(target).isDirectory()) {
					await replyCommand(frame, `目录不存在或不是文件夹：${target}`);
					return;
				}
				try {
					const binding = bindingFromEntity(registry, await registry.create(target));
					windowWorkspaces.set(ref.key, binding);
					windowSessions.delete(ref.key);
					saveWorkspaceBindings();
					await replyCommand(frame, `✅ 已登记并切换到工作区「${binding.title}」\n路径：${binding.path}\n下一条消息将在此工作区执行`);
				} catch (error) {
					await replyCommand(frame, `登记工作区失败：${error instanceof Error ? error.message : String(error)}`);
				}
				return;
			}
			if (command.kind === "reset") {
				windowWorkspaces.delete(ref.key);
				windowSessions.delete(ref.key);
				saveWorkspaceBindings();
				const fallback = await ensureDefaultBinding();
				await replyCommand(frame, `↩️ 已恢复默认工作区「${fallback.title}」\n路径：${fallback.path}\n下一条消息将在此工作区执行`);
				return;
			}
			const registry = workspaceRegistry();
			if (registry === void 0) {
				await replyCommand(frame, "workspaceRegistry 不可用，无法切换工作区");
				return;
			}
			const current = activeBindingFor(ref.key);
			const picked = resolveWorkspaceSelector(routerEntries(registry), command.selector);
			let target = picked.ok ? picked.entry : void 0;
			if (target === void 0) {
				const requested = expandUserPath(command.selector);
				const candidate = isAbsolute(requested) ? requested : resolve(current.path, requested);
				try {
					target = await registry.resolveByPath(candidate);
				} catch {
					target = void 0;
				}
			}
			if (target === void 0) {
				await replyCommand(frame, picked.ok ? "未找到匹配的工作区" : picked.reason);
				return;
			}
			const binding = bindingFromEntity(registry, target);
			if (binding.id === current.id) {
				await replyCommand(frame, `当前已是工作区「${binding.title}」（${binding.path}），无需切换`);
				return;
			}
			try {
				if (await entityStatus(registry.get(binding.id), binding.path) === "missing-dir") {
					await replyCommand(frame, `该工作区目录不存在，暂不切换：${binding.path}`);
					return;
				}
			} catch {}
			windowWorkspaces.set(ref.key, binding);
			windowSessions.delete(ref.key);
			saveWorkspaceBindings();
			console.log(`[im-bridge] 窗口 ${ref.key} 切换工作区 ${current.path} -> ${binding.path}`);
			await replyCommand(frame, `✅ 已切换到工作区「${binding.title}」\n路径：${binding.path}\n下一条消息将在此工作区执行（与默认工作区的会话相互独立）`);
		}
		/** `/s` 帮助文本：命令一律由插件直接回复，不进入模型。 */
		const sessionHelpText = [
			"📖 企微会话命令",
			"/s（/session、/会话）— 列出活跃会话并标出当前绑定",
			"/s <会话id> — 把本窗口绑定到指定会话",
			"/s <序号> — 绑定上一次 /s 列表里的第 N 条（序号全局，翻页后仍可用）",
			"/s more — 翻到下一页（会话多到一屏放不下时）",
			"/s reset — 解除绑定，回到按窗口的默认会话",
			"/s help — 显示本帮助",
			"普通文本仍交给 Agent；以上命令不会发给模型。"
		].join("\n");
		/** 活跃会话列表；`sessions` 服务缺失时按空列表处理。 */
		function activeSessions() {
			return ctx.get("sessions")?.list() ?? [];
		}
		/** `/s` 列表：序号、当前标记、标题与 cwd，第二行给完整 id；按条目截断，渲染时记住本次顺序供 `/s <序号>` 绑定。 */
		function sessionListText(windowKey, page = 0) {
			const active = activeSessions();
			if (active.length === 0) {
				lastSessionLists.delete(windowKey);
				return "当前没有活跃会话，先发起一轮对话再用 /s 绑定。";
			}
			const titles = ctx.get("sessionTitle");
			const pinned = activePinFor(windowKey)?.sessionId;
			const footer = "绑定：/s <序号> 或 /s <会话id>　翻页：/s more　解绑：/s reset　帮助：/s help";
			const budget = 1600 - bytesOf(footer) - 160;
			const items = [];
			for (let index = 0; index < active.length; index += 1) {
				const session = active[index];
				if (session === void 0) continue;
				const marker = session.id === pinned ? "[← 当前] " : "";
				const title = titles?.get(session)?.title || "(无标题)";
				const cwd = session.header?.cwd ?? "(未知目录)";
				const head = `${String(items.length + 1)}. ${marker}${title} · ${cwd}`;
				items.push({
					id: session.id,
					text: fitEntry(head, `\n   id: ${session.id}`, budget)
				});
			}
			const { index, total, page: chosen } = pickPage(buildListPages(items, budget), page);
			const header = total > 1 ? `📋 活跃会话（共 ${String(active.length)} 个，第 ${String(index + 1)}/${String(total)} 页）` : `📋 活跃会话（共 ${String(active.length)} 个）`;
			const hint = total > 1 ? index + 1 < total ? `下一页：/s more（共 ${String(total)} 页，序号可跨页使用）` : `已是最后一页，/s more 回到第 1 页（共 ${String(total)} 页）` : "";
			lastSessionLists.set(windowKey, {
				ids: items.map((item) => item.id),
				page: index
			});
			return [
				header,
				...chosen.lines,
				...hint === "" ? [] : [hint],
				footer
			].join("\n");
		}
		/**
		* 把本窗口绑定到指定会话：先拒归档，再拒子代理，两边都查不到才算「会话不存在」。
		* `/s <会话id>` 与 `/s <序号>` 两条路径共用这一段。
		*/
		async function bindWindowToSession(frame, ref, sessionId) {
			if (archivedSessions().has(sessionId)) {
				await replyCommand(frame, `该会话已归档，无法绑定：${sessionId}`);
				return;
			}
			const titles = ctx.get("sessionTitle");
			const live = activeSessions().find((session) => session.id === sessionId);
			let title;
			let path;
			if (live !== void 0) {
				if (live.header?.origin === "subagent" || (live.header?.delegationDepth ?? 0) > 0) {
					await replyCommand(frame, `该会话是子代理会话，无法绑定：${sessionId}`);
					return;
				}
				title = titles?.get(live)?.title || "(无标题)";
				path = live.header?.cwd ?? activeBindingFor(ref.key).path;
			} else {
				const persistence = ctx.get("sessionPersistence");
				const header = persistedSessionHeaders(persistence === void 0 ? [] : await persistence.list()).find((entry) => entry.id === sessionId);
				if (header === void 0) {
					await replyCommand(frame, `会话不存在：${sessionId}`);
					return;
				}
				if (header.origin === "subagent" || (header.delegationDepth ?? 0) > 0) {
					await replyCommand(frame, `该会话是子代理会话，无法绑定：${sessionId}`);
					return;
				}
				title = header.title || "(无标题)";
				path = header.cwd ?? activeBindingFor(ref.key).path;
			}
			windowSessions.set(ref.key, {
				sessionId,
				title,
				path
			});
			saveWorkspaceBindings();
			await replyCommand(frame, `✅ 已把本窗口绑定到会话「${title}」\n会话：${sessionId}\n路径：${path}\n下一条消息将在该会话执行`);
		}
		/**
		* Handle one `/s …` command: every branch replies directly on the frame,
		* so a command never reaches the model and never burns a turn.
		* 权限与 `/ws` 一致：`allowFrom` 已在 `dispatchInbound` 拦过，这里列表人人
		* 可看，其余命令要过 `workspaceAllowFrom`，改绑定另要 `workspaceSwitch=true`。
		*/
		async function handleSessionCommand(frame, ref, command) {
			console.log(`[im-bridge] 会话命令 key=${ref.key} kind=${command.kind}`);
			if (command.kind === "list") {
				await replyCommand(frame, sessionListText(ref.key));
				return;
			}
			if (command.kind === "more") {
				const remembered = lastSessionLists.get(ref.key);
				await replyCommand(frame, sessionListText(ref.key, remembered === void 0 ? 0 : remembered.page + 1));
				return;
			}
			if (!canManageWorkspace(ref.sender)) {
				await replyCommand(frame, "你没有切换会话的权限（workspaceAllowFrom 未包含你的 userid）");
				return;
			}
			if (command.kind === "help") {
				await replyCommand(frame, sessionHelpText);
				return;
			}
			if (!cfg().workspaceSwitch) {
				await replyCommand(frame, "会话切换已关闭（workspaceSwitch=false）");
				return;
			}
			if (command.kind === "reset") {
				windowSessions.delete(ref.key);
				saveWorkspaceBindings();
				await replyCommand(frame, "↩️ 已解除会话绑定，回到按窗口的默认会话");
				return;
			}
			if (command.kind === "bindIndex") {
				const list = lastSessionLists.get(ref.key);
				if (list === void 0) {
					await replyCommand(frame, "先发 /s 看列表，再用 /s <序号> 绑定");
					return;
				}
				if (command.index > list.ids.length) {
					await replyCommand(frame, `当前列表只有 ${String(list.ids.length)} 条，先发 /s 重新看`);
					return;
				}
				await bindWindowToSession(frame, ref, list.ids[command.index - 1]);
				return;
			}
			await bindWindowToSession(frame, ref, command.sessionId);
		}
		const ws = new AiBot.WSClient({
			botId,
			secret
		});
		ws.on("connected", (() => console.log("[im-bridge] WebSocket 已连接")));
		ws.on("authenticated", (() => console.log("[im-bridge] 认证成功, 等待消息...")));
		ws.on("disconnected", ((reason) => console.log(`[im-bridge] 断开: ${reason}`)));
		ws.on("reconnecting", ((n) => console.log(`[im-bridge] 第 ${n} 次重连...`)));
		ws.on("error", ((error) => console.error(`[im-bridge] 错误: ${error.message}`)));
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
		function handleApprovalReply(ref, reply) {
			const chatTarget = ref.chatid ?? ref.sender;
			const entry = approvals.get(reply.id);
			if (entry === void 0 || entry.initiator !== ref.sender) {
				notifyChat(chatTarget, entry === void 0 ? "没有找到这条待审批记录（可能已超时或已处理）" : "只有发起这次操作的人可以批准");
				return;
			}
			if (!approvals.settle(reply.id, reply.decision)) {
				notifyChat(chatTarget, "没有找到这条待审批记录（可能已超时或已处理）");
				return;
			}
			notifyChat(chatTarget, reply.decision === "allowed-once" ? `✅ 已放行这一次操作：${entry.toolName}` : `🚫 已拒绝：${entry.toolName}`);
		}
		function dispatchInbound(frame, content, image) {
			let ref;
			try {
				ref = resolveWecomSession(frame);
			} catch (error) {
				if (error instanceof WecomSessionReject) {
					console.error(`[im-bridge] ${error.reply}`);
					ws.replyStream(frame, generateReqId("stream"), error.reply, true).catch(() => {});
					return;
				}
				throw error;
			}
			if (cfg().allowFrom.length > 0 && !cfg().allowFrom.includes(ref.sender)) {
				ws.replyStream(frame, generateReqId("stream"), cfg().deniedMessage, true).catch(() => {});
				return;
			}
			if (image !== void 0 && !cfg().imageEnabled) {
				ws.replyStream(frame, generateReqId("stream"), "本通道未开启图片", true).catch(() => {});
				return;
			}
			const summary = image === void 0 ? content.slice(0, 100) : "[图片]";
			console.log(`[im-bridge] 收到 key=${ref.key} userid=${ref.sender} chattype=${String(frame.body?.chattype ?? "")} chatid=${ref.chatid ?? ""}: ${summary}`);
			if (image === void 0) {
				const approvalReply = parseApprovalReply(content, approvals.size === 1 ? approvals.activeId : void 0);
				if (approvalReply !== void 0) {
					handleApprovalReply(ref, approvalReply);
					return;
				}
				const command = parseWorkspaceCommand(content);
				if (command !== void 0) {
					handleWorkspaceCommand(frame, ref, command).catch((error) => {
						const message = error instanceof Error ? error.message : String(error);
						console.error(`[im-bridge] 工作区命令异常: ${message}`);
						ws.replyStream(frame, generateReqId("stream"), `工作区命令执行失败：${truncate(message, 300)}`, true).catch(() => {});
					});
					return;
				}
				const sessionCommand = parseSessionCommand(content);
				if (sessionCommand !== void 0) {
					handleSessionCommand(frame, ref, sessionCommand).catch((error) => {
						const message = error instanceof Error ? error.message : String(error);
						console.error(`[im-bridge] 会话命令异常: ${message}`);
						ws.replyStream(frame, generateReqId("stream"), `会话命令执行失败：${truncate(message, 300)}`, true).catch(() => {});
					});
					return;
				}
			}
			const binding = activeBindingFor(ref.key);
			const defaultBinding = currentDefaultBinding();
			const effective = sameWorkspacePath(binding.path, defaultBinding.path) ? defaultBinding : binding;
			const pin = activePinFor(ref.key);
			const sessionKey = pin !== void 0 ? sessionKeyForPinnedSession(ref.key, pin.sessionId) : sessionKeyForWorkspace(ref.key, effective, defaultBinding.path);
			const st = chats.get(sessionKey) ?? emptyChatState();
			st.kind = ref.kind;
			chats.set(sessionKey, st);
			if (pin !== void 0) {
				const pending = pendingGuiApprovals.get(pin.sessionId);
				const lastHint = pendingHintAt.get(ref.key) ?? 0;
				if (pending !== void 0 && Date.now() - lastHint >= 6e4) {
					pendingHintAt.set(ref.key, Date.now());
					ws.replyStream(frame, generateReqId("stream"), `⏳ 该会话正在网页 GUI 里等待审批（${pending.toolName}），消息已排队。请在 GUI 里处理，或发 /s reset 换回默认会话。`, true).catch(() => {});
				}
			}
			const run = () => handle(frame, ref, content, binding, sessionKey, image, pin).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] 任务异常: ${message}`);
				ws.replyStream(frame, generateReqId("stream"), `处理失败: ${truncate(message, 300)}`, true).catch(() => {});
			});
			if (pin !== void 0) {
				const tail = (sessionQueues.get(pin.sessionId) ?? Promise.resolve()).then(run);
				sessionQueues.set(pin.sessionId, tail);
				const cleanup = () => {
					if (sessionQueues.get(pin.sessionId) === tail) sessionQueues.delete(pin.sessionId);
				};
				tail.then(cleanup, cleanup);
			} else st.queue = st.queue.then(run);
		}
		ws.on("message.text", ((frame) => {
			const inbound = (frame.body?.text?.content || "").trim();
			if (!inbound) return;
			dispatchInbound(frame, stripBotMention(inbound));
		}));
		ws.on("message.image", ((frame) => {
			const source = frame.body?.image;
			if (source?.url === void 0 || source.url === "") {
				console.warn("[im-bridge] 图片消息缺少下载地址，已忽略");
				return;
			}
			const download = ws.downloadFile(source.url, source.aeskey);
			download.catch(() => {});
			dispatchInbound(frame, "", { download });
		}));
		ws.on("event.enter_chat", ((frame) => {
			const sender = frame.body?.from?.userid || "unknown";
			console.log(`[im-bridge] 用户 ${sender} 进入会话`);
			ws.replyWelcome(frame, {
				msgtype: "text",
				text: { content: cfg().welcomeMessage }
			}).catch((error) => {
				const message = error instanceof Error ? error.message : String(error);
				console.error(`[im-bridge] 欢迎语失败: ${message}`);
			});
		}));
		/** 连接可用标记：断线期间来的审批先等重连，最多等 30 秒。 */
		let wsReady = false;
		/** 等待连接恢复的唤醒函数集合。 */
		const readyWaiters = /* @__PURE__ */ new Set();
		/** 每个待批请求的超时计时器。 */
		const approvalTimers = /* @__PURE__ */ new Map();
		/** 请求编号：自增，短到能在手机上打出来。 */
		let approvalSeq = 0;
		/** 切换连接状态；恢复时唤醒所有等待者。 */
		function markReady(ready) {
			wsReady = ready;
			if (!ready) return;
			for (const wake of [...readyWaiters]) wake();
			readyWaiters.clear();
		}
		ws.on("authenticated", (() => markReady(true)));
		ws.on("connected", (() => markReady(true)));
		ws.on("disconnected", (() => markReady(false)));
		ws.on("reconnecting", (() => markReady(false)));
		/** 等连接就绪；超时返回 false（调用方按不可用处理）。 */
		function waitForReady(limitMs) {
			if (wsReady) return Promise.resolve(true);
			return new Promise((resolve) => {
				const wake = () => {
					clearTimeout(timer);
					readyWaiters.delete(wake);
					resolve(true);
				};
				const timer = setTimeout(() => {
					readyWaiters.delete(wake);
					resolve(false);
				}, limitMs);
				readyWaiters.add(wake);
			});
		}
		/** 审批记录文件：按月切分，只记身份与时间，不记参数。 */
		function approvalAuditFile() {
			const home = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
			const now = /* @__PURE__ */ new Date();
			const stamp = `${String(now.getFullYear())}-${String(now.getMonth() + 1).padStart(2, "0")}`;
			return join(home, "dsh-im-bridge", `approval-audit-${stamp}.jsonl`);
		}
		/** 追加一条审批记录；写失败只告警，不影响审批结果。 */
		function recordApproval(entry, outcome) {
			const file = approvalAuditFile();
			const line = JSON.stringify({
				at: (/* @__PURE__ */ new Date()).toISOString(),
				id: entry.id,
				chat: entry.chatTarget,
				kind: entry.kind,
				initiator: entry.initiator,
				tool: entry.toolName,
				outcome
			});
			try {
				mkdirSync(dirname(file), { recursive: true });
				appendFileSync(file, `${line}\n`, "utf8");
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				console.warn(`[im-bridge] 审批记录写入失败: ${message}`);
			}
		}
		/** 主动推一条纯文本（卡片点击回执、超时告知）。 */
		async function notifyChat(chatTarget, text) {
			try {
				await ws.sendMessage(chatTarget, {
					msgtype: "text",
					text: { content: text }
				});
			} catch (error) {
				console.warn(`[im-bridge] 审批提示发送失败: ${describeError(error)}`);
			}
		}
		/** 超时分钟数，用于文案。 */
		function approvalTimeoutMinutes() {
			return Math.max(1, Math.round(cfg().approval.timeoutSec / 60));
		}
		/** 发一张审批卡片；卡片失败重试一次，再降级纯文本。 */
		async function sendApprovalPrompt(entry, position) {
			if (!await waitForReady(3e4)) {
				console.warn("[im-bridge] 审批卡片未发送：企微连接 30 秒内未就绪");
				throw new Error("企微连接未就绪");
			}
			const minutes = approvalTimeoutMinutes();
			const payload = {
				msgtype: "template_card",
				template_card: buildApprovalCard(entry, minutes)
			};
			const reason = describeError;
			try {
				await ws.sendMessage(entry.chatTarget, payload);
				console.log(`[im-bridge] 审批卡片已发送 id=${entry.id} 目标=${entry.chatTarget}`);
			} catch (first) {
				console.warn(`[im-bridge] 审批卡片发送失败（将重试一次）: ${reason(first)}`);
				try {
					await ws.sendMessage(entry.chatTarget, payload);
					console.log(`[im-bridge] 审批卡片重试成功 id=${entry.id} 目标=${entry.chatTarget}`);
				} catch (second) {
					console.warn(`[im-bridge] 审批卡片重试失败（降级文本）: ${reason(second)}`);
					await ws.sendMessage(entry.chatTarget, {
						msgtype: "text",
						text: { content: formatApprovalText(entry, position, minutes) }
					});
					console.log(`[im-bridge] 审批已降级为文本 id=${entry.id} 目标=${entry.chatTarget}`);
				}
			}
			const timer = setTimeout(() => {
				approvalTimers.delete(entry.id);
				approvals.settle(entry.id, "rejected", "timeout");
			}, Math.max(30, cfg().approval.timeoutSec) * 1e3);
			approvalTimers.set(entry.id, timer);
		}
		const approvals = new ApprovalQueue({
			send: (entry, position) => sendApprovalPrompt(entry, position),
			done: (entry, outcome) => {
				const timer = approvalTimers.get(entry.id);
				if (timer !== void 0) {
					clearTimeout(timer);
					approvalTimers.delete(entry.id);
				}
				recordApproval(entry, outcome);
				if (outcome === "timeout") notifyChat(entry.chatTarget, `⏰ 审批超时（${String(approvalTimeoutMinutes())} 分钟），已按拒绝处理：${entry.toolName}`);
				else if (outcome === "unavailable") notifyChat(entry.chatTarget, `⚠️ 审批通道不可用，已按拒绝处理：${entry.toolName}`);
			}
		});
		/** 窗口的推送目标：群聊用 chatid，单聊用发送者 userid。 */
		function chatTargetOf(st) {
			if (st.kind === "group") return st.chatid;
			return st.sender;
		}
		/** 卡片点击所在的会话：群聊用 chatid，单聊用点按者 userid。 */
		function chatTargetFromFrame(frame, userId) {
			const chatid = frame.body?.chatid;
			const chattype = frame.body?.chattype;
			if ((chattype === "group" || chattype === 2 || chattype === "2") && chatid) return chatid;
			return chatid ?? userId;
		}
		/** 一个审批请求 → 一条待批记录；信息不全时返回 undefined（交回下游）。 */
		function approvalDraft(request, st) {
			const chatTarget = chatTargetOf(st);
			const initiator = st.sender;
			if (chatTarget === void 0 || initiator === void 0 || initiator === "") return void 0;
			const callId = request.callId;
			const rawArgs = callId === void 0 ? void 0 : st.toolArgsByCallId.get(callId);
			const reason = request.reason ?? request.displayReason?.zh ?? request.displayReason?.en;
			approvalSeq += 1;
			return {
				id: String(approvalSeq),
				taskId: makeTaskId(approvalSeq),
				chatTarget,
				kind: st.kind ?? "single",
				initiator,
				toolName: request.toolName,
				...reason === void 0 ? {} : { reason },
				summary: redactArguments(rawArgs)
			};
		}
		/** 审批应答方：与网页端赛跑，先到先得。 */
		function handleApprovalRequest(request, next, st) {
			if (!cfg().approval.enabled) return next();
			const draft = approvalDraft(request, st);
			if (draft === void 0) return next();
			let resolveRelay = () => {};
			const relay = new Promise((resolve) => {
				resolveRelay = resolve;
			});
			approvals.add({
				...draft,
				settle: (decision) => {
					resolveRelay(decision);
				}
			});
			st.approvalDuringTurn = true;
			const onAbort = () => {
				console.warn(`[im-bridge] 审批被中止（工具调用取消）id=${draft.id} tool=${request.toolName}`);
				approvals.settle(draft.id, "rejected", "unavailable");
				resolveRelay("rejected");
			};
			request.signal?.addEventListener("abort", onAbort, { once: true });
			return relay.then((outcome) => {
				request.signal?.removeEventListener("abort", onAbort);
				return outcome;
			});
		}
		/** 审批请求里的 Agent 会话 id（`request.agent.session.id`），拿不到返回 undefined。 */
		function approvalSessionId(request) {
			const id = request.agent?.session?.id;
			return typeof id === "string" ? id : void 0;
		}
		/** 按会话 id 反查窗口 —— 只比 id，不比较 Agent 对象引用。 */
		function chatBySessionId(sessionId) {
			if (sessionId === void 0) return void 0;
			for (const st of chats.values()) if (st.sessionId === sessionId) return st;
		}
		/** `chats` 里的窗口 key（`single:<userid>` / `group:<chatid>` …），仅用于诊断日志。 */
		function chatKeyOf(st) {
			for (const [key, candidate] of chats) if (candidate === st) return key;
			return "none";
		}
		/**
		* 两个注册位置共用的入口：先记诊断日志，再决定是否接管。
		*
		* 同一个请求可能同时到达根与 Agent 两个位置，`relayedApprovals` 保证只有一个位置
		* 接管，避免重复发审批卡片。不是企微会话的请求一律 `next()`，交回网页端。
		*/
		const relayedApprovals = /* @__PURE__ */ new WeakSet();
		function relayApproval(position, request, next, st) {
			const sessionId = approvalSessionId(request);
			const window = st === void 0 ? "none" : chatKeyOf(st);
			console.log(`[im-bridge] 审批请求 ${position} session=${sessionId ?? "none"} tool=${request.toolName} 窗口=${window}`);
			if (st === void 0) {
				if (sessionId !== void 0) pendingGuiApprovals.set(sessionId, {
					toolName: request.toolName,
					at: Date.now()
				});
				return next().finally(() => {
					if (sessionId !== void 0) pendingGuiApprovals.delete(sessionId);
				});
			}
			if (relayedApprovals.has(request)) return next();
			relayedApprovals.add(request);
			return handleApprovalRequest(request, next, st);
		}
		/** 插件根上下文里的应答方是否已注册（全局一次）。 */
		let rootApprovalRelayInstalled = false;
		/**
		* 在插件根上下文里也注册一个应答方（诊断用）。
		*
		* 审批事件按 Agent 作用域分发（`scopeTarget(agent, agent)`），根上下文未必收得到；
		* 收到了就按 `request.agent.session.id` 反查窗口。两处日志共同回答「事件落在哪一层」。
		*/
		function installRootApprovalRelay() {
			if (rootApprovalRelayInstalled) return;
			if (isFiberInactive(ctx)) {
				console.warn("[im-bridge] 插件上下文已失活，跳过 root 审批应答方注册");
				return;
			}
			rootApprovalRelayInstalled = true;
			const dispose = ctx.on("approval/request", (request, next) => relayApproval("root", request, next, chatBySessionId(approvalSessionId(request))), {
				global: true,
				prepend: true
			});
			ctx.effect(() => () => {
				dispose();
				rootApprovalRelayInstalled = false;
			}, "im-bridge: root approval relay");
			console.log("[im-bridge] 审批应答方已注册(root)");
		}
		/**
		* 注册审批应答方：插件根 ctx 与 Agent 自己的 ctx 同时注册。
		*
		* issue #81 的结论是「只挂 Agent 上下文」，但企微侧仍然收不到审批，所以两处都挂，
		* 用日志判断事件实际落在哪一层。Agent 那条直接用自己持有的 `st`，不需要反查。
		*/
		function installApprovalRelay(agentCtx, st) {
			installRootApprovalRelay();
			if (st.approvalRelayInstalled) return;
			st.approvalRelayInstalled = true;
			const dispose = agentCtx.on("approval/request", (request, next) => relayApproval("agent", request, next, st), {
				global: true,
				prepend: true
			});
			agentCtx.effect(() => () => {
				dispose();
				st.approvalRelayInstalled = false;
			}, "im-bridge: approval relay");
			console.log("[im-bridge] 审批应答方已注册(agent)");
		}
		/** 已处理态按钮 key 前缀：点它只表示看过，不构成审批决定。 */
		const DONE_PREFIX = "done:";
		/** 第一优先：保持 button_interaction，只留一个「已处理」按钮（同类型才允许更新）。 */
		function approvalDoneCard(taskId, title, desc, subTitle) {
			return {
				card_type: "button_interaction",
				task_id: taskId,
				main_title: {
					title,
					desc
				},
				sub_title_text: subTitle,
				button_list: [{
					text: "已处理",
					key: `${DONE_PREFIX}${taskId}`,
					style: 1
				}]
			};
		}
		/** 第二优先：text_notice 卡片。 */
		function approvalResultCard(taskId, title, desc, subTitle) {
			return {
				card_type: "text_notice",
				task_id: taskId,
				main_title: {
					title,
					desc
				},
				sub_title_text: subTitle
			};
		}
		/**
		* 点击后按「同类型按钮卡 → text_notice → 文本回执」逐层降级，
		* 每层失败都 console.warn 并用 describeError 打出原因。
		*/
		async function applyApprovalResult(frame, entry, title, desc, subTitle, fallbackText) {
			try {
				await ws.updateTemplateCard(frame, approvalDoneCard(entry.taskId, title, desc, subTitle));
				console.log(`[im-bridge] 审批结果卡片已更新(button_interaction) id=${entry.id}`);
				return;
			} catch (first) {
				console.warn(`[im-bridge] 同类型结果卡更新失败(降级 text_notice): ${describeError(first)}`);
			}
			try {
				await ws.updateTemplateCard(frame, approvalResultCard(entry.taskId, title, desc, subTitle));
				console.log(`[im-bridge] 审批结果卡片已更新(text_notice) id=${entry.id}`);
				return;
			} catch (second) {
				console.warn(`[im-bridge] text_notice 结果卡更新失败(降级文本): ${describeError(second)}`);
			}
			await notifyChat(entry.chatTarget, fallbackText);
		}
		ws.on("event.template_card_event", ((frame) => {
			const payload = frame.body?.event;
			const key = payload?.template_card_event?.event_key ?? payload?.event_key;
			const userId = frame.body?.from?.userid ?? "";
			if (typeof key !== "string" || key === "") return;
			if (key.startsWith(DONE_PREFIX)) return;
			const parsed = parseButtonKey(key);
			if (parsed === void 0) return;
			const entry = approvals.get(parsed.id);
			if (entry === void 0) {
				notifyChat(chatTargetFromFrame(frame, userId), "该审批已失效（可能已超时或已处理）");
				return;
			}
			if (entry.initiator !== userId) {
				notifyChat(entry.chatTarget, "只有发起这次操作的人可以批准");
				return;
			}
			if (!approvals.settle(parsed.id, parsed.decision)) return;
			const approved = parsed.decision === "allowed-once";
			applyApprovalResult(frame, entry, approved ? "✅ 已同意" : "🚫 已拒绝", entry.toolName, approved ? "本次操作已放行（只生效这一次）" : "本次操作已拒绝", approved ? `✅ 已放行这一次操作：${entry.toolName}` : `🚫 已拒绝：${entry.toolName}`);
		}));
		installRootApprovalRelay();
		ws.connect();
		guardInactiveEffect(ctx, "im-bridge: wecom websocket", () => ctx.effect(() => () => {
			try {
				ws.close?.();
			} catch {}
		}, "im-bridge: wecom websocket"));
	})();
}
export { Config, IM_BRIDGE_NS, apply, buildAgentOptions, guardInactiveEffect, inject, installSelectionCompat, isFiberInactive, name, needsSelectionArg };

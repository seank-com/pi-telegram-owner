import { compactRecords, replaceJournal, type Checkpoint } from "./retention.ts";
import { taskResultContext, validObligation, validateTaskRecords, type Disposition, type GroupWork, type Obligation, type TaskRecord } from "./work.ts";
import { mkdir, open, readFile, truncate } from "node:fs/promises";
import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import type { SelectorRecord } from "./selectors.ts";
import { parseTelegramOwnerCommand, type TelegramOwnerCommandName } from "./commands.ts";
import { createTelegramTransportPlan, MAX_TELEGRAM_CHUNKS, TELEGRAM_HTML_LIMIT, type TelegramTransportPlan } from "./format.ts";
import { chooseSplitJoiner, desktopTrim, entitiesForText, joinSplitParts, mayHaveContinuation, SPLIT_JOINERS, telegramEntitiesToMarkdown, type TelegramText } from "./telegram-split.ts";

export type UpdateDisposition = "accepted" | "unauthorized" | "unsupported" | "group" | "local";

export interface TelegramImageRef {
	fileId: string;
	mimeType: "image/jpeg" | "image/png" | "image/webp";
	fileSize?: number;
}

export interface ResolvedImage {
	data: string;
	mimeType: string;
}

export interface ArchivedTelegramAttachment {
	sha256: string;
	size: number;
	mimeType: "image/jpeg" | "image/png" | "image/webp";
	path: string;
	source: "live" | "telegram-desktop-import";
	direction: "in" | "out";
}

export interface ResolvedArchivedImage {
	image: ResolvedImage;
	attachment: ArchivedTelegramAttachment;
}

export interface TelegramUser {
	id: number;
	is_bot?: boolean;
	username?: string;
	first_name?: string;
}

export interface TelegramMessage {
	message_id: number;
	date?: number;
	edit_date?: number;
	text?: string;
	caption?: string;
	entities?: Array<{ type: string; offset: number; length: number; url?: string; language?: string; user?: TelegramUser }>;
	caption_entities?: Array<{ type: string; offset: number; length: number; url?: string; language?: string; user?: TelegramUser }>;
	photo?: Array<{ file_id: string; file_size?: number; width?: number; height?: number }>;
	document?: { file_id: string; file_size?: number; mime_type?: string; file_name?: string };
	chat: { id: number; type: string };
	from?: TelegramUser;
	/** Set when the owner posts anonymously as the group. */
	sender_chat?: { id: number; type: string };
	/** Telegram's copy of the replied-to message, without its own reply. */
	reply_to_message?: Omit<TelegramMessage, "reply_to_message">;
}

export interface TelegramChatMemberUpdate {
	chat: { id: number; type: string };
	from?: TelegramUser;
	date?: number;
	old_chat_member?: { status: string; user: TelegramUser };
	new_chat_member: { status: string; user: TelegramUser };
}

export interface TelegramCallbackQuery {
	id: string;
	from: { id: number };
	message?: { message_id: number; chat: { id: number; type: string } };
	data?: string;
}

export interface TelegramUpdate {
	update_id: number;
	message?: TelegramMessage;
	callback_query?: TelegramCallbackQuery;
	chat_member?: TelegramChatMemberUpdate;
	my_chat_member?: TelegramChatMemberUpdate;
}

/** A group update kept in the agent's own transport journal until it is published to the shared journal. */
export type GroupUpdatePayload =
	| { kind: "message"; message: TelegramMessage }
	| { kind: "member"; member: TelegramChatMemberUpdate; self: boolean }
	| { kind: "foreign-chat"; chatId: number; chatType: string };

/** Agent-local progress for group work. These records never affect the private queue. */
export type GroupProgressRecord =
	| { type: "group_handled"; updateId: number; stage: "published" | "routed"; timestamp: string }
	| { type: "group_send_planned"; sendId: string; text: string; replyToMessageId?: number; originJobId?: string; work?: GroupWork; timestamp: string }
	| { type: "group_send_accepted"; sendId: string; messageIds: number[]; date: number; timestamp: string }
	| { type: "group_post_recorded"; postId: string; messageId: number; timestamp: string }
	| { type: "group_wake"; messageId: number; peer: string; timestamp: string }
	| { type: "group_wake_done"; messageId: number; peer: string; outcome: "accepted" | "rejected"; timestamp: string }
	/** /new closes requests this agent was waiting on; later answers become context. */
	| { type: "group_requests_closed"; requestIds?:string[]; timestamp: string }
	/** An unaddressed owner item this agent may claim in an election. */
	| { type: "group_candidate"; firstMessageId: number; messageIds: number[]; timestamp: string }
	| { type: "group_candidate_done"; firstMessageId: number; outcome: "claimed" | "lost"; timestamp: string }
	/** The latest group message an admitted group item brought into this agent's session. */
	| { type: "group_seen"; messageId: number; timestamp: string }
	| { type: 'group_context_recorded'; messageId:number; timestamp:string };

export interface FetchLike {
	(input: string, init: { method: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal }): Promise<{
		ok: boolean;
		status?: number;
		json(): Promise<unknown>;
		arrayBuffer?(): Promise<ArrayBuffer>;
	}>;
}

export async function fetchUpdateBatch(
	fetchImpl: FetchLike,
	token: string,
	cursor?: number,
	signal?: AbortSignal,
	pollTimeoutSeconds = 0,
	allowedUpdates: readonly string[] = ["message"],
): Promise<TelegramUpdate[]> {
	const response = await fetchImpl(`https://api.telegram.org/bot${token}/getUpdates`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			offset: cursor === undefined ? undefined : cursor + 1,
			timeout: pollTimeoutSeconds,
			allowed_updates: allowedUpdates,
		}),
		signal,
	});
	const payload = (await response.json()) as { ok?: boolean; result?: unknown };
	if (!response.ok || payload.ok !== true || !Array.isArray(payload.result)) {
		throw new Error("Telegram getUpdates failed");
	}
	return payload.result as TelegramUpdate[];
}

/**
 * Telegram does not let one bot reply to another bot's message. A reply to
 * another agent is sent with this quote and an @mention instead; the shared
 * journal still records the reply link.
 */
export interface ReplyQuote {
	/** The other agent's display name. */
	sender: string;
	/** The other agent's bot username, without @. */
	account: string;
	text: string;
}

/** The first line of a message, shortened at a word boundary. */
export function quoteExcerpt(text: string, max = 80): string {
	const firstLine = text.split("\n").find((line) => line.trim())?.trim() ?? "";
	if (firstLine.length <= max) return firstLine;
	const cut = firstLine.slice(0, max - 1);
	return `${(cut.lastIndexOf(" ") > max / 2 ? cut.slice(0, cut.lastIndexOf(" ")) : cut).trimEnd()}…`;
}

/** Names what a transient message is about when Telegram cannot show it as a reply. */
export function replyContextLine(item: WorkItem | undefined): string | undefined {
	const quote = item?.reply.kind === "group" ? item.reply.quote : undefined;
	return quote ? `RE: ${quote.sender}: ${quoteExcerpt(quote.text, 60)}` : undefined;
}

/** The quote and @mention that stand in for a reply Telegram cannot show. */
export function quotedReplyText(quote: ReplyQuote, text: string): string {
	const excerpt = quoteExcerpt(quote.text);
	const escaped = excerpt.replace(/([\\`*_[\]])/g, "\\$1");
	return `> ${quote.sender}: ${escaped}\n\n@${quote.account}\n${text}`;
}

/** Where a work item's final reply goes. */
export type ReplyDestination =
	| { kind: "private"; messageId?: number }
	| { kind: "group"; chatId: number; messageId?: number; quote?: ReplyQuote }
	| { kind: "none" };

/** Non-private work admitted to the queue: group messages and queue endpoint items. */
export interface WorkItem {
	itemId: string;
	/** Stable local parent on a continuation; never published to peers. */
	taskId?: string;
	obligation?: Obligation;
	information?: boolean;
	channel: "group" | "endpoint" | "private";
	authority: "owner" | "peer";
	/** Display name of the authenticated sender, or the endpoint caller's source label. */
	sender: string;
	text: string;
	reply: ReplyDestination;
	/** Additional verified context lines for the envelope, such as a referenced owner message. */
	context?: string[];
	/** Caller-supplied key; repeating it returns the original item. */
	idempotencyKey?: string;
	/** Local instructions only. Omitted means queue-and-wait. */
	admission?: "queue" | "idle";
	/** Local instructions only. Explicit provider/model; omitted uses the saved default. */
	model?: string;
	/** Local instructions only. Explicit thinking level; omitted uses the saved default. */
	thinking?: string;
	/** Queued from the active turn. Keeps that turn's priority lane and audience. */
	followUp?: true;
	/** Images for the model, as paths relative to the group's shared root. */
	images?: Array<{ path: string; mimeType: "image/jpeg" | "image/png" | "image/webp" }>;
	timestamp: string;
}

/** Why a turn ended without a usable final reply. */
export type TurnFailureCode = "LENGTH" | "ABORTED" | "MODEL_ERROR" | "NO_REPLY" | "GROUP_MENTION";

const TURN_FAILURE_TEXT: Record<TurnFailureCode, string> = {
	LENGTH: "the reply was cut off by the model's length limit",
	ABORTED: "the turn was stopped before it finished",
	MODEL_ERROR: "the model request failed",
	NO_REPLY: "the model produced no reply",
	GROUP_MENTION: "a group answer mentioned a peer without a request",
};

export function turnFailureNotice(code: TurnFailureCode): string {
	return `Couldn't finish this: ${TURN_FAILURE_TEXT[code]}.`;
}

/** How a turn ended, from the session's final assistant message. */
export interface TurnOutcome {
	text?: string;
	failure?: TurnFailureCode;
	/** Bounded provider detail for diagnostics; never shown to the chat. */
	detail?: string;
}

export type JournalRecord =
	| Checkpoint
	| TaskRecord
	| SelectorRecord
	| ({ type: "work_item"; schemaVersion: 1 } & WorkItem)
	| { type: "turn_failed"; jobId: string; code: TurnFailureCode; detail?: string; timestamp: string }
	/** The turn responded with a telegram_group_send request replying to its own message; its final reply is not posted. */
	| { type: "responded_by_request"; jobId: string; messageId: number; timestamp: string }
	| GroupProgressRecord
	| {
			type: "update";
			schemaVersion?: 2 | 3;
			updateId: number;
			disposition: UpdateDisposition;
			timestamp: string;
			jobId?: string;
			messageId?: number;
			chatId?: number;
			userId?: number;
			text?: string;
			rawText?: string;
			telegramDate?: number;
			telegramEditDate?: number;
			entities?: Array<{ type: string; offset: number; length: number; url?: string; language?: string }>;
			images?: TelegramImageRef[];
			command?: TelegramOwnerCommandName | "unknown";
			group?: GroupUpdatePayload;
	  }
	| { type: "inbound_batch"; schemaVersion: 1; batchId: string; revision: number; state: "open" | "sealed" | "dispatching"; openedAt: string; readyAt: string; memberJobIds: string[]; messageIds: number[]; segmentSha256: string[]; boundaries: Array<{ start: number; end: number }>; text: string; finalMessageId: number }
	| { type: "media_captured"; schemaVersion: 1; mediaId: string; jobId: string; direction: "in" | "out"; attachment: ArchivedTelegramAttachment; telegram: { updateId?: number; messageId?: number; fileId?: string }; timestamp: string }
	| { type: "photo_send_planned"; schemaVersion: 1; photoId: string; deliveryKey: string; jobId: string; caption: string; replyToMessageId: number; attachment: ArchivedTelegramAttachment; timestamp: string }
	| { type: "photo_sent"; schemaVersion: 1; photoId: string; jobId: string; messageId: string; timestamp: string }
	| { type: "dispatch_requested"; jobId: string; sessionId: string; timestamp?: string }
	| { type: "command_started"; jobId: string; command: TelegramOwnerCommandName | "unknown"; timestamp?: string }
	| { type: "dispatched"; jobId: string; sessionId: string; timestamp?: string }
	| { type: "reply_ready"; jobId: string; text: string; sessionEntryId?: string; timestamp?: string }
	| { type: "reply_plan"; jobId: string; renderer: "telegram-html-v1"; rawSha256: string; chunks: Array<{ index: number; format: "HTML" | "plain"; payload: string; plainFallback: string; payloadSha256: string }> }
	| { type: "reply_chunk_rejected"; jobId: string; index: number; code: "HTML_REJECTED"; timestamp: string }
	| { type: "reply_anchor_rejected"; jobId: string; index: 0; code: "REPLY_TARGET_MISSING"; timestamp: string }
	| { type: "reply_chunk_sent"; jobId: string; index: number; messageId: string; format: "HTML" | "plain"; timestamp: string }
	| { type: "reply_sent"; jobId: string; messageId: string; timestamp?: string }
	| { type: "reply_sent"; jobId: string; messageIds: string[]; timestamp: string }
	| { type: "projection_needed"; jobId: string; direction: "in" | "out"; reason: "content" | "metadata"; canonical: { kind: "pi"; sessionId: string; entryId: string } | { kind: "local-response" }; timestamp: string }
	| { type: "projection_committed"; jobId: string; direction: "in" | "out"; messageId: string; contentRevision: number; contentSha256: string; metadataRevision: number; metadataSha256: string; timestamp: string }
	| { type: "projection_deferred"; jobId: string; direction: "in" | "out"; code: string; timestamp: string }
	| { type: "activity_started"; jobId: string; messageId: string; destination?: "private" | "group" }
	| { type: "activity_cleared"; jobId: string; messageId: string; destination?: "private" | "group" }
	| { type: "interrupted"; jobId: string; reason: string }
	| { type: "work_skipped"; jobId: string; reason: "higher-priority" | "expired"; timestamp: string };

export interface Job {
	jobId: string;
	updateId: number;
	messageId: number;
	text: string;
	telegramDate?: number;
	images: TelegramImageRef[];
	captureRequired?: boolean;
	command?: TelegramOwnerCommandName | "unknown";
	batchId?: string;
	memberJobIds?: string[];
	messageIds?: number[];
	segmentSha256?: string[];
	boundaries?: Array<{ start: number; end: number }>;
	/** Present for non-private work; private jobs answer in the private chat. */
	item?: WorkItem;
	/** Status grouping. Dispatch order is dispatchRank, not this field. */
	tier?: "owner" | "peer";
	/** Admission order within the journal. */
	order?: number;
}

export const WORK_ITEM_MARKER_PREFIX = "[telegram-item:";

/** The model-visible envelope for a non-private work item. */
export function renderWorkItemPrompt(item: WorkItem): string {
	const channel = item.channel === "group" ? "group chat" : item.channel === 'private' ? 'private owner chat' : "queue endpoint";
	const destination = item.reply.kind === "private"
		? item.reply.messageId ? `the private chat with the owner, as a reply to message ${item.reply.messageId}` : "the private chat with the owner"
		: item.reply.kind === "group"
			? item.reply.messageId ? `the group chat, as a reply to message ${item.reply.messageId}` : "the group chat"
			: "nowhere; this turn sends no reply";
	const lines = [
		`Channel: ${channel}`,
		`From: ${item.sender} (${item.authority} authority)`,
		`Task: ${item.taskId ?? item.itemId}. ${item.information ? 'Information only; no acknowledgment or terminal reply is required.' : 'A normal final completes this task only when no delegated results remain pending.'}`,
		...(item.obligation ? [`Request obligation: ${item.obligation.requestId}; chain: ${item.obligation.chainId}; recipient: ${item.obligation.recipientBotId}. Use kind reply and this requestId for an explicit terminal result.`] : []),
		`Your final reply goes to ${destination}.`,
		...(item.channel === "group" ? ["The owner and every configured agent can read the group chat."] : []),
		...(item.context ?? []),
	];
	return `${lines.join("\n")}\n\n${item.text}`;
}

/** Item IDs are UUIDs, or endpoint-chosen keys hashed into the same shape. */
export function workItemIdForKey(channel: WorkItem["channel"], key: string): string {
	const hex = createHash("sha256").update(`${channel}\n${key}`, "utf8").digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface OwnerActivity {
	lastOwnerMessageAt: string | null;
	lastAgentMessageAt: string | null;
}

/** Private-owner recency facts. The caller chooses any window. Commands, command replies, compaction notices, and ephemeral activity do not count. */
export function privateOwnerActivity(records: readonly JournalRecord[], privateChatId: number): OwnerActivity {
	const conversationalJobs = new Set<string>();
	let lastOwner = Number.NEGATIVE_INFINITY;
	let lastAgent = Number.NEGATIVE_INFINITY;
	const consider = (side: "owner" | "agent", at: number) => {
		if (!Number.isFinite(at)) return;
		if (side === "owner") lastOwner = Math.max(lastOwner, at);
		else lastAgent = Math.max(lastAgent, at);
	};
	for (const record of records) {
		if (record.type === "retention_checkpoint") {
			if (record.activity.lastOwnerMessageAt) consider("owner", Date.parse(record.activity.lastOwnerMessageAt));
			if (record.activity.lastAgentMessageAt) consider("agent", Date.parse(record.activity.lastAgentMessageAt));
		}
		// Any command field covers the current menu and a future slash command. Local selectors never reach this disposition.
		if (record.type === "update" && record.disposition === "accepted" && record.chatId === privateChatId && !record.command) {
			if (record.jobId) conversationalJobs.add(record.jobId);
			consider("owner", record.telegramDate !== undefined ? record.telegramDate * 1000 : Date.parse(record.timestamp));
		} else if (record.type === "work_item" && record.reply.kind === "private") conversationalJobs.add(record.itemId);
	}
	for (const record of records) {
		if (record.type === "inbound_batch" && record.memberJobIds.some((id) => conversationalJobs.has(id))) conversationalJobs.add(record.batchId);
	}
	for (const record of records) {
		// Activity and phase notices, including compaction and tool intents, are not replies.
		if (record.type === "activity_started" || record.type === "activity_cleared") continue;
		if (record.type === "reply_chunk_sent" && conversationalJobs.has(record.jobId)) consider("agent", Date.parse(record.timestamp));
		else if (record.type === "reply_sent" && conversationalJobs.has(record.jobId)) {
			if ("messageIds" in record && record.messageIds.length === 0) continue;
			if (record.timestamp) consider("agent", Date.parse(record.timestamp));
		}
	}
	const iso = (at: number) => Number.isFinite(at) ? new Date(at).toISOString() : null;
	return { lastOwnerMessageAt: iso(lastOwner), lastAgentMessageAt: iso(lastAgent) };
}

export interface TelegramBridgeOptions {
	groupReplyError?: (text: string) => string | undefined;
	/** Runtime-selected; false retains exact plain-v1 delivery. */
	formattedDelivery?: boolean;
	/** Group quiet window; zero in bridge fixtures disables private collection. */
	inboundQuietWindowMs?: number;
	/** The configured group chat, whose updates are kept for the group runtime. */
	groupChatId?: number;
	now?: () => number;
}

export interface Recovery {
	cursor?: number;
	queued: Job[];
	uncertain: Job[];
	pendingCommands: Job[];
	uncertainCommands: Job[];
	repliesToRetry: Array<Job & { reply: string }>;
	orphanedActivities: Array<{ jobId: string; messageId: string }>;
}

export interface Journal {
	replace?(records: JournalRecord[]): Promise<void>;
	load(): Promise<JournalRecord[]>;
	append(record: JournalRecord): Promise<void>;
}

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export type SendReply = (text: string, replyTo?: number, format?: "HTML" | "plain") => Promise<string>;

/** Chooses the sender for a work item whose reply goes to the group; undefined when the group is unavailable. */
export type ItemReplyRoute = (item: WorkItem) => SendReply | undefined;

export class ReplyDestinationUnavailableError extends Error {}

function validQuote(quote: unknown): boolean {
	if (quote === undefined) return true;
	const value = quote as Partial<ReplyQuote>;
	return Boolean(value && typeof value.sender === "string" && value.sender && typeof value.account === "string" && /^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(value.account) && typeof value.text === "string");
}

function validateWorkItem(record: Extract<JournalRecord, { type: "work_item" }>): void {
	if((record.taskId!==undefined&&(typeof record.taskId!=='string'||!record.taskId))||(record.obligation!==undefined&&!validObligation(record.obligation))||(record.information!==undefined&&typeof record.information!=='boolean'))throw new StateCorruptionError('Work lifecycle metadata is invalid');
	const reply = record.reply as Partial<{ kind: string; chatId: number; messageId: number }> | undefined;
	const validMessageId = reply?.messageId === undefined || (Number.isSafeInteger(reply.messageId) && reply.messageId > 0);
	const validReply = (reply?.kind === "private" && validMessageId) || reply?.kind === "none" || (reply?.kind === "group" && Number.isSafeInteger(reply.chatId) && (reply.messageId === undefined || (Number.isSafeInteger(reply.messageId) && reply.messageId > 0)) && validQuote((reply as { quote?: unknown }).quote));
	if (record.admission !== undefined && (record.channel !== "endpoint" || (record.admission !== "queue" && record.admission !== "idle"))) throw new StateCorruptionError("Work item admission is invalid");
	if (record.followUp !== undefined && record.followUp !== true) throw new StateCorruptionError("Work item follow-up is invalid");
	const selectionItem = record.channel === "endpoint" || record.followUp === true;
	if (record.model !== undefined && (!selectionItem || !/^[^/\s]+\/[^\s]+$/.test(record.model))) throw new StateCorruptionError("Work item model is invalid");
	if (record.thinking !== undefined && (!selectionItem || !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(record.thinking))) throw new StateCorruptionError("Work item thinking is invalid");
	if (record.schemaVersion !== 1 || !/^[0-9a-f-]{36}$/i.test(record.itemId) || !["group", "endpoint", "private"].includes(record.channel) || !["owner", "peer"].includes(record.authority) || typeof record.sender !== "string" || !record.sender || typeof record.text !== "string" || !record.text || !validReply || (record.context !== undefined && (!Array.isArray(record.context) || record.context.some((line) => typeof line !== "string"))) || (record.idempotencyKey !== undefined && (typeof record.idempotencyKey !== "string" || !record.idempotencyKey)) || (record.images !== undefined && (!Array.isArray(record.images) || record.images.some((image) => !/^_attachments\/[0-9a-f]{64}\.(jpg|png|webp)$/.test(image?.path) || !["image/jpeg", "image/png", "image/webp"].includes(image?.mimeType)))) || !Number.isFinite(new Date(record.timestamp).valueOf())) throw new StateCorruptionError("Work item record is invalid");
}

export class StateCorruptionError extends Error {}

/** An idle-only local instruction was not queued because work was already active or pending. */
export class IdleAdmissionRefused extends Error {
	constructor() {
		super("Idle-only instruction refused because work is already active or pending");
	}
}

/** Pending dispatch order: private owner, then owner group, then sisters, then local automation. */
export function dispatchRank(job: Job): number {
	if (!job.item || job.item.channel === "private") return 0;
	if (job.item.channel === "group" && job.item.authority === "owner") return 1;
	if (job.item.authority === "peer") return 2;
	return 3;
}

export const DEFAULT_INBOUND_QUIET_WINDOW_MS = 4_000;
const PRIVATE_COLLECTION_MS = 3_000;
export const MIN_INBOUND_QUIET_WINDOW_MS = 100;
export const MAX_INBOUND_QUIET_WINDOW_MS = 5_000;

type UpdateRecord = Extract<JournalRecord, { type: "update" }>;
type BatchRecord = Extract<JournalRecord, { type: "inbound_batch" }>;

/** The text and entities of an accepted private message, entities shifted to its trimmed text. */
export function telegramTextOf(update: Pick<UpdateRecord, "text" | "rawText" | "entities">): TelegramText {
	const text = update.text ?? "";
	return { text, entities: entitiesForText(update.rawText ?? text, text, update.entities) };
}

/** The model-visible text of one accepted private message: Telegram formatting rendered as Markdown. */
export function ownerPromptText(update: Pick<UpdateRecord, "text" | "rawText" | "entities" | "command">): string {
	if (update.command || !update.text) return update.text ?? "";
	return telegramEntitiesToMarkdown(telegramTextOf(update));
}

/** The model-visible text of a collected batch: parts joined as Desktop split them, with formatting rendered. */
export function batchPromptText(batch: BatchRecord, members: ReadonlyArray<UpdateRecord | undefined>): string {
	// The journaled segments are authoritative; a member contributes entities only for its exact segment.
	const parts = batch.boundaries.map((boundary, index): TelegramText => {
		const text = batch.text.slice(boundary.start, boundary.end);
		const member = members[index];
		return { text, entities: member?.text === text ? telegramTextOf(member).entities : [] };
	});
	if (parts.every((part) => !part.entities.length)) return batch.text;
	const joiners = batch.boundaries.slice(1).map((boundary, index) => batch.text.slice(batch.boundaries[index]!.end, boundary.start));
	return telegramEntitiesToMarkdown(joinSplitParts(parts, joiners));
}

function sha256(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

export function outboundPhotoDeliveryKey(attachment: ArchivedTelegramAttachment, caption: string | undefined, replyToMessageId: number): string {
	return sha256(`${attachment.sha256}\n${(caption ?? "").replace(/\r\n?/g, "\n")}\n${replyToMessageId}`);
}

export function validateMediaLifecycle(records: readonly JournalRecord[]): void {
	const validAttachment = (attachment: ArchivedTelegramAttachment): boolean => Boolean(attachment && /^[0-9a-f]{64}$/.test(attachment.sha256) && Number.isSafeInteger(attachment.size) && attachment.size > 0 && attachment.size <= MAX_IMAGE_BYTES && ["image/jpeg", "image/png", "image/webp"].includes(attachment.mimeType) && attachment.path === `messages/_attachments/${attachment.sha256}.${attachment.mimeType === "image/jpeg" ? "jpg" : attachment.mimeType === "image/png" ? "png" : "webp"}` && ["live", "telegram-desktop-import"].includes(attachment.source) && ["in", "out"].includes(attachment.direction));
	const updates = new Map(records.filter((record): record is Extract<JournalRecord, { type: "update" }> => record.type === "update" && record.disposition === "accepted" && Boolean(record.jobId)).map((record) => [record.jobId!, record]));
	const media = new Map<string, Extract<JournalRecord, { type: "media_captured" }>>();
	const inboundBindings = new Set<string>();
	const plans = new Map<string, Extract<JournalRecord, { type: "photo_send_planned" }>>();
	const deliveryKeys = new Map<string, string>();
	const receipts = new Map<string, Extract<JournalRecord, { type: "photo_sent" }>>();
	for (const record of records) {
		if (record.type === "media_captured") {
			if (record.schemaVersion !== 1 || media.has(record.mediaId) || !validAttachment(record.attachment) || record.attachment.source !== "live" || record.attachment.direction !== record.direction || !Number.isFinite(new Date(record.timestamp).valueOf())) throw new StateCorruptionError("Media capture lifecycle is invalid");
			if (record.direction === "in") {
				const update = updates.get(record.jobId);
				const imageIndex = update?.images?.findIndex((image) => image.fileId === record.telegram.fileId) ?? -1;
				const binding = `${record.jobId}:${imageIndex}`;
				if (!update || imageIndex < 0 || record.telegram.updateId !== update.updateId || record.telegram.messageId !== update.messageId || record.mediaId !== `in:${record.jobId}:${imageIndex}:${record.attachment.sha256}` || inboundBindings.has(binding)) throw new StateCorruptionError("Inbound media capture linkage is invalid");
				inboundBindings.add(binding);
			}
			media.set(record.mediaId, record);
		} else if (record.type === "photo_send_planned") {
			if (record.schemaVersion !== 1 || plans.has(record.photoId) || deliveryKeys.has(record.deliveryKey) || !validAttachment(record.attachment) || record.attachment.direction !== "out" || record.attachment.source !== "live" || !/^[0-9a-f]{64}$/.test(record.deliveryKey) || record.deliveryKey !== outboundPhotoDeliveryKey(record.attachment, record.caption, record.replyToMessageId) || !Number.isSafeInteger(record.replyToMessageId) || record.replyToMessageId <= 0 || !Number.isFinite(new Date(record.timestamp).valueOf())) throw new StateCorruptionError("Outbound photo plan lifecycle is invalid");
			plans.set(record.photoId, record);
			deliveryKeys.set(record.deliveryKey, record.photoId);
		} else if (record.type === "photo_sent") {
			if (record.schemaVersion !== 1 || receipts.has(record.photoId) || !/^[1-9][0-9]*$/.test(record.messageId) || !Number.isFinite(new Date(record.timestamp).valueOf())) throw new StateCorruptionError("Outbound photo receipt lifecycle is invalid");
			receipts.set(record.photoId, record);
		}
	}
	for (const plan of plans.values()) {
		const capture = media.get(`out:${plan.photoId}:${plan.attachment.sha256}`);
		if (!capture || capture.jobId !== plan.jobId || JSON.stringify(capture.attachment) !== JSON.stringify(plan.attachment)) throw new StateCorruptionError("Outbound photo plan lacks its matching media capture");
	}
	for (const receipt of receipts.values()) {
		const plan = plans.get(receipt.photoId);
		if (!plan || plan.jobId !== receipt.jobId) throw new StateCorruptionError("Outbound photo receipt is orphaned or mismatched");
	}
}

function isHtmlRejection(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "TELEGRAM_PARSE_REJECTED");
}

function isReplyAnchorRejection(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as { code?: unknown }).code === "TELEGRAM_REPLY_ANCHOR_REJECTED");
}

function journalPlan(jobId: string, text: string, plan: TelegramTransportPlan): Extract<JournalRecord, { type: "reply_plan" }> {
	return {
		type: "reply_plan",
		jobId,
		renderer: plan.renderer,
		rawSha256: sha256(text),
		chunks: plan.chunks.map((chunk) => ({ ...chunk, payloadSha256: sha256(chunk.payload) })),
	};
}

function validateJournalPlan(plan: Extract<JournalRecord, { type: "reply_plan" }>, text: string): void {
	if (plan.renderer !== "telegram-html-v1" || !/^[0-9a-f]{64}$/.test(plan.rawSha256) || plan.rawSha256 !== sha256(text)) throw new StateCorruptionError("Reply plan identity is invalid");
	if (!Array.isArray(plan.chunks) || plan.chunks.length < 1 || plan.chunks.length > MAX_TELEGRAM_CHUNKS) throw new StateCorruptionError("Reply plan chunk count is invalid");
	for (let index = 0; index < plan.chunks.length; index++) {
		const chunk = plan.chunks[index];
		if (!chunk || chunk.index !== index || (chunk.format !== "HTML" && chunk.format !== "plain")) throw new StateCorruptionError("Reply plan indices or formats are invalid");
		if (typeof chunk.payload !== "string" || !chunk.payload || chunk.payload.length > TELEGRAM_HTML_LIMIT || Buffer.byteLength(chunk.payload, "utf8") > TELEGRAM_HTML_LIMIT * 4) throw new StateCorruptionError("Reply plan payload bounds are invalid");
		if (typeof chunk.plainFallback !== "string" || !chunk.plainFallback || chunk.plainFallback.length > TELEGRAM_HTML_LIMIT) throw new StateCorruptionError("Reply plan fallback bounds are invalid");
		if (!/^[0-9a-f]{64}$/.test(chunk.payloadSha256) || chunk.payloadSha256 !== sha256(chunk.payload)) throw new StateCorruptionError("Reply plan payload hash mismatch");
	}
}

function imageFromMessage(message: NonNullable<TelegramUpdate["message"]>): TelegramImageRef | undefined {
	const photo = message.photo?.at(-1);
	if (photo && (!photo.file_size || photo.file_size <= MAX_IMAGE_BYTES)) {
		return { fileId: photo.file_id, mimeType: "image/jpeg", fileSize: photo.file_size };
	}
	const document = message.document;
	if (
		document &&
		(document.mime_type === "image/jpeg" || document.mime_type === "image/png" || document.mime_type === "image/webp") &&
		(!document.file_size || document.file_size <= MAX_IMAGE_BYTES)
	) {
		return { fileId: document.file_id, mimeType: document.mime_type, fileSize: document.file_size };
	}
	return undefined;
}

export class JsonlJournal implements Journal {
	replace(rows: JournalRecord[]): Promise<void> { return replaceJournal(this.path, rows); }
	readonly path: string;
	constructor(path: string) {
		this.path = path;
	}

	async load(): Promise<JournalRecord[]> {
		let bytes: Buffer;
		try {
			bytes = await readFile(this.path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		const lastNewline = bytes.lastIndexOf(0x0a);
		if (lastNewline !== bytes.length - 1) {
			await truncate(this.path, Math.max(0, lastNewline + 1));
			bytes = bytes.subarray(0, Math.max(0, lastNewline + 1));
		}
		const lines = bytes.toString("utf8").split("\n");
		lines.pop();
		return lines.map((line, index) => {
			try {
				return JSON.parse(line) as JournalRecord;
			} catch (error) {
				throw new StateCorruptionError(`Malformed state record at line ${index + 1}: ${String(error)}`);
			}
		});
	}

	async append(record: JournalRecord): Promise<void> {
		await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
		const file = await open(this.path, "a", 0o600);
		try {
			await file.write(`${JSON.stringify(record)}\n`);
			await file.sync();
		} finally {
			await file.close();
		}
	}
}

export class MemoryJournal implements Journal {
	async replace(rows: JournalRecord[]): Promise<void> { this.records = [...rows]; }
	records: JournalRecord[];
	constructor(records: JournalRecord[] = []) {
		this.records = records;
	}
	async load(): Promise<JournalRecord[]> {
		return [...this.records];
	}
	async append(record: JournalRecord): Promise<void> {
		this.records.push(record);
	}
}

function validateBatch(record: Extract<JournalRecord, { type: "inbound_batch" }>): void {
	const count = record.memberJobIds.length;
	const openedAt = new Date(record.openedAt).valueOf(); const readyAt = new Date(record.readyAt).valueOf();
	if (record.schemaVersion !== 1 || !/^[0-9a-f-]{36}$/i.test(record.batchId) || !Number.isSafeInteger(record.revision) || record.revision < 1 || !["open", "sealed", "dispatching"].includes(record.state) || count < 1 || count > 100 || new Set(record.memberJobIds).size !== count || record.memberJobIds.some((id) => typeof id !== "string" || !id) || record.messageIds.length !== count || new Set(record.messageIds).size !== count || record.messageIds.some((id) => !Number.isSafeInteger(id) || id <= 0) || record.segmentSha256.length !== count || record.boundaries.length !== count || !record.text || !Number.isFinite(openedAt) || !Number.isFinite(readyAt) || readyAt < openedAt || record.finalMessageId !== record.messageIds.at(-1)) throw new StateCorruptionError("Inbound batch record is invalid");
	let cursor = 0;
	for (let index = 0; index < count; index++) {
		const boundary = record.boundaries[index];
		if (!boundary || boundary.start !== cursor || boundary.end < boundary.start || boundary.end > record.text.length || !/^[0-9a-f]{64}$/.test(record.segmentSha256[index]!) || sha256(record.text.slice(boundary.start, boundary.end)) !== record.segmentSha256[index]) throw new StateCorruptionError("Inbound batch segment provenance is invalid");
		const separator = index + 1 < count ? record.text.slice(boundary.end, record.boundaries[index + 1]?.start ?? boundary.end) : "";
		if (index + 1 < count && ((record.boundaries[index + 1]?.start ?? -1) < boundary.end || !(SPLIT_JOINERS as readonly string[]).includes(separator))) throw new StateCorruptionError("Inbound batch separator is invalid");
		cursor = boundary.end + separator.length;
	}
	if (cursor !== record.text.length) throw new StateCorruptionError("Inbound batch boundaries are invalid");
}

function activityTargets(records: readonly JournalRecord[]): ReadonlyMap<string, 'private' | 'group'> {
	const targets = new Map<string, 'private' | 'group'>();
	for (const record of records) {
		if (record.type === 'work_item' && !targets.has(record.itemId)) {
			targets.set(record.itemId, record.reply.kind === 'group' ? 'group' : 'private');
		}
	}
	return targets;
}

function activityDestination(targets: ReadonlyMap<string, 'private' | 'group'>, record: { jobId: string; destination?: 'private' | 'group' }): 'private' | 'group' {
	if (record.destination !== undefined) {
		if (record.destination !== 'private' && record.destination !== 'group') throw new StateCorruptionError('Activity destination is invalid');
		return record.destination;
	}
	// Before private-only activity, transient messages followed the reply target.
	return targets.get(record.jobId) ?? 'private';
}
function activityKey(targets: ReadonlyMap<string, 'private' | 'group'>, record: { jobId: string; messageId: string; destination?: 'private' | 'group' }): string {
	return `${record.jobId}:${activityDestination(targets, record)}:${record.messageId}`;
}

export function recover(records: JournalRecord[], now = Date.now()): Recovery {
	validateTaskRecords(records);
	const targets = activityTargets(records);
	const updates: Job[] = [];
	const updateRecords = new Map<string, UpdateRecord>();
	const capturedInboundJobs = new Set(records.filter((record): record is Extract<JournalRecord, { type: "media_captured" }> => record.type === "media_captured" && record.direction === "in").map((record) => record.jobId));
	const requested = new Set<string>();
	const dispatched = new Set<string>();
	const commandsStarted = new Set<string>();
	const interrupted = new Set<string>();
	const sent = new Set<string>();
	const ready = new Map<string, string>();
	const activities = new Map<string, { jobId: string; messageId: string }>();
	const batches = new Map<string, Extract<JournalRecord, { type: "inbound_batch" }>>();
	const items: Job[] = [];
	const finished = new Set(records.filter(r => r.type === 'turn_finished').map(r => (r as Extract<TaskRecord,{type:'turn_finished'}>).jobId));
	const skipped = new Set(records.filter((record): record is Extract<JournalRecord, { type: "work_skipped" }> => record.type === "work_skipped").map((record) => record.jobId));
	let cursor: number | undefined;
	let checkpointSeen = false;
	for (const [order, record] of records.entries()) {
		if (record.type === "retention_checkpoint") {
			if (checkpointSeen || record.version !== 1 || (record.cursor !== undefined && !Number.isSafeInteger(record.cursor)) || !Array.isArray(record.itemIds) || !Array.isArray(record.updateIds) ||
				!Array.isArray(record.closedRequests) || !Array.isArray(record.resultIds) || !record.activity)
				throw new StateCorruptionError("Invalid retention checkpoint");
			checkpointSeen = true;
			cursor = record.cursor;
		}
		if (record.type === "work_item") {
			validateWorkItem(record);
			const { type: _type, schemaVersion: _schemaVersion, ...item } = record;
			// A quoted reply is sent unanchored because Telegram rejects replies to other bots.
			const anchor = item.reply.kind === "none" || (item.reply.kind === "group" && item.reply.quote) ? 0 : item.reply.messageId ?? 0;
			items.push({ jobId: item.itemId, updateId: 0, messageId: anchor, text: renderWorkItemPrompt(item), images: [], item, tier: item.authority, order });
		} else if (record.type === "update") {
			cursor = record.updateId;
			if (record.jobId) updateRecords.set(record.jobId, record);
			if (
				record.disposition === "accepted" &&
				record.jobId &&
				record.messageId !== undefined &&
				record.text !== undefined
			) {
				updates.push({
					order,
					tier: "owner",
					jobId: record.jobId,
					updateId: record.updateId,
					messageId: record.messageId,
					text: ownerPromptText(record),
					telegramDate: record.telegramDate,
					images: record.images ?? [],
					captureRequired: record.schemaVersion === 3 && Boolean(record.images?.length),
					command: record.command,
				});
			}
		} else if (record.type === "inbound_batch") {
			validateBatch(record);
			const previous = batches.get(record.batchId);
			if (previous) {
				const priorMembers = record.memberJobIds.slice(0, previous.memberJobIds.length);
				const transition = `${previous.state}->${record.state}`;
				if (record.revision !== previous.revision + 1 || record.openedAt !== previous.openedAt || !["open->open", "open->sealed", "open->dispatching", "sealed->dispatching"].includes(transition) || JSON.stringify(priorMembers) !== JSON.stringify(previous.memberJobIds) || JSON.stringify(record.messageIds.slice(0, previous.messageIds.length)) !== JSON.stringify(previous.messageIds) || JSON.stringify(record.segmentSha256.slice(0, previous.segmentSha256.length)) !== JSON.stringify(previous.segmentSha256) || JSON.stringify(record.boundaries.slice(0, previous.boundaries.length)) !== JSON.stringify(previous.boundaries) || !record.text.startsWith(previous.text) || (record.state !== "open" && record.memberJobIds.length !== previous.memberJobIds.length)) throw new StateCorruptionError("Inbound batch revision transition is invalid");
			}
			batches.set(record.batchId, record);
		} else if (record.type === "dispatch_requested") requested.add(record.jobId);
		else if (record.type === "dispatched") dispatched.add(record.jobId);
		else if (record.type === "command_started") commandsStarted.add(record.jobId);
		else if (record.type === "reply_ready") ready.set(record.jobId, record.text);
		else if (record.type === "reply_sent") sent.add(record.jobId);
		else if (record.type === "activity_started") activities.set(activityKey(targets, record), record);
		else if (record.type === "activity_cleared") activities.delete(activityKey(targets, record));
		else if (record.type === "interrupted") interrupted.add(record.jobId);
	}
	const memberJobIds = new Set([...batches.values()].flatMap((batch) => batch.memberJobIds));
	const updateByJobId = new Map(updates.map((job) => [job.jobId, job]));
	const recoverableBatches = [...batches.values()].filter((batch) => {
		if (sent.has(batch.batchId)) return true;
		const sentMembers = batch.memberJobIds.filter((jobId) => sent.has(jobId)).length;
		if (sentMembers === 0) return true;
		if (sentMembers === batch.memberJobIds.length) return false;
		throw new StateCorruptionError("Inbound batch has partially terminal legacy members");
	});
	const batchJobs: Job[] = recoverableBatches.filter((batch) => batch.state !== "open" || new Date(batch.readyAt).valueOf() <= now).map((batch) => ({ jobId: batch.batchId, batchId: batch.batchId, updateId: updateByJobId.get(batch.memberJobIds[0]!)?.updateId ?? 0, messageId: batch.finalMessageId, text: batchPromptText(batch, batch.memberJobIds.map((id) => updateRecords.get(id))), images: [], memberJobIds: batch.memberJobIds, messageIds: batch.messageIds, segmentSha256: batch.segmentSha256, boundaries: batch.boundaries, tier: "owner" as const, order: updateByJobId.get(batch.memberJobIds[0]!)?.order ?? 0 }));
	const unsent = [...updates.filter((job) => !memberJobIds.has(job.jobId)), ...batchJobs, ...items].filter((job) => !skipped.has(job.jobId) && !sent.has(job.jobId) && (!finished.has(job.jobId) || ready.has(job.jobId)) && (job.images.length === 0 || job.captureRequired || capturedInboundJobs.has(job.jobId))).sort((a, b) => dispatchRank(a) - dispatchRank(b) || (a.order ?? 0) - (b.order ?? 0));
	const actionable = unsent.filter((job) => !interrupted.has(job.jobId));
	const retiredTasks=new Set(records.flatMap(r=>(r.type==='task_state'&&r.state==='completed')||r.type==='task_abandoned'?[r.taskId]:[]));
	const prompts = actionable.filter((job) => !job.command&&!retiredTasks.has(job.item?.taskId??job.jobId));
	const commands = actionable.filter((job) => job.command);
	return {
		cursor,
		queued: prompts.filter(
			(job) => !requested.has(job.jobId) && !dispatched.has(job.jobId) && !ready.has(job.jobId),
		),
		uncertain: prompts.filter(
			(job) => (requested.has(job.jobId) || dispatched.has(job.jobId)) && !ready.has(job.jobId),
		),
		pendingCommands: commands.filter((job) => !commandsStarted.has(job.jobId) && !ready.has(job.jobId)),
		uncertainCommands: commands.filter((job) => commandsStarted.has(job.jobId) && !ready.has(job.jobId)),
		repliesToRetry: unsent
			.filter((job) => ready.has(job.jobId))
			.map((job) => ({ ...job, reply: ready.get(job.jobId) as string })),
		orphanedActivities: [...activities.values()],
	};
}

export function splitPlainText(text: string, limit = 4_000): string[] {
	if (text.length <= limit) return [text];
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > limit) {
		const window = remaining.slice(0, limit + 1);
		let split = Math.max(window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" "));
		if (split < Math.floor(limit * 0.6)) split = limit;
		chunks.push(remaining.slice(0, split));
		remaining = remaining.slice(split).trimStart();
	}
	if (remaining) chunks.push(remaining);
	return chunks;
}

export class TelegramOwnerBridge {
	private records: JournalRecord[] = [];
	private retiredUpdates = new Set<number>();
	private retiredItems = new Set<string>();

	private installRecords(rows: JournalRecord[]): void {
		const checkpoint = rows.find(r => r.type === "retention_checkpoint");
		this.retiredUpdates = new Set(checkpoint?.updateIds);
		this.retiredItems = new Set(checkpoint?.itemIds);
		this.records = rows;
	}
	private active?: Job;
	private dispatchConfirmed = false;
	private sawOwnInput = false;
	private assistantText?: string;
	private turnOutcome?: TurnOutcome;
	private stopped = false;
	private appendTail: Promise<void> = Promise.resolve();
	private batchTail: Promise<void> = Promise.resolve();

	private readonly journal: Journal;
	private readonly ownerUserId: number;
	private readonly privateChatId: number;
	private readonly formattedDelivery: boolean;
	private readonly groupReplyError?: TelegramBridgeOptions['groupReplyError'];
	private readonly inboundQuietWindowMs: number;
	private readonly groupChatId?: number;
	private readonly now: () => number;

	constructor(journal: Journal, ownerUserId: number, privateChatId: number, options: TelegramBridgeOptions = {}) {
		this.journal = journal;
		this.ownerUserId = ownerUserId;
		this.privateChatId = privateChatId;
		this.formattedDelivery = options.formattedDelivery === true;
		this.inboundQuietWindowMs = options.inboundQuietWindowMs ?? DEFAULT_INBOUND_QUIET_WINDOW_MS;
		if (!Number.isSafeInteger(this.inboundQuietWindowMs) || (this.inboundQuietWindowMs !== 0 && this.inboundQuietWindowMs < MIN_INBOUND_QUIET_WINDOW_MS) || this.inboundQuietWindowMs > MAX_INBOUND_QUIET_WINDOW_MS) throw new StateCorruptionError("Inbound quiet window is out of bounds");
		this.now = options.now ?? Date.now;
		this.groupChatId = options.groupChatId;
		this.groupReplyError = options.groupReplyError;
	}

	/** Group updates in arrival order. */
	groupUpdates(): Array<{ updateId: number; payload: GroupUpdatePayload }> {
		return this.records.filter((record): record is Extract<JournalRecord, { type: "update" }> => record.type === "update" && record.disposition === "group" && Boolean(record.group)).map((record) => ({ updateId: record.updateId, payload: record.group! }));
	}

	taskId(job: Job): string { return job.item?.taskId ?? job.jobId; }
	taskState(taskId: string): Extract<TaskRecord,{type:'task_state'}> | undefined {
		return this.records.findLast((r): r is Extract<TaskRecord,{type:'task_state'}> => r.type === 'task_state' && r.taskId === taskId);
	}
	private async setTaskState(taskId: string, state: 'executing'|'waiting'|'completed', disposition?: Disposition): Promise<void> {
		if (this.taskState(taskId)?.state === 'completed') return;
		await this.append({type:'task_state',taskId,state,...(disposition?{disposition}:{}),timestamp:new Date(this.now()).toISOString()},()=>this.taskState(taskId)?.state!=='completed');
	}
	isTaskAbandoned(taskId:string):boolean{return this.records.some(r=>r.type==='task_abandoned'&&r.taskId===taskId);}
	private rootItem(taskId: string): WorkItem | undefined { return this.itemFor(taskId); }
	obligationFor(taskId: string): Obligation | undefined { return this.rootItem(taskId)?.obligation; }
	async completeObligation(requestId: string, recipientBotId: number, disposition: Disposition): Promise<void> {
		const ids=new Set(this.records.filter((r):r is Extract<JournalRecord,{type:'work_item'}>=>r.type==='work_item'&&r.obligation?.requestId===requestId&&r.obligation.recipientBotId===recipientBotId).map(r=>r.taskId??r.itemId));
		for(const taskId of ids){
			await this.setTaskState(taskId,'completed',disposition);
			for(const job of recover(this.records,this.now()).queued.filter(j=>j.item?.taskId===taskId))await this.append({type:'turn_finished',jobId:job.jobId,mode:'silent',timestamp:new Date(this.now()).toISOString()});
			await this.reconcileCompletedResults(taskId);
		}
	}
	private async reconcileCompletedResults(taskId:string):Promise<void>{
		if(this.taskState(taskId)?.state!=='completed'||this.isTaskAbandoned(taskId))return;
		for(const result of this.pendingResults(taskId)){
			const origin=this.rootItem(taskId),chatId=origin?.reply.kind==='group'?origin.reply.chatId:this.groupChatId;
			await this.admitItem({channel:'group',authority:'peer',sender:`configured peer ${result.recipientBotId}`,information:true,text:result.text,reply:chatId?{kind:'group',chatId}:{kind:'none'},itemId:workItemIdForKey('group',`result-info:${taskId}:${result.messageId}`),context:[`Informational result for completed request ${result.requestId}. Do not resume its old destination.`]});
		}
	}
	async addDependency(taskId: string, requestId: string, recipients: number[]): Promise<void> {
		if (this.taskState(taskId)?.state === 'completed' || this.records.some(r=>r.type==='task_dependency'&&r.taskId===taskId&&r.requestId===requestId)) return;
		await this.append({type:'task_dependency',taskId,requestId,recipients,timestamp:new Date(this.now()).toISOString()},()=>this.taskState(taskId)?.state!=='completed'&&!this.records.some(r=>r.type==='task_dependency'&&r.taskId===taskId&&r.requestId===requestId));
	}
	dependency(requestId: string): Extract<TaskRecord,{type:'task_dependency'}> | undefined {
		return this.records.find((r):r is Extract<TaskRecord,{type:'task_dependency'}>=>r.type==='task_dependency'&&r.requestId===requestId);
	}
	private results(taskId: string): Array<Extract<TaskRecord,{type:'task_result'}>> {
		return [...new Map(this.records.filter((r):r is Extract<TaskRecord,{type:'task_result'}>=>r.type==='task_result'&&r.taskId===taskId).map(r=>[r.messageId,r])).values()];
	}
	pendingResults(taskId: string): Array<Extract<TaskRecord,{type:'task_result'}>> {
		const consumed = new Set(this.records.filter((r):r is Extract<TaskRecord,{type:'task_presented'}>=>r.type==='task_presented'&&r.taskId===taskId&&this.records.some(d=>d.type==='dispatched'&&d.jobId===r.jobId)).flatMap(r=>r.messageIds));
		return this.results(taskId).filter(r=>!consumed.has(r.messageId));
	}
	private pendingDependencies(taskId: string): Array<{requestId:string;recipientBotId:number}> {
		return this.records.filter((r):r is Extract<TaskRecord,{type:'task_dependency'}>=>r.type==='task_dependency'&&r.taskId===taskId).flatMap(r=>r.recipients.filter(id=>!this.results(taskId).some(x=>x.requestId===r.requestId&&x.recipientBotId===id)).map(recipientBotId=>({requestId:r.requestId,recipientBotId})));
	}
	async receiveResult(input: Omit<Extract<TaskRecord,{type:'task_result'}>,'type'|'timestamp'>): Promise<boolean> {
		if (this.taskState(input.taskId)?.state==='completed'||this.results(input.taskId).some(r=>r.requestId===input.requestId&&r.recipientBotId===input.recipientBotId)) return false;
		await this.append({type:'task_result',...input,timestamp:new Date(this.now()).toISOString()});
		return this.taskState(input.taskId)?.state !== 'completed';
	}
	get taskStatus(): Array<{taskId:string;state:string;disposition?:Disposition;pending:Array<{requestId:string;recipientBotId:number}>}> {
		const states = new Map<string, Extract<TaskRecord, { type: 'task_state' }>>();
		const dependencies = new Set<string>();
		const abandoned = new Set<string>();
		for (const record of this.records) {
			if (record.type === 'task_state') states.set(record.taskId, record);
			if (record.type === 'task_abandoned') abandoned.add(record.taskId);
			if (record.type === 'task_dependency') dependencies.add(record.taskId);
		}
		return [...states.values()].filter(row => !abandoned.has(row.taskId) || row.state === "completed").map(({ taskId, state, disposition }) => ({
			taskId, state, disposition,
			pending: dependencies.has(taskId) ? this.pendingDependencies(taskId) : [],
		}));
	}
	continuations(): Array<Omit<WorkItem,'timestamp'>> {
		return this.taskStatus.filter(t=>t.state==='waiting'&&!this.isTaskAbandoned(t.taskId)&&this.pendingResults(t.taskId).length&&!this.records.some(r=>r.type==='task_output'&&r.taskId===t.taskId&&r.mode==='terminal')).flatMap(t=>{
			const original=this.rootItem(t.taskId), privateJob=this.privateJobFor(t.taskId);
			if (!original&&!privateJob) return [];
			const result=this.pendingResults(t.taskId)[0]!;
			return [{...(original??{channel:'private' as const,authority:'owner' as const,sender:'the owner',text:privateJob!.text,reply:{kind:'private' as const,messageId:privateJob!.messageId}}),taskId:t.taskId,itemId:workItemIdForKey('group',`continue:${t.taskId}:${result.messageId}`),context:[...(original?.context??[]),'Continue the recorded waiting task. Evaluate child results before replying to its pinned audience.']}];
		});
	}
	acceptedTerminalReply(job:Job):Extract<GroupWork,{kind:'reply'}>|undefined{
		const obligation=job.item?.obligation;
		if(!obligation)return undefined;
		const plan=this.records.findLast(r=>r.type==='group_send_planned'&&r.work?.kind==='reply'&&r.work.requestId===obligation.requestId&&r.work.recipientBotId===obligation.recipientBotId&&this.records.some(a=>a.type==='group_send_accepted'&&a.sendId===r.sendId));
		return plan?.type==='group_send_planned'&&plan.work?.kind==='reply'?plan.work:undefined;
	}
	async failBeforeStart(job: Job, text: string): Promise<void> {
		await this.prepareOutput(job, "terminal", "failed");
		await this.append({ type: "reply_ready", jobId: job.jobId, text, timestamp: new Date(this.now()).toISOString() });
	}

	private async retireSuppliedReply(job:Job):Promise<boolean>{
		const reply=this.acceptedTerminalReply(job);
		if(!reply)return false;
		// Telegram acceptance suppresses duplicate output, not metadata recovery or completion.
		await this.prepareOutput(job,'terminal',reply.disposition);
		await this.setTaskState(this.taskId(job),'waiting');
		await this.append({type:'turn_finished',jobId:job.jobId,mode:'waiting',timestamp:new Date(this.now()).toISOString()});
		return true;
	}
	private async prepareOutput(job: Job, mode:'terminal'|'progress', disposition:Disposition='completed'): Promise<void> {
		const taskId=this.taskId(job), obligation=job.item?.obligation;
		const work:GroupWork=obligation&&mode==='terminal'?{version:1,kind:'reply',...obligation,disposition}:{version:1,kind:'notify',recipients:[]};
		if(!this.records.some(r=>r.type==='task_output'&&r.jobId===job.jobId)) await this.append({type:'task_output',taskId,jobId:job.jobId,mode,disposition,...(job.item?.reply.kind==='group'?{work}:{}),timestamp:new Date(this.now()).toISOString()});
	}
	private async outputAccepted(job:Job):Promise<void>{
		const output=this.records.findLast((r):r is Extract<TaskRecord,{type:'task_output'}>=>r.type==='task_output'&&r.jobId===job.jobId);
		if(output?.mode==='terminal') {await this.setTaskState(output.taskId,'completed',output.disposition);await this.reconcileCompletedResults(output.taskId);}
	}

	/** Delivery can commit before completion; reconcile that boundary without transport calls. */
	private async reconcileDeliveredTasks(): Promise<void> {
		const sent = new Set<string>();
		const completed = new Set<string>();
		const withResults = new Set<string>();
		for (const record of this.records) {
			if (record.type === "reply_sent") sent.add(record.jobId);
			if (record.type === "task_state" && record.state === "completed") completed.add(record.taskId);
			if (record.type === "task_result") withResults.add(record.taskId);
		}
		// Most historical outputs are already complete and have no child results.
		// Only revisit tasks with work left at the delivery/completion boundary.
		for (const record of this.records) {
			if (record.type !== "task_output" || record.mode !== "terminal" || !sent.has(record.jobId)) continue;
			if (!completed.has(record.taskId)) {
				await this.setTaskState(record.taskId, "completed", record.disposition);
				completed.add(record.taskId);
			}
			if (withResults.delete(record.taskId)) await this.reconcileCompletedResults(record.taskId);
		}
	}

	appendGroupRecord(record: GroupProgressRecord): Promise<void> {
		return this.append(record);
	}

	async initialize(): Promise<Recovery> {
		const loaded = await this.journal.load();
		validateMediaLifecycle(loaded);
		recover(loaded, this.now());
		this.installRecords(loaded);
		await this.reconcileDeliveredTasks();
		const resultTasks = new Set(this.records.filter(record => record.type === "task_result").map(record => record.taskId));
		for (const taskId of resultTasks) await this.reconcileCompletedResults(taskId);
		return recover(this.records,this.now());
	}

	get activeJob(): Job | undefined {
		return this.active;
	}

	get marker(): string | undefined {
		if (!this.active) return undefined;
		if (this.active.item) return `${WORK_ITEM_MARKER_PREFIX}${this.active.jobId}]`;
		return this.active.batchId ? `[telegram-batch:${this.active.batchId}]` : `[telegram-job:${this.active.jobId}]`;
	}

	get nextBatchReadyDelayMs(): number | undefined {
		const open = [...this.latestBatchRecords().values()].filter((batch) => batch.state === "open").sort((a, b) => new Date(a.readyAt).valueOf() - new Date(b.readyAt).valueOf())[0];
		return open ? Math.max(0, new Date(open.readyAt).valueOf() - this.now()) : undefined;
	}

	get queueDepth(): number {
		return recover(this.records, this.now()).queued.length;
	}

	private hasPendingWork(): boolean {
		const state = recover(this.records, this.now());
		return Boolean(this.active) || state.queued.length > 0 || state.uncertain.length > 0 || state.pendingCommands.length > 0 || state.uncertainCommands.length > 0 || this.nextBatchReadyDelayMs !== undefined;
	}

	private async skipSupersededIdleWork(): Promise<void> {
		const queued = recover(this.records, this.now()).queued;
		const collectingPrivate = this.nextBatchReadyDelayMs !== undefined;
		for (const job of queued) {
			if (job.item?.admission !== "idle") continue;
			if (!collectingPrivate && !queued.some((other) => other.jobId !== job.jobId && dispatchRank(other) < dispatchRank(job))) continue;
			await this.append({ type: "work_skipped", jobId: job.jobId, reason: "higher-priority", timestamp: new Date(this.now()).toISOString() });
		}
	}

	/** Pending private-chat replies, which hold back further private dispatch to keep replies in order. */
	get pendingReplyCount(): number {
		return recover(this.records, this.now()).repliesToRetry.filter((job) => !job.item || job.item.reply.kind === "private").length;
	}

	get queueDepthByTier(): { owner: number; peer: number } {
		const queued = recover(this.records, this.now()).queued;
		return { owner: queued.filter((job) => job.tier !== "peer").length, peer: queued.filter((job) => job.tier === "peer").length };
	}

	/** Private-owner recency facts. Idle does not clear them, and no window is applied. */
	get ownerActivity(): OwnerActivity {
		return privateOwnerActivity(this.records, this.privateChatId);
	}

	/** Durably admits a non-private work item. Repeating an item ID returns the original item. */
	async admitItem(input: Omit<WorkItem, "itemId" | "timestamp"> & { itemId?: string }): Promise<{ item: WorkItem; duplicate: boolean }> {
		const itemId = input.itemId ?? (input.idempotencyKey ? workItemIdForKey(input.channel, input.idempotencyKey) : randomUUID());
		const existing = this.records.find((record): record is Extract<JournalRecord, { type: "work_item" }> => record.type === "work_item" && record.itemId === itemId);
		if (existing) {
			const { type: _type, schemaVersion: _schemaVersion, ...item } = existing;
			return { item, duplicate: true };
		}
		if (this.retiredItems.has(itemId)) {
			return { item: { ...input, itemId, timestamp: new Date(this.now()).toISOString() }, duplicate: true };
		}
		if (input.admission === "idle" && this.hasPendingWork()) throw new IdleAdmissionRefused();
		const { itemId: _ignored, ...fields } = input;
		const record: Extract<JournalRecord, { type: "work_item" }> = { type: "work_item", schemaVersion: 1, ...fields, itemId, timestamp: new Date(this.now()).toISOString() };
		validateWorkItem(record);
		await this.append(record);
		const { type: _type, schemaVersion: _schemaVersion, ...item } = record;
		return { item, duplicate: false };
	}

	/** Queue a follow-up from the active turn. It inherits that turn's audience and does not use the queue endpoint. */
	async queueFollowUp(toolCallId: string, input: { text: string; model?: string; thinking?: string }): Promise<{ item: WorkItem; duplicate: boolean }> {
		const parent = this.active;
		if (!parent || this.status !== "running" || parent.command) throw new Error("A follow-up can only be queued during an active turn");
		if (!toolCallId || !input.text.trim()) throw new Error("A follow-up needs the tool call and text");
		const audience = parent.item ?? {
			channel: "private" as const,
			authority: "owner" as const,
			sender: "the owner",
			reply: parent.messageId > 0 ? { kind: "private" as const, messageId: parent.messageId } : { kind: "private" as const },
		};
		const restriction = (parent.item?.context ?? []).filter((line) => line.startsWith("Informational result for completed request ") && line.endsWith("Do not resume its old destination."));
		return this.admitItem({
			channel: audience.channel,
			authority: audience.authority,
			sender: audience.sender,
			text: input.text,
			reply: audience.reply,
			followUp: true,
			...(parent.item?.information ? { information: true } : {}),
			context: ["Follow-up queued from the active turn.", ...restriction],
			idempotencyKey: `self-queue:${parent.jobId}:${toolCallId}`,
			...(input.model ? { model: input.model } : {}),
			...(input.thinking ? { thinking: input.thinking } : {}),
		});
	}

	get pendingCommands(): Job[] {
		return recover(this.records, this.now()).pendingCommands;
	}

	get uncertainCommands(): Job[] {
		return recover(this.records, this.now()).uncertainCommands;
	}

	get cursor(): number | undefined {
		return recover(this.records, this.now()).cursor;
	}

	get orphanedActivities(): Array<{ jobId: string; messageId: string }> {
		return recover(this.records, this.now()).orphanedActivities;
	}

	get status(): "idle" | "dispatch-unconfirmed" | "running" | "stopped" {
		if (this.stopped) return "stopped";
		if (!this.active) return "idle";
		return this.dispatchConfirmed ? "running" : "dispatch-unconfirmed";
	}

	get journalRecords(): readonly JournalRecord[] {
		return this.records;
	}

	appendSelectorRecord(record: SelectorRecord): Promise<void> {
		return this.append(record);
	}

	appendArchiveRecord(record: Extract<JournalRecord, { type: "projection_needed" | "projection_committed" | "projection_deferred" }>): Promise<void> {
		return this.append(record);
	}

	/** Run only between turns. Admission and archive receipts queue behind the snapshot. */
	compact(): Promise<boolean> {
		return this.batchWork(() => {
			const result = this.appendTail.then(async () => {
				if (this.active || this.stopped || !this.journal.replace) return false;
				const now = this.now();
				const before = recover(this.records, now);
				const rows = compactRecords(this.records, now, before.cursor, this.ownerActivity, before.orphanedActivities);
				if (!rows) return false;
				validateMediaLifecycle(rows);
				const after = recover(rows, now);
				const deliveries = (state: Recovery) => state.repliesToRetry.map(job => [job.jobId, job.reply]);
				if (before.cursor !== after.cursor || JSON.stringify(deliveries(before)) !== JSON.stringify(deliveries(after)) ||
					JSON.stringify(before.orphanedActivities) !== JSON.stringify(after.orphanedActivities) ||
					JSON.stringify(this.ownerActivity) !== JSON.stringify(privateOwnerActivity(rows, this.privateChatId))) {
					throw new StateCorruptionError("Journal compaction would lose durable state");
				}
				await this.journal.replace(rows);
				this.installRecords(rows);
				return true;
			});
			this.appendTail = result.then(() => undefined, () => undefined);
			return result;
		});
	}

	private append(record: JournalRecord,guard?:()=>boolean): Promise<void> {
		const result = this.appendTail.then(async () => {
			if(guard&&!guard())return;
			await this.journal.append(record);
			this.records.push(record);
		});
		this.appendTail = result.catch(() => undefined);
		return result;
	}

	/** Serialize batch revisions independently of slow reply/model operations. */
	private batchWork<T>(work: () => Promise<T>): Promise<T> {
		const result = this.batchTail.then(work);
		this.batchTail = result.then(() => undefined, () => undefined);
		return result;
	}

	private latestBatchRecords(): Map<string, Extract<JournalRecord, { type: "inbound_batch" }>> {
		const latest = new Map<string, Extract<JournalRecord, { type: "inbound_batch" }>>();
		for (const record of this.records) if (record.type === "inbound_batch") latest.set(record.batchId, record);
		return latest;
	}

	private latestBatch(batchId: string): Extract<JournalRecord, { type: "inbound_batch" }> | undefined {
		return this.latestBatchRecords().get(batchId);
	}

	private latestOpenBatch(): Extract<JournalRecord, { type: "inbound_batch" }> | undefined {
		return [...this.latestBatchRecords().values()].reverse().find((batch) => batch.state === "open");
	}

	private async sealOpenBatch(): Promise<void> {
		const open = this.latestOpenBatch();
		if (open) await this.append({ ...open, revision: open.revision + 1, state: "sealed" });
	}

	sealReadyBatches(): Promise<number> {
		return this.batchWork(() => this.sealReadyBatchesNow());
	}

	private async sealReadyBatchesNow(): Promise<number> {
		const ready = [...this.latestBatchRecords().values()].filter((batch) => batch.state === "open" && new Date(batch.readyAt).valueOf() <= this.now()).sort((a, b) => new Date(a.readyAt).valueOf() - new Date(b.readyAt).valueOf());
		for (const batch of ready) await this.append({ ...batch, revision: batch.revision + 1, state: "sealed" });
		return ready.length;
	}

	private updateForJob(jobId: string): Extract<JournalRecord, { type: "update" }> | undefined {
		return [...this.records].reverse().find((record): record is Extract<JournalRecord, { type: "update" }> => record.type === "update" && record.jobId === jobId);
	}

	/**
	 * Admits a private text part. A part Desktop could not have cut further (at most 1984 code points) is final:
	 * it closes the open batch it continues, or stays a standalone job. A longer part opens or extends a batch that
	 * waits three seconds from admission for a continuation. A part joins only before that deadline
	 * and only when Desktop's cut rule reproduces the previous part with some joiner.
	 * Returns the batch the part joined, or undefined for a standalone job.
	 */
	private async addTextToBatch(job: Job, part: TelegramText): Promise<string | undefined> {
		const now = this.now();
		const final = !mayHaveContinuation(part.text);
		let open = this.latestOpenBatch();
		let joiner: string | undefined;
		if (open) {
			const previousJobId = open.memberJobIds.at(-1);
			const previous = previousJobId ? this.updateForJob(previousJobId) : undefined;
			if (previous && now < new Date(open.readyAt).valueOf()) joiner = chooseSplitJoiner(telegramTextOf(previous), part)?.joiner;
			if (joiner === undefined) {
				await this.sealOpenBatch();
				open = undefined;
			}
		}
		const readyAt = final ? open?.readyAt ?? new Date(now).toISOString() : new Date(now + PRIVATE_COLLECTION_MS).toISOString();
		if (!open) {
			if (final) return undefined;
			const batchId = randomUUID();
			await this.append({ type: "inbound_batch", schemaVersion: 1, batchId, revision: 1, state: "open", openedAt: new Date(now).toISOString(), readyAt, memberJobIds: [job.jobId], messageIds: [job.messageId], segmentSha256: [sha256(job.text)], boundaries: [{ start: 0, end: job.text.length }], text: job.text, finalMessageId: job.messageId });
			return batchId;
		}
		const start = open.text.length + joiner!.length;
		const extended: BatchRecord = { ...open, revision: open.revision + 1, readyAt, memberJobIds: [...open.memberJobIds, job.jobId], messageIds: [...open.messageIds, job.messageId], segmentSha256: [...open.segmentSha256, sha256(job.text)], boundaries: [...open.boundaries, { start, end: start + job.text.length }], text: `${open.text}${joiner}${job.text}`, finalMessageId: job.messageId };
		await this.append(extended);
		if (final) await this.append({ ...extended, revision: extended.revision + 1, state: "sealed" });
		return open.batchId;
	}

	ingestBatch(updates: TelegramUpdate[], local?: (update: TelegramUpdate) => Promise<boolean>, onAccepted?: (job: Job) => void): Promise<Recovery & { acceptedModelInput: boolean; acceptedModelInputCount: number }> {
		return this.batchWork(() => this.ingestBatchNow(updates, local, onAccepted));
	}

	private async ingestBatchNow(updates: TelegramUpdate[], local?: (update: TelegramUpdate) => Promise<boolean>, onAccepted?: (job: Job) => void): Promise<Recovery & { acceptedModelInput: boolean; acceptedModelInputCount: number }> {
		const seen = new Set(this.records.filter((r) => r.type === "update").map((r) => r.updateId));
		let acceptedModelInputCount = 0;
		for (const update of updates) {
			if (seen.has(update.update_id) || this.retiredUpdates.has(update.update_id)) {
				// Even redelivered callback queries need an answer to clear the spinner.
				if (update.callback_query) await local?.(update);
				continue;
			}
			if (await local?.(update)) {
				await this.append({ type: "update", schemaVersion: 2, updateId: update.update_id, disposition: "local", timestamp: new Date(this.now()).toISOString() });
				seen.add(update.update_id);
				continue;
			}
			const message = update.message;
			let disposition: UpdateDisposition;
			let image: TelegramImageRef | undefined;
			const group = this.classifyGroup(update);
			if (group) {
				await this.append({ type: "update", schemaVersion: 2, updateId: update.update_id, disposition: "group", timestamp: new Date(this.now()).toISOString(), group });
				seen.add(update.update_id);
				continue;
			}
			if (
				message &&
				message.chat.type === "private" &&
				message.chat.id === this.privateChatId &&
				message.from?.id === this.ownerUserId
			) {
				image = imageFromMessage(message);
				const hasText = Boolean(message.text?.trim());
				disposition = hasText || image ? "accepted" : "unsupported";
			} else {
				disposition = message ? "unauthorized" : "unsupported";
			}
			const accepted = disposition === "accepted";
			// Desktop keeps the indentation in front of a leading code block; trim the way it does.
			const text = (message?.text ? desktopTrim({ text: message.text, entities: message.entities ?? [] }).text : "") || message?.caption?.trim() || "Please analyze this image.";
			const parsedCommand = accepted ? parseTelegramOwnerCommand(text) : undefined;
			const jobId = accepted ? randomUUID() : undefined;
			const command = parsedCommand?.kind === "known" ? parsedCommand.name : parsedCommand ? "unknown" as const : undefined;
			await this.append({ type: "update", schemaVersion: accepted && image ? 3 : 2, updateId: update.update_id, disposition, timestamp: new Date(this.now()).toISOString(), ...(accepted ? { jobId, messageId: message!.message_id, chatId: message!.chat.id, userId: message!.from!.id, text, rawText: message?.text ?? message?.caption ?? "", telegramDate: message?.date, telegramEditDate: message?.edit_date, entities: message?.entities ?? message?.caption_entities, images: image ? [image] : [], command } : {}) });
			if (accepted) {
				const job: Job = { jobId: jobId!, updateId: update.update_id, messageId: message!.message_id, text, telegramDate: message!.date, images: image ? [image] : [], command };
				if (!command) acceptedModelInputCount += 1;
				let batchId: string | undefined;
				if (!command && !image && Boolean(message?.text?.trim()) && this.inboundQuietWindowMs > 0) {
					batchId = await this.addTextToBatch(job, { text, entities: entitiesForText(message!.text!, text, message!.entities) });
				} else await this.sealOpenBatch();
				onAccepted?.(batchId ? { ...job, jobId: batchId, batchId } : job);
			}
			seen.add(update.update_id);
		}
		return { ...recover(this.records, this.now()), acceptedModelInput: acceptedModelInputCount > 0, acceptedModelInputCount };
	}

	private classifyGroup(update: TelegramUpdate): GroupUpdatePayload | undefined {
		if (this.groupChatId === undefined) return undefined;
		const member = update.chat_member ?? update.my_chat_member;
		if (member) {
			if (member.chat.id === this.groupChatId) return { kind: "member", member, self: Boolean(update.my_chat_member) };
			return member.chat.type === "private" ? undefined : { kind: "foreign-chat", chatId: member.chat.id, chatType: member.chat.type };
		}
		const message = update.message;
		if (!message) return undefined;
		if (message.chat.id === this.groupChatId) return { kind: "message", message };
		return message.chat.type === "private" ? undefined : { kind: "foreign-chat", chatId: message.chat.id, chatType: message.chat.type };
	}

	pendingInboundMediaJobs(): Job[] {
		const captures = new Map(this.records.filter((record): record is Extract<JournalRecord, { type: "media_captured" }> => record.type === "media_captured" && record.direction === "in").map((record) => [record.jobId, record]));
		return this.records.filter((record): record is Extract<JournalRecord, { type: "update" }> => record.type === "update" && record.schemaVersion === 3 && record.disposition === "accepted" && Boolean(record.jobId && record.messageId && record.text && record.images?.length) && !captures.has(record.jobId!)).map((record) => ({ jobId: record.jobId!, updateId: record.updateId, messageId: record.messageId!, text: record.text!, telegramDate: record.telegramDate, images: record.images!, command: record.command }));
	}

	private capturedMedia(jobId: string, direction: "in" | "out"): Extract<JournalRecord, { type: "media_captured" }>[] {
		return this.records.filter((record): record is Extract<JournalRecord, { type: "media_captured" }> => record.type === "media_captured" && record.jobId === jobId && record.direction === direction);
	}

	async recordInboundMedia(job: Job, captured: readonly ResolvedArchivedImage[]): Promise<void> {
		const existing = new Set(this.capturedMedia(job.jobId, "in").map((record) => record.mediaId));
		for (let index = 0; index < captured.length; index++) {
			const item = captured[index]!;
			const source = job.images[index];
			const mediaId = `in:${job.jobId}:${index}:${item.attachment.sha256}`;
			if (existing.has(mediaId)) continue;
			await this.append({ type: "media_captured", schemaVersion: 1, mediaId, jobId: job.jobId, direction: "in", attachment: item.attachment, telegram: { updateId: job.updateId, messageId: job.messageId, ...(source ? { fileId: source.fileId } : {}) }, timestamp: new Date(this.now()).toISOString() });
		}
	}

	equivalentOutboundPhoto(attachment: ArchivedTelegramAttachment, caption: string | undefined, replyToMessageId: number): { plan: Extract<JournalRecord, { type: "photo_send_planned" }>; receipt?: Extract<JournalRecord, { type: "photo_sent" }> } | undefined {
		const deliveryKey = outboundPhotoDeliveryKey(attachment, caption, replyToMessageId);
		const plan = this.records.find((record): record is Extract<JournalRecord, { type: "photo_send_planned" }> => record.type === "photo_send_planned" && record.deliveryKey === deliveryKey);
		return plan ? { plan, receipt: this.outboundPhotoReceipt(plan.photoId) } : undefined;
	}

	async planOutboundPhoto(photoId: string, job: Job, caption: string | undefined, attachment: ArchivedTelegramAttachment): Promise<Extract<JournalRecord, { type: "photo_send_planned" }>> {
		const plans = this.records.filter((record): record is Extract<JournalRecord, { type: "photo_send_planned" }> => record.type === "photo_send_planned" && record.photoId === photoId);
		if (plans.length > 1) throw new StateCorruptionError("Outbound photo has duplicate plans");
		const planned: Extract<JournalRecord, { type: "photo_send_planned" }> = { type: "photo_send_planned", schemaVersion: 1, photoId, deliveryKey: outboundPhotoDeliveryKey(attachment, caption, job.messageId), jobId: job.jobId, caption: caption ?? "", replyToMessageId: job.messageId, attachment, timestamp: new Date(this.now()).toISOString() };
		if (plans[0]) {
			const { timestamp: _existingTimestamp, ...existingIdentity } = plans[0];
			const { timestamp: _plannedTimestamp, ...plannedIdentity } = planned;
			if (JSON.stringify(existingIdentity) !== JSON.stringify(plannedIdentity)) throw new StateCorruptionError("Outbound photo plan identity changed");
			return plans[0];
		}
		const mediaId = `out:${photoId}:${attachment.sha256}`;
		const capture = this.records.find((record): record is Extract<JournalRecord, { type: "media_captured" }> => record.type === "media_captured" && record.mediaId === mediaId);
		if (capture && (capture.jobId !== job.jobId || JSON.stringify(capture.attachment) !== JSON.stringify(attachment))) throw new StateCorruptionError("Outbound photo media capture identity changed");
		if (!capture) await this.append({ type: "media_captured", schemaVersion: 1, mediaId, jobId: job.jobId, direction: "out", attachment, telegram: {}, timestamp: planned.timestamp });
		await this.append(planned);
		return planned;
	}

	outboundPhotoPlan(photoId: string): Extract<JournalRecord, { type: "photo_send_planned" }> | undefined {
		const plans = this.records.filter((record): record is Extract<JournalRecord, { type: "photo_send_planned" }> => record.type === "photo_send_planned" && record.photoId === photoId);
		if (plans.length > 1) throw new StateCorruptionError("Outbound photo has duplicate plans");
		return plans[0];
	}

	outboundPhotoReceipt(photoId: string): Extract<JournalRecord, { type: "photo_sent" }> | undefined {
		const receipts = this.records.filter((record): record is Extract<JournalRecord, { type: "photo_sent" }> => record.type === "photo_sent" && record.photoId === photoId);
		if (receipts.length > 1) throw new StateCorruptionError("Outbound photo has duplicate receipts");
		return receipts[0];
	}

	async recordOutboundPhotoSent(photoId: string, jobId: string, messageId: string): Promise<void> {
		if (!/^[1-9][0-9]*$/.test(messageId)) throw new StateCorruptionError("Telegram returned an invalid photo message ID");
		const existing = this.outboundPhotoReceipt(photoId);
		if (existing) {
			if (existing.jobId !== jobId || existing.messageId !== messageId) throw new StateCorruptionError("Outbound photo receipt identity changed");
			return;
		}
		await this.append({ type: "photo_sent", schemaVersion: 1, photoId, jobId, messageId, timestamp: new Date(this.now()).toISOString() });
	}

	async startCommand(job: Job): Promise<void> {
		if (!job.command) throw new Error("Cannot start a non-command Telegram job");
		await this.append({ type: "command_started", jobId: job.jobId, command: job.command });
	}

	async completeCommand(job: Job, text: string): Promise<void> {
		if (!job.command) throw new Error("Cannot complete a non-command Telegram job");
		await this.append({ type: "reply_ready", jobId: job.jobId, text });
	}

	async interruptCommand(job: Job, reason: string, notice: string): Promise<void> {
		if (!job.command) throw new Error("Cannot interrupt a non-command Telegram job");
		await this.append({ type: "interrupted", jobId: job.jobId, reason });
		await this.append({ type: "reply_ready", jobId: job.jobId, text: notice });
	}

	async interruptActive(reason: string, notice: string): Promise<Job | undefined> {
		if (!this.active) return undefined;
		const job = this.active;
		await this.append({ type: "interrupted", jobId: job.jobId, reason });
		if(this.taskState(this.taskId(job))?.state==='completed')await this.append({type:'turn_finished',jobId:job.jobId,mode:'silent',timestamp:new Date(this.now()).toISOString()});
		else {await this.prepareOutput(job,'terminal','failed');await this.append({ type: "reply_ready", jobId: job.jobId, text: notice });}
		this.active = undefined;
		this.dispatchConfirmed = false;
		this.sawOwnInput = false;
		this.assistantText = undefined;
		return job;
	}

	async recordActivityStarted(jobId: string, messageId: string, destination?: 'private' | 'group'): Promise<void> {
		await this.append({ type: "activity_started", jobId, messageId, ...(destination?{destination}:{}) });
	}

	async recordActivityCleared(jobId: string, messageId: string, destination?: 'private' | 'group'): Promise<void> {
		await this.append({ type: "activity_cleared", jobId, messageId, ...(destination?{destination}:{}) });
	}

	/** Marks a phase notice finished so existing activity cleanup can delete and recover it. */
	async appendPhaseRelease(jobId: string): Promise<void> {
		if (this.records.some((record) => (record.type === "reply_sent" || record.type === "interrupted" || record.type === "turn_finished") && record.jobId === jobId)) return;
		await this.append({ type: "interrupted", jobId, reason: "Ephemeral phase notice finished" });
	}

	private openActivities(): Array<{ jobId: string; messageId: string; destination: 'private' | 'group' }> {
		const targets = activityTargets(this.records);
		const open = new Map<string, { jobId: string; messageId: string; destination: 'private' | 'group' }>();
		for (const record of this.records) {
			if (record.type === "activity_started") open.set(activityKey(targets, record), { jobId: record.jobId, messageId: record.messageId, destination: activityDestination(targets, record) });
			else if (record.type === "activity_cleared") open.delete(activityKey(targets, record));
		}
		return [...open.values()];
	}

	/** A private-chat job's anchor message and text, for answers that return to it. */
	privateJobFor(jobId: string): { messageId: number; text: string } | undefined {
		const batch = this.latestBatch(jobId);
		if (batch) return { messageId: batch.finalMessageId, text: batch.text };
		const update = this.updateForJob(jobId);
		return update?.messageId !== undefined && update.text !== undefined ? { messageId: update.messageId, text: update.text } : undefined;
	}

	/** Ends queued non-private items, giving each a notice as its reply. Returns the ended items. */
	async interruptQueuedItems(reason: string, notice: string): Promise<WorkItem[]> {
		const ended: WorkItem[] = [];
		for (const job of recover(this.records, this.now()).queued) {
			if (job.jobId === this.active?.jobId) continue;
			if(job.item?.taskId){await this.append({type:'turn_finished',jobId:job.jobId,mode:'silent',timestamp:new Date(this.now()).toISOString()});continue;}
			await this.append({type:'task_abandoned',taskId:this.taskId(job),timestamp:new Date(this.now()).toISOString()});
			await this.prepareOutput(job,'terminal','cancelled');
			await this.append({ type: "interrupted", jobId: job.jobId, reason });
			await this.append({ type: "reply_ready", jobId: job.jobId, text: notice, timestamp: new Date(this.now()).toISOString() });
			if(job.item) ended.push(job.item);
		}
		for(const task of this.taskStatus.filter(t=>t.state==='waiting')){
			const original=this.rootItem(task.taskId),privateJob=this.privateJobFor(task.taskId);
			if(!original&&!privateJob)continue;
			if(!this.isTaskAbandoned(task.taskId))await this.append({type:'task_abandoned',taskId:task.taskId,timestamp:new Date(this.now()).toISOString()});
			const {item}=await this.admitItem({...original,channel:original?.channel??'private',authority:original?.authority??'owner',sender:original?.sender??'the owner',text:notice,reply:original?.reply??{kind:'private',messageId:privateJob!.messageId},taskId:task.taskId,itemId:workItemIdForKey('endpoint',`reset:${task.taskId}`)});
			const job:Job={jobId:item.itemId,item,messageId:item.reply.kind==='none'||(item.reply.kind==='group'&&item.reply.quote)?0:item.reply.messageId??0,updateId:0,text:notice,images:[]};
			if(!this.records.some(r=>r.type==='reply_ready'&&r.jobId===job.jobId)){
				await this.prepareOutput(job,'terminal','cancelled');
				await this.append({type:'interrupted',jobId:job.jobId,reason});
				await this.append({type:'reply_ready',jobId:job.jobId,text:notice,timestamp:new Date(this.now()).toISOString()});
			}
		}
		return ended;
	}

	/** The work item behind a job ID, if the job is not a private-chat job. */
	itemFor(jobId: string): WorkItem | undefined {
		const record = this.records.find((candidate): candidate is Extract<JournalRecord, { type: "work_item" }> => candidate.type === "work_item" && candidate.itemId === jobId);
		if (!record) return undefined;
		const { type: _type, schemaVersion: _schemaVersion, ...item } = record;
		return item;
	}

	/** The open activity or queued-notice message for a job, if any. */
	openActivity(jobId: string, destination?: 'private' | 'group'): string | undefined {
		return this.openActivities().find((activity) => activity.jobId === jobId && (destination === undefined || activity.destination === destination))?.messageId;
	}

	/** Includes receipts whose send failed, so transient feedback ownership can still be released. */
	finishedFeedbackJobs(jobIds: Iterable<string>): Set<string> {
		const terminal = new Set<string>();
		for (const record of this.records) {
			if (record.type === "reply_sent" || record.type === "work_skipped" || record.type === "interrupted" || record.type === "turn_finished") terminal.add(record.jobId);
		}
		return new Set([...jobIds].filter((id) => terminal.has(id) || this.taskState(this.itemFor(id)?.taskId ?? id)?.state === "completed"));
	}

	/** Open activities whose job no longer needs them: its reply was sent, or it ended without one. */
	finishedActivities(): Array<{ jobId: string; messageId: string; destination: 'private' | 'group' }> {
		const activities = this.openActivities();
		const finished = this.finishedFeedbackJobs(activities.map((activity) => activity.jobId));
		return activities.filter((activity) => finished.has(activity.jobId));
	}

	get queuedJobs(): Job[] { return recover(this.records, this.now()).queued; }

	/** Queued jobs waiting behind other work that have no queued notice yet, with their queue position. */
	jobsAwaitingQueuedNotice(): Array<{ job: Job; position: number }> {
		const noticed = new Set(this.openActivities().map((activity) => activity.jobId));
		return recover(this.records, this.now()).queued
			.map((job, position) => ({ job, position }))
			.filter(({ job }) => job.item?.admission !== "idle" && job.jobId !== this.active?.jobId && !noticed.has(job.jobId));
	}

	async interruptUncertain(reason: string, notice?: string): Promise<Job[]> {
		const uncertain = recover(this.records, this.now()).uncertain;
		for (const job of uncertain) {
			await this.append({ type: "interrupted", jobId: job.jobId, reason });
			if(await this.retireSuppliedReply(job))continue;
			if (notice) {await this.prepareOutput(job,'terminal','failed');await this.append({ type: "reply_ready", jobId: job.jobId, text: notice });}
		}
		return uncertain;
	}

	private replyAnchorRejected(jobId: string): boolean {
		const records = this.records.filter((record): record is Extract<JournalRecord, { type: "reply_anchor_rejected" }> => record.type === "reply_anchor_rejected" && record.jobId === jobId);
		if (records.length > 1 || records.some((record) => record.index !== 0 || record.code !== "REPLY_TARGET_MISSING")) throw new StateCorruptionError("Reply anchor rejection receipt is invalid");
		return records.length === 1;
	}

	private async sendWithAnchorRecovery(job: Job, text: string, format: "HTML" | "plain" | undefined, send: SendReply): Promise<string> {
		if (job.messageId <= 0 || this.replyAnchorRejected(job.jobId)) return send(text, undefined, format);
		try {
			return await send(text, job.messageId, format);
		} catch (error) {
			if (!isReplyAnchorRejection(error)) throw error;
			await this.append({ type: "reply_anchor_rejected", jobId: job.jobId, index: 0, code: "REPLY_TARGET_MISSING", timestamp: new Date().toISOString() });
			return send(text, undefined, format);
		}
	}

	private async deliverLegacy(job: Job, text: string, send: SendReply): Promise<void> {
		let firstId = "";
		for (const [index, chunk] of splitPlainText(text).entries()) {
			const id = index === 0 ? await this.sendWithAnchorRecovery(job, chunk, undefined, send) : await send(chunk);
			if (!firstId) firstId = id;
		}
		await this.append({ type: "reply_sent", jobId: job.jobId, messageId: firstId, timestamp: new Date(this.now()).toISOString() });
	}

	/**
	 * Records that the active turn already responded to another agent's message
	 * with a request replying to it, such as a clarifying question. Returns false
	 * otherwise.
	 */
	async recordRespondedByRequest(replyToMessageId: number | undefined, requestMessageId: number): Promise<boolean> {
		const job = this.active;
		const destination = job?.item?.reply;
		// Only a peer's message: replying to the owner's message, such as asking everyone on the owner's behalf, is not a response.
		if (!job || job.item?.authority !== "peer" || destination?.kind !== "group" || !destination.messageId || destination.messageId !== replyToMessageId) return false;
		await this.append({ type: "responded_by_request", jobId: job.jobId, messageId: requestMessageId, timestamp: new Date(this.now()).toISOString() });
		return true;
	}

	private async deliver(job: Job, text: string, send: SendReply, route?: ItemReplyRoute): Promise<void> {
		const destination = job.item?.reply;
		const respondedByRequest = this.records.some((record) => record.type === "responded_by_request" && record.jobId === job.jobId);
		if (destination?.kind === "none" || respondedByRequest) {
			await this.append({ type: "reply_sent", jobId: job.jobId, messageIds: [], timestamp: new Date(this.now()).toISOString() });
			return;
		}
		if (destination?.kind === "group") {
			const groupSend = route?.(job.item!);
			if (!groupSend) throw new ReplyDestinationUnavailableError("The group chat is not available for this reply");
			// Check the entire authored answer before formatting or sending any chunk.
			// This gate also covers durable replies recovered after a restart.
			const detail = this.groupReplyError?.(text);
			if (detail) {
				const timestamp = new Date(this.now()).toISOString();
				await this.append({ type: "turn_failed", jobId: job.jobId, code: "GROUP_MENTION", detail, timestamp });
				const output = this.records.findLast(record => record.type === "task_output" && record.jobId === job.jobId);
				if (output?.type === "task_output" && output.mode === "terminal") {
					await this.setTaskState(output.taskId, "completed", "failed");
				}
				// The existing no-publication receipt prevents endless delivery retries.
				await this.append({ type: "reply_sent", jobId: job.jobId, messageIds: [], timestamp });
				return;
			}
			return this.deliverPlan(job, destination.quote ? quotedReplyText(destination.quote, text) : text, groupSend);
		}
		return this.deliverPlan(job, text, send);
	}

	private async deliverPlan(job: Job, text: string, send: SendReply): Promise<void> {
		const plans = this.records.filter((record): record is Extract<JournalRecord, { type: "reply_plan" }> => record.type === "reply_plan" && record.jobId === job.jobId);
		if (plans.length > 1) throw new StateCorruptionError("Reply job has duplicate durable plans");
		let planRecord = plans[0];
		if (!planRecord) {
			if (!this.formattedDelivery) return this.deliverLegacy(job, text, send);
			planRecord = journalPlan(job.jobId, text, createTelegramTransportPlan(text));
			validateJournalPlan(planRecord, text);
			await this.append(planRecord);
		} else validateJournalPlan(planRecord, text);
		const receipts = new Map<number, Extract<JournalRecord, { type: "reply_chunk_sent" }>>();
		for (const record of this.records.filter((candidate): candidate is Extract<JournalRecord, { type: "reply_chunk_sent" }> => candidate.type === "reply_chunk_sent" && candidate.jobId === job.jobId)) {
			if (!Number.isSafeInteger(record.index) || record.index < 0 || record.index >= planRecord.chunks.length || receipts.has(record.index) || !/^[1-9][0-9]*$/.test(record.messageId) || (record.format !== "HTML" && record.format !== "plain")) throw new StateCorruptionError("Reply chunk receipt is invalid");
			receipts.set(record.index, record);
		}
		const rejected = new Set<number>();
		for (const record of this.records.filter((candidate): candidate is Extract<JournalRecord, { type: "reply_chunk_rejected" }> => candidate.type === "reply_chunk_rejected" && candidate.jobId === job.jobId)) {
			if (!Number.isSafeInteger(record.index) || record.index < 0 || record.index >= planRecord.chunks.length || planRecord.chunks[record.index]?.format !== "HTML" || rejected.has(record.index)) throw new StateCorruptionError("Reply rejection receipt is invalid");
			rejected.add(record.index);
		}
		for (const chunk of planRecord.chunks) {
			if (receipts.has(chunk.index)) continue;
			let format = rejected.has(chunk.index) ? "plain" as const : chunk.format;
			let id: string;
			try {
				id = chunk.index === 0
					? await this.sendWithAnchorRecovery(job, format === "HTML" ? chunk.payload : chunk.plainFallback, format, send)
					: await send(format === "HTML" ? chunk.payload : chunk.plainFallback, undefined, format);
			} catch (error) {
				if (format !== "HTML" || !isHtmlRejection(error)) throw error;
				await this.append({ type: "reply_chunk_rejected", jobId: job.jobId, index: chunk.index, code: "HTML_REJECTED", timestamp: new Date().toISOString() });
				rejected.add(chunk.index);
				format = "plain";
				id = chunk.index === 0
					? await this.sendWithAnchorRecovery(job, chunk.plainFallback, format, send)
					: await send(chunk.plainFallback, undefined, format);
			}
			if (!/^[1-9][0-9]*$/.test(id)) throw new StateCorruptionError("Telegram returned an invalid message ID");
			const receipt = { type: "reply_chunk_sent" as const, jobId: job.jobId, index: chunk.index, messageId: id, format, timestamp: new Date().toISOString() };
			await this.append(receipt);
			receipts.set(chunk.index, receipt);
		}
		const messageIds = planRecord.chunks.map((chunk) => receipts.get(chunk.index)?.messageId);
		if (messageIds.some((id) => id === undefined)) throw new StateCorruptionError("Reply plan is missing a durable chunk receipt");
		await this.append({ type: "reply_sent", jobId: job.jobId, messageIds: messageIds as string[], timestamp: new Date().toISOString() });
	}

	async retryReadyReplies(send: SendReply, route?: ItemReplyRoute): Promise<number> {
		await this.reconcileDeliveredTasks();
		const retries = recover(this.records, this.now()).repliesToRetry;
		let delivered = 0;
		let firstError: unknown;
		let privateBlocked = false;
		for (const job of retries) {
			// Private replies stay in order; a group outage must not hold them.
			const isPrivate = !job.item || job.item.reply.kind === "private";
			if (isPrivate && privateBlocked) continue;
			try {
				await this.deliver(job, job.reply, send, route);
				await this.outputAccepted(job);
				delivered += 1;
			} catch (error) {
				if (isPrivate) privateBlocked = true;
				firstError ??= error;
			}
		}
		if (firstError !== undefined) throw firstError;
		return delivered;
	}

	async dispatchNext(
		sessionId: string,
		sendUserMessage: (text: string, images?: ResolvedImage[]) => void,
		resolveImages?: (images: TelegramImageRef[], archived: readonly ArchivedTelegramAttachment[]) => Promise<ResolvedArchivedImage[]>,
		resolveItemImages?: (item: WorkItem) => Promise<ResolvedImage[]>,
		/** Jobs whose destination is unavailable, such as a paused group, stay queued. */
		canDispatch?: (job: Job) => boolean,
		beforePrompt?: (job: Job) => Promise<"send" | "fail">,
	): Promise<Job | undefined> {
		if (this.active || this.stopped) return undefined;
		await this.sealReadyBatches();
		await this.skipSupersededIdleWork();
		const collectingPrivate = this.nextBatchReadyDelayMs !== undefined;
		let job = recover(this.records, this.now()).queued.find((candidate) =>
			(!collectingPrivate || dispatchRank(candidate) === 0) && (canDispatch?.(candidate) ?? true));
		while (job && beforePrompt && await beforePrompt(job) === "fail") {
			await this.failBeforeStart(job, "The instruction was not run. The model or thinking level could not be applied, and the current chat model was not substituted.");
			job = recover(this.records, this.now()).queued.find((candidate) =>
				(!collectingPrivate || dispatchRank(candidate) === 0) && (canDispatch?.(candidate) ?? true));
		}
		if (!job) return undefined;
		const archived = this.capturedMedia(job.jobId, "in").map((record) => record.attachment);
		const captured = job.images.length ? await resolveImages?.(job.images, archived) : undefined;
		if (job.images.length && !captured) throw new Error("No Telegram image resolver configured");
		if (captured) await this.recordInboundMedia(job, captured);
		const images = job.item?.images?.length && resolveItemImages ? await resolveItemImages(job.item) : captured?.map((item) => item.image);
		this.active = job;
		this.dispatchConfirmed = false;
		this.sawOwnInput = false;
		this.assistantText = undefined;
		if (job.batchId) {
			const batch = this.latestBatch(job.batchId);
			if (!batch) throw new StateCorruptionError("Dispatch batch is missing");
			if (batch.state !== "dispatching") await this.append({ ...batch, revision: batch.revision + 1, state: "dispatching" });
		}
		const taskId=this.taskId(job);
		await this.setTaskState(taskId,'executing');
		const results=this.pendingResults(taskId);
		if(results.length){
			await this.append({type:'task_presented',taskId,jobId:job.jobId,messageIds:results.map(r=>r.messageId),timestamp:new Date(this.now()).toISOString()});
			job.text+=taskResultContext(this.records,job.jobId);
		}
		await this.append({ type: "dispatch_requested", jobId: job.jobId, sessionId });
		sendUserMessage(`${this.marker}\n${job.text}`, images);
		return job;
	}

	observeInput(source: string, text: string): "continue" | "handled" {
		if (!this.active) return "continue";
		if (source === "extension" && text.startsWith(`${this.marker}\n`)) this.sawOwnInput = true;
		if (source === "interactive") return "handled";
		return "continue";
	}

	async beforeAgentStart(prompt: string, sessionId: string): Promise<boolean> {
		if (this.dispatchConfirmed || !this.active || !this.sawOwnInput || !prompt.startsWith(`${this.marker}\n`)) return false;
		await this.append({ type: "dispatched", jobId: this.active.jobId, sessionId });
		this.dispatchConfirmed = true;
		return true;
	}

	captureAgentEnd(outcome: string | TurnOutcome | undefined): void {
		if (!this.dispatchConfirmed) return;
		const result = typeof outcome === "string" || outcome === undefined ? { text: outcome } : outcome;
		this.turnOutcome = result.failure || !result.text ? { failure: result.failure ?? "NO_REPLY", ...(result.detail ? { detail: result.detail } : {}) } : { text: result.text };
		this.assistantText = this.turnOutcome.text;
	}

	/** The most recent turn that ended without a usable reply. */
	get lastTurnFailure(): Extract<JournalRecord, { type: "turn_failed" }> | undefined {
		return this.records.findLast((record): record is Extract<JournalRecord, { type: "turn_failed" }> => record.type === "turn_failed");
	}

	async settle(send: SendReply, route?: ItemReplyRoute): Promise<boolean> {
		if (!this.active || !this.dispatchConfirmed || !this.turnOutcome) return false;
		const job = this.active;
		const outcome = this.turnOutcome;
		this.turnOutcome = undefined;
		const taskId=this.taskId(job), completed=this.taskState(taskId)?.state==='completed';
		const pending=this.pendingDependencies(taskId).length>0||this.pendingResults(taskId).length>0;
		const waiting=!completed&&pending&&(!outcome.failure||outcome.failure==='NO_REPLY');
		const silent=completed||(job.item?.information&&!!outcome.failure)||(waiting&&!outcome.text);
		if(outcome.failure&&outcome.failure!=='NO_REPLY') await this.append({type:'turn_failed',jobId:job.jobId,code:outcome.failure,...(outcome.detail?{detail:outcome.detail}:{}),timestamp:new Date(this.now()).toISOString()});
		if(!completed&&await this.retireSuppliedReply(job)){
			this.active=undefined;this.dispatchConfirmed=false;this.assistantText=undefined;
			return true;
		}
		if(waiting) await this.setTaskState(taskId,'waiting');
		if(silent){
			await this.append({type:'turn_finished',jobId:job.jobId,mode:waiting?'waiting':'silent',timestamp:new Date(this.now()).toISOString()});
			if(!waiting&&!completed) await this.setTaskState(taskId,'completed');
			this.active=undefined;this.dispatchConfirmed=false;this.assistantText=undefined;
			return true;
		}
		const text=outcome.failure?turnFailureNotice(outcome.failure):outcome.text!;
		if(outcome.failure==='NO_REPLY') await this.append({type:'turn_failed',jobId:job.jobId,code:'NO_REPLY',timestamp:new Date(this.now()).toISOString()});
		await this.prepareOutput(job,waiting?'progress':'terminal',outcome.failure?'failed':'completed');
		await this.append({ type: "reply_ready", jobId: job.jobId, text, timestamp: new Date().toISOString() });
		// The durable ready reply is retried by retryReadyReplies if delivery
		// fails, so the job no longer holds the queue.
		this.active = undefined;
		this.dispatchConfirmed = false;
		this.assistantText = undefined;
		await this.deliver(job, text, send, route);
		await this.outputAccepted(job);
		return true;
	}

	async shutdown(reason: string): Promise<void> {
		if (this.stopped) return;
		this.stopped = true;
		if (this.active) {
			const hasReadyReply = this.records.some(
				(record) => record.type === "reply_ready" && record.jobId === this.active?.jobId,
			);
			if (!hasReadyReply) {
				if(this.taskState(this.taskId(this.active))?.state!=='completed'&&!await this.retireSuppliedReply(this.active)){
					await this.prepareOutput(this.active,'terminal','failed');
					await this.append({type:'reply_ready',jobId:this.active.jobId,text:'Interrupted before completion; the model turn was not replayed.',timestamp:new Date(this.now()).toISOString()});
				}
				await this.append({ type: "interrupted", jobId: this.active.jobId, reason });
			}
		}
		this.active = undefined;
	}
}

export function extractAssistantText(messages: unknown[]): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as { role?: string; content?: unknown };
		if (message.role !== "assistant") continue;
		if (typeof message.content === "string") return message.content;
		if (Array.isArray(message.content)) {
			const text = message.content
				.filter((part): part is { type: "text"; text: string } =>
					Boolean(part && typeof part === "object" && (part as { type?: string }).type === "text"),
				)
				.map((part) => part.text)
				.join("");
			if (text) return text;
		}
	}
	return undefined;
}

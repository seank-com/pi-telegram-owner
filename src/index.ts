import { LocalSelectors, selectableCatalog, type SelectorTransport } from "./selectors.ts";
import { saveProjectPreferences } from "./preferences.ts";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { createDatastoreIntegration, parseDatastorePolicy, refreshPublishedPaths, refreshPrivatePublishedPaths, type DatastorePolicy } from "./datastore.ts";
import { formatTelegramToolActivity } from "./activity.ts";
import { TelegramMarkdownProjector } from "./markdown-projector.ts";
import {
	initialThinkingText,
	queuedNoticeText,
	telegramOwnerHelpText,
	unsupportedTelegramCommandText,
} from "./commands.ts";
import {
	DEFAULT_INBOUND_QUIET_WINDOW_MS,
	extractAssistantText,
	JsonlJournal,
	type Journal,
	type Job,
	type WorkItem,
	type TurnOutcome,
	replyContextLine,
	type ArchivedTelegramAttachment,
	type ResolvedArchivedImage,
	IdleAdmissionRefused,
	TelegramOwnerBridge,
	type TelegramImageRef,
	type TelegramUpdate,
} from "./core.ts";
import { parseQueueRequest, postToPeer, QUEUE_ENDPOINT_HOST, startQueueEndpoint, type QueueEndpoint, type QueueEndpointHandlers } from "./endpoint.ts";
import { readSavedSelection } from "./preferences.ts";
import { applySavedSelection, savedSelectionForJob } from "./selection.ts";
import { GroupSendParameters } from './work.ts';
import { GroupJournal, type GroupJournalOptions } from "./group-journal.ts";
import { GroupRuntime, groupMentionError, mentionedAccounts, type GroupRuntimeOptions, type GroupTelegramApi } from "./group-runtime.ts";
import { GROUP_RECALL_TOOL, GROUP_TIMELINE_TOOL, registerGroupRecallTool, registerGroupTimelineTool } from "./group-tools.ts";
import { registerTelegramRecallTool } from "./recall.ts";
import { registerTelegramTimelineTool } from "./timeline.ts";
import {
	type ConnectionStatus,
	loadTelegramOwnerConfig,
	LongPollSource,
	PollerLock,
	projectTelegramOwnerConfigPath,
	readSafeOutboundImage,
	sanitizeError,
	TelegramActivityMessage,
	TelegramReplyAnchorError,
	TelegramStepClock,
	TelegramTypingActivity,
	type GroupChatConfig,
} from "./runtime.ts";

export interface PrototypeSource {
	start(
		onBatch: (updates: TelegramUpdate[]) => Promise<number | undefined>,
		cursor?: number,
	): Promise<() => Promise<void>>;
}

export interface PrototypeDependencies {
	journal: Journal;
	ownerUserId: number;
	privateChatId: number;
	/** Validated configured override; skips Telegram identity lookup when present. */
	agentLabel?: string;
	/** Resolves the validated Telegram bot first name once during startup. */
	resolveAgentLabel?(signal?: AbortSignal): Promise<string>;
	formattedDelivery?: boolean;
	inboundQuietWindowMs?: number;
	markdownProjector?: TelegramMarkdownProjector;
	/** Mandatory media-event stream writer, including when note projection is disabled. */
	mediaProjector?: TelegramMarkdownProjector;
	/** Enqueues coalesced lexical maintenance after durable Markdown publication. */
	requestLexicalRefresh?(signal?: AbortSignal, paths?: readonly string[]): Promise<void>;
	source: PrototypeSource;
	sendReply(text: string, replyToMessageId?: number, format?: "HTML" | "plain"): Promise<string>;
	selectorTransport?: SelectorTransport;
	reconcileCommandMenu?(signal?: AbortSignal): Promise<void>;
	/** Sends a transient activity or queued notice, as a reply when a message is given. */
	sendActivity?(text: string, signal: AbortSignal, replyToMessageId?: number): Promise<string>;
	editActivity?(messageId: string, text: string, signal: AbortSignal): Promise<void>;
	deleteActivity?(messageId: string, signal: AbortSignal): Promise<void>;
	resolveImages?(images: TelegramImageRef[], archived: readonly ArchivedTelegramAttachment[]): Promise<ResolvedArchivedImage[]>;
	stageOutboundPhoto?(path: string, projectRoot: string): Promise<{ image: { bytes: Buffer; filename: string; mimeType: string }; attachment: ArchivedTelegramAttachment }>;
	sendPhoto?(image: { bytes: Buffer; filename: string; mimeType: string }, caption: string | undefined, replyToMessageId?: number, signal?: AbortSignal): Promise<string>;
	sendTyping?(signal: AbortSignal): Promise<void>;
	/** Group chat configuration and Telegram access, when this agent joins a group. */
	groupChat?: {
		config: GroupChatConfig;
		api: GroupTelegramApi;
		journalOptions?: GroupJournalOptions;
		wake?: GroupRuntimeOptions["wake"];
		coordinate?: GroupRuntimeOptions["coordinate"];
		retryDelayMs?: GroupRuntimeOptions["retryDelayMs"];
	};
	/** Local queue endpoint port on 127.0.0.1; 0 selects a free port. */
	queuePort?: number;
	close?(): Promise<void>;
}

/** Sends, edits and deletes messages in one chat. */
export interface ChatTransport {
	chatId: number;
	sendReply(text: string, replyToMessageId?: number, format?: "HTML" | "plain"): Promise<string>;
	sendActivity(text: string, signal: AbortSignal, replyToMessageId?: number): Promise<string>;
	editActivity(messageId: string, text: string, signal: AbortSignal): Promise<void>;
	deleteActivity(messageId: string, signal: AbortSignal): Promise<void>;
}

export interface ExtensionOptions {
	/** Immutable private assembly override, independent of live settings. */
	datastore?: Partial<DatastorePolicy>;
	datastoreTimeoutMs?: number;
	dependencies?: PrototypeDependencies;
	/** Injected project root; defaults once to the process launch directory. */
	projectRoot?: string;
	/** Test/migration injection. Normal use always derives this from projectRoot. */
	configPath?: string;
	/** Test injection. Normal use reads process.env directly. */
	environment?: NodeJS.ProcessEnv;
	/** Test injection for the bounded projection refresh coalescing window. */
	projectionRefreshDebounceMs?: number;
}

const GENERIC_AGENT_LABEL = "The agent";

/** Reads how a turn ended from its final assistant message. */
export function turnOutcome(messages: unknown[]): TurnOutcome {
	const last = [...messages].reverse().find((message) => (message as { role?: string }).role === "assistant") as { stopReason?: string; errorMessage?: unknown } | undefined;
	const detail = typeof last?.errorMessage === "string" ? sanitizeError(last.errorMessage).slice(0, 300) : undefined;
	if (last?.stopReason === "length") return { failure: "LENGTH" };
	if (last?.stopReason === "aborted") return { failure: "ABORTED" };
	if (last?.stopReason === "error") return { failure: "MODEL_ERROR", ...(detail ? { detail } : {}) };
	const text = extractAssistantText(messages);
	return text ? { text } : { failure: "NO_REPLY" };
}
const GROUP_SEND_TOOL = "telegram_group_send";
export function createTelegramOwnerExtension(options: ExtensionOptions = {}) {
	// Capture this once, before any session can change its active cwd.
	const projectRoot = resolve(options.projectRoot ?? process.cwd());
	const configPath = options.configPath ? resolve(options.configPath) : projectTelegramOwnerConfigPath(projectRoot, CONFIG_DIR_NAME);
	const environment = options.environment ?? process.env;
	const overridePolicy = options.datastore === undefined ? undefined : parseDatastorePolicy(options.datastore);
	return function telegramOwnerExtension(pi: ExtensionAPI): void {
		let datastorePolicy = overridePolicy ?? parseDatastorePolicy(undefined);
		const integration = createDatastoreIntegration(pi.events, () => datastorePolicy, options.datastoreTimeoutMs);
		const datastoreClient = integration.service;
		let groupPolicy: DatastorePolicy = { mode: "off", store: "telegram-group" };
		const groupIntegration = createDatastoreIntegration(pi.events, () => groupPolicy, options.datastoreTimeoutMs);
		let groupConfigured = false;
		const updateRecall = () => {
			const enabled = datastorePolicy.mode === "required" || integration.available();
			const groupRecall = groupConfigured && (groupPolicy.mode === "required" || groupIntegration.available());
			const toggles: Array<[string, boolean]> = [["telegram_recall", enabled], [GROUP_RECALL_TOOL, groupRecall], [GROUP_TIMELINE_TOOL, groupConfigured], [GROUP_SEND_TOOL, groupConfigured]];
			let active = pi.getActiveTools?.() ?? [];
			for (const [name, on] of toggles) active = on ? [...new Set([...active, name])] : active.filter((candidate) => candidate !== name);
			pi.setActiveTools?.(active);
		};
		const projectionRefreshDebounceMs = options.projectionRefreshDebounceMs ?? 250;
		let bridge: TelegramOwnerBridge | undefined;
		let selectors: LocalSelectors | undefined;
		let selectorAnswerController = new AbortController();
		const selectorAnswers = new Set<Promise<void>>();
		let hostCompacting = false;
		let hostTransition = false;
		let runtimeDependencies: PrototypeDependencies | undefined;
		let stopSource: (() => Promise<void>) | undefined;
		let currentContext: ExtensionContext | undefined;
		let typing: TelegramTypingActivity | undefined;
		let receiptTypingController: AbortController | undefined;
		let receiptTypingInFlight: Promise<void> | undefined;
		let receiptTypingPending = 0;
		let activity: TelegramActivityMessage | undefined;
		const feedbackMessages = new Map<string, TelegramActivityMessage>();
		let markdownPending: { ctx: ExtensionContext; owner: TelegramOwnerBridge; generation: number } | undefined;
		let markdownWorker: Promise<void> | undefined;
		let workPending = false;
		let workScheduled = false;
		let maintenanceTimer: ReturnType<typeof setInterval> | undefined;
		let quietTimer: ReturnType<typeof setTimeout> | undefined;
		let projectionRefreshTimer: ReturnType<typeof setTimeout> | undefined;
		let projectionRefreshPending = false;
		let projectionRefreshInFlight: Promise<void> | undefined;
		let projectionRefreshController: AbortController | undefined;
		let generation = 0;
		let operationTail: Promise<void> = Promise.resolve();
		let connection: ConnectionStatus = { phase: "disabled" };
		let lastOperationError: string | undefined;
		let lastIdentityError: string | undefined;
		let lastMenuError: string | undefined;
		let lastTypingError: string | undefined;
		let lastActivityError: string | undefined;
		let lastIndexError: string | undefined;
		let lastEndpointError: string | undefined;
		let endpoint: QueueEndpoint | undefined;
		let groupRuntime: GroupRuntime | undefined;
		let groupJournal: GroupJournal | undefined;
		let lastGroupError: string | undefined;
		let compacting = false;
		let switching = false;
		let restoreSelection: (() => Promise<void>) | undefined;
		const COMPACTING_TEXT = "Compacting";
		const commandReceipt = {
			compact: "Compaction requested...",
			new: "Starting new session...",
			reload: "Reloading...",
		} as const;
		let phaseController = new AbortController();
		type PhaseNotice = { id: string; jobId: string; commandOwned: boolean; text: string; requestedText: string; suffix?: string; clock: TelegramStepClock; controller: AbortController };
		let phaseNotice: PhaseNotice | undefined;
		let phaseFeedback: { jobId: string; message: TelegramActivityMessage; commandOwned: boolean } | undefined;
		let phaseEditTail: Promise<void> = Promise.resolve();
		const stopPhaseSends = (): void => {
			phaseNotice?.clock.stop();
			phaseController.abort(new Error("Telegram owner bridge stopped"));
		};
		let agentLabel = GENERIC_AGENT_LABEL;
		let disabledReason = "configuration absent";

		const statusText = (): string => {
			const details: string[] = [connection.phase];
			if (datastorePolicy.mode === "required" && !integration.available()) details.push("datastore=CAPABILITY_UNAVAILABLE");
			if (connection.phase === "disabled") details.push(disabledReason);
			if (bridge) {
				details.push(`queue=${bridge.queueDepth}`);
				if (bridge.activeJob) details.push(`active=${bridge.activeJob.jobId.slice(0, 8)}`);
				if (bridge.pendingReplyCount) details.push(`pendingReplies=${bridge.pendingReplyCount}`);
			}
			if (connection.lastSuccessfulPoll) details.push(`lastPoll=${connection.lastSuccessfulPoll}`);
			if (connection.retryDelayMs) details.push(`retry=${connection.retryDelayMs}ms`);
			const lastError = lastOperationError ?? connection.lastError;
			if (lastError) details.push(`error=${lastError}`);
			if (lastIdentityError) details.push(`identityError=${lastIdentityError}`);
			if (lastMenuError) details.push(`menuError=${lastMenuError}`);
			if (lastTypingError) details.push(`typingError=${lastTypingError}`);
			if (lastActivityError) details.push(`activityError=${lastActivityError}`);
			if (lastIndexError) details.push(`indexError=${lastIndexError}`);
			if (endpoint) details.push(`endpoint=${QUEUE_ENDPOINT_HOST}:${endpoint.port}`);
			if (groupRuntime) details.push(groupRuntime.statusText());
			if (lastGroupError) details.push(`groupError=${lastGroupError}`);
			if (lastEndpointError) details.push(`endpointError=${lastEndpointError}`);
			return details.join(" ");
		};

		const updateStatus = (): void => {
			currentContext?.ui.setStatus("telegram-owner", `telegram: ${statusText()}`);
		};

		/** Transient status always belongs to this agent's private owner chat, not its final reply target. */
		const transportFor = (item: WorkItem | undefined): ChatTransport | undefined => {
			const deps = runtimeDependencies;
			if (!deps) return undefined;
			if (!deps.sendActivity && !deps.editActivity && !deps.deleteActivity) return undefined;
			const missing = (operation: string) => async (): Promise<never> => { throw new Error(`Telegram activity ${operation} is not configured`); };
			return {
				chatId: deps.privateChatId,
				sendReply: deps.sendReply,
				sendActivity: deps.sendActivity ?? missing("send"),
				editActivity: deps.editActivity ?? missing("edit"),
				deleteActivity: deps.deleteActivity ?? missing("delete"),
			};
		};
		const anchorOf = (job: Job): number | undefined => job.item
			? (job.item.reply.kind === 'private' ? job.item.reply.messageId : undefined)
			: (job.messageId > 0 ? job.messageId : undefined);
		const activityContext = (item: WorkItem | undefined): string | undefined => {
			if (item?.channel === "endpoint") return item.sender.replace(/[\r\n]+/g, " ").trim() || undefined;
			return replyContextLine(item) ?? (item?.reply.kind === "group" ? "Group chat" : undefined);
		};
		const routeItemReply = (item: WorkItem) => (item.reply.kind === "group" ? groupRuntime?.transport.sendReply : undefined);

		const serialized = <T>(work: () => Promise<T>): Promise<T> => {
			const result = operationTail.then(work);
			operationTail = result.then(() => undefined, () => undefined);
			return result;
		};

		const noteError = (error: unknown, token?: string): void => {
			lastOperationError = sanitizeError(error, token);
			updateStatus();
		};

		const cancelSelectorAnswers = (): void => {
			selectorAnswerController.abort(new Error("Telegram owner bridge stopped"));
		};

		const startReceiptTyping = (): void => {
			if (connection.phase === "stopping" || !runtimeDependencies?.sendTyping) return;
			if (receiptTypingInFlight) { receiptTypingPending += 1; return; }
			lastTypingError = undefined;
			const controller = new AbortController();
			receiptTypingController = controller;
			const request = (async () => {
				try {
					await runtimeDependencies!.sendTyping!(controller.signal);
				} catch (error) {
					if (!controller.signal.aborted) {
						lastTypingError = sanitizeError(error);
						updateStatus();
					}
				} finally {
					if (receiptTypingController === controller) {
						receiptTypingController = undefined;
						receiptTypingInFlight = undefined;
						if (receiptTypingPending > 0) { receiptTypingPending -= 1; startReceiptTyping(); }
					}
				}
			})();
			receiptTypingInFlight = request;
		};

		const stopReceiptTyping = async (): Promise<void> => {
			receiptTypingController?.abort(new Error("Telegram receipt typing stopped"));
			await receiptTypingInFlight;
			receiptTypingController = undefined;
			receiptTypingInFlight = undefined;
			receiptTypingPending = 0;
		};

		const startTyping = (): void => {
			if (connection.phase === "stopping") return;
			lastTypingError = undefined;
			typing?.start();
		};

		const stopTyping = (): Promise<void> => typing?.stop() ?? Promise.resolve();

		const feedbackFor = (job: Job, text: string): TelegramActivityMessage | undefined => {
			const existing = feedbackMessages.get(job.jobId);
			if (existing) return existing;
			const transport = transportFor(job.item);
			const owner = bridge;
			if (!owner || !transport) return;
			lastActivityError = undefined;
			const feedbackGeneration = generation;
			const phaseSignal = job.command ? phaseController.signal : undefined;
			const message = new TelegramActivityMessage(job.jobId, {
				...(job.command ? { minimumEditIntervalMs: 0 } : {}),
				send: (text, signal) => transport.sendActivity(text, phaseSignal ?? signal, anchorOf(job)),
				existingMessageId: owner.openActivity(job.jobId, 'private'),
				...(activityContext(job.item) ? { prefix: activityContext(job.item) } : {}),
				edit: (messageId, text, signal) => transport.editActivity(messageId, text, signal),
				delete: (messageId, signal) => transport.deleteActivity(messageId, signal),
				onStarted: (startedJobId, messageId) => owner.recordActivityStarted(startedJobId, messageId, 'private'),
				onCleared: (clearedJobId, messageId) => owner.recordActivityCleared(clearedJobId, messageId, 'private'),
				onFailure: (operation, error) => {
					if (feedbackGeneration !== generation || connection.phase === "stopping") return;
					lastActivityError = `${operation}: ${sanitizeError(error)}`;
					updateStatus();
				},
			}, text);
			feedbackMessages.set(job.jobId, message);
			message.start();
			return message;
		};

		const startReceiptFeedback = (job: Job, ctx: ExtensionContext): void => {
			startReceiptTyping();
			let text: string;
			if (job.command) text = "Received.";
			else if (!ctx.isIdle() || compacting || switching) {
				const position = bridge?.queuedJobs.findIndex((entry) => entry.jobId === job.jobId) ?? -1;
				text = position < 0 ? `Queued: ${agentLabel} is busy.` : queuedNoticeText(agentLabel, position);
			} else text = job.batchId ? "Collecting..." : "Received.";
			feedbackFor(job, text)?.update(text);
		};

		const startActivity = (job: Job, ctx: ExtensionContext): void => {
			// The receipt already exists; context calculation never gates first feedback.
			const text = initialThinkingText(ctx.getContextUsage?.()?.percent);
			activity = feedbackFor(job, text);
			activity?.update(text);
		};

		const haltFeedbackMessages = async (): Promise<void> => {
			const messages = [...feedbackMessages.values()];
			feedbackMessages.clear();
			await Promise.all(messages.map((message) => message.halt()));
		};

		/** Stops activity updates; the message stays until its job's reply is sent. */
		const haltActivity = async (): Promise<TelegramActivityMessage | undefined> => {
			const current = activity;
			activity = undefined;
			await current?.halt();
			for (const [id, message] of feedbackMessages) if (message === current) feedbackMessages.delete(id);
			return current;
		};

		const failedActivityDeletes = new Set<string>();
		/** Deletes activity and queued-notice messages whose job has finished. */
		const cleanupFinishedActivities = async (): Promise<void> => {
			if (!bridge) return;
			for (const id of bridge.finishedFeedbackJobs(feedbackMessages.keys())) {
				const feedback = feedbackMessages.get(id)!;
				await feedback.halt();
				feedbackMessages.delete(id);
			}
			for (const finished of bridge.finishedActivities()) {
				const transport = finished.destination === 'group' ? groupRuntime?.transport : transportFor(bridge.itemFor(finished.jobId));
				const deletionKey = `${finished.destination}:${finished.messageId}`;
				if (!transport || failedActivityDeletes.has(deletionKey)) continue;
				if (finished.destination !== 'group' && phaseNotice?.jobId === finished.jobId && phaseNotice.id === finished.messageId) {
					phaseNotice.clock.stop();
					phaseNotice.controller.abort(new Error("Telegram phase finished"));
					await phaseEditTail;
				}
				try {
					await transport.deleteActivity(finished.messageId, new AbortController().signal);
				} catch (error) {
					failedActivityDeletes.add(deletionKey);
					lastActivityError = `delete: ${sanitizeError(error)}`;
					updateStatus();
					continue;
				}
				await bridge.recordActivityCleared(finished.jobId, finished.messageId, finished.destination);
			}
		};

		/** Tells the owner which accepted requests are waiting behind other work. */
		const postQueuedNotices = async (): Promise<void> => {
			if (!bridge || connection.phase === "stopping") return;
			for (const [position, job] of bridge.queuedJobs.entries()) {
				if (job.item?.admission === "idle" || job.item?.reply.kind === "none") continue;
				if (job.jobId !== bridge.activeJob?.jobId) feedbackMessages.get(job.jobId)?.update(queuedNoticeText(agentLabel, position));
			}
			for (const { job, position } of bridge.jobsAwaitingQueuedNotice()) {
				if (job.item?.reply.kind === "none") continue;
				const text = queuedNoticeText(agentLabel, position);
				feedbackFor(job, text)?.update(text);
			}
		};

		const syncMediaEvents = async (): Promise<void> => {
			if (bridge && runtimeDependencies?.mediaProjector) await runtimeDependencies.mediaProjector.reconcileMediaEvents(bridge.journalRecords, projectionRefreshController?.signal);
		};

		const capturePendingInboundMedia = async (): Promise<void> => {
			if (!bridge) return;
			for (const job of bridge.pendingInboundMediaJobs()) {
				if (!runtimeDependencies?.resolveImages) throw new Error("No durable Telegram image resolver configured");
				const captured = await runtimeDependencies.resolveImages(job.images, []);
				await bridge.recordInboundMedia(job, captured);
			}
			await syncMediaEvents();
		};

		const selectionControl = (ctx: ExtensionContext) => ({
			find: (provider: string, id: string) => ctx.modelRegistry?.find(provider, id),
			current: () => ctx.model,
			thinking: () => pi.getThinkingLevel?.(),
			setModel: (model: { provider: string; id: string }) => pi.setModel?.(model as never) ?? Promise.resolve(false),
			setThinkingLevel: (level: string) => { pi.setThinkingLevel?.(level as never); },
		});
		const dispatchIfIdle = async (ctx: ExtensionContext): Promise<void> => {
			if (!bridge || bridge.pendingReplyCount > 0 || compacting || switching || !ctx.isIdle()) return;
			await bridge.dispatchNext(
				ctx.sessionManager.getSessionId(),
				(text, images) => {
					const content = images?.length
						? [{ type: "text" as const, text }, ...images.map((image) => ({ type: "image" as const, ...image }))]
						: text;
					void pi.sendUserMessage(content, { expandPromptTemplates: false });
				},
				runtimeDependencies?.resolveImages,
				async (item) => {
					// An image that cannot be read is left out rather than holding the queue.
					const images = [];
					for (const image of item.images ?? []) {
						try {
							if (!groupJournal) throw new Error("the group chat is not configured");
							images.push({ data: (await groupJournal.readAttachment(image.path)).toString("base64"), mimeType: image.mimeType });
						} catch (error) {
							lastGroupError = `image: ${sanitizeError(error)}`;
						}
					}
					return images;
				},
				(job) => job.item?.reply.kind !== "group" || Boolean(groupRuntime?.verified),
				async (job) => {
					if (job.item?.channel !== "endpoint" && job.item?.followUp !== true) return "send";
					const saved = await readSavedSelection(ctx.cwd, CONFIG_DIR_NAME).catch(() => null);
					const choice = savedSelectionForJob(job, saved);
					if (choice === "chat") return "send";
					if (choice === "fail") return "fail";
					const applied = await applySavedSelection(choice, selectionControl(ctx));
					if (!applied.ok) return "fail";
					restoreSelection = applied.restore;
					return "send";
				},
			).catch(async (error) => {
				await restoreSelection?.();
				restoreSelection = undefined;
				throw error;
			});
			updateStatus();
		};

		const scheduleQuietDispatch = (ctx: ExtensionContext): void => {
			if (quietTimer) clearTimeout(quietTimer);
			quietTimer = undefined;
			const delay = bridge?.nextBatchReadyDelayMs;
			if (delay === undefined) return;
			quietTimer = setTimeout(() => { quietTimer = undefined; void serialized(async () => { await bridge?.sealReadyBatches(); await dispatchIfIdle(ctx); await postQueuedNotices(); scheduleQuietDispatch(ctx); }); }, delay);
			quietTimer.unref?.();
		};

		const pendingProjectionPaths = new Set<string>();
		const scheduleProjectionRefresh = (ownGeneration: number, paths: readonly string[] = []): void => {
			if (datastorePolicy.mode === "off" || (!integration.available() && !options.dependencies?.requestLexicalRefresh)) return;
			for (const path of paths) pendingProjectionPaths.add(path);
			projectionRefreshPending = true;
			if (projectionRefreshTimer || projectionRefreshInFlight || !runtimeDependencies?.requestLexicalRefresh) return;
			projectionRefreshTimer = setTimeout(() => {
				projectionRefreshTimer = undefined;
				if (generation !== ownGeneration || !runtimeDependencies?.requestLexicalRefresh || projectionRefreshController?.signal.aborted) return;
				projectionRefreshPending = false;
				const request = runtimeDependencies.requestLexicalRefresh;
				const signal = projectionRefreshController?.signal;
				const noted = [...pendingProjectionPaths];
				pendingProjectionPaths.clear();
				projectionRefreshInFlight = request(signal, noted).then(() => {
					lastIndexError = undefined;
				}, (error) => {
					if (!signal?.aborted) lastIndexError = sanitizeError(error);
				}).finally(() => {
					projectionRefreshInFlight = undefined;
					updateStatus();
					if (projectionRefreshPending && generation === ownGeneration) scheduleProjectionRefresh(ownGeneration);
				});
			}, projectionRefreshDebounceMs);
			projectionRefreshTimer.unref?.();
		};

		const reconcileMarkdown = async (ctx?: ExtensionContext, owner = bridge): Promise<void> => {
			const projector = runtimeDependencies?.markdownProjector;
			const ownGeneration = generation;
			const signal = projectionRefreshController?.signal ?? ctx?.signal;
			if (!owner || !projector || !ctx) return;
			try {
				const result = await projector.reconcile(
					[...owner.journalRecords], ctx.sessionManager,
					(record) => owner.appendArchiveRecord(record), signal,
				);
				if (result.projected > 0 && generation === ownGeneration) scheduleProjectionRefresh(ownGeneration, result.paths);
			} catch (error) {
				if (!signal?.aborted) noteError(error);
			}
		};

		const queueMarkdown = (ctx = currentContext): void => {
			if (!ctx || !bridge || !runtimeDependencies?.markdownProjector || connection.phase === "stopping") return;
			markdownPending = { ctx, owner: bridge, generation };
			if (markdownWorker) return;
			markdownWorker = (async () => {
				while (markdownPending) {
					const work = markdownPending;
					markdownPending = undefined;
					if (work.generation === generation && bridge === work.owner) await reconcileMarkdown(work.ctx, work.owner);
				}
			})().finally(() => {
				markdownWorker = undefined;
				if (markdownPending) queueMarkdown(markdownPending.ctx);
			});
		};

		const retryPendingReplies = async (): Promise<void> => {
			if (!bridge || !runtimeDependencies) return;
			try {
				const sent = await bridge.retryReadyReplies(runtimeDependencies.sendReply, routeItemReply);
				if (sent > 0) lastOperationError = undefined;
			} catch (error) {
				noteError(error);
			} finally {
				queueMarkdown();
				await cleanupFinishedActivities().catch((error) => noteError(error));
				groupRuntime?.notifyReplies();
			}
		};

		const scheduleWork = (ctx: ExtensionContext): void => {
			if (connection.phase === "stopping") return;
			workPending = true;
			if (workScheduled) return;
			workScheduled = true;
			const ownGeneration = generation;
			void serialized(async () => {
				while (workPending && generation === ownGeneration && connection.phase !== "stopping") {
					const owner = bridge;
					workPending = false;
					await processPendingCommands(ctx);
					if (generation !== ownGeneration || bridge !== owner) break;
					await capturePendingInboundMedia();
					if (generation !== ownGeneration || bridge !== owner) break;
					await retryPendingReplies();
					if (generation !== ownGeneration || bridge !== owner) break;
					await dispatchIfIdle(ctx);
					await postQueuedNotices();
					scheduleQuietDispatch(ctx);
				}
			}).catch((error) => { if (generation === ownGeneration && connection.phase !== "stopping") noteError(error); }).finally(() => {
				workScheduled = false;
				if (workPending && currentContext) scheduleWork(currentContext);
			});
		};

		const contextText = (ctx: ExtensionContext): string => {
			const usage = ctx.getContextUsage?.();
			if (!usage || usage.percent === null || usage.tokens === null) {
				return "Context: recalculating";
			}
			return `Context: ${Math.round(usage.percent)}% of ${Math.round(usage.contextWindow / 1_000)}k`;
		};

		const ownerStatusText = (ctx: ExtensionContext): string => {
			const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unavailable";
			const state = switching ? "switching" : compacting ? "compacting" : ctx.isIdle() ? "idle" : "working";
			const active = bridge?.activeJob ? `, active ${bridge.activeJob.jobId.slice(0, 8)}` : "";
			const queued = bridge?.queueDepthByTier;
			const group = groupRuntime?.state;
			const failure = bridge?.lastTurnFailure;
			return [
				`State: ${state}`,
				contextText(ctx),
				`Model: ${model}, ${ctx.thinkingLevel ?? "off"}`,
				`Telegram: ${connection.phase}, queue ${queued ? `${queued.owner} owner, ${queued.peer} peer` : "0"}${active}`,
				...(group ? [`Group: ${group.state === "unverified" ? `paused, ${group.reason}` : group.state}${lastGroupError ? ` (last error: ${lastGroupError})` : ""}`] : []),
				...(runtimeDependencies?.queuePort !== undefined ? [`Queue endpoint: ${endpoint ? `${QUEUE_ENDPOINT_HOST}:${endpoint.port}` : `unavailable${lastEndpointError ? `, ${lastEndpointError}` : ""}`}`] : []),
				...(bridge?.taskStatus.filter(t=>t.state!=='completed').map(t=>`Task ${t.taskId}: ${t.state}, pending ${t.pending.map(p=>`${p.requestId}/${p.recipientBotId}`).join(', ')||'none'}`)??[]),
				...(failure ? [`Last failed turn: ${failure.code} at ${failure.timestamp}${failure.detail ? ` (${failure.detail})` : ""}`] : []),
			].join("\n");
		};

		const showPhase = async (jobId: string, text: string, commandOwned: boolean): Promise<void> => {
			const shared = feedbackMessages.get(jobId);
			if (shared) {
				phaseFeedback = { jobId, message: shared, commandOwned };
				shared.update(text);
				await shared.flush();
				return;
			}
			const send = runtimeDependencies?.sendActivity;
			const signal = phaseController.signal;
			if (!send || !bridge || signal.aborted) return;
			try {
				const id = await send(text, signal);
				await bridge.recordActivityStarted(jobId, id, "private");
				phaseNotice?.clock.stop();
				const notice: PhaseNotice = { id, jobId, commandOwned, text, requestedText: text, controller: new AbortController(),
					clock: new TelegramStepClock((suffix) => { notice.suffix = suffix; void editPhase(notice, notice.text, suffix); }) };
				phaseNotice = notice;
				if (!signal.aborted) notice.clock.reset();
			} catch (error) {
				if (signal.aborted) return;
				lastActivityError = `phase: ${sanitizeError(error)}`;
				updateStatus();
			}
		};
		// Phase edits have their own short operation chain; stale timer work cannot retitle a newer phase.
		const editPhase = (notice: PhaseNotice, text: string, suffix?: string): Promise<void> => {
			if (suffix === undefined) notice.requestedText = text;
			const edit = phaseEditTail.then(async () => {
				if (phaseNotice !== notice || !runtimeDependencies?.editActivity) return;
				const signal = AbortSignal.any([phaseController.signal, notice.controller.signal]);
				if (signal.aborted || notice.requestedText !== text || (suffix !== undefined ? notice.text !== text || notice.suffix !== suffix : notice.text === text)) return;
				try {
					await runtimeDependencies.editActivity(notice.id, text + (suffix ?? ""), signal);
					if (suffix === undefined && phaseNotice === notice && !signal.aborted) {
						notice.text = text;
						notice.suffix = undefined;
						notice.clock.reset();
					}
				} catch (error) {
					if (signal.aborted) return;
					if (suffix === undefined && notice.requestedText === text) notice.requestedText = notice.text;
					lastActivityError = `phase: ${sanitizeError(error)}`;
					updateStatus();
				}
			});
			phaseEditTail = edit.catch(() => undefined);
			return phaseEditTail;
		};
		const retitlePhase = async (text: string): Promise<void> => {
			if (phaseFeedback) { phaseFeedback.message.update(text, true); await phaseFeedback.message.flush(); return; }
			if (!phaseNotice) { await showPhase(randomUUID(), text, false); return; }
			await editPhase(phaseNotice, text);
		};
		const clearPhase = async (): Promise<void> => {
			if (phaseFeedback) {
				const shared = phaseFeedback; phaseFeedback = undefined;
				if (shared.commandOwned) { await shared.message.halt(); await cleanupFinishedActivities(); }
				return;
			}
			const notice = phaseNotice;
			if (!notice || !bridge) return;
			notice.clock.stop();
			notice.controller.abort(new Error("Telegram phase finished"));
			await phaseEditTail;
			if (!notice.commandOwned) await bridge.appendPhaseRelease(notice.jobId);
			await cleanupFinishedActivities();
			if (phaseNotice === notice && !bridge.openActivity(notice.jobId, "private")) phaseNotice = undefined;
		};
		const phaseStillOwned = (owned: number): boolean => owned === generation && connection.phase !== "stopping" && !phaseController.signal.aborted;

		const completeCommand = async (job: Job, text: string): Promise<void> => {
			if (!bridge) return;
			await bridge.completeCommand(job, text);
			await retryPendingReplies();
			updateStatus();
		};

		const processCommand = async (job: Job, ctx: ExtensionContext): Promise<"continue" | "switching"> => {
			if (!bridge || !job.command) return "continue";
			await bridge.startCommand(job);
			switch (job.command) {
				case "help":
					await completeCommand(job, telegramOwnerHelpText());
					return "continue";
				case "status":
					await completeCommand(job, ownerStatusText(ctx));
					return "continue";
				case "save": {
					if (!ctx.model || typeof pi.getThinkingLevel !== "function") {
						await completeCommand(job, "Current model/thinking is unavailable; nothing was saved.");
						return "continue";
					}
					const preferences = { provider: ctx.model.provider, model: ctx.model.id, thinking: pi.getThinkingLevel() };
					let reply: string;
					try {
						const path = await saveProjectPreferences(projectRoot, CONFIG_DIR_NAME, preferences);
						reply = `Saved project defaults to ${path}\nModel: ${preferences.provider}/${preferences.model}\nThinking: ${preferences.thinking}\nDefaults are read on the next Pi start; resuming still restores session choices.`;
					} catch (error) {
						reply = `Save failed: ${sanitizeError(error)}`;
					}
					await completeCommand(job, reply);
					return "continue";
				}
				case "unknown":
					await completeCommand(job, unsupportedTelegramCommandText());
					return "continue";
				case "stop": {
					if (switching) {
						await completeCommand(job, "Session replacement is already in progress; /stop cannot cancel it.");
						return "continue";
					}
					if (ctx.isIdle() && !compacting && !bridge.activeJob) {
						await completeCommand(job, `${agentLabel} is idle; nothing to stop.`);
						return "continue";
					}
					ctx.abort();
					await stopTyping();
					await haltActivity();
					await bridge.interruptActive("Stopped by Telegram owner command", "Stopped by /stop.");
					await completeCommand(job, "Stop requested.");
					return "continue";
				}
				case "compact": {
					if (!ctx.isIdle() || compacting) {
						await completeCommand(job, `${agentLabel} is busy; /compact was not started.`);
						return "continue";
					}
					compacting = true;
					updateStatus();
					const owned = generation;
					await showPhase(job.jobId, commandReceipt.compact, true);
					if (!phaseStillOwned(owned)) {
						compacting = false;
						return "continue";
					}
					try {
						ctx.compact({
							onComplete: () => {
								void serialized(async () => {
									compacting = false;
									await completeCommand(job, `Compaction complete.\n${contextText(ctx)}`);
									await clearPhase();
									await processPendingCommands(ctx);
									await dispatchIfIdle(ctx);
								});
							},
							onError: (error) => {
								void serialized(async () => {
									compacting = false;
									await completeCommand(job, `Compaction failed: ${sanitizeError(error)}`);
									await clearPhase();
									await processPendingCommands(ctx);
									await dispatchIfIdle(ctx);
								});
							},
						});
					} catch (error) {
						compacting = false;
						await completeCommand(job, `Compaction failed: ${sanitizeError(error)}`);
						await clearPhase();
					}
					return "continue";
				}
				case "reload": {
					if (!ctx.isIdle() || compacting || switching) {
						await completeCommand(job, `${agentLabel} is busy; /reload was not started.`);
						return "continue";
					}
					switching = true;
					updateStatus();
					const reloadOwned = generation;
					await showPhase(job.jobId, commandReceipt.reload, true);
					if (!phaseStillOwned(reloadOwned)) {
						switching = false;
						return "continue";
					}
					try {
						await Promise.resolve(pi.sendUserMessage(`/telegram-reload ${job.jobId}`, { expandPromptTemplates: true }));
						return "switching";
					} catch (error) {
						switching = false;
						await bridge.interruptCommand(job, "Reload command dispatch failed", `/reload failed: ${sanitizeError(error)}`);
						await clearPhase();
						await retryPendingReplies();
						return "continue";
					}
				}
				case "new":
					if (!ctx.isIdle() || compacting || switching) {
						await completeCommand(job, `${agentLabel} is busy; /new was not started.`);
						return "continue";
					}
					switching = true;
					updateStatus();
					const owned = generation;
					await showPhase(job.jobId, commandReceipt.new, true);
					if (!phaseStillOwned(owned)) {
						switching = false;
						return "continue";
					}
					try {
						await Promise.resolve(
							pi.sendUserMessage(`/telegram-status __new-session__:${job.jobId}`, { expandPromptTemplates: true }),
						);
						return "switching";
					} catch (error) {
						switching = false;
						await bridge.interruptCommand(job, "Session replacement command dispatch failed", `/new failed: ${sanitizeError(error)}`);
						await clearPhase();
						await retryPendingReplies();
						return "continue";
					}
			}
		};

		const processPendingCommands = async (ctx: ExtensionContext): Promise<void> => {
			if (!bridge) return;
			for (const job of bridge.pendingCommands) {
				if (await processCommand(job, ctx) === "switching") return;
			}
		};

		const recoverUncertainCommands = async (reason: string, ctx: ExtensionContext): Promise<void> => {
			if (!bridge) return;
			for (const job of bridge.uncertainCommands) {
				if (job.command === "reload" && reason === "reload") {
					await bridge.completeCommand(job, `Reloaded extensions, skills, prompts, themes, and context files.\nSession: ${ctx.sessionManager.getSessionId()}\n${contextText(ctx)}`);
				} else if (job.command === "new" && reason === "new") {
					await bridge.completeCommand(job, `Started a new session.\nSession: ${ctx.sessionManager.getSessionId()}\n${contextText(ctx)}`);
					// Queued group and endpoint work ends visibly; a requesting agent is woken by the notice.
					await bridge.interruptQueuedItems("Owner started a new session", `Not handled: the owner reset ${agentLabel}'s session.`);
					await bridge.appendGroupRecord({ type: "group_requests_closed", requestIds:bridge.journalRecords.flatMap(r=>r.type==='group_send_planned'&&r.work?.kind==='request'?[r.work.requestId]:[]), timestamp: new Date().toISOString() });
				} else {
					await bridge.interruptCommand(
						job,
						"Telegram command outcome was uncertain after session restart",
						`/${job.command} was interrupted; its outcome is uncertain. Use /status to inspect the current runtime.`,
					);
				}
			}
		};

		/** Common readiness for endpoint status, group elections and journal maintenance. */
		const idleBridge = (): TelegramOwnerBridge | undefined => {
			if (!bridge || bridge.activeJob || compacting || switching || !currentContext?.isIdle()) return;
			return bridge;
		};

		const electionIdle = (): boolean => {
			const owner = idleBridge();
			if (!owner) return false;
			const queued = owner.queueDepthByTier;
			return queued.owner + queued.peer === 0 && owner.nextBatchReadyDelayMs === undefined && owner.pendingReplyCount === 0;
		};

		// Maintenance can expire stale queue entries and preserves pending deliveries.
		const maintenanceBridge = () => workScheduled || markdownWorker ? undefined : idleBridge();

		const isBusy = (): boolean => !electionIdle();

		/** Durably admits a work item, then dispatches it or posts its queued notice. */
		const admitAndDispatch = async (input: Parameters<TelegramOwnerBridge["admitItem"]>[0]) => {
			if (!bridge) throw new Error("The agent's Telegram transport is not running");
			const result = await bridge.admitItem(input);
			try {
				if (currentContext) {
					await dispatchIfIdle(currentContext);
					await postQueuedNotices();
				}
			} catch (error) {
				noteError(error);
			}
			updateStatus();
			return result;
		};

		const endpointHandlers = (ownGeneration: number): QueueEndpointHandlers => ({
			queue: async (body) => {
				const parsed = parseQueueRequest(body);
				if (!parsed.ok) return { status: 400, body: { error: parsed.error } };
				if (generation !== ownGeneration || !bridge) return { status: 503, body: { error: "The agent's Telegram transport is not running" } };
				const request = parsed.value;
				const group = groupRuntime;
				if (!group && (request.kind === "group-message" || request.reply === "group")) return { status: 409, body: { error: "The group chat is not configured" } };
				if (request.kind === "group-message") return group!.acceptWakeUp(request.messageId);
				const reply = request.reply === "group" ? { kind: "group" as const, chatId: group!.config.chatId } : { kind: request.reply };
				try {
					const admitted = await serialized(async () => (generation === ownGeneration && bridge ? admitAndDispatch({ channel: "endpoint", authority: "owner", sender: request.source, text: request.text, reply, ...(request.admission ? { admission: request.admission } : {}), ...(request.model ? { model: request.model } : {}), ...(request.thinking ? { thinking: request.thinking } : {}), ...(request.id ? { idempotencyKey: request.id } : {}) }) : undefined));
					if (!admitted) return { status: 503, body: { error: "The agent's Telegram transport is not running" } };
					return { status: 202, body: { itemId: admitted.item.itemId, duplicate: admitted.duplicate } };
				} catch (error) {
					if (error instanceof IdleAdmissionRefused) return { status: 409, body: { error: error.message, reason: "idle" } };
					throw error;
				}
			},
			coordinate: async (body) => (groupRuntime ? groupRuntime.acceptCoordination(body) : { status: 409, body: { error: "The group chat is not configured" } }),
			models: async () => {
				if (generation !== ownGeneration || switching || hostTransition || !currentContext) return { status: 503, body: { error: "Model catalog is unavailable" } };
				try {
					const models = selectableCatalog(currentContext);
					if (models) return { status: 200, body: { models } };
				} catch { /* Do not expose provider errors in the catalog response. */ }
				return { status: 503, body: { error: "Model catalog is unavailable" } };
			},
			status: async () => {
				const saved = await readSavedSelection(currentContext?.cwd ?? "", CONFIG_DIR_NAME).catch(() => null);
				return {
				status: 200,
				body: {
					state: isBusy() ? "busy" : "idle",
					model: (() => {
						const model = generation === ownGeneration && !switching && !hostTransition ? currentContext?.model : undefined;
						return model ? `${model.provider}/${model.id}` : null;
					})(),
					thinking: generation === ownGeneration && !switching && !hostTransition ? pi.getThinkingLevel?.() ?? null : null,
					savedDefaultModel: saved ? `${saved.provider}/${saved.model}` : null,
					savedDefaultThinking: saved?.thinking ?? null,
					queue: bridge?.queueDepthByTier ?? { owner: 0, peer: 0 },
					group: groupRuntime ? groupRuntime.state.state : "unconfigured",
					tasks: bridge?.taskStatus ?? [],
					ownerActivity: bridge?.ownerActivity ?? { lastOwnerMessageAt: null, lastAgentMessageAt: null },
				},
			};
			},
		});

		let groupRefreshTimer: ReturnType<typeof setTimeout> | undefined;
		/** Coalesces lexical refreshes of the group store; never queued against an absent integration. */
		const pendingGroupPaths = new Set<string>();
		const scheduleGroupRefresh = (paths?: readonly string[]): void => {
			if (groupPolicy.mode === "off" || !groupIntegration.available()) return;
			for (const path of paths ?? []) pendingGroupPaths.add(path);
			if (groupRefreshTimer) return;
			groupRefreshTimer = setTimeout(() => {
				groupRefreshTimer = undefined;
				if (!groupIntegration.available()) return;
				const noted = [...pendingGroupPaths];
				pendingGroupPaths.clear();
				void refreshPublishedPaths(groupIntegration.service, groupPolicy.store, noted, undefined, true).catch((error) => { lastGroupError = sanitizeError(error); updateStatus(); });
			}, projectionRefreshDebounceMs);
			groupRefreshTimer.unref?.();
		};

		const stopGroup = async (): Promise<void> => {
			if (groupRefreshTimer) clearTimeout(groupRefreshTimer);
			groupRefreshTimer = undefined;
			const current = groupRuntime;
			groupRuntime = undefined;
			groupJournal = undefined;
			groupConfigured = false;
			groupIntegration.stop();
			const groupTools = new Set([GROUP_RECALL_TOOL, GROUP_TIMELINE_TOOL, GROUP_SEND_TOOL]);
			pi.setActiveTools?.((pi.getActiveTools?.() ?? []).filter((name) => !groupTools.has(name)));
			await current?.stop().catch((error) => noteError(error));
		};

		const startGroup = async (deps: PrototypeDependencies, ownGeneration: number): Promise<void> => {
			const group = deps.groupChat;
			if (!group) return;
			groupPolicy = group.config.datastore;
			groupIntegration.start();
			groupJournal = new GroupJournal(group.config.sharedRoot, group.journalOptions);
			groupRuntime = new GroupRuntime({
				config: group.config,
				ownerUserId: deps.ownerUserId,
				api: group.api,
				journal: groupJournal,
				bridge: () => (generation === ownGeneration ? bridge : undefined),
				admit: (input) => serialized(async () => {
					if (generation !== ownGeneration) throw new Error("The agent's Telegram transport is not running");
					return admitAndDispatch(input);
				}),
				// The same window the bridge applies to private messages.
				quietWindowMs: deps.inboundQuietWindowMs ?? (options.dependencies ? 0 : DEFAULT_INBOUND_QUIET_WINDOW_MS),
				wake: group.wake,
				...(group.retryDelayMs ? { retryDelayMs: group.retryDelayMs } : {}),
				coordinate: group.coordinate ?? (async (peer, body) => {
					const response = await postToPeer(peer.queuePort, "/coordinate", body);
					return "status" in response ? response : undefined;
				}),
				isIdle: () => generation === ownGeneration && electionIdle(),
				report: (text) => { void deps.sendReply(text).catch((error) => noteError(error)); },
				onError: (error) => { lastGroupError = sanitizeError(error); updateStatus(); },
				onStatus: updateStatus,
				onJournalChanged: scheduleGroupRefresh,
			});
			groupConfigured = true;
			updateRecall();
			lastGroupError = undefined;
			await groupRuntime.start();
		};

		const stopEndpoint = async (): Promise<void> => {
			const current = endpoint;
			endpoint = undefined;
			await current?.close();
		};

		const makeDefaultDependencies = async (): Promise<PrototypeDependencies | undefined> => {
			let loaded;
			try {
				loaded = await loadTelegramOwnerConfig(configPath, environment);
			} catch (error) {
				disabledReason = sanitizeError(error);
				connection = { phase: "disabled", lastError: disabledReason };
				return undefined;
			}
			if (loaded.kind === "absent" || !loaded.config) {
				disabledReason = `configuration absent (${loaded.configPath})`;
				connection = { phase: "disabled" };
				return undefined;
			}
			const config = loaded.config;
			datastorePolicy = overridePolicy ?? config.datastore;
			let lock: PollerLock;
			try {
				lock = await PollerLock.acquire(config.lockPath);
			} catch (error) {
				disabledReason = sanitizeError(error);
				connection = { phase: "disabled", lastError: disabledReason };
				return undefined;
			}
			const groupUpdates = ["message", "callback_query", "chat_member", "my_chat_member"];
			const api = config.createApiClient(config.groupChat ? { allowedUpdates: groupUpdates } : {});
			const groupApi = config.groupChat ? config.createApiClient({ chatId: config.groupChat.chatId }) : undefined;
			const requests = new AbortController();
			const mediaProjector = new TelegramMarkdownProjector(config.markdownProjection ?? { enabled: true, root: projectRoot, rootId: "pi-sessions" });
			const poller = new LongPollSource(api, (next) => {
				connection = next;
				updateStatus();
			});
			return {
				journal: new JsonlJournal(config.journalPath),
				ownerUserId: config.ownerUserId,
				privateChatId: config.privateChatId,
				agentLabel: config.agentLabel,
				formattedDelivery: config.formattedDelivery,
				inboundQuietWindowMs: config.inboundQuietWindowMs,
				queuePort: config.queuePort,
				...(config.groupChat && groupApi ? { groupChat: { config: config.groupChat, api: groupApi } } : {}),
				markdownProjector: config.markdownProjection ? mediaProjector : undefined,
				mediaProjector,
				requestLexicalRefresh: (signal, paths) => refreshPrivatePublishedPaths(datastoreClient, datastorePolicy.store, paths, signal, integration.available()),
				resolveAgentLabel: config.agentLabel === undefined
					? (signal) => api.getBotFirstName(signal ?? requests.signal)
					: undefined,
				source: {
					async start(onBatch, cursor) {
						const stop = await poller.start(onBatch, cursor);
						return stop;
					},
				},
				sendReply: (text, replyTo, format) => api.sendMessage(text, replyTo, requests.signal, format),
				selectorTransport: {
					send: (text, keyboard, replyTo) => api.sendMessage(text, replyTo, requests.signal, "plain", keyboard),
					edit: (messageId, text, keyboard) => api.editMessageText(messageId, text, requests.signal, keyboard),
					answer: (callbackId, text, signal) => api.answerCallbackQuery(callbackId, signal ? AbortSignal.any([requests.signal, signal]) : requests.signal, text),
				},
				reconcileCommandMenu: (signal) => api.setOwnerCommandMenu(signal ?? requests.signal),
				sendActivity: async (text, signal, replyTo) => {
					try {
						return await api.sendMessage(text, replyTo, signal);
					} catch (error) {
						if (replyTo === undefined || !(error instanceof TelegramReplyAnchorError)) throw error;
						return api.sendMessage(text, undefined, signal);
					}
				},
				editActivity: (messageId, text, signal) => api.editMessageText(messageId, text, signal),
				deleteActivity: (messageId, signal) => api.deleteMessage(messageId, signal),
				resolveImages: async (images, archived) => {
					if (archived.length === images.length) return Promise.all(archived.map(async (attachment) => ({ image: await mediaProjector.readLiveMedia(attachment), attachment })));
					return Promise.all(images.map(async (image) => {
						const resolved = await api.downloadImage(image, requests.signal);
						const bytes = Buffer.from(resolved.data, "base64");
						const attachment = await mediaProjector.captureLiveMedia(bytes, image.mimeType, "in");
						return { image: resolved, attachment };
					}));
				},
				stageOutboundPhoto: async (path, projectRoot) => {
					const image = await readSafeOutboundImage(path, projectRoot);
					const attachment = await mediaProjector.captureLiveMedia(image.bytes, image.mimeType as ArchivedTelegramAttachment["mimeType"], "out");
					return { image, attachment };
				},
				sendPhoto: async (image, caption, replyTo, signal) => {
					const combinedSignal = signal ? AbortSignal.any([requests.signal, signal]) : requests.signal;
					return api.sendPhoto(image, caption, replyTo, combinedSignal);
				},
				sendTyping: (signal) => api.sendChatAction(signal),
				close: async () => {
					requests.abort(new Error("Telegram owner bridge stopped"));
					await lock.release();
				},
			};
		};

		registerTelegramRecallTool(pi, datastoreClient, () => datastorePolicy.store);
		registerGroupRecallTool(pi, groupIntegration.service, () => groupPolicy.store);
		registerGroupTimelineTool(pi, () => (groupRuntime?.verified && groupJournal ? { journal: groupJournal, chatId: groupRuntime.config.chatId } : undefined));
		pi.registerTool({
			name: GROUP_SEND_TOOL,
			label: "Send to group chat",
			get description() {
				const peers = runtimeDependencies?.groupChat?.config.otherAgents ?? [];
				const directory = peers.map(peer => `${peer.telegramName} (@${peer.telegramAccount})`).join(", ");
				return (directory ? `Configured recipients: ${directory}. ` : "Recipient handles are listed in .pi/telegram-owner/config.json under groupChat.otherAgents. ") + "Post explicit Request, Reply or Notify work in the shared group. Requests require configured @username recipients, automatically prepend any missing recipient @mentions to the body, and return requestId/chainId. Reply closes your recipient obligation for requestId; Notify creates no reply obligation. Threading and mentions in text do not route work. Only supplied text, recipient mentions and public work metadata are sent.";
			},
			promptSnippet: "Send an explicit request, correlated reply or informational notification",
			promptGuidelines: [
				"Use kind request and explicit recipients to delegate work. End normally without text to wait; accepted child results resume only a recorded waiting task. Normal final text while dependencies remain is progress, not completion.",
				"Use kind reply with requestId for an explicit terminal result, including failed, blocked or cancelled. Only that recipient obligation is completed. A normal final also completes a request when no dependencies or unconsumed results remain.",
				"Use kind notify for information; omit recipients for room context without wake-ups. Processing information or an accepted Reply requires no acknowledgment. Completed tasks never reopen merely because a late result arrives.",
				"Outstanding requests are not execution locks. Handle independent dependency work serially; if an answer logically requires its own unfinished ancestor result, return a blocked Reply explaining that dependency.",
			],
			parameters: GroupSendParameters as any,
			executionMode: "sequential",
			execute: async (toolCallId, params) => {
				if (!groupRuntime) throw new Error("CAPABILITY_UNAVAILABLE: the group chat is not configured.");
				const result=await groupRuntime.sendWork(`tool:${toolCallId}`,params);
				return {content:[{type:'text' as const,text:`Published ${result.kind} as group message ${result.messageId}. Publication is not completion of requested work.`}],details:result};
			},
		});
		pi.on("resources_discover", () => { selectors?.invalidate(); updateRecall(); updateStatus(); });
		pi.on("model_select", () => { selectors?.invalidate(); });
		pi.on("thinking_level_select", () => { selectors?.invalidate(); });
		registerTelegramTimelineTool(pi, () => runtimeDependencies?.markdownProjector);

		pi.registerTool({
			name: "telegram_queue_followup",
			label: "Queue follow-up",
			description: "Queue a durable follow-up from this active turn. It joins the back of this turn's priority lane and inherits this turn's authority and reply destination, including no reply. Optional model is provider/model and optional thinking is a known level; omitted choices use the saved project default. Destination and authority cannot be chosen.",
			promptSnippet: "Queue a follow-up that inherits this turn's audience",
			promptGuidelines: [
				"Use this only to continue your own active turn after it finishes. The follow-up does not complete or replace the current task.",
				"Do not set a destination, authority, priority, or admission. The tool does not accept those overrides.",
			],
			parameters: {
				type: "object",
				properties: {
					text: { type: "string", minLength: 1, description: "Follow-up instruction" },
					model: { type: "string", description: "Optional provider/model; omitted uses the saved default" },
					thinking: { type: "string", enum: ["off", "minimal", "low", "medium", "high", "xhigh", "max"], description: "Optional thinking level; omitted uses the saved default" },
				},
				required: ["text"],
				additionalProperties: false,
			} as any,
			executionMode: "sequential",
			execute: async (toolCallId, params, _signal, _onUpdate, ctx) => {
				if (!bridge || bridge.status !== "running") throw new Error("telegram_queue_followup is only available during an active turn");
				const request = params as { text?: string; model?: string; thinking?: string };
				if (typeof request.text !== "string" || !request.text.trim()) throw new Error("text is required");
				if (request.model !== undefined && !/^[^/\s]+\/[^\s]+$/.test(request.model)) throw new Error("model must be provider/model");
				if (request.thinking !== undefined && !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(request.thinking)) throw new Error("thinking must be a known level");
				const result = await bridge.queueFollowUp(toolCallId, { text: request.text, ...(request.model ? { model: request.model } : {}), ...(request.thinking ? { thinking: request.thinking } : {}) });
				await dispatchIfIdle(ctx);
				await postQueuedNotices();
				return { content: [{ type: "text", text: result.duplicate ? `Follow-up already queued (${result.item.itemId}).` : `Queued follow-up ${result.item.itemId}. It runs after this turn.` }], details: { itemId: result.item.itemId, duplicate: result.duplicate } };
			},
		});

		pi.registerTool({
			name: "telegram_send_photo",
			label: "Send Telegram photo",
			description: "Send a JPEG, PNG, or WebP file from inside the current project to the verified Telegram owner. Only available while handling a Telegram turn.",
			parameters: {
				type: "object",
				properties: {
					path: { type: "string", description: "Project-relative image path" },
					caption: { type: "string", maxLength: 1024 },
				},
				required: ["path"],
				additionalProperties: false,
			} as any,
			executionMode: "sequential",
			execute: async (_id, params, signal, _onUpdate, ctx) => {
				const photo = params as { path: string; caption?: string };
				if (!bridge?.activeJob || bridge.status !== "running" || !runtimeDependencies?.stageOutboundPhoto || !runtimeDependencies.sendPhoto) {
					throw new Error("telegram_send_photo is only available during an active Telegram turn");
				}
				const activeJob = bridge.activeJob;
				const photoId = _id;
				await syncMediaEvents();
				const priorReceipt = bridge.outboundPhotoReceipt(photoId);
				if (priorReceipt) return { content: [{ type: "text", text: `Photo already sent to the verified owner (message ${priorReceipt.messageId}).` }], details: {} };
				if (bridge.outboundPhotoPlan(photoId)) throw new Error("Outbound photo delivery is uncertain after an interrupted send; it will not be resent automatically");
				const staged = await runtimeDependencies.stageOutboundPhoto(photo.path, projectRoot);
				const equivalent = bridge.equivalentOutboundPhoto(staged.attachment, photo.caption, activeJob.messageId);
				if (equivalent?.receipt) return { content: [{ type: "text", text: `An equivalent photo was already sent to the verified owner (message ${equivalent.receipt.messageId}).` }], details: {} };
				if (equivalent) throw new Error("Equivalent outbound photo delivery is uncertain after an interrupted send; it will not be resent automatically");
				await bridge.planOutboundPhoto(photoId, activeJob, photo.caption, staged.attachment);
				const messageId = await runtimeDependencies.sendPhoto(staged.image, photo.caption, activeJob.messageId, signal);
				await bridge.recordOutboundPhotoSent(photoId, activeJob.jobId, messageId);
				await syncMediaEvents();
				await reconcileMarkdown(ctx);
				return { content: [{ type: "text", text: `Photo sent to the verified owner (message ${messageId}).` }], details: {} };
			},
		});

		pi.registerCommand("telegram-reload", {
			handler: async (args, commandCtx) => {
				const jobId = args.trim();
				if (!bridge?.uncertainCommands.some((candidate) => candidate.command === "reload" && candidate.jobId === jobId)) return;
				// Reload is terminal for this handler. The new runtime reports the result.
				await commandCtx.reload();
				return;
			},
		});

		pi.registerCommand("telegram-status", {
			description: "Show the private-owner Telegram bridge status",
			handler: async (args, ctx: ExtensionCommandContext) => {
				const internalMatch = /^__new-session__:([0-9a-f-]+)$/i.exec(args.trim());
				if (!internalMatch) {
					ctx.ui.notify(`Telegram owner bridge: ${statusText()}`);
					return;
				}
				const job = bridge?.uncertainCommands.find(
					(candidate) => candidate.command === "new" && candidate.jobId === internalMatch[1],
				);
				if (!job || !bridge) return;
				try {
					const result = await ctx.newSession();
					if (result.cancelled) {
						await serialized(async () => {
							switching = false;
							await bridge?.interruptCommand(job, "Session replacement was cancelled", "/new was cancelled; the current session is unchanged.");
							await clearPhase();
							await retryPendingReplies();
							await processPendingCommands(ctx);
							await dispatchIfIdle(ctx);
						});
					}
				} catch (error) {
					await serialized(async () => {
						switching = false;
						await bridge?.interruptCommand(job, "Session replacement failed", `/new failed: ${sanitizeError(error)}`);
						await clearPhase();
						await retryPendingReplies();
						await processPendingCommands(ctx);
						await dispatchIfIdle(ctx);
					});
				}
			},
		});

		pi.on("session_start", async (event, ctx) => {
			currentContext = ctx;
			hostCompacting = false;
			hostTransition = false;
			compacting = false;
			switching = false;
			selectors?.invalidate();
			integration.start();
			updateRecall();
			if (maintenanceTimer) clearInterval(maintenanceTimer);
			generation += 1;
			workPending = false;
			phaseNotice?.clock.stop();
			phaseController.abort(new Error("Telegram owner session replaced"));
			phaseController = new AbortController();
			phaseNotice = undefined;
			phaseFeedback = undefined;
			await stopReceiptTyping();
			if (projectionRefreshTimer) clearTimeout(projectionRefreshTimer);
			projectionRefreshTimer = undefined;
			projectionRefreshPending = false;
			projectionRefreshController?.abort(new Error("Telegram owner session replaced"));
			await projectionRefreshInFlight;
			projectionRefreshInFlight = undefined;
			markdownPending = undefined;
			await markdownWorker;
			await haltFeedbackMessages();
			activity = undefined;
			projectionRefreshController = new AbortController();
			lastIndexError = undefined;
			const ownGeneration = generation;
			runtimeDependencies = options.dependencies ?? (await makeDefaultDependencies());
			updateRecall();
			if (options.dependencies) connection = { phase: "connecting" };
			if (!runtimeDependencies) {
				updateStatus();
				return;
			}
			agentLabel = runtimeDependencies.agentLabel ?? GENERIC_AGENT_LABEL;
			lastIdentityError = undefined;
			if (!runtimeDependencies.agentLabel && runtimeDependencies.resolveAgentLabel) {
				try {
					agentLabel = await runtimeDependencies.resolveAgentLabel();
				} catch (error) {
					lastIdentityError = sanitizeError(error);
					updateStatus();
				}
			}
			try {
				bridge = new TelegramOwnerBridge(
					runtimeDependencies.journal,
					runtimeDependencies.ownerUserId,
					runtimeDependencies.privateChatId,
					{ formattedDelivery: runtimeDependencies.formattedDelivery, inboundQuietWindowMs: runtimeDependencies.inboundQuietWindowMs ?? (options.dependencies ? 0 : undefined), groupChatId: runtimeDependencies.groupChat?.config.chatId,
						groupReplyError: text => groupMentionError(mentionedAccounts(text), runtimeDependencies?.groupChat?.config.otherAgents ?? []),
					},
				);
				typing = runtimeDependencies.sendTyping
					? new TelegramTypingActivity(runtimeDependencies.sendTyping, (error) => {
						lastTypingError = sanitizeError(error);
						updateStatus();
					})
					: undefined;
				const recovered = await bridge.initialize();
				if (runtimeDependencies.journal instanceof JsonlJournal) await bridge.compact();
				const selectorBridge = bridge;

				selectors = new LocalSelectors({
					owner: runtimeDependencies.ownerUserId, chat: runtimeDependencies.privateChatId,
					journal: {
						get records() { return selectorBridge.journalRecords.filter((record) => record.type === "selector"); },
						append: (record) => selectorBridge.appendSelectorRecord(record),
					},
					transport: runtimeDependencies.selectorTransport,
					pi, context: () => currentContext!,
					idle: () => generation === ownGeneration && !compacting && !switching && !hostCompacting && !hostTransition &&
						Boolean(currentContext?.isIdle()) && !currentContext?.hasPendingMessages?.() && !selectorBridge.activeJob &&
						selectorBridge.queueDepth === 0 && selectorBridge.pendingCommands.length === 0 &&
						selectorBridge.uncertainCommands.length === 0 && selectorBridge.pendingReplyCount === 0 &&
						selectorBridge.nextBatchReadyDelayMs === undefined,
				});
				await selectors.initialize();
				const localSelectors = selectors;
				const answerController = new AbortController();
				selectorAnswerController = answerController;
				await capturePendingInboundMedia();
				await reconcileMarkdown(ctx);
				if (runtimeDependencies.reconcileCommandMenu) {
					try {
						await runtimeDependencies.reconcileCommandMenu();
						lastMenuError = undefined;
					} catch (error) {
						lastMenuError = sanitizeError(error);
						updateStatus();
					}
				}
				await cleanupFinishedActivities();
				await bridge.interruptUncertain(
					"Pi restarted before dispatch outcome was durable",
					"Previous request was interrupted by Pi restart; please resend.",
				);
				await recoverUncertainCommands(event.reason, ctx);
				await cleanupFinishedActivities();
				stopSource = await runtimeDependencies.source.start(async (updates) => {
					if (generation !== ownGeneration || !bridge) return bridge?.cursor;
					// Start answers immediately, but never gate update admission or /stop
					// on their network completion. Shutdown cancels and drains them.
					for (const update of updates) {
						if (!update.callback_query) continue;
						const pending = localSelectors.answer(update.callback_query, answerController.signal).catch(error => noteError(error));
						selectorAnswers.add(pending);
						void pending.then(() => selectorAnswers.delete(pending));
					}
					// A callback-answer transport may synchronously initiate teardown.
					if (generation !== ownGeneration || !bridge) return bridge?.cursor;
					const owner = bridge;
					const state = await owner.ingestBatch(updates, (update) => localSelectors.handle(update, true), (job) => {
						if (generation === ownGeneration && bridge === owner) {
							startReceiptFeedback(job, ctx);
						}
					});
					if (generation !== ownGeneration || bridge !== owner) return state.cursor;
					groupRuntime?.notifyUpdates();
					groupRuntime?.notifyIdle();
					if (generation !== ownGeneration || bridge !== owner) return state.cursor;
					if (state.acceptedModelInput || state.pendingCommands.length || state.repliesToRetry.length || state.queued.length) scheduleWork(ctx);
					else if (updates.length === 0) queueMarkdown(ctx);
					return state.cursor;
				},
					recovered.cursor,
				);
				await startGroup(runtimeDependencies, ownGeneration);
				if (runtimeDependencies.journal instanceof JsonlJournal) {
					maintenanceTimer = setInterval(() => {
						if (generation !== ownGeneration || !maintenanceBridge()) return;
						void serialized(async () => {
							if (generation !== ownGeneration) return;
							const owner = maintenanceBridge();
							if (owner && await owner.compact()) await cleanupFinishedActivities();
						}).catch(error => noteError(error));
					}, 60 * 60 * 1000);
					maintenanceTimer.unref?.();
				}
				if (runtimeDependencies.queuePort !== undefined) {
					lastEndpointError = undefined;
					try {
						endpoint = await startQueueEndpoint(runtimeDependencies.queuePort, endpointHandlers(ownGeneration));
					} catch (error) {
						lastEndpointError = sanitizeError(error);
					}
					updateStatus();
				}
				await serialized(async () => {
					await retryPendingReplies();
					await processPendingCommands(ctx);
					await dispatchIfIdle(ctx);
					await postQueuedNotices();
					scheduleQuietDispatch(ctx);
				});
			} catch (error) {
				if (maintenanceTimer) clearInterval(maintenanceTimer);
				noteError(error);
				await stopEndpoint().catch((endpointError) => noteError(endpointError));
				cancelSelectorAnswers();
				await stopReceiptTyping();
				await stopTyping();
				typing = undefined;
				const stop = stopSource;
				stopSource = undefined;
				if (stop) await stop().catch((stopError) => noteError(stopError));
				await Promise.all([...selectorAnswers]);
				await stopGroup();
				const close = runtimeDependencies.close;
				runtimeDependencies = undefined;
				bridge = undefined;
				if (close) await close().catch((closeError) => noteError(closeError));
			}
		});

		pi.on("input", (event, ctx) => {
			if (!bridge) return;
			const result = bridge.observeInput(event.source, event.text);
			if (result === "handled") {
				ctx.ui.notify("Telegram turn active; wait before entering a local prompt.", "warning");
				return { action: "handled" as const };
			}
		});

		pi.on("before_agent_start", async (event, ctx) => {
			// Custom triggerTurn runs have no prompt property. They are not queued owner work.
			if (!("prompt" in event)) return;
			updateRecall();
			await serialized(async () => {
				if (!bridge) return;
				const began = await bridge.beforeAgentStart(event.prompt, ctx.sessionManager.getSessionId());
				if (began && bridge.activeJob) {
					startTyping();
					startActivity(bridge.activeJob, ctx);
				}
				updateStatus();
			});
		});

		pi.on("tool_execution_start", (event, ctx) => {
			if (bridge?.status !== "running" || !activity) return;
			activity.update(formatTelegramToolActivity(
				ctx.sessionManager.getBranch(),
				event.toolCallId,
				event.toolName,
			));
		});

		pi.on("agent_end", (event) => {
			bridge?.captureAgentEnd(turnOutcome(event.messages));
		});

		pi.on("agent_settled", async (_event, ctx) => {
			// The final reply is sent and recorded before the activity message is
			// deleted. A failed or uncertain final leaves the activity visible.
			const typingStopped = stopTyping();
			await serialized(async () => {
				const halted = await haltActivity();
				if (bridge && runtimeDependencies) {
					try {
						const sent = await bridge.settle(runtimeDependencies.sendReply, routeItemReply);
						if (sent) lastOperationError = undefined;
						queueMarkdown(ctx);
					} catch (error) {
						noteError(error);
						await halted?.annotate("Reply delivery failed; it will be retried.");
					}
				}
				await typingStopped;
				await restoreSelection?.();
				restoreSelection = undefined;
				await retryPendingReplies();
				await dispatchIfIdle(ctx);
				await postQueuedNotices();
				updateStatus();
			});
			groupRuntime?.notifyIdle();
		});

		// An external switch/fork can be cancelled by another extension. Fail closed until session_start.
		const beforeTransition = () => {
			if (bridge?.activeJob || selectors?.mutating) return { cancel: true };
			hostTransition = true;
			selectors?.invalidate();
		};
		pi.on("session_before_switch", beforeTransition);
		pi.on("session_before_fork", beforeTransition);
		pi.on("session_before_tree", beforeTransition);
		pi.on("session_tree", () => { hostTransition = false; selectors?.invalidate(); });
		pi.on("session_before_compact", async () => {
			// This hook is too late to prevent Pi manual compaction's earlier turn abort.
			// Cancelling only an in-flight selector mutation is safe and helps that case.
			// Other queued work may remain blocked by this extension's busy admission gate.
			if (selectors?.mutating) return { cancel: true };
			hostCompacting = true;
			// Public start boundary, before summary completion and before_agent_start.
			if (phaseNotice || phaseFeedback) await retitlePhase(COMPACTING_TEXT);
			else await showPhase(bridge?.activeJob?.jobId ?? randomUUID(), COMPACTING_TEXT, false);
		});
		const endHostCompaction = async (): Promise<void> => {
			hostCompacting = false;
			if ((phaseNotice && !phaseNotice.commandOwned) || (phaseFeedback && !phaseFeedback.commandOwned)) await clearPhase();
		};
		pi.on("session_compact", endHostCompaction);
		pi.on("session_compact_failed", endHostCompaction);

		pi.on("session_shutdown", async (event, ctx) => {
			stopPhaseSends();
			connection = { phase: "stopping" };
			integration.stop();
			pi.setActiveTools?.((pi.getActiveTools?.() ?? []).filter(name => name !== "telegram_recall"));
			if (maintenanceTimer) clearInterval(maintenanceTimer);
			generation += 1;
			workPending = false;
			selectors?.invalidate();
			cancelSelectorAnswers();
			if (quietTimer) clearTimeout(quietTimer);
			quietTimer = undefined;
			if (projectionRefreshTimer) clearTimeout(projectionRefreshTimer);
			projectionRefreshTimer = undefined;
			projectionRefreshPending = false;
			projectionRefreshController?.abort(new Error("Telegram owner bridge stopped"));
			projectionRefreshController = undefined;
			await projectionRefreshInFlight;
			projectionRefreshInFlight = undefined;
			connection = { phase: "stopping" };
			updateStatus();
			await stopEndpoint().catch((error) => noteError(error));
			const receiptTypingStopped = stopReceiptTyping();
			const typingStopped = stopTyping();
			const stop = stopSource;
			stopSource = undefined;
			if (stop) await stop();
			// The source is quiescent: include answers registered during cancellation.
			await Promise.all([...selectorAnswers]);
			await receiptTypingStopped;
			await typingStopped;
			await operationTail;
			markdownPending = undefined;
			await markdownWorker;
			await stopTyping();
			await haltActivity();
			await haltFeedbackMessages();
			await clearPhase();
			await stopGroup();
			if (bridge) {
				await bridge.shutdown(event.reason);
				await cleanupFinishedActivities().catch((error) => noteError(error));
			}
			bridge = undefined;
			typing = undefined;
			activity = undefined;
			const close = runtimeDependencies?.close;
			runtimeDependencies = undefined;
			if (close) await close().catch((error) => noteError(error));
			ctx.ui.setStatus("telegram-owner", undefined);
			await restoreSelection?.();
			restoreSelection = undefined;
			currentContext = undefined;
		});
	};
}

export default createTelegramOwnerExtension();

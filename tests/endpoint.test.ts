import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryJournal, type TelegramUpdate } from "../src/core.ts";
import { DEFAULT_INSTRUCTION_SOURCE, parseQueueRequest, startQueueEndpoint } from "../src/endpoint.ts";
import { createTelegramOwnerExtension } from "../src/index.ts";
import { ConfigurationError, loadTelegramOwnerConfig } from "../src/runtime.ts";

const OWNER = 7;
const CHAT = 70;
const PROJECT_ROOT = fileURLToPath(new URL("../", import.meta.url));

async function waitFor(predicate: () => boolean): Promise<void> {
	while (!predicate()) {
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function post(port: number, path: string, body: unknown): Promise<{ status: number; body: any }> {
	const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
	return { status: response.status, body: await response.json() };
}

test("queue requests are validated strictly", () => {
	assert.deepEqual(parseQueueRequest({ kind: "instruction", text: "Remind the owner.", reply: "private" }), { ok: true, value: { kind: "instruction", text: "Remind the owner.", reply: "private", source: DEFAULT_INSTRUCTION_SOURCE } });
	assert.deepEqual(parseQueueRequest({ kind: "instruction", text: "x", reply: "none", source: " nightly ", id: "2026-01-01" }), { ok: true, value: { kind: "instruction", text: "x", reply: "none", source: "nightly", id: "2026-01-01" } });
	assert.deepEqual(parseQueueRequest({ kind: "group-message", messageId: 12 }), { ok: true, value: { kind: "group-message", messageId: 12 } });
	for (const [body, error] of [
		[[], /JSON object/],
		[{ kind: "other" }, /kind must be/],
		[{ kind: "instruction", text: " ", reply: "private" }, /text/],
		[{ kind: "instruction", text: "x", reply: "dm" }, /reply/],
		[{ kind: "instruction", text: "x", reply: "private", replyTo: 3 }, /Unknown instruction field: replyTo/],
		[{ kind: "instruction", text: "x", reply: "private", id: "" }, /id/],
		[{ kind: "group-message", messageId: 0 }, /messageId/],
		[{ kind: "group-message", messageId: 1, text: "x" }, /only kind and messageId/],
	] as const) {
		const result = parseQueueRequest(body);
		assert.equal(result.ok, false);
		assert.match((result as { error: string }).error, error);
	}
});

test("the endpoint listens on 127.0.0.1 and routes paths, methods and malformed bodies", async () => {
	const endpoint = await startQueueEndpoint(0, {
		async queue(body) { return { status: 202, body: { echoed: body } }; },
		async coordinate() { throw new Error("coordination broke"); },
		async status() { return { status: 200, body: { state: "idle" } }; },
	});
	try {
		assert.ok(endpoint.port > 0);
		assert.deepEqual(await post(endpoint.port, "/queue", { a: 1 }), { status: 202, body: { echoed: { a: 1 } } });
		assert.equal((await post(endpoint.port, "/queue", "{not json")).status, 400);
		assert.equal((await post(endpoint.port, "/elsewhere", {})).status, 404);
		assert.equal((await post(endpoint.port, "/status", {})).status, 405);
		assert.equal((await fetch(`http://127.0.0.1:${endpoint.port}/queue`)).status, 405);
		assert.deepEqual(await post(endpoint.port, "/coordinate", {}), { status: 500, body: { error: "coordination broke" } });
		const status = await fetch(`http://127.0.0.1:${endpoint.port}/status`);
		assert.deepEqual(await status.json(), { state: "idle" });
	} finally {
		await endpoint.close();
	}
	await assert.rejects(fetch(`http://127.0.0.1:${endpoint.port}/status`));
});

test("queuePort config is optional and must be a usable port", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "telegram-queue-port-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	await mkdir(join(root, "cfg"), { mode: 0o700 });
	const path = join(root, "cfg", "config.json");
	const write = (extra: object) => writeFile(path, JSON.stringify({ ownerUserId: OWNER, privateChatId: CHAT, tokenEnv: "T", ...extra }), { mode: 0o600 });
	await write({});
	assert.equal((await loadTelegramOwnerConfig(path, { T: "x" })).config?.queuePort, undefined);
	await write({ queuePort: 7351 });
	assert.equal((await loadTelegramOwnerConfig(path, { T: "x" })).config?.queuePort, 7351);
	for (const queuePort of [80, 70000, 7351.5, "7351"]) {
		await write({ queuePort });
		await assert.rejects(loadTelegramOwnerConfig(path, { T: "x" }), ConfigurationError);
	}
});

function extensionHarness() {
	const root = mkdtempSync(join(tmpdir(), "telegram-saved-"));
	mkdirSync(join(root, ".pi"));
	writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ defaultProvider: "ollama", defaultModel: "test", defaultThinkingLevel: "low" }));
	const journal = new MemoryJournal();
	const calls: string[] = [];
	const prompts: string[] = [];
	const seen: Array<{ provider?: string; id?: string; thinking: string }> = [];
	let status = "";
	let idle = true;
	let model: { provider: string; id: string } | undefined;
	let thinking = "off";
	let failSend = false;
	let catalog = true;
	let catalogError = false;
	const scopedModels: Array<{ model: { provider: string; id: string } }> = [];
	const typingSignals: AbortSignal[] = [];
	let onBatch: ((updates: TelegramUpdate[]) => Promise<number | undefined>) | undefined;
	type Handler = (event: any, ctx: ExtensionContext) => unknown;
	const handlers = new Map<string, Handler[]>();
	const pi = {
		on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerCommand() {}, registerTool() {},
		sendUserMessage(text: string) { if (failSend) throw new Error("dispatch failed"); seen.push({ provider: model?.provider, id: model?.id, thinking }); prompts.push(text); },
		getThinkingLevel: () => thinking,
		setThinkingLevel(level: string) { thinking = level; },
		async setModel(next: { provider: string; id: string }) { model = next; return true; },
	} as unknown as ExtensionAPI;
	createTelegramOwnerExtension({ dependencies: {
		journal, ownerUserId: OWNER, privateChatId: CHAT, agentLabel: "Agent", queuePort: 0,
		source: { async start(handler) { onBatch = handler; return async () => {}; } },
		async sendReply(text, replyTo) { calls.push(`reply:${replyTo}:${text}`); return "500"; },
		async sendActivity(text, _signal, replyTo) { calls.push(`activity:${replyTo}:${text}`); return "600"; },
		async editActivity(_id, text) { calls.push(`edit:${text}`); }, async deleteActivity(id) { calls.push(`delete:${id}`); },
		async sendTyping(signal?: AbortSignal) { if (signal) typingSignals.push(signal); },
	} })(pi);
	const ctx = {
		cwd: root, isIdle: () => idle,
		scopedModels,
		modelRegistry: {
			find: (provider: string, id: string) => id === "missing" ? undefined : { provider, id },
			getAvailable: () => {
				if (catalogError) throw new Error("sensitive provider detail");
				return catalog ? [
					{ provider: "openai-codex", id: "reason", reasoning: true, thinkingLevelMap: { max: "on" } },
					{ provider: "ollama", id: "text", reasoning: false, baseUrl: "http://secret.invalid", apiKey: "secret" },
				] : undefined;
			},
		},
		get model() { return model; },
		sessionManager: { getSessionId: () => "endpoint", getBranch: () => [] },
		ui: { setStatus: (_key: string, value?: string) => { status = value ?? ""; }, notify() {} },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: object) => {
		for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
	};
	return {
		root, journal, calls, prompts, seen, emit,
		port: () => Number(/endpoint=127\.0\.0\.1:(\d+)/.exec(status)?.[1]),
		status: () => status,
		setIdle(value: boolean) { idle = value; },
		set failSend(value: boolean) { failSend = value; },
		model: () => model,
		thinking: () => thinking,
		setModel(value: typeof model) { model = value; },
		batch: (updates: TelegramUpdate[]) => onBatch!(updates),
		scopedModels,
		hideCatalog() { catalog = false; },
		failCatalog() { catalogError = true; },
		typingSignals,
	};
}

test("status reads the live model and hides it during host transitions", async t => {
	const host = extensionHarness();
	t.after(() => host.emit('session_shutdown', { reason: 'exit' }));
	await host.emit('session_start', { reason: 'startup' });
	const model = async () => (await (await fetch(`http://127.0.0.1:${host.port()}/status`)).json()).model;
	assert.equal(await model(), null);
	host.setModel({ provider: 'ollama', id: 'local' });
	assert.equal(await model(), 'ollama/local');
	host.setModel({ provider: 'openai-codex', id: 'sol' });
	assert.equal(await model(), 'openai-codex/sol');
	await host.emit('session_before_tree', {});
	assert.equal(await model(), null);
	await host.emit('session_tree', {});
	assert.equal(await model(), 'openai-codex/sol');
});

test("an instruction is durably queued, runs as an owner-authority turn and replies privately without an anchor", async (t) => {
	const host = extensionHarness();
	t.after(()=>host.emit('session_shutdown',{type:'session_shutdown',reason:'exit'}));
	await host.emit("session_start", { type: "session_start", reason: "startup" });
	const port = host.port();
	assert.ok(port > 0, host.status());

	const accepted = await post(port, "/queue", { kind: "instruction", source: "nightly-calendar", id: "alarm-1", reply: "private", text: "Tell the owner tomorrow starts with an 8:00 meeting." });
	assert.equal(accepted.status, 202);
	assert.equal(accepted.body.duplicate, false);
	assert.ok(host.journal.records.some((record) => record.type === "work_item" && record.itemId === accepted.body.itemId), "202 follows a durable record");
	assert.equal(host.prompts.length, 1);
	assert.match(host.prompts[0]!, /^\[telegram-item:[0-9a-f-]{36}\]\nChannel: queue endpoint\nFrom: nightly-calendar \(owner authority\)\nTask:[^\n]+\n(?:Request obligation:[^\n]+\n)?Your final reply goes to the private chat with the owner\.\n\nTell the owner/);

	const repeated = await post(port, "/queue", { kind: "instruction", source: "nightly-calendar", id: "alarm-1", reply: "private", text: "again" });
	assert.deepEqual(repeated, { status: 202, body: { itemId: accepted.body.itemId, duplicate: true } });

	const prompt = host.prompts[0]!;
	await host.emit("input", { type: "input", source: "extension", text: prompt });
	await host.emit("before_agent_start", { type: "before_agent_start", prompt });
	host.setIdle(false);
	assert.equal((await (await fetch(`http://127.0.0.1:${port}/status`)).json()).state, "busy");
	await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "Set an early alarm." }] });
	host.setIdle(true);
	await host.emit("agent_settled", { type: "agent_settled" });
	assert.ok(host.calls.includes("reply:undefined:Set an early alarm."));
	assert.ok(host.calls.includes("activity:undefined:nightly-calendar\nThinking (context recalculating)"));
	const idleStatus = await (await fetch(`http://127.0.0.1:${port}/status`)).json();
	assert.equal(idleStatus.ownerActivity.lastOwnerMessageAt, null);
	assert.equal(typeof idleStatus.ownerActivity.lastAgentMessageAt, "string");
	const { ownerActivity: _sentActivity, ...idleRest } = idleStatus;
	assert.deepEqual(idleRest, { model: "ollama/test", thinking: "off", savedDefaultModel: "ollama/test", savedDefaultThinking: "low", state: "idle", queue: { owner: 0, peer: 0 }, group: "unconfigured", tasks:[{taskId:accepted.body.itemId,state:'completed',disposition:'completed',pending:[]}] });
	await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	await assert.rejects(fetch(`http://127.0.0.1:${port}/status`), "the endpoint stops on shutdown");
});

test("an instruction for nobody runs silently, and group requests are refused without a group", async () => {
	const host = extensionHarness();
	await host.emit("session_start", { type: "session_start", reason: "startup" });
	const port = host.port();
	host.setIdle(false);
	const quiet = await post(port, "/queue", { kind: "instruction", reply: "none", text: "Refresh your notes." });
	assert.equal(quiet.status, 202);
	assert.equal(host.calls.length, 0, "an item with no reply destination gets no queued notice");
	assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/status`)).json(), { model: null, thinking: "off", savedDefaultModel: "ollama/test", savedDefaultThinking: "low", state: "busy", queue: { owner: 1, peer: 0 }, group: "unconfigured", tasks: [], ownerActivity: { lastOwnerMessageAt: null, lastAgentMessageAt: null } });
	assert.equal((await post(port, "/queue", { kind: "instruction", reply: "group", text: "x" })).status, 409);
	assert.equal((await post(port, "/queue", { kind: "group-message", messageId: 4 })).status, 409);
	assert.equal((await post(port, "/queue", { kind: "instruction", reply: "private" })).status, 400);

	host.setIdle(true);
	await host.emit("agent_settled", { type: "agent_settled" });
	const prompt = host.prompts.at(-1)!;
	await host.emit("input", { type: "input", source: "extension", text: prompt });
	await host.emit("before_agent_start", { type: "before_agent_start", prompt });
	await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "Done." }] });
	await host.emit("agent_settled", { type: "agent_settled" });
	assert.equal(host.calls.some((call) => call.startsWith("reply:")), false);
	assert.ok(host.journal.records.some((record) => record.type === "reply_sent" && "messageIds" in record && record.messageIds.length === 0));
	await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
});

test("status keeps the current model separate from the saved default", async () => {
	const host = extensionHarness();
	await host.emit("session_start", { type: "session_start", reason: "startup" });
	host.setModel({ provider: "openai-codex", id: "gpt" });
	const status = await (await fetch(`http://127.0.0.1:${host.port()}/status`)).json();
	assert.equal(status.model, "openai-codex/gpt");
	assert.equal(status.savedDefaultModel, "ollama/test");
	assert.equal(status.savedDefaultThinking, "low");
	await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
});

test("an explicit instruction selection is applied and an invalid one is not substituted", async () => {
	const host = extensionHarness();
	try {
		await host.emit("session_start", { type: "session_start", reason: "startup" });
		host.setModel({ provider: "openai-codex", id: "chat" });
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", text: "explicit", model: "openai-codex/gpt", thinking: "medium" })).status, 202);
		assert.equal(host.seen[0]?.id, "gpt");
		assert.equal(host.seen[0]?.thinking, "medium");
		const prompt = host.prompts[0]!;
		await host.emit("input", { type: "input", source: "extension", text: prompt });
		await host.emit("before_agent_start", { type: "before_agent_start", prompt });
		await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "ok" }] });
		await host.emit("agent_settled", { type: "agent_settled" });
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "private", model: "nope" })).status, 400);
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", text: "missing", model: "missing/missing" })).status, 202);
		assert.equal(host.prompts.length, 1);
		assert.equal(host.journal.records.some((record) => record.type === "reply_ready" && record.text.includes("not substituted")), true);
		assert.equal(host.model()?.id, "chat");
	} finally {
		await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	}
});

test("idle admission refuses without a queue record", async () => {
	const host = extensionHarness();
	try {
		await host.emit("session_start", { type: "session_start", reason: "startup" });
		host.setIdle(false);
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", text: "Already waiting." })).status, 202);
		const refused = await post(host.port(), "/queue", { kind: "instruction", reply: "none", text: "Not now.", admission: "idle" });
		assert.equal(refused.status, 409);
		assert.equal(refused.body.reason, "idle");
		assert.equal(host.journal.records.filter((record) => record.type === "work_item").length, 1);
	} finally {
		await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	}
});

test("a dispatch error restores the chat selection", async () => {
	const host = extensionHarness();
	await host.emit("session_start", { type: "session_start", reason: "startup" });
	host.setModel({ provider: "openai-codex", id: "chat" });
	host.failSend = true;
	assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", text: "boom" })).status, 202);
	assert.equal(host.prompts.length, 0);
	assert.equal(host.model()?.provider, "openai-codex");
	assert.equal(host.thinking(), "off");
	await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
});

test("an idle-only instruction is refused without a queue receipt when work is pending", async () => {
	const host = extensionHarness();
	try {
		await host.emit("session_start", { type: "session_start", reason: "startup" });
		host.setIdle(false);
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "private", text: "Already waiting." })).status, 202);
		const noticed = host.calls.length;
		const refused = await post(host.port(), "/queue", { kind: "instruction", reply: "private", admission: "idle", text: "Do not queue this." });
		assert.equal(refused.status, 409);
		assert.equal(host.journal.records.filter((record) => record.type === "work_item").length, 1);
		assert.equal(host.calls.length, noticed);
	} finally {
		await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	}
});

test("an instruction queued while busy gets an unanchored queued notice in the private chat", async () => {
	const host = extensionHarness();
	await host.emit("session_start", { type: "session_start", reason: "startup" });
	host.setIdle(false);
	assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "private", text: "Later." })).status, 202);
	await waitFor(() => host.calls.length > 0);
	assert.deepEqual(host.calls, ["activity:undefined:local automation\nQueued: Agent is busy and will start this next."]);
	await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
});

test("a port that cannot be bound is reported and leaves the transport running", async () => {
	const blocker = await startQueueEndpoint(0, { async queue() { return { status: 200, body: {} }; }, async coordinate() { return { status: 200, body: {} }; }, async status() { return { status: 200, body: {} }; } });
	try {
		let status = "";
		let started = false;
		type Handler = (event: any, ctx: ExtensionContext) => unknown;
		const handlers = new Map<string, Handler[]>();
		const pi = { on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); }, registerCommand() {}, registerTool() {}, sendUserMessage() {} } as unknown as ExtensionAPI;
		createTelegramOwnerExtension({ dependencies: {
			journal: new MemoryJournal(), ownerUserId: OWNER, privateChatId: CHAT, queuePort: blocker.port,
			source: { async start() { started = true; return async () => {}; } },
			async sendReply() { return "1"; },
		} })(pi);
		const ctx = { cwd: PROJECT_ROOT, isIdle: () => true, sessionManager: { getSessionId: () => "x", getBranch: () => [] }, ui: { setStatus: (_key: string, value?: string) => { status = value ?? ""; }, notify() {} } } as unknown as ExtensionContext;
		for (const handler of handlers.get("session_start") ?? []) await handler({ type: "session_start", reason: "startup" }, ctx);
		assert.equal(started, true);
		assert.match(status, /endpointError=.*EADDRINUSE/);
		for (const handler of handlers.get("session_shutdown") ?? []) await handler({ type: "session_shutdown", reason: "exit" }, ctx);
	} finally {
		await blocker.close();
	}
});

test("a peer call to a closed port is reported as unreachable, with no deadline on a live peer", async () => {
	const { postToPeer } = await import("../src/endpoint.ts");
	const endpoint = await startQueueEndpoint(0, {
		async queue() { await new Promise((resolve) => setTimeout(resolve, 300)); return { status: 202, body: { slow: true } }; },
		async coordinate() { return { status: 200, body: {} }; },
		async status() { return { status: 200, body: {} }; },
	});
	const port = endpoint.port;
	assert.deepEqual(await postToPeer(port, "/queue", {}), { status: 202, body: { slow: true } }, "a slow peer is waited for");
	await endpoint.close();
	assert.deepEqual(await postToPeer(port, "/queue", {}), { unreachable: true });
});

test("GET /models lists selectable pairs and no credentials", async () => {
	const host = extensionHarness();
	try {
		await host.emit("session_start", { type: "session_start", reason: "startup" });
		const listed = await (await fetch(`http://127.0.0.1:${host.port()}/models`)).json();
		assert.deepEqual(listed.models.map((item: { id: string }) => item.id), ["ollama/text", "openai-codex/reason"]);
		assert.deepEqual(listed.models[0].thinking, ["off"]);
		assert.ok(listed.models[1].thinking.includes("low") && listed.models[1].thinking.includes("max") && !listed.models[1].thinking.includes("xhigh"));
		assert.equal(JSON.stringify(listed).includes("secret"), false);
		host.scopedModels.push({ model: { provider: "ollama", id: "text" } });
		const scoped = await (await fetch(`http://127.0.0.1:${host.port()}/models`)).json();
		assert.deepEqual(scoped.models.map((item: { id: string }) => item.id), ["ollama/text"]);
		host.hideCatalog();
		assert.equal((await fetch(`http://127.0.0.1:${host.port()}/models`)).status, 503);
		host.failCatalog();
		const unavailable = await fetch(`http://127.0.0.1:${host.port()}/models`);
		assert.equal(unavailable.status, 503);
		assert.deepEqual(await unavailable.json(), { error: "Model catalog is unavailable" });
		assert.equal((await post(host.port(), "/models", {})).status, 405);
	} finally {
		await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	}
});

test("a started no-reply instruction shows its source card and clears it without a reply", async () => {
	const host = extensionHarness();
	try {
		await host.emit("session_start", { type: "session_start", reason: "startup" });
		host.setIdle(false);
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "private", text: "holding" })).status, 202);
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", admission: "idle", source: "nightly", text: "not now" })).status, 409);
		assert.equal(host.calls.some((call) => call.includes("nightly")), false);
		host.setIdle(true);
		await host.emit("agent_settled", { type: "agent_settled" });
		const holding = host.prompts.at(-1)!;
		await host.emit("input", { type: "input", source: "extension", text: holding });
		await host.emit("before_agent_start", { type: "before_agent_start", prompt: holding });
		await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "held" }] });
		await host.emit("agent_settled", { type: "agent_settled" });
		host.setIdle(false);
		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", admission: "idle", source: "nightly", text: "skip me" })).status, 202);
		await host.batch([{ update_id: 40, message: { message_id: 400, text: "owner first", chat: { id: CHAT, type: "private" }, from: { id: OWNER } } }]);
		host.setIdle(true);
		await host.emit("agent_settled", { type: "agent_settled" });
		assert.equal(host.calls.some((call) => call.includes("nightly")), false);
		assert.ok(host.journal.records.some((record) => record.type === "work_skipped"));
		const ownerPrompt = host.prompts.at(-1)!;
		await host.emit("input", { type: "input", source: "extension", text: ownerPrompt });
		await host.emit("before_agent_start", { type: "before_agent_start", prompt: ownerPrompt });
		await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "owner done" }] });
		await host.emit("agent_settled", { type: "agent_settled" });

		const repliesBefore = host.calls.filter((call) => call.startsWith("reply:")).length;
		const deletesBefore = host.calls.filter((call) => call.startsWith("delete:")).length;
		const started = await post(host.port(), "/queue", { kind: "instruction", reply: "none", source: "nightly\ncalendar", text: "look" });
		assert.equal(started.status, 202);
		const prompt = host.prompts.at(-1)!;
		await host.emit("input", { type: "input", source: "extension", text: prompt });
		await host.emit("before_agent_start", { type: "before_agent_start", prompt });
		await waitFor(() => host.calls.some((call) => call.startsWith("activity:") && call.includes("nightly calendar\n")));
		assert.ok(host.typingSignals.length > 0);
		await host.emit("tool_execution_start", { type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash" });
		await waitFor(() => host.calls.some((call) => call.startsWith("edit:nightly calendar\nUsing bash")));
		await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "done" }] });
		await host.emit("agent_settled", { type: "agent_settled" });
		await waitFor(() => host.calls.filter((call) => call.startsWith("delete:")).length > deletesBefore);
		assert.equal(host.calls.filter((call) => call.startsWith("reply:")).length, repliesBefore);
		assert.equal(host.typingSignals.at(-1)?.aborted, true);

		assert.equal((await post(host.port(), "/queue", { kind: "instruction", reply: "none", source: "nightly calendar", text: "again" })).status, 202);
		const cancelled = host.prompts.at(-1)!;
		await host.emit("input", { type: "input", source: "extension", text: cancelled });
		await host.emit("before_agent_start", { type: "before_agent_start", prompt: cancelled });
		await waitFor(() => host.calls.filter((call) => call.startsWith("activity:")).length > 1);
		await host.emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] });
		await host.emit("agent_settled", { type: "agent_settled" });
		await waitFor(() => host.calls.filter((call) => call.startsWith("delete:")).length > deletesBefore + 1);
		assert.equal(host.calls.filter((call) => call.startsWith("reply:")).length, repliesBefore);
	} finally {
		await host.emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	}
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dispatchRank, MemoryJournal, recover, TelegramOwnerBridge, type TelegramUpdate, type WorkItem } from "../src/core.ts";
import { parseQueueRequest } from "../src/endpoint.ts";
import { createTelegramOwnerExtension } from "../src/index.ts";
import { savedSelectionForJob } from "../src/selection.ts";

const OWNER = 7;
const CHAT = 70;
const GROUP = -1001234567890;

function ownerText(updateId: number, text: string): TelegramUpdate {
	return { update_id: updateId, message: { message_id: updateId * 10, text, chat: { id: CHAT, type: "private" }, from: { id: OWNER } } };
}

const peerNone = (text: string): Omit<WorkItem, "itemId" | "timestamp"> => ({
	channel: "group", authority: "peer", sender: "Agent B (@example_agent_b_bot)", text,
	reply: { kind: "none" }, taskId: "parent-task",
});

async function start(bridge: TelegramOwnerBridge): Promise<void> {
	let prompt = "";
	await bridge.dispatchNext("session", (text) => { prompt = text; });
	bridge.observeInput("extension", prompt);
	assert.equal(await bridge.beforeAgentStart(prompt, "session"), true);
}

test("a follow-up keeps an explicit model and otherwise uses the saved default", () => {
	const followUp = { item: { channel: "group", followUp: true, model: "ollama/gemma", thinking: "high" } };
	assert.deepEqual(savedSelectionForJob(followUp, { provider: "openai", model: "gpt", thinking: "low" }), { provider: "ollama", model: "gemma", thinking: "high" });
	assert.deepEqual(savedSelectionForJob({ item: { followUp: true } }, { provider: "ollama", model: "gemma", thinking: "low" }), { provider: "ollama", model: "gemma", thinking: "low" });
	assert.equal(savedSelectionForJob({ item: { channel: "group" } }, { provider: "ollama", model: "gemma", thinking: "low" }), "chat");
	assert.equal(savedSelectionForJob({ item: { followUp: true } }, null), "fail");
});

test("the parent finishes before its follow-up, and owner work still comes first", async () => {
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await bridge.admitItem(peerNone("parent"));
	await start(bridge);
	const queued = await bridge.queueFollowUp("tool-1", { text: "child", model: "ollama/gemma", thinking: "low" });
	assert.equal(dispatchRank({ ...bridge.activeJob!, item: queued.item }), 2);
	assert.equal(await bridge.dispatchNext("session", () => {}), undefined);
	bridge.captureAgentEnd("parent done");
	await bridge.settle(async () => "1", () => async () => "2");
	await bridge.ingestBatch([ownerText(12, "owner next")]);
	await bridge.admitItem({ channel: "group", authority: "peer", sender: "Agent B", text: "peer next", reply: { kind: "group", chatId: GROUP, messageId: 9 } });
	const order: string[] = [];
	for (let index = 0; index < 3; index++) {
		let prompt = "";
		await bridge.dispatchNext("session", (text) => { prompt = text; });
		order.push(prompt.split("\n").at(-1)!);
		bridge.observeInput("extension", prompt);
		await bridge.beforeAgentStart(prompt, "session");
		bridge.captureAgentEnd("done");
		await bridge.settle(async () => "1", () => async () => "2");
	}
	assert.deepEqual(order, ["owner next", "child", "peer next"]);
});

test("a private follow-up joins the back of the private lane in the same session", async () => {
	const journal = new MemoryJournal();
	const bridge = new TelegramOwnerBridge(journal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await bridge.ingestBatch([ownerText(1, "question one"), ownerText(2, "question two"), ownerText(3, "question three")]);
	const order: string[] = [];
	for (let index = 0; index < 4; index++) {
		let prompt = "";
		await bridge.dispatchNext("session", text => { prompt = text; });
		order.push(prompt.split("\n").at(-1)!);
		bridge.observeInput("extension", prompt);
		assert.equal(await bridge.beforeAgentStart(prompt, "session"), true);
		if (index === 1) await bridge.queueFollowUp("tool-q2", { text: "finish question two" });
		bridge.captureAgentEnd("done");
		await bridge.settle(async () => "1", () => async () => "2");
	}
	assert.deepEqual(order, ["question one", "question two", "question three", "finish question two"]);
});

test("a peer follow-up inherits no-reply scope and survives restart without completing the parent", async () => {
	const journal = new MemoryJournal();
	const bridge = new TelegramOwnerBridge(journal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await bridge.admitItem(peerNone("parent"));
	await start(bridge);
	const first = await bridge.queueFollowUp("tool-9", { text: "keep looking", thinking: "medium" });
	const again = await bridge.queueFollowUp("tool-9", { text: "different" });
	assert.equal(again.duplicate, true);
	assert.equal(again.item.itemId, first.item.itemId);
	assert.equal(first.item.authority, "peer");
	assert.deepEqual(first.item.reply, { kind: "none" });
	assert.equal(first.item.channel, "group");
	assert.equal(first.item.taskId, undefined);
	assert.equal(first.item.obligation, undefined);
	assert.equal(first.item.followUp, true);
	bridge.captureAgentEnd("parent done");
	await bridge.settle(async () => "1", () => async () => "2");
	assert.ok(journal.records.some((record) => record.type === "reply_sent" && record.jobId !== first.item.itemId));
	const restarted = new TelegramOwnerBridge(journal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	const recovered = await restarted.initialize();
	assert.equal(recovered.queued.length, 1);
	assert.equal(recovered.queued[0]?.item?.text, "keep looking");
	assert.equal(recovered.queued[0]?.item?.authority, "peer");
	assert.deepEqual(recovered.queued[0]?.item?.reply, { kind: "none" });
	assert.equal(recovered.queued[0]?.item?.thinking, "medium");
	assert.equal(dispatchRank(recovered.queued[0]!), 2);
	assert.equal(recover(journal.records).queued[0]?.item?.taskId, undefined);
	assert.equal(parseQueueRequest({ kind: "instruction", text: "no", reply: "private", followUp: true }).ok, false);
	const other = new TelegramOwnerBridge(journal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await other.initialize();
	await other.admitItem(peerNone("second parent"));
	await start(other);
	const reused = await other.queueFollowUp("tool-9", { text: "different parent" });
	assert.equal(reused.duplicate, false);
	assert.notEqual(reused.item.itemId, first.item.itemId);
});

test("an information-only follow-up keeps that restriction and leaves the request with the parent", async () => {
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await bridge.admitItem({
		channel: "group", authority: "peer", sender: "Agent B", text: "old request", information: true, taskId: "parent-task",
		obligation: { requestId: "req", chainId: "chain", requesterBotId: 1, recipientBotId: 2 },
		reply: { kind: "none" },
		context: ["Informational result for completed request req. Do not resume its old destination.", "In reply to the owner: private quote"],
	});
	await start(bridge);
	const queued = await bridge.queueFollowUp("tool-info", { text: "keep looking" });
	assert.equal(queued.item.information, true);
	assert.equal(queued.item.taskId, undefined);
	assert.equal(queued.item.obligation, undefined);
	assert.equal(queued.item.images, undefined);
	bridge.captureAgentEnd("parent done");
	await bridge.settle(async () => "1", () => async () => "2");
	let prompt = "";
	await bridge.dispatchNext("session", (text) => { prompt = text; });
	assert.match(prompt, /Information only; no acknowledgment or terminal reply is required/);
	assert.match(prompt, /Do not resume its old destination/);
	assert.match(prompt, /keep looking/);
	assert.doesNotMatch(prompt, /old request/);
	assert.doesNotMatch(prompt, /private quote/);
	assert.doesNotMatch(prompt, /Request obligation/);
	bridge.observeInput("extension", prompt);
	await bridge.beforeAgentStart(prompt, "session");
	bridge.captureAgentEnd({ failure: "MODEL_ERROR" });
	await bridge.settle(async () => "1", () => async () => "2");
	assert.equal(bridge.journalRecords.some((record) => record.type === "reply_ready" && record.jobId === queued.item.itemId), false);
	assert.ok(bridge.journalRecords.some((record) => record.type === "turn_finished" && record.jobId === queued.item.itemId && record.mode === "silent"));
});

test("a follow-up applies and restores its model through the dispatch host", async () => {
	const root = mkdtempSync(join(tmpdir(), "telegram-follow-up-model-"));
	mkdirSync(join(root, ".pi"));
	writeFileSync(join(root, ".pi", "settings.json"), JSON.stringify({ defaultProvider: "ollama", defaultModel: "test", defaultThinkingLevel: "low" }));
	const journal = new MemoryJournal();
	const prompts: string[] = [];
	const seen: Array<{ id?: string; thinking: string }> = [];
	let idle = true;
	let failSend = false;
	let status = "";
	let model: { provider: string; id: string } | undefined = { provider: "openai-codex", id: "chat" };
	let thinking = "off";
	let tool: { execute: (...args: any[]) => Promise<any> } | undefined;
	const handlers = new Map<string, Array<(event: any, ctx: ExtensionContext) => unknown>>();
	const pi = {
		on(name: string, handler: (event: any, ctx: ExtensionContext) => unknown) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		registerCommand() {},
		registerTool(value: { name?: string; execute: (...args: any[]) => Promise<any> }) { if (value.name === "telegram_queue_followup") tool = value; },
		sendUserMessage(text: string) { if (failSend) throw new Error("dispatch failed"); seen.push({ id: model?.id, thinking }); prompts.push(text); },
		getThinkingLevel: () => thinking,
		setThinkingLevel(level: string) { thinking = level; },
		async setModel(next: { provider: string; id: string }) { model = next; return true; },
	} as unknown as ExtensionAPI;
	createTelegramOwnerExtension({ dependencies: {
		journal, ownerUserId: OWNER, privateChatId: CHAT, agentLabel: "Agent", queuePort: 0,
		source: { async start() { return async () => {}; } },
		async sendReply() { return "500"; }, async sendActivity() { return "600"; }, async editActivity() {}, async deleteActivity() {},
	} })(pi);
	const ctx = {
		cwd: root, isIdle: () => idle,
		modelRegistry: { find: (provider: string, id: string) => id === "missing" ? undefined : { provider, id } },
		get model() { return model; },
		sessionManager: { getSessionId: () => "follow-up", getBranch: () => [] },
		ui: { setStatus(_key: string, value?: string) { status = value ?? ""; }, notify() {} },
	} as unknown as ExtensionContext;
	const emit = async (name: string, event: object) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
	const postInstruction = async (body: object) => {
		const port = Number(/endpoint=127\.0\.0\.1:(\d+)/.exec(status)?.[1]);
		const response = await fetch(`http://127.0.0.1:${port}/queue`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
		return { status: response.status, body: await response.json() };
	};
	const finish = async (text: string) => {
		const prompt = prompts.at(-1)!;
		await emit("input", { type: "input", source: "extension", text: prompt });
		await emit("before_agent_start", { type: "before_agent_start", prompt });
		idle = false;
		await emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: text }] });
		idle = true;
		await emit("agent_settled", { type: "agent_settled" });
	};
	const begin = async (text: string) => {
		assert.equal((await postInstruction({ kind: "instruction", reply: "none", text })).status, 202);
		const prompt = prompts.at(-1)!;
		await emit("input", { type: "input", source: "extension", text: prompt });
		assert.equal(await emit("before_agent_start", { type: "before_agent_start", prompt }), undefined);
		idle = false;
	};
	try {
		await emit("session_start", { type: "session_start", reason: "startup" });
		await begin("parent");
		assert.equal(seen.at(-1)?.id, "test");
		await tool!.execute("child", { text: "child", model: "ollama/gemma", thinking: "high" }, undefined, undefined, ctx);
		await emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "parent done" }] });
		idle = true;
		await emit("agent_settled", { type: "agent_settled" });
		assert.equal(seen.at(-1)?.id, "gemma");
		assert.equal(seen.at(-1)?.thinking, "high");
		assert.match(prompts.at(-1)!, /child/);
		await finish("child done");
		assert.equal(model?.id, "chat");
		assert.equal(thinking, "off");

		await begin("missing parent");
		await tool!.execute("missing", { text: "missing child", model: "missing/missing", thinking: "low" }, undefined, undefined, ctx);
		await emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "parent done" }] });
		idle = true;
		const before = prompts.length;
		await emit("agent_settled", { type: "agent_settled" });
		assert.equal(prompts.length, before);
		assert.equal(model?.id, "chat");
		assert.ok(journal.records.some((record) => record.type === "reply_ready" && record.text.includes("not substituted")));

		await begin("failed send");
		await tool!.execute("failed", { text: "failed child", model: "ollama/gemma", thinking: "low" }, undefined, undefined, ctx);
		failSend = true;
		await emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "parent done" }] });
		idle = true;
		await assert.rejects(emit("agent_settled", { type: "agent_settled" }), /dispatch failed/);
		assert.equal(model?.id, "chat");
		assert.equal(thinking, "off");
	} finally {
		await emit("session_shutdown", { type: "session_shutdown", reason: "exit" });
	}
});

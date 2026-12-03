import assert from "node:assert/strict";
import test from "node:test";

import { dispatchRank, MemoryJournal, recover, TelegramOwnerBridge, type TelegramUpdate, type WorkItem } from "../src/core.ts";
import { parseQueueRequest } from "../src/endpoint.ts";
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
	assert.equal(dispatchRank({ ...bridge.activeJob!, item: queued.item }), 3);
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
	assert.deepEqual(order, ["owner next", "peer next", "child"]);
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
	assert.equal(dispatchRank(recovered.queued[0]!), 3);
	assert.equal(recover(journal.records).queued[0]?.item?.taskId, undefined);
	assert.equal(parseQueueRequest({ kind: "instruction", text: "no", reply: "private", followUp: true }).ok, false);
});

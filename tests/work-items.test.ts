import assert from "node:assert/strict";
import test from "node:test";

import {
	IdleAdmissionRefused,
	MemoryJournal,
	renderWorkItemPrompt,
	ReplyDestinationUnavailableError,
	StateCorruptionError,
	TelegramOwnerBridge,
	type TelegramUpdate,
	type WorkItem,
} from "../src/core.ts";

const OWNER = 7;
const CHAT = 70;
const GROUP = -1001234567890;

function ownerText(updateId: number, text: string): TelegramUpdate {
	return { update_id: updateId, message: { message_id: updateId * 10, text, chat: { id: CHAT, type: "private" }, from: { id: OWNER } } };
}

const peerRequest = (text: string, messageId: number): Omit<WorkItem, "itemId" | "timestamp"> => ({
	channel: "group", authority: "peer", sender: "Agent B (@example_agent_b_bot)", text,
	reply: { kind: "group", chatId: GROUP, messageId },
});

const automation = (text: string, reply: WorkItem["reply"], idempotencyKey?: string): Omit<WorkItem, "itemId" | "timestamp"> => ({
	channel: "endpoint", authority: "owner", sender: "nightly-calendar", text, reply, ...(idempotencyKey ? { idempotencyKey } : {}),
});

async function runTurn(bridge: TelegramOwnerBridge, answer: string): Promise<string> {
	let prompt = "";
	await bridge.dispatchNext("session", (text) => { prompt = text; });
	bridge.observeInput("extension", prompt);
	assert.equal(await bridge.beforeAgentStart(prompt, "session"), true);
	bridge.captureAgentEnd(answer);
	return prompt;
}

test("the envelope names channel, sender, authority, audience and reply destination", () => {
	const prompt = renderWorkItemPrompt({ ...peerRequest("Can you check the build?", 41), itemId: "x", timestamp: "", context: ["In reply to the owner: please coordinate."] });
	assert.equal(prompt, [
		"Channel: group chat",
		"From: Agent B (@example_agent_b_bot) (peer authority)",
		"Task: x. A normal final completes this task only when no delegated results remain pending.",
		"Your final reply goes to the group chat, as a reply to message 41.",
		"The owner and every configured agent can read the group chat.",
		"In reply to the owner: please coordinate.",
		"",
		"Can you check the build?",
	].join("\n"));
	assert.match(renderWorkItemPrompt({ ...automation("Remind the owner.", { kind: "none" }), itemId: "y", timestamp: "" }), /^Channel: queue endpoint\nFrom: nightly-calendar \(owner authority\)\nTask:[^\n]+\nYour final reply goes to nowhere; this turn sends no reply\.\n\nRemind the owner\.$/);
});

const ownerGroup = (text: string, messageId: number): Omit<WorkItem, "itemId" | "timestamp"> => ({
	channel: "group", authority: "owner", sender: "the owner", text,
	reply: { kind: "group", chatId: GROUP, messageId },
});

test("private owner work runs before sisters, and local automation runs last, first in first out within each order", async () => {
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	const peerOne = await bridge.admitItem(peerRequest("peer one", 1));
	await bridge.ingestBatch([ownerText(10, "private one")]);
	const peerTwo = await bridge.admitItem(peerRequest("peer two", 2));
	const later = await bridge.admitItem(automation("later", { kind: "private" }));
	const earlier = await bridge.admitItem(automation("earlier", { kind: "none" }));
	await bridge.admitItem(ownerGroup("group owner", 8));
	await bridge.ingestBatch([ownerText(11, "private two")]);
	assert.deepEqual(bridge.queueDepthByTier, { owner: 5, peer: 2 });

	const order: string[] = [];
	for (let index = 0; index < 7; index++) {
		const prompt = await runTurn(bridge, `answer ${index}`);
		order.push(prompt.split("\n").at(-1)!);
		await bridge.settle(async () => "1", () => async () => "2");
	}
	assert.deepEqual(order, ["private one", "private two", "group owner", "peer one", "peer two", "later", "earlier"]);
	assert.ok(peerOne.item.itemId && peerTwo.item.itemId && later.item.itemId && earlier.item.itemId);
});

test("idle-only local work refuses when work is pending and skips quietly if higher work arrives first", async () => {
	const journal = new MemoryJournal();
	const bridge = new TelegramOwnerBridge(journal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await bridge.admitItem(peerRequest("already waiting", 3));
	await assert.rejects(bridge.admitItem({ ...automation("too late", { kind: "private" }), admission: "idle" }), IdleAdmissionRefused);
	assert.equal(journal.records.filter((record) => record.type === "work_item").length, 1);

	const idleJournal = new MemoryJournal();
	const idle = new TelegramOwnerBridge(idleJournal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await idle.initialize();
	const admitted = await idle.admitItem({ ...automation("only if still idle", { kind: "private" }, "idle-1"), admission: "idle" });
	await idle.ingestBatch([ownerText(12, "private arrived")]);
	const sends: string[] = [];
	await idle.dispatchNext("session", (text) => { sends.push(text); });
	assert.equal(sends.length, 1);
	assert.match(sends[0]!, /private arrived/);
	assert.equal(idle.journalRecords.some((record) => record.type === "work_skipped" && record.jobId === admitted.item.itemId), true);
	assert.equal(idle.journalRecords.some((record) => record.type === "reply_ready" && record.jobId === admitted.item.itemId), false);

	const recovered = new TelegramOwnerBridge(idleJournal, OWNER, CHAT, { inboundQuietWindowMs: 0 });
	const state = await recovered.initialize();
	assert.equal(state.queued.some((job) => job.jobId === admitted.item.itemId), false);
	assert.equal(state.uncertain.length, 1);
	assert.equal((await recovered.admitItem({ ...automation("again", { kind: "none" }, "idle-1"), admission: "idle" })).duplicate, true);
});

test("private collection skips idle work and holds lower tiers until the owner batch is ready", async () => {
	let now = 1_700_000_000_000;
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { now: () => now });
	await bridge.initialize();
	const idle = await bridge.admitItem({ ...automation("idle instruction", { kind: "none" }), admission: "idle" });
	await bridge.ingestBatch([ownerText(12, "x".repeat(2000))]);
	await bridge.admitItem(peerRequest("peer waiting", 3));
	assert.notEqual(bridge.nextBatchReadyDelayMs, undefined);
	const sends: string[] = [];
	assert.equal(await bridge.dispatchNext("session", text => { sends.push(text); }), undefined);
	assert.deepEqual(sends, []);
	assert.ok(bridge.journalRecords.some(record => record.type === "work_skipped" && record.jobId === idle.item.itemId));
	now += bridge.nextBatchReadyDelayMs!;
	await bridge.dispatchNext("session", text => { sends.push(text); });
	assert.equal(sends.length, 1);
	assert.match(sends[0]!, /x{2000}/);
});

test("item markers are distinct from private markers and carry the envelope", async () => {
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	const { item } = await bridge.admitItem(peerRequest("hello", 5));
	const prompt = await runTurn(bridge, "hi");
	assert.equal(prompt, `[telegram-item:${item.itemId}]\n${renderWorkItemPrompt(item)}`);
	assert.equal(bridge.marker, `[telegram-item:${item.itemId}]`);
});

test("repeating an idempotency key returns the original item without queuing a duplicate", async () => {
	const journal = new MemoryJournal();
	const bridge = new TelegramOwnerBridge(journal, OWNER, CHAT);
	await bridge.initialize();
	const first = await bridge.admitItem(automation("set alarm", { kind: "private" }, "2026-01-01-alarm"));
	const second = await bridge.admitItem(automation("set alarm again", { kind: "group", chatId: GROUP, messageId: 1 }, "2026-01-01-alarm"));
	assert.equal(first.duplicate, false);
	assert.equal(second.duplicate, true);
	assert.equal(second.item.itemId, first.item.itemId);
	assert.equal(second.item.text, "set alarm");
	assert.equal(journal.records.filter((record) => record.type === "work_item").length, 1);

	const restarted = new TelegramOwnerBridge(journal, OWNER, CHAT);
	const recovered = await restarted.initialize();
	assert.equal(recovered.queued.length, 1, "admitted items survive restart");
	assert.equal((await restarted.admitItem(automation("x", { kind: "none" }, "2026-01-01-alarm"))).duplicate, true);
});

test("replies go to the private chat without an anchor, to the group, or nowhere", async () => {
	const journal = new MemoryJournal();
	const bridge = new TelegramOwnerBridge(journal, OWNER, CHAT);
	await bridge.initialize();
	await bridge.admitItem(automation("tell the owner", { kind: "private" }));
	await bridge.admitItem(automation("log only", { kind: "none" }));
	await bridge.admitItem(peerRequest("question", 77));
	const privateSends: Array<[string, number | undefined]> = [];
	const groupSends: Array<[string, number | undefined]> = [];
	const send = async (text: string, replyTo?: number) => { privateSends.push([text, replyTo]); return "500"; };
	const route = () => async (text: string, replyTo?: number) => { groupSends.push([text, replyTo]); return "600"; };
	for (const answer of ["for peer", "for owner", "for nobody"]) {
		await runTurn(bridge, answer);
		await bridge.settle(send, route);
	}
	assert.deepEqual(privateSends, [["for owner", undefined]]);
	assert.deepEqual(groupSends, [["for peer", 77]]);
	const sent = journal.records.filter((record) => record.type === "reply_sent");
	assert.equal(sent.length, 3);
	assert.ok(sent.some((record) => "messageIds" in record && record.messageIds.length === 0), "a no-reply item settles without sending");
});

test("an unavailable group keeps the group reply pending without holding private dispatch", async () => {
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await bridge.admitItem(peerRequest("question", 9));
	await runTurn(bridge, "answer");
	await assert.rejects(bridge.settle(async () => "1"), ReplyDestinationUnavailableError);
	assert.equal(bridge.pendingReplyCount, 0, "group replies do not block private dispatch");
	assert.equal(bridge.activeJob, undefined);
	await bridge.ingestBatch([ownerText(20, "private")]);
	assert.ok(await bridge.dispatchNext("session", () => {}));
	const groupSends: string[] = [];
	await bridge.retryReadyReplies(async () => "1", () => async (text) => { groupSends.push(text); return "2"; });
	assert.deepEqual(groupSends, ["answer"]);
});

test("malformed work item records fail closed", async () => {
	const journal = new MemoryJournal([{ type: "work_item", schemaVersion: 1, itemId: "not-a-uuid", channel: "endpoint", authority: "owner", sender: "x", text: "y", reply: { kind: "private" }, timestamp: "2026-01-01T00:00:00Z" }]);
	await assert.rejects(new TelegramOwnerBridge(journal, OWNER, CHAT).initialize(), StateCorruptionError);
	const bridge = new TelegramOwnerBridge(new MemoryJournal(), OWNER, CHAT, { inboundQuietWindowMs: 0 });
	await bridge.initialize();
	await assert.rejects(bridge.admitItem({ ...automation("", { kind: "private" }) }), StateCorruptionError);
	await assert.rejects(bridge.admitItem({ ...peerRequest("x", 0) }), StateCorruptionError);
});

test("group item IDs are distinct for every message in a chat", async () => {
	const { groupItemId } = await import("../src/group-runtime.ts");
	const ids = new Set(Array.from({ length: 2_000 }, (_unused, index) => groupItemId(-1001234567890, 5_000 + index)));
	assert.equal(ids.size, 2_000);
	assert.equal(groupItemId(-1001234567890, 5001), groupItemId(-1001234567890, 5001));
	assert.match(groupItemId(-1, 1), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
});

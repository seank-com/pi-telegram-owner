import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { JsonlJournal, MemoryJournal, TelegramOwnerBridge, recover, type JournalRecord } from "../src/core.ts";
import { RETENTION_MS } from "../src/retention.ts";

const now = Date.parse("2026-12-17T22:00:00Z");
const timestamp = new Date(now - RETENTION_MS).toISOString();
const recent = new Date(now - 1000).toISOString();
const bridge = (journal: MemoryJournal | JsonlJournal) =>
	new TelegramOwnerBridge(journal, 1, 1, { now: () => now, inboundQuietWindowMs: 0 });
const update = (id = 4, at = timestamp): JournalRecord => ({
	type: "update", schemaVersion: 2, disposition: "accepted", updateId: id, jobId: String(id),
	messageId: id, text: "private text", chatId: 1, timestamp: at,
});
const receipt = (direction: "in" | "out"): JournalRecord => ({
	type: "projection_committed", jobId: "4", direction, messageId: direction,
	contentRevision: 1, contentSha256: "a".repeat(64), metadataRevision: 1, metadataSha256: "b".repeat(64), timestamp,
});
const delivered: JournalRecord[] = [
	update(), { type: "dispatched", jobId: "4", sessionId: "s", timestamp },
	{ type: "reply_ready", jobId: "4", text: "answer", timestamp },
	{ type: "reply_sent", jobId: "4", messageIds: ["50"], timestamp },
	receipt("in"), receipt("out"),
];
const input = { channel: "endpoint" as const, authority: "owner" as const, sender: "fixture",
	text: "old instruction", idempotencyKey: "once", reply: { kind: "none" as const } };

test("compaction keeps cursor, recency and duplicate identities across restart and a later append", async t => {
	const dir = await mkdtemp(join(tmpdir(), "telegram-retention-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "state.jsonl");
	const journal = new JsonlJournal(path);
	for (const row of delivered) await journal.append(row);
	const old = new TelegramOwnerBridge(journal, 1, 1, { now: () => now - RETENTION_MS });
	await old.initialize();
	const first = await old.admitItem(input);
	const before = await readFile(path);
	const b = bridge(journal);
	await b.initialize();
	const facts = b.ownerActivity;
	assert.equal(await b.compact(), true);
	assert.deepEqual(await readFile(path + ".previous"), before);
	assert.equal((await stat(path)).mode & 0o077, 0);
	assert.doesNotMatch(await readFile(path, "utf8"), /private text|old instruction|answer/);
	const restored = bridge(journal);
	assert.equal((await restored.initialize()).cursor, 4);
	assert.deepEqual(restored.ownerActivity, facts);
	assert.equal(await restored.compact(), false);
	const duplicate = await restored.admitItem(input);
	assert.equal(duplicate.duplicate, true);
	assert.equal(duplicate.item.itemId, first.item.itemId);
	const message = { message_id: 10, from: { id: 1 }, chat: { id: 1, type: "private" }, text: "new" };
	const state = await restored.ingestBatch([4, 5].map(update_id => ({ update_id, message })));
	assert.equal(state.acceptedModelInputCount, 1);
	assert.equal((await bridge(journal).initialize()).cursor, 5);
});

test("pending delivery, unpublished halves and recent jobs survive a simultaneous expiry", async () => {
	for (const keep of [delivered.slice(0, 3), delivered.slice(0, 5), delivered.filter((_, i) => i !== 4), [update(4, recent)]]) {
		const journal = new MemoryJournal([...keep, update(8)]);
		const b = bridge(journal);
		await b.initialize();
		await b.compact();
		assert.deepEqual(journal.records.filter(r => r.type !== "retention_checkpoint"), keep);
		const state = await bridge(journal).initialize();
		assert.equal(state.queued.some(job => job.jobId === "8"), false);
		assert.equal(state.repliesToRetry.length, keep.length === 3 ? 1 : 0);
	}
});

test("waiting tasks expire at 24h, while fresh dependency progress keeps the whole task", async () => {
	for (const at of [timestamp, recent]) {
		const journal = new MemoryJournal([update(), { type: "task_state", taskId: "4", state: "waiting", timestamp },
			{ type: "task_dependency", taskId: "4", requestId: "req", recipients: [2], timestamp: at },
			{ type: "turn_finished", jobId: "4", mode: "waiting", timestamp }, update(9)]);
		const b = bridge(journal);
		await b.initialize();
		await b.compact();
		const restored = bridge(journal);
		await restored.initialize();
		assert.equal(Boolean(restored.dependency("req")), at === recent);
		assert.deepEqual(journal.records.find(r => r.type === "retention_checkpoint")?.closedRequests, at === recent ? [] : ["req"]);
		assert.equal(restored.queuedJobs.length, 0);
	}
});

test("an active turn prevents expiry; failed replacement preserves the original and releases appenders", async t => {
	const journal = new MemoryJournal([update(5, recent), update()]);
	const b = bridge(journal);
	await b.initialize();
	await b.dispatchNext("session", () => {});
	assert.equal(await b.compact(), false);
	const dir = await mkdtemp(join(tmpdir(), "telegram-replace-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "state.jsonl");
	const disk = new JsonlJournal(path);
	await disk.append(update());
	await mkdir(path + ".previous");
	const other = bridge(disk);
	await other.initialize();
	await assert.rejects(other.compact());
	assert.deepEqual(await disk.load(), [update()]);
	await other.admitItem(input);
	assert.deepEqual(other.journalRecords, await disk.load());
});

test("a concurrent journal append is serialized behind the replacement", async () => {
	const journal = new MemoryJournal([update()]);
	const b = bridge(journal);
	await b.initialize();
	const original = journal.replace.bind(journal);
	let resume!: () => void;
	const pause = new Promise<void>(resolve => { resume = resolve; });
	let started!: () => void;
	const ready = new Promise<void>(resolve => { started = resolve; });
	journal.replace = async rows => { started(); await pause; await original(rows); };
	const compacting = b.compact();
	await ready;
	const admission = b.admitItem(input);
	resume();
	await Promise.all([compacting, admission]);
	assert.deepEqual(journal.records, b.journalRecords);
	assert.equal(recover(journal.records).queued.length, 1);
});


test("a stale command and a queued job with a receipt never run, even while receipt cleanup is pending", async () => {
	const command: JournalRecord = { type: "update", updateId: 6, jobId: "6", disposition: "accepted",
		chatId: 1, messageId: 6, text: "/new", command: "new", timestamp };
	const journal = new MemoryJournal([command, update(), { type: "activity_started", jobId: "4", messageId: "432" }]);
	const b = bridge(journal);
	await b.initialize();
	await b.compact();
	const restarted = bridge(journal);
	const state = await restarted.initialize();
	assert.equal(state.pendingCommands.length, 0);
	assert.equal(state.queued.length, 0);
	assert.deepEqual(restarted.finishedActivities(), [{ jobId: "4", messageId: "432", destination: "private" }]);
	await restarted.recordActivityCleared("4", "432", "private");
	await restarted.compact();
	assert.deepEqual(journal.records.map(r => r.type), ["retention_checkpoint"]);
});

test("split messages retire as a unit after the last fragment and preserve both update IDs", async () => {
	let clock = now - RETENTION_MS;
	const journal = new MemoryJournal();
	const b = new TelegramOwnerBridge(journal, 1, 1, { now: () => clock });
	await b.initialize();
	const part = (id: number, text: string) => ({ update_id: id, message: {
		message_id: id, from: { id: 1 }, chat: { id: 1, type: "private" }, text,
	} });
	await b.ingestBatch([part(1, "x".repeat(4096))]);
	clock += 100;
	await b.ingestBatch([part(2, "last")]);
	assert.equal(b.queuedJobs.length, 1);
	assert.ok(b.queuedJobs[0]?.batchId);
	clock = now;
	assert.equal(await b.compact(), false);
	clock += 100;
	assert.equal(await b.compact(), true);
	assert.equal(b.queuedJobs.length, 0);
	assert.deepEqual(journal.records.find(r => r.type === "retention_checkpoint")?.updateIds, [1, 2]);
});

test("an incomplete group post survives until the shared journal acknowledges publication", async () => {
	const journal = new MemoryJournal();
	const old = new TelegramOwnerBridge(journal, 1, 1, { now: () => now - RETENTION_MS });
	await old.initialize();
	const { item } = await old.admitItem({ ...input, channel: "group", reply: { kind: "group", chatId: -10 } });
	const jobId = item.itemId;
	await journal.append({ type: "reply_ready", jobId, text: "published later", timestamp });
	await journal.append({ type: "reply_sent", jobId, messageIds: ["88"], timestamp });
	const b = bridge(journal);
	await b.initialize();
	assert.equal(await b.compact(), false);
	await b.appendGroupRecord({ type: "group_post_recorded", postId: jobId, messageId: 88, timestamp });
	assert.equal(await b.compact(), true);
	assert.deepEqual(journal.records.map(r => r.type), ["retention_checkpoint"]);
});

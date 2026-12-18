import type { JournalRecord, OwnerActivity } from "./core.ts";
import { copyFile, open, rename, unlink, constants, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export const RETENTION_MS = 24 * 60 * 60 * 1000;

export interface Checkpoint {
	type: "retention_checkpoint";
	version: 1;
	cursor?: number;
	activity: OwnerActivity;
	updateIds: number[];
	itemIds: string[];
	closedRequests: string[];
	resultIds: number[];
}

type Row = JournalRecord;
function identity(r: Row): string | undefined {
	if (r.type === "work_item") return r.itemId;
	if (r.type === "inbound_batch") return r.batchId;
	if ("jobId" in r) return r.jobId;
	if ("taskId" in r) return r.taskId;
	return undefined;
}

/** Plan from a stable append-tail snapshot. Never split a batch or a continuation from its root. */
export function compactRecords(records: Row[], now: number, cursor: number | undefined, activity: OwnerActivity,
	openActivities: readonly { jobId: string }[]): Row[] | undefined {
	const cutoff = now - RETENTION_MS;
	const previous = records.find(r => r.type === "retention_checkpoint");
	const updateIds = new Set(previous?.updateIds);
	const itemIds = new Set(previous?.itemIds);
	const closed = new Set(previous?.closedRequests);
	const resultIds = new Set(previous?.resultIds);
	const parents = new Map<string, string>();
	const routed = new Set<number>();
	const wakeDone = new Set<string>();
	const posts = new Set<string>();
	const saved = new Set<string>();
	const sent = new Set<string>();
	const visible = new Set<string>();
	const ready = new Set<string>();
	const dispatched = new Set<string>();
	const group = new Set<string>();
	const commands = new Set<string>();
	const finished = new Set<string>();
	const waiting = new Set<string>();
	const skipped = new Set<string>();
	const abandoned = new Set<string>();
	const completed = new Set<string>();
	const lastSeen = records.reduce<Extract<Row, { type: "group_seen" }> | undefined>((max, row) =>
		row.type === "group_seen" && row.messageId > (max?.messageId ?? 0) ? row : max, undefined);
	const memberIds = new Set<string>();
	const requestByPost = new Map<string, string>();
	const postMessage = new Map<string, number>();
	const trackedRequests = new Set<string>();
	const plans = new Set<string>();
	for (const r of records) {
		switch (r.type) {
			case "work_item":
				if (r.taskId) parents.set(r.itemId, r.taskId);
				if (r.reply.kind === "group") group.add(r.itemId);
				break;
			case "inbound_batch":
				for (const id of r.memberJobIds) { parents.set(id, r.batchId); memberIds.add(id); }
				break;
			case "update": if (r.command && r.jobId) commands.add(r.jobId); break;
			case "group_handled": if (r.stage === "routed") routed.add(r.updateId); break;
			case "group_post_recorded":
				posts.add(r.postId);
				postMessage.set(r.postId, r.messageId);
				break;
			case "group_send_planned":
				plans.add(r.sendId);
				if (r.work?.kind === "request") requestByPost.set(r.sendId, r.work.requestId);
				break;
			case "task_dependency": trackedRequests.add(r.requestId); break;
			case "group_wake_done": wakeDone.add(r.peer + ":" + r.messageId); break;
			case "projection_needed": saved.delete(r.jobId + ":" + r.direction); break;
			case "projection_committed": saved.add(r.jobId + ":" + r.direction); break;
			case "reply_sent":
				sent.add(r.jobId);
				if ("messageId" in r || r.messageIds.length) visible.add(r.jobId);
				break;
			case "reply_ready": ready.add(r.jobId); break;
			case "dispatched": dispatched.add(r.jobId); break;
			case "task_abandoned": abandoned.add(r.taskId); break;
			case "work_skipped": skipped.add(r.jobId); break;
			case "turn_finished": finished.add(r.jobId); break;
			case "task_state":
				if (r.state === "completed") completed.add(r.taskId);
				if (r.state === "waiting") waiting.add(r.taskId);
				else waiting.delete(r.taskId);
				break;
		}
	}
	// Projection receipts may precede the final delivery receipt. Keep the original
	// conversation until both the applicable publication and transport have settled.
	const root = (id: string) => parents.get(id) ?? id;
	const bundles = new Map<string, Row[]>();
	const accepted = new Set(records.filter(r => r.type === "group_send_accepted").map(r => r.sendId));
	const progress = new Map<string, number>();
	const pinned = new Set(openActivities.map(a => root(a.jobId)));
	const pending = new Set<string>();
	for (const r of records) {
		const id = identity(r);
		if (!id) continue;
		const task = root(id);
		const rows = bundles.get(task);
		if (rows) rows.push(r); else bundles.set(task, [r]);
		// Repeated housekeeping and archive diagnostics are not progress.
		if ("timestamp" in r && r.timestamp && !r.type.startsWith("projection_") && r.type !== "task_abandoned" && r.type !== "work_skipped") {
			const at = Date.parse(r.timestamp);
			if (Number.isFinite(at)) progress.set(task, Math.max(progress.get(task) ?? -Infinity, at));
		}
		if (ready.has(id) && !sent.has(id)) pending.add(task);
		if ((r.type === "update" && r.images?.length) || r.type === "media_captured" || r.type === "photo_send_planned" || r.type === "photo_sent") pinned.add(task);
		if ((r.type === "projection_needed" || r.type === "projection_deferred") && !saved.has(id + ":" + r.direction)) pinned.add(task);
		if (r.type === "reply_chunk_sent" && !sent.has(id)) pending.add(task);
		if (visible.has(id)) {
			if (group.has(id) ? !posts.has(id) : !saved.has(id + ":out")) pinned.add(task);
		}
		if ((r.type === "update" || r.type === "inbound_batch") && dispatched.has(id) &&
			!commands.has(id) && !memberIds.has(id) && !saved.has(id + ":in")) pinned.add(task);
	}
	const remove = new Set<Row>();
	const extra: Row[] = [];
	const timestamp = new Date(now).toISOString();
	// A previously accepted send may still need its origin to reconstruct a dependency.
	for (const r of records) {
		if (r.type === "group_send_planned" && r.originJobId && accepted.has(r.sendId) && !posts.has(r.sendId)) pending.add(root(r.originJobId));
	}
	for (const [task, rows] of bundles) {
		if ((progress.get(task) ?? Infinity) > cutoff || pending.has(task)) continue;
		const stale = !completed.has(task) && (waiting.has(task) || abandoned.has(task) || rows.some(r => {
			if (r.type !== "work_item" && r.type !== "update" && r.type !== "inbound_batch") return false;
			const id = identity(r)!;
			return !sent.has(id) && !finished.has(id) && !memberIds.has(id);
		}));
		for (const r of rows) {
			if (r.type === "task_dependency" && (stale || abandoned.has(task))) closed.add(r.requestId);
			if (pinned.has(task)) continue;
			if (r.type === "update") updateIds.add(r.updateId);
			if (r.type === "work_item") itemIds.add(r.itemId);
			if (r.type === "task_result") resultIds.add(r.messageId);
			remove.add(r);
		}
		if (pinned.has(task) && stale) {
			if (!abandoned.has(task)) extra.push({ type: "task_abandoned", taskId: task, timestamp });
			for (const r of rows) {
				const id = identity(r)!;
				if ((r.type === "update" || r.type === "work_item" || r.type === "inbound_batch") &&
					!sent.has(id) && !skipped.has(id) && !memberIds.has(id))
					extra.push({ type: "work_skipped", jobId: id, reason: "expired", timestamp });
			}
		}
	}
	// Retain explicit send plans for idempotent tool retries, but retire their
	// pending notifications when the originating request is closed.
	const expiredMessages = new Set<number>();
	for (const r of records) {
		if (r.type !== "group_send_planned" || !posts.has(r.sendId)) continue;
		const request = requestByPost.get(r.sendId);
		if (!request) continue;
		if (!trackedRequests.has(request) && !r.originJobId && Date.parse(r.timestamp) <= cutoff) closed.add(request);
		if (closed.has(request)) expiredMessages.add(postMessage.get(r.sendId)!);
	}
	for (const r of records) {
		if (!("timestamp" in r) || !r.timestamp || !(Date.parse(r.timestamp) <= cutoff)) continue;
		if (r.type === "update" && !r.jobId && (r.disposition !== "group" || routed.has(r.updateId))) {
			remove.add(r); updateIds.add(r.updateId);
		}
		if (r.type === "group_handled" && updateIds.has(r.updateId)) remove.add(r);
		if (r.type === "group_seen" && r !== lastSeen) remove.add(r);
		if (r.type === "group_candidate" || r.type === "group_candidate_done") remove.add(r);
		if (r.type === "group_post_recorded" && !plans.has(r.postId) && itemIds.has(r.postId)) remove.add(r);
		if ((r.type === "group_wake" || r.type === "group_wake_done") && (expiredMessages.has(r.messageId) || wakeDone.has(r.peer + ":" + r.messageId))) remove.add(r);
	}
	if (!remove.size && !extra.length && closed.size === (previous?.closedRequests.length ?? 0)) return;
	const checkpoint: Checkpoint = { type: "retention_checkpoint", version: 1, cursor, activity,
		updateIds: [...updateIds], itemIds: [...itemIds], closedRequests: [...closed], resultIds: [...resultIds] };
	return [...records.filter(r => r !== previous && !remove.has(r)), ...extra, checkpoint];
}

/** Both renames are on the journal volume. Until the last rename the original stays authoritative. */
export async function replaceJournal(path: string, rows: Row[]): Promise<void> {
	const source = await lstat(path);
	if (!source.isFile() || source.nlink !== 1) throw new Error("Unsafe Telegram journal");
	const temp = path + "." + randomUUID();
	const backup = temp + ".previous";
	const dir = await open(dirname(path), "r");
	try {
		const file = await open(temp, "wx", 0o600);
		try {
			await file.writeFile(rows.map(row => JSON.stringify(row) + "\n").join(""));
			await file.sync();
		} finally { await file.close(); }
		await copyFile(path, backup, constants.COPYFILE_EXCL);
		const copy = await open(backup, "r+");
		try { await copy.chmod(0o600); await copy.sync(); } finally { await copy.close(); }
		await rename(backup, path + ".previous");
		await dir.sync();
		await rename(temp, path);
		// The rename already committed. Do not let an unsupported directory sync
		// leave the bridge using an obsolete in-memory snapshot.
		await dir.sync().catch(() => undefined);
	} finally {
		await dir.close().catch(() => undefined);
		await Promise.all([temp, backup].map(name => unlink(name).catch(() => undefined)));
	}
}


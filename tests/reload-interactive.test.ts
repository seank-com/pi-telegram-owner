import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { MemoryJournal } from "../src/core.ts";
import { piPackageRoot } from "./pi-host.ts";

type FixtureBridge = {
	journal: MemoryJournal;
	replies: string[];
	prompts: string[];
	reasons: string[];
	failReloadDispatch?: boolean;
	batch?: (updates: unknown[]) => Promise<unknown>;
};

function update(updateId: number, text: string, userId = 7, chatId = 70) {
	return {
		update_id: updateId,
		message: {
			message_id: 1000 + updateId,
			date: 1_700_000_000,
			text,
			from: { id: userId },
			chat: { id: chatId, type: "private" },
		},
	};
}

async function startInteractive(bridge: FixtureBridge) {
	const pi = await import(pathToFileURL(join(piPackageRoot(), "dist/index.js")).href);
	const root = await mkdtemp(join(tmpdir(), "telegram-reload-tui-"));
	(globalThis as { __telegramReloadFixture?: FixtureBridge }).__telegramReloadFixture = bridge;
	const profile = join(root, "profile");
	await mkdir(profile);
	const entry = join(root, "reload-extension.ts");
	await writeFile(entry, `import { createTelegramOwnerExtension } from ${JSON.stringify(join(process.cwd(), "src/index.ts"))};
const bridge = globalThis.__telegramReloadFixture;
const telegram = createTelegramOwnerExtension({
  datastore: { mode: "off" },
  dependencies: {
    journal: bridge.journal,
    ownerUserId: 7,
    privateChatId: 70,
    inboundQuietWindowMs: 0,
    source: { async start(callback) { bridge.batch = callback; return async () => {}; } },
    async sendReply(text) { bridge.replies.push(text); return String(bridge.replies.length); },
  },
});
export default function(pi) {
  const send = pi.sendUserMessage.bind(pi);
  pi.sendUserMessage = (content, options) => {
    const text = typeof content === "string" ? content : JSON.stringify(content);
    bridge.prompts.push(text);
    if (bridge.failReloadDispatch && text.startsWith("/telegram-reload")) throw new Error("synthetic reload dispatch failure");
    return send(content, options);
  };
  pi.on("session_start", (event) => { bridge.reasons.push(event.reason); });
  return telegram(pi);
};
`);
	const services = await pi.createAgentSessionServices({
		cwd: root,
		agentDir: profile,
		settingsManager: pi.SettingsManager.inMemory({ quietStartup: true }, { projectTrusted: true }),
		resourceLoaderOptions: {
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [entry],
		},
	});
	const created = await pi.createAgentSessionFromServices({
		services,
		sessionManager: pi.SessionManager.inMemory(root),
		tools: ["read"],
	});
	const runtime = new pi.AgentSessionRuntime(created.session, services, async () => {
		throw new Error("session replacement is outside this fixture");
	});
	const interactive = new pi.InteractiveMode(runtime, {
		terminal: {
			start() {},
			stop() {},
			async drainInput() {},
			write() {},
			get columns() { return 80; },
			get rows() { return 24; },
			get kittyProtocolActive() { return false; },
			moveBy() {},
			hideCursor() {},
			showCursor() {},
			clearLine() {},
			clearFromCursor() {},
			clearScreen() {},
			setTitle() {},
			setProgress() {},
			setProgramStatus() {},
		},
		verbose: false,
	});
	await interactive.init();
	return {
		root,
		async stop() {
			interactive.stop();
			delete (globalThis as { __telegramReloadFixture?: FixtureBridge }).__telegramReloadFixture;
			await rm(root, { recursive: true, force: true });
		},
	};
}

test("interactive reload emits one replacement result and drains queued work", async () => {
	const bridge: FixtureBridge = { journal: new MemoryJournal(), replies: [], prompts: [], reasons: [] };
	const fixture = await startInteractive(bridge);
	try {
		assert.equal(typeof bridge.batch, "function");
		await bridge.batch?.([update(1, "/reload", 8)]);
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(bridge.replies.length, 0);
		assert.equal(bridge.journal.records.some((record) => record.type === "command_started"), false);
		await bridge.batch?.([update(2, "/reload"), update(3, "keep this queued")]);
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline && !bridge.replies.some((text) => text.startsWith("Reloaded extensions"))) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(bridge.reasons.filter((reason) => reason === "reload").length, 1, JSON.stringify(bridge.reasons));
		const results = bridge.replies.filter((text) => text.startsWith("Reloaded extensions"));
		assert.equal(results.length, 1, JSON.stringify(bridge.replies));
		assert.match(results[0], /Session: /);
		assert.equal(bridge.prompts.some((text) => text.includes("keep this queued")), true, JSON.stringify(bridge.prompts));
	} finally {
		await fixture.stop();
	}
});

test("interactive reload dispatch failure does not leave the command lane busy", async () => {
	const bridge: FixtureBridge = { journal: new MemoryJournal(), replies: [], prompts: [], reasons: [], failReloadDispatch: true };
	const fixture = await startInteractive(bridge);
	try {
		await bridge.batch?.([update(1, "/reload")]);
		const failed = Date.now() + 5_000;
		while (Date.now() < failed && bridge.replies.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(bridge.replies.length, 1, JSON.stringify(bridge.replies));
		assert.match(bridge.replies[0], /\/reload failed/);
		assert.equal(bridge.reasons.includes("reload"), false);
		await bridge.batch?.([update(2, "/status")]);
		const next = Date.now() + 5_000;
		while (Date.now() < next && bridge.replies.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
		assert.equal(bridge.replies.length, 2, JSON.stringify(bridge.replies));
		assert.match(bridge.replies[1], /State: idle/);
	} finally {
		await fixture.stop();
	}
});

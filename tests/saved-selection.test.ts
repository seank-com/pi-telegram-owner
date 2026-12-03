import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recover, type JournalRecord } from "../src/core.ts";
import { readSavedSelection } from "../src/preferences.ts";
import { applySavedSelection, type ChatSelection } from "../src/selection.ts";

async function settings(body: unknown) {
	const root = await mkdtemp(join(tmpdir(), "saved-selection-"));
	await mkdir(join(root, ".pi"));
	await writeFile(join(root, ".pi", "settings.json"), JSON.stringify(body));
	return root;
}

function control(current: ChatSelection, catalog: ChatSelection[], fail = false) {
	let thinking = current.thinking ?? "off";
	let model = current;
	const calls: string[] = [];
	return {
		calls,
		api: {
			find: (provider: string, id: string) => catalog.find((item) => item.provider === provider && item.id === id),
			current: () => model,
			thinking: () => thinking,
			async setModel(next: ChatSelection) {
				calls.push(`model:${next.provider}/${next.id}`);
				if (fail) return false;
				model = next;
				return true;
			},
			setThinkingLevel(level: string) {
				calls.push(`thinking:${level}`);
				thinking = level;
			},
		},
	};
}

test("an old saved-provider constraint is ignored and is not a public field", () => {
	const record = {
		type: "work_item", schemaVersion: 1, itemId: "11111111-1111-1111-1111-111111111111",
		channel: "endpoint", authority: "owner", sender: "old", text: "legacy", reply: { kind: "none" },
		timestamp: "2026-12-03T00:00:00.000Z", requireSavedProvider: "ollama",
	} as JournalRecord;
	const recovered = recover([record]);
	assert.equal(recovered.queued.length, 1);
	assert.equal("requireSavedProvider" in (recovered.queued[0]?.item ?? {}), false);
});

test("saved selection is distinct from the current chat model", async () => {
	const root = await settings({ defaultProvider: "ollama", defaultModel: "gemma", defaultThinkingLevel: "low", modelThinkingLevels: { "ollama/gemma": "high" } });
	assert.deepEqual(await readSavedSelection(root, ".pi"), { provider: "ollama", model: "gemma", thinking: "high" });
	assert.equal(await readSavedSelection(await settings({ defaultProvider: "openai-codex" }), ".pi"), null);
});

test("local dispatch applies the saved pair and restores the chat selection", async () => {
	const frontier = { provider: "openai-codex", id: "gpt", thinking: "off" };
	const ollama = { provider: "ollama", id: "gemma", thinking: "high" };
	const first = control(frontier, [frontier, ollama]);
	const applied = await applySavedSelection({ provider: "ollama", model: "gemma", thinking: "high" }, first.api);
	assert.equal(applied.ok, true);
	assert.deepEqual(first.calls, ["model:ollama/gemma", "thinking:high"]);
	if (applied.ok) await applied.restore();
	assert.equal(first.api.current()?.provider, "openai-codex");
	assert.equal(first.api.thinking(), "off");

	const second = control(ollama, [frontier, ollama]);
	const opposite = await applySavedSelection({ provider: "openai-codex", model: "gpt", thinking: "medium" }, second.api);
	assert.equal(opposite.ok, true);
	if (opposite.ok) await opposite.restore();
	assert.equal(second.api.current()?.provider, "ollama");
});

test("a cancelled apply restores only after the host accepts the model", async () => {
	const chat = { provider: "openai-codex", id: "gpt", thinking: "off" };
	const saved = { provider: "ollama", id: "gemma" };
	const before = control(chat, [chat, saved]);
	const thrown = { ...before.api, setModel: async () => { throw new Error("cancelled"); } };
	assert.equal((await applySavedSelection({ provider: "ollama", model: "gemma", thinking: "low" }, thrown)).ok, false);
	assert.equal(before.api.current()?.provider, "openai-codex");
	const after = control(chat, [chat, saved]);
	let threw = false;
	const accepted = {
		...after.api,
		setThinkingLevel(level: string) {
			if (!threw) { threw = true; throw new Error("cancelled after accept"); }
			after.api.setThinkingLevel(level);
		},
	};
	assert.equal((await applySavedSelection({ provider: "ollama", model: "gemma", thinking: "low" }, accepted)).ok, false);
	assert.equal(after.api.current()?.provider, "openai-codex");
	assert.equal(after.api.thinking(), "off");
});

test("a host error after changing the model restores chat before refusing the prompt", async () => {
	const chat = { provider: "openai-codex", id: "gpt", thinking: "off" };
	const saved = { provider: "ollama", id: "gemma" };
	const host = control(chat, [chat, saved]);
	const partial = {
		...host.api,
		async setModel(next: ChatSelection) {
			await host.api.setModel(next);
			if (next === saved) {
				host.api.setThinkingLevel("high");
				throw new Error("model event failed");
			}
			return true;
		},
	};
	assert.equal((await applySavedSelection({ provider: "ollama", model: "gemma", thinking: "low" }, partial)).ok, false);
	assert.equal(host.api.current(), chat);
	assert.equal(host.api.thinking(), "off");
});

test("selection failure does not substitute the chat model", async () => {
	const chat = { provider: "openai-codex", id: "gpt", thinking: "off" };
	const missing = control(chat, [chat]);
	assert.deepEqual(await applySavedSelection(null, missing.api), { ok: false });
	assert.deepEqual(missing.calls, []);
	const refused = control(chat, [chat, { provider: "ollama", id: "gemma" }]);
	assert.equal((await applySavedSelection({ provider: "ollama", model: "gemma", thinking: "low" }, { ...refused.api, setModel: async () => false })).ok, false);
	assert.equal(refused.api.current()?.provider, "openai-codex");
	const original = await readFile(join(await settings({ defaultProvider: "ollama", defaultModel: "gemma", defaultThinkingLevel: "low" }), ".pi", "settings.json"), "utf8");
	assert.match(original, /ollama/);
});

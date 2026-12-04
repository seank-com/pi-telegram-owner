import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MemoryJournal } from "../../src/core.ts";
import { createTelegramOwnerExtension } from "../../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "paired-endpoint-"));
mkdirSync(join(root, ".pi"));
const settings = join(root, ".pi", "settings.json");
writeFileSync(settings, JSON.stringify({ defaultProvider: "ollama", defaultModel: "gemma", defaultThinkingLevel: "high" }));
const log = join(root, "prompts.json");
const events: unknown[] = [];
const writeLog = () => {
	writeFileSync(`${log}.next`, JSON.stringify(events));
	renameSync(`${log}.next`, log);
};
let model: { provider: string; id: string } | undefined = { provider: "openai-codex", id: "chat" };
let thinking = "off";
let busy = false;
let settled = Promise.resolve();
const prompts: string[] = [];
type Handler = (event: object, ctx: ExtensionContext) => unknown;
const handlers = new Map<string, Handler[]>();
const pi = {
	on(name: string, handler: Handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
	registerCommand() {}, registerTool() {},
	sendUserMessage(text: string) {
		events.push({ at: "prompt", model: model ? `${model.provider}/${model.id}` : null, thinking, text });
		writeLog();
		prompts.push(text);
		settled = new Promise<void>((resolve) => setImmediate(resolve)).then(() => emit("input", { type: "input", source: "extension", text })).then(() => emit("before_agent_start", { type: "before_agent_start", prompt: text })).then(() => emit("agent_end", { type: "agent_end", messages: [{ role: "assistant", content: "ok" }] })).then(() => emit("agent_settled", { type: "agent_settled" })).then(() => { events.push({ at: "restored", model: model ? `${model.provider}/${model.id}` : null, thinking }); writeLog(); });
	},
	getThinkingLevel: () => thinking,
	setThinkingLevel(level: string) { thinking = level; },
	async setModel(next: { provider: string; id: string }) { model = next; return true; },
} as unknown as ExtensionAPI;
createTelegramOwnerExtension({ dependencies: {
	journal: new MemoryJournal(), ownerUserId: 7, privateChatId: 70, agentLabel: "Agent", queuePort: 0,
	source: { async start() { return async () => {}; } },
	async sendReply() { return "1"; },
	async sendActivity() { return "2"; },
	async editActivity() {}, async deleteActivity() {},
} })(pi);
const ctx = {
	cwd: root, isIdle: () => !busy,
	modelRegistry: { find: (provider: string, id: string) => id === "missing" ? undefined : { provider, id } },
	get model() { return model; },
	sessionManager: { getSessionId: () => "paired", getBranch: () => [] },
	ui: { setStatus(_key: string, value?: string) { status = value ?? ""; }, notify() {} },
} as unknown as ExtensionContext;
let status = "";
const emit = async (name: string, event: object) => { for (const handler of handlers.get(name) ?? []) await handler(event, ctx); };
await emit("session_start", { type: "session_start", reason: "startup" });
const port = Number(/endpoint=127\.0\.0\.1:(\d+)/.exec(status)?.[1]);
const control = createServer((request, response) => {
	if (request.url === "/settled") {
		void settled.then(() => response.end("settled"), () => response.writeHead(500).end());
		return;
	}
	if (request.url === "/busy") { busy = true; response.end("busy"); return; }
	if (request.url === "/flip") {
		writeFileSync(settings, JSON.stringify({ defaultProvider: "openai-codex", defaultModel: "gpt", defaultThinkingLevel: "off" }));
		response.end("flipped");
		return;
	}
	response.end(JSON.stringify({ prompts: prompts.length, events }));
});
await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve));
process.stdout.write(`${JSON.stringify({ port, control: (control.address() as { port: number }).port, root, log })}\n`);
process.stdin.resume();

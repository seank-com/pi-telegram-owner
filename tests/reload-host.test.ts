import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { piPackageRoot } from "./pi-host.ts";

test("a disposable headless session does not perform the interactive reload handoff", async () => {
	const pi = await import(pathToFileURL(join(piPackageRoot(), "dist/index.js")).href);
	const root = await mkdtemp(join(tmpdir(), "telegram-reload-"));
	const log = join(root, "reload.log");
	try {
		const profile = join(root, "profile");
		await mkdir(profile);
		const entry = join(root, "reload.ts");
		await writeFile(entry, `import { appendFileSync } from "node:fs";
export default function(pi){
  const log = ${JSON.stringify(log)};
  pi.on("session_start", (event) => { appendFileSync(log, "start:" + event.reason + "\\n"); });
  pi.registerCommand("fixture-reload", { description: "fixture", handler: async (_args, ctx) => {
    appendFileSync(log, "before\\n");
    await ctx.reload();
    try { ctx.sessionManager.getSessionId(); appendFileSync(log, "old-context-lived\\n"); }
    catch (error) { appendFileSync(log, "old-context-stale:" + (error instanceof Error ? error.message : String(error)) + "\\n"); }
    return;
  } });
}`);
		const settingsManager = pi.SettingsManager.inMemory({}, { projectTrusted: true });
		const loader = new pi.DefaultResourceLoader({
			cwd: root,
			agentDir: profile,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: [entry],
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const { session } = await pi.createAgentSession({
			cwd: root,
			agentDir: profile,
			resourceLoader: loader,
			settingsManager,
			sessionManager: pi.SessionManager.inMemory(root),
			tools: ["read"],
		});
		try {
			await session.bindExtensions({});
			await session.prompt("/fixture-reload");
			const lines = (await readFile(log, "utf8")).trim().split("\n");
			assert.deepEqual(lines, ["start:startup", "before", "old-context-lived"]);
		} finally {
			await session.abort();
			session.dispose();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

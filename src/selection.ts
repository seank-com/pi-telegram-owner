import type { SavedSelection } from "./preferences.ts";

export interface ChatSelection {
	provider: string;
	id: string;
	thinking?: string;
}

export interface SelectionControl {
	find(provider: string, id: string): ChatSelection | undefined;
	current(): ChatSelection | undefined;
	thinking(): string | undefined;
	setModel(model: ChatSelection): Promise<boolean>;
	setThinkingLevel(level: string): void;
}

/** The pair a local instruction or active-turn follow-up applies. Chat means this job does not switch. */
export function savedSelectionForJob(
	job: { item?: { channel?: string; followUp?: boolean; model?: string; thinking?: string } },
	saved: { provider: string; model: string; thinking: string } | null,
): { provider: string; model: string; thinking: string } | "chat" | "fail" {
	if (job.item?.channel !== "endpoint" && job.item?.followUp !== true) return "chat";
	const explicit = job.item.model?.split("/");
	const provider = explicit?.[0] || saved?.provider;
	const model = explicit?.slice(1).join("/") || saved?.model;
	const thinking = job.item.thinking ?? saved?.thinking;
	if (!provider || !model || !thinking) return "fail";
	return { provider, model, thinking };
}

/** Apply an explicit or saved selection. Never writes project defaults and never substitutes the chat model. */
export async function applySavedSelection(
	saved: SavedSelection | null,
	control: SelectionControl,
): Promise<{ ok: true; restore: () => Promise<void> } | { ok: false }> {
	if (!saved) return { ok: false };
	const model = control.find(saved.provider, saved.model);
	if (!model) return { ok: false };
	const prior = control.current();
	const priorThinking = control.thinking();
	let applied = false;
	const restore = async () => {
		if (!applied) return;
		if (prior) {
			const restored = await control.setModel(prior);
			if (!restored) return;
		}
		if (priorThinking) control.setThinkingLevel(priorThinking);
	};
	try {
		if (!await control.setModel(model)) return { ok: false };
		applied = true;
		control.setThinkingLevel(saved.thinking);
		if (control.thinking() !== saved.thinking) {
			await restore();
			return { ok: false };
		}
		return { ok: true, restore };
	} catch {
		const current = control.current();
		applied ||= current?.provider !== prior?.provider || current?.id !== prior?.id || control.thinking() !== priorThinking;
		await restore();
		return { ok: false };
	}
}

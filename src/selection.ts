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

/** Apply the saved selection that will run. Never writes project defaults. */
export async function applySavedSelection(
	saved: SavedSelection | null,
	requireSavedProvider: string | undefined,
	control: SelectionControl,
): Promise<{ ok: true; restore: () => Promise<void> } | { ok: false }> {
	if (!saved || (requireSavedProvider && saved.provider !== requireSavedProvider)) return { ok: false };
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

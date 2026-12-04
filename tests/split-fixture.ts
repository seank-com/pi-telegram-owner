// Synthetic long pastes and the parts Telegram Desktop's cut rule produces for them.
import { codePointLength, desktopSplit, type TelegramText } from "../src/telegram-split.ts";

const WORDS = "the quick brown fox jumps over a lazy dog while agents read long telegram pastes about split message joiners and code".split(" ");

/** Deterministic prose: `count` sentences, seeded by `label`. */
export function prose(label: string, count: number): string {
	let seed = [...label].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 2147483647, 7);
	const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	const sentences: string[] = [];
	for (let i = 0; i < count; i++) {
		const words = Array.from({ length: 6 + Math.floor(next() * 10) }, () => WORDS[Math.floor(next() * WORDS.length)]!);
		words[0] = words[0]![0]!.toUpperCase() + words[0]!.slice(1);
		sentences.push(`${words.join(" ")}.`);
	}
	return sentences.join(" ");
}

/** One long final message (a single part of about 2,400 code points) that Desktop would not split. */
export function longText(label: string): string {
	let text = `${label}. ${prose(label, 30)}`;
	while (codePointLength(text) < 2_400) text += ` ${prose(text, 3)}`;
	return text.slice(0, 2_400).trimEnd();
}

/**
 * A blank-line paragraph document and Desktop's parts for it: exactly `parts` parts, the last one long (still able
 * to continue) or short (necessarily final).
 */
export function splitPaste(label: string, parts = 2, last: "long" | "short" = "long", limit = 4096): { text: string; parts: string[] } {
	const paragraphs: string[] = [];
	for (let i = 0; i < 400; i++) {
		paragraphs.push(prose(`${label}:${i}`, 4));
		const text = paragraphs.join("\n\n");
		const split = desktopSplit({ text, entities: [] }, limit).map((part) => part.text);
		const finalLength = codePointLength(split.at(-1)!);
		if (split.length === parts && (last === "long" ? finalLength > 2_100 : finalLength < 1_500)) return { text, parts: split };
		if (split.length > parts) break;
	}
	throw new Error("split fixture could not be built");
}

/** Desktop's parts for formatted text. */
export function splitFormatted(message: TelegramText, limit = 4096): TelegramText[] {
	return desktopSplit(message, limit);
}

/** One long final message of blank-line paragraphs (about 2,600 code points). */
export function paragraphText(label: string): string {
	let text = "";
	for (let i = 0; codePointLength(text) < 2_600; i++) text += (i ? "\n\n" : "") + prose(`${label}:${i}`, 3);
	return text;
}

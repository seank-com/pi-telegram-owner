import assert from "node:assert/strict";
import test from "node:test";
import {
	chooseSplitJoiner,
	codePointLength,
	desktopCutPart,
	desktopSplit,
	entitiesForText,
	joinSplitParts,
	mayHaveContinuation,
	telegramEntitiesToMarkdown,
	type TelegramText,
	type TelegramTextEntity,
} from "../src/telegram-split.ts";
import { prose } from "./split-fixture.ts";

// These tests check reassembly against this package's port of Telegram Desktop's cut rule, not captured Desktop output.

class Doc {
	text = ""; entities: TelegramTextEntity[] = [];
	add(s: string, type?: string, extra: Partial<TelegramTextEntity> = {}): this { if (type) this.entities.push({ type, offset: this.text.length, length: s.length, ...extra }); this.text += s; return this; }
	get msg(): TelegramText { return { text: this.text, entities: [...this.entities].sort((a, b) => a.offset - b.offset || b.length - a.length) }; }
}

function roundTrip(message: TelegramText, limit = 4096): { parts: TelegramText[]; joined: TelegramText; joiners: Array<string | undefined> } {
	const parts = desktopSplit(message, limit);
	const joiners = parts.slice(1).map((part, index) => chooseSplitJoiner(parts[index]!, part)?.joiner);
	return { parts, joiners, joined: joinSplitParts(parts, joiners.map((joiner) => joiner ?? "\n\n")) };
}

test("Desktop never cuts at or before half the limit, prefers blank lines, and trims at the cut", () => {
	const doc = new Doc();
	for (let i = 0; i < 30; i++) doc.add((i ? "\n\n" : "") + prose(`p${i}`, 5));
	const parts = desktopSplit(doc.msg);
	assert.ok(parts.length >= 2);
	for (const part of parts.slice(0, -1)) {
		assert.ok(codePointLength(part.text) > 2048 && codePointLength(part.text) <= 4096);
		assert.ok(doc.text.includes(`${part.text}\n\n`), "each non-final part ends at a blank line");
		assert.equal(part.text, part.text.trim());
	}
	assert.equal(roundTrip(doc.msg).joined.text, doc.text);
});

test("short parts are always final; parts above the minimum cut may continue", () => {
	assert.equal(mayHaveContinuation("hi"), false);
	assert.equal(mayHaveContinuation("x".repeat(1_984)), false);
	assert.equal(mayHaveContinuation("x".repeat(1_985)), true);
	// Code points, not UTF-16 units: 1,000 emoji are 2,000 units but 1,000 code points.
	assert.equal(mayHaveContinuation("😀".repeat(1_000)), false);
});

test("joiner selection reproduces newline, space and blank-line cuts exactly", () => {
	const lines = new Doc(); for (let i = 0; i < 150; i++) lines.add((i ? "\n" : "") + prose(`l${i}`, 1));
	const spaces: TelegramText = { text: prose("one paragraph", 120), entities: [] };
	const blank = new Doc(); for (let i = 0; i < 30; i++) blank.add((i ? "\n\n" : "") + prose(`b${i}`, 5));
	for (const [message, expected] of [[lines.msg, "\n"], [spaces, " "], [blank.msg, "\n\n"]] as const) {
		const { parts, joiners, joined } = roundTrip(message);
		assert.ok(parts.length >= 2);
		assert.ok(joiners.every((joiner) => joiner === expected), JSON.stringify(joiners));
		assert.equal(joined.text, message.text);
	}
});

test("a mid-word hard cut inside one formatted span is joined with nothing", () => {
	const text = "y".repeat(5_000);
	const parts = desktopSplit({ text, entities: [{ type: "bold", offset: 0, length: 5_000 }] });
	assert.equal(codePointLength(parts[0]!.text), 4096);
	assert.deepEqual(chooseSplitJoiner(parts[0]!, parts[1]!), { joiner: "", mergedEntity: false, limit: 4096 });
	assert.equal(roundTrip({ text, entities: [] }).joined.text, text);
});

test("unrelated messages are not accepted as one split", () => {
	const paragraphs = (label: string) => Array.from({ length: 16 }, (_, i) => prose(`${label}${i}`, 3)).join("\n\n");
	const a = { text: paragraphs("first paste"), entities: [] };
	const b = { text: paragraphs("second paste"), entities: [] };
	assert.ok(codePointLength(a.text) > 2048 && codePointLength(a.text) < 4096);
	// Desktop would have cut at a later blank line inside b, so no joiner reproduces a.
	assert.equal(chooseSplitJoiner(a, b), undefined);
	assert.equal(chooseSplitJoiner({ text: "hi", entities: [] }, b), undefined);
});

test("a part of exactly the limit that ends at a blank line is not mistaken for a hard cut", () => {
	let head = "";
	for (let i = 0; codePointLength(head) < 3_000; i++) head += (i ? "\n\n" : "") + prose(`h${i}`, 3);
	const padded = head + ".".repeat(4096 - codePointLength(head));
	const text = `${padded}\n\n${Array.from({ length: 10 }, (_, i) => prose(`after${i}`, 3)).join("\n\n")}`;
	const parts = desktopSplit({ text, entities: [] });
	assert.equal(codePointLength(parts[0]!.text), 4096);
	assert.equal(chooseSplitJoiner(parts[0]!, parts[1]!)?.joiner, "\n\n");
});

test("a JSON code block and a quote cut across parts are rejoined as single entities", () => {
	const doc = new Doc();
	doc.add(prose("intro", 14) + "\nHere is the config:\n");
	doc.add(Array.from({ length: 150 }, (_, i) => `  "key_${i}": { "value": ${i}, "enabled": true },`).join("\n"), "pre", { language: "json" });
	doc.add("\n" + prose("between", 4) + "\n");
	doc.add(Array.from({ length: 60 }, (_, i) => prose(`q${i}`, 1)).join("\n"), "blockquote");
	doc.add("\n" + prose("outro", 3));
	const { parts, joined } = roundTrip(doc.msg);
	assert.ok(parts.length >= 3);
	assert.equal(joined.text, doc.text);
	assert.deepEqual(joined.entities, doc.msg.entities);
	const markdown = telegramEntitiesToMarkdown(joined);
	assert.equal(markdown.match(/^```json$/gm)?.length, 1);
	assert.equal(markdown.match(/^```$/gm)?.length, 1);
	assert.ok(markdown.split("\n").filter((line) => line.startsWith("> ")).length >= 60);
});

test("emoji-heavy text never splits a code point and reassembles exactly", () => {
	const doc = new Doc();
	for (let i = 0; i < 40; i++) doc.add((i ? "\n\n" : "") + prose(`e${i}`, 3).replace(/ fox /g, " 🦊 ").replace(/ dog /g, " 🐕‍🦺 "));
	const { parts, joined } = roundTrip(doc.msg);
	assert.ok(doc.text.length > codePointLength(doc.text));
	assert.ok(parts.length >= 2);
	for (const part of parts) assert.equal(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/.test(part.text), false);
	assert.equal(joined.text, doc.text);
});

test("Premium 8192 parts are recognized from their length", () => {
	const doc = new Doc();
	for (let i = 0; i < 40; i++) doc.add((i ? "\n\n" : "") + prose(`premium${i}`, 4));
	const parts = desktopSplit(doc.msg, 8192);
	assert.ok(parts.length >= 2);
	assert.ok(codePointLength(parts[0]!.text) > 4096);
	assert.equal(chooseSplitJoiner(parts[0]!, parts[1]!)?.limit, 8192);
	assert.equal(roundTrip(doc.msg, 8192).joined.text, doc.text);
});

test("random prose and list documents reassemble exactly at every boundary", () => {
	let seed = 42; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	let boundaries = 0;
	for (let d = 0; d < 60; d++) {
		const doc = new Doc();
		const blocks = 6 + Math.floor(rnd() * 30);
		for (let i = 0; i < blocks; i++) {
			doc.add(i === 0 ? "" : rnd() < 0.6 ? "\n\n" : "\n");
			if (rnd() < 0.6) doc.add(prose(`d${d}b${i}`, 1 + Math.floor(rnd() * 6)).replace(/ fox /g, rnd() < 0.3 ? " 🦊 " : " fox "));
			else doc.add(Array.from({ length: 3 + Math.floor(rnd() * 10) }, (_, k) => `- ${prose(`d${d}b${i}k${k}`, 1)}`).join("\n"));
		}
		const limit = rnd() < 0.2 ? 8192 : 4096;
		const { parts, joined } = roundTrip(doc.msg, limit);
		boundaries += parts.length - 1;
		assert.equal(joined.text, doc.text, `document ${d}`);
	}
	assert.ok(boundaries >= 20);
});

test("at a code block edge a newline and a blank line can both reproduce the cut", () => {
	const doc = new Doc();
	doc.add(prose("lead", 12) + "\n");
	doc.add(Array.from({ length: 70 }, (_, k) => `  line_${k}(${k}) // step`).join("\n"), "pre", { language: "py" });
	doc.add("\n\n");
	doc.add(Array.from({ length: 70 }, (_, k) => `  next_${k}(${k}) // step`).join("\n"), "pre", { language: "py" });
	doc.add("\n" + prose("tail", 10));
	const { parts, joined } = roundTrip(doc.msg);
	assert.ok(parts.length >= 2);
	// Whichever is chosen, the code blocks and their contents are preserved.
	assert.equal(joined.text.replace(/\n\n/g, "\n"), doc.text.replace(/\n\n/g, "\n"));
	assert.equal(telegramEntitiesToMarkdown(joined).match(/^```py$/gm)?.length, 2);
});

test("cut levels follow Desktop's ranking", () => {
	const head = "a".repeat(2_100);
	const cut = (tail: string) => desktopCutPart({ text: head + tail + " z".repeat(1_100), entities: [] }, 4096)!;
	assert.equal(cut(" x\n\ny").level, 15);
	assert.equal(cut(" x\ny").level, 13);
	assert.equal(cut(". y").level, 10);
});

test("entities follow trimmed text in UTF-16 offsets", () => {
	const raw = "  🦊 **bold** tail  ";
	const text = raw.trim();
	const entities = entitiesForText(raw, text, [{ type: "bold", offset: 5, length: 8 }]);
	assert.deepEqual(entities, [{ type: "bold", offset: 3, length: 8 }]);
	assert.equal(text.slice(3, 11), "**bold**");
});

test("Markdown rendering keeps code languages, quotes, emphasis and links", () => {
	const doc = new Doc();
	doc.add("Look ").add("here", "bold").add(" and ").add("there", "text_link", { url: "https://example.test" }).add(":\n");
	doc.add('{"a": 1}', "pre", { language: "json" }).add("\n");
	doc.add("quoted line\nsecond", "blockquote").add("\nuse ").add("x`y", "code").add(" ok");
	assert.equal(telegramEntitiesToMarkdown(doc.msg), 'Look **here** and [there](https://example.test):\n```json\n{"a": 1}\n```\n> quoted line\n> second\nuse ``x`y`` ok');
	assert.equal(telegramEntitiesToMarkdown({ text: "plain", entities: [] }), "plain");
});

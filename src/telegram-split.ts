/**
 * Reassembly of long private messages that Telegram Desktop split into several parts.
 *
 * Telegram Desktop cuts an over-limit message before sending it (lib_ui `TextUtilities::CutPart` and `Trim`,
 * desktop-app/lib_ui ui/text/text_entity.cpp; tdesktop `ApiWrap::sendMessage`). The cut rule is deterministic:
 * only positions after half the limit are candidates, each candidate gets a level (blank line, newline next to
 * a quote or code block, newline, space after sentence punctuation, ...), the highest level wins with ties going
 * to the latest position, and whitespace is trimmed on both sides of the cut. The limit is 4096, or 8192 for
 * Premium accounts, counted once per code point (an emoji sequence is never split).
 *
 * Re-running that rule on `previous + joiner + next` tells which joiner Desktop removed, or that the two messages
 * were not one split. Strings are JavaScript (UTF-16) strings; entity offsets are Bot API UTF-16 offsets, so they
 * index the strings directly.
 */

export interface TelegramTextEntity { type: string; offset: number; length: number; language?: string; url?: string }
export interface TelegramText { text: string; entities: TelegramTextEntity[] }

/** Telegram Desktop part limits: regular and Premium accounts. */
export const DESKTOP_PART_LIMITS = [4096, 8192] as const;
/** Desktop never cuts at or before half of the smallest limit. */
export const DESKTOP_MIN_CUT = DESKTOP_PART_LIMITS[0] / 2;
/** Code points removed by trimming at a cut are absorbed by this margin below the minimum cut position. */
export const CONTINUATION_TRIM_MARGIN = 64;
/** Joiners Desktop can remove at a cut, in preference order. */
export const SPLIT_JOINERS = ["\n\n", "\n", " ", ""] as const;
export type SplitJoiner = (typeof SPLIT_JOINERS)[number];

const BREAKABLE = new Set(["pre", "code", "blockquote", "expandable_blockquote"]);
const PRE_OR_QUOTE = new Set(["pre", "blockquote", "expandable_blockquote"]);
const WORD_SEPARATORS = new Set([..." \n.,?!@#$:;-<>[](){}=/+%&^*'\"`~|", "\u2013", "\u2014", "\u2018", "\u2019", "\u201C", "\u201D", "\u2026", "\uFFFC"]);

const isNewline = (c: string) => c === "\n" || c.charCodeAt(0) === 156;
const isSpace = (c: string) => { const u = c.charCodeAt(0); return (u !== 0xfeff && /\s/.test(c)) || u < 32 || u === 0xfffc; };
const isBad = (c: string) => { const u = c.charCodeAt(0); return u === 0 || (u >= 8232 && u < 8237) || (u >= 65024 && u < 65040 && u !== 65039) || (u >= 127 && u < 160 && u !== 156); };
const isTrimmed = (c: string) => (isSpace(c) && c !== "\uFFFC") || isBad(c) || c === "\u200B";
const isHigh = (t: string, i: number) => { const u = t.charCodeAt(i); return u >= 0xd800 && u <= 0xdbff; };
const isLow = (t: string, i: number) => { const u = t.charCodeAt(i); return u >= 0xdc00 && u <= 0xdfff; };

/** Length the way Desktop measures its limit: one per code point. */
export function codePointLength(text: string): number {
	let n = 0;
	for (const _ of text) n++;
	return n;
}

/** True when a part could be a non-final Desktop part; shorter parts are always the last part of a message. */
export function mayHaveContinuation(text: string): boolean {
	return codePointLength(text) > DESKTOP_MIN_CUT - CONTINUATION_TRIM_MARGIN;
}

// Approximation of Ui::Emoji::Find: a grapheme cluster containing a pictographic or regional-indicator code point.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function emojiLengths(text: string): Map<number, number> {
	const lengths = new Map<number, number>();
	for (const { segment, index } of graphemes.segment(text)) if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(segment)) lengths.set(index, segment.length);
	return lengths;
}

const clone = (e: TelegramTextEntity): TelegramTextEntity => ({ ...e });
function shiftLeft(e: TelegramTextEntity, shift: number): void {
	e.offset -= shift;
	if (e.offset < 0) { e.length += e.offset; e.offset = 0; if (e.length < 0) e.length = 0; }
}
function clipEnd(e: TelegramTextEntity, end: number): void {
	if (e.offset > end) { e.offset = end; e.length = 0; } else if (e.offset + e.length > end) e.length = end - e.offset;
}
const sortEntities = (entities: TelegramTextEntity[]) => entities.sort((x, y) => x.offset - y.offset || y.length - x.length);

export interface DesktopCut { sending: TelegramText; left: TelegramText; level: number; position: number }

/** Port of Desktop's CutPart. Returns undefined for empty text; level -1 means the whole text fits. */
export function desktopCutPart(input: TelegramText, limit: number): DesktopCut | undefined {
	const t = input.text, E = input.entities, n = E.length;
	if (!t) return undefined;
	const emoji = emojiLengths(t);
	let cur = 0, goodEntity = 0, goodInEntity = false, goodCanBreak = false, goodLevel = 0, good = 0;
	const half = Math.floor(limit / 2);
	let s = 0;
	for (let ch = 0; ch < t.length; ++ch, ++s) {
		while (cur < n && ch >= E[cur]!.offset + E[cur]!.length) ++cur;
		if (s > half) {
			const e = cur < n ? E[cur] : undefined;
			const inEntity = !!e && ch > e.offset && ch < e.offset + e.length;
			const canBreak = !!e && BREAKABLE.has(e.type);
			const noEntity = inEntity ? 0 : 1;
			const mark = (level: number) => { if (goodLevel > level) return; goodLevel = level; good = ch; goodEntity = cur; goodInEntity = inEntity; goodCanBreak = canBreak; };
			const c = t[ch]!, next = t[ch + 1];
			if (inEntity && !canBreak) mark(0);
			else if (isNewline(c)) {
				if (inEntity) mark(next !== undefined && isNewline(next) ? 12 : 11);
				else if (next !== undefined && isNewline(next)) mark(15);
				else if (e && ch + 1 === e.offset && PRE_OR_QUOTE.has(e.type)) mark(14);
				else if (cur > 0 && ch === E[cur - 1]!.offset + E[cur - 1]!.length && PRE_OR_QUOTE.has(E[cur - 1]!.type)) mark(14);
				else mark(13);
			} else if (isSpace(c)) {
				const p = t[ch - 1]!;
				if (".?!".includes(p)) mark(9 + noEntity); else if (",:;".includes(p)) mark(7 + noEntity); else mark(5 + noEntity);
			} else if (WORD_SEPARATORS.has(t[ch - 1]!)) mark(3 + noEntity);
			else mark(1 + noEntity);
		}
		const emojiLength = emoji.get(ch) ?? 0;
		if (emojiLength > 0) {
			for (let i = 0; i < emojiLength; ++i, ++ch, ++s) if (isHigh(t, ch) && i + 1 < emojiLength && isLow(t, ch + 1)) { ++ch; ++i; }
			--ch; --s;
		} else if (isHigh(t, ch) && ch + 1 < t.length && isLow(t, ch + 1)) ++ch;
		if (s >= limit) {
			const sending: TelegramText = { text: t.slice(0, good), entities: [] };
			const rest: TelegramText = { text: t.slice(good), entities: [] };
			if (goodInEntity && goodCanBreak) {
				sending.entities = E.slice(0, goodEntity + 1).map(clone); clipEnd(sending.entities.at(-1)!, good);
				rest.entities = E.slice(goodEntity).map(clone); rest.entities.forEach((x) => shiftLeft(x, good));
			} else if (goodInEntity) {
				// Desktop drops the spanning entity from both parts.
				sending.entities = E.slice(0, goodEntity).map(clone);
				rest.entities = E.slice(goodEntity + 1).map(clone);
			} else {
				sending.entities = E.slice(0, goodEntity).map(clone);
				rest.entities = E.slice(goodEntity).map(clone); rest.entities.forEach((x) => shiftLeft(x, good));
			}
			return { sending, left: rest, level: goodLevel, position: good };
		}
	}
	return { sending: { text: t, entities: E.map(clone) }, left: { text: "", entities: [] }, level: -1, position: t.length };
}

/** Port of Desktop's Trim (a leading code block keeps its indentation). */
export function desktopTrim(input: TelegramText): TelegramText {
	let text = input.text; const entities = input.entities.map(clone);
	let r = text.length; while (r > 0 && isTrimmed(text[r - 1]!)) r--;
	if (r === 0) return { text: "", entities: [] };
	if (r < text.length) { entities.forEach((e) => clipEnd(e, r)); text = text.slice(0, r); }
	const mono = entities.filter((e) => (e.type === "pre" || e.type === "code") && e.length > 0 && e.offset + e.length <= text.length).map((e) => e.offset);
	const firstMono = mono.length ? Math.min(...mono) : -1;
	let l = 0; while (l < text.length && isTrimmed(text[l]!) && l !== firstMono) l++;
	if (l > 0) { entities.forEach((e) => shiftLeft(e, l)); text = text.slice(l); }
	return { text, entities };
}

const usable = (m: TelegramText): TelegramText => ({ text: m.text, entities: m.entities.filter((e) => e.length > 0 && e.offset + e.length <= m.text.length) });

/** Desktop's send loop over already-prepared text: the parts Telegram receives, in order. */
export function desktopSplit(input: TelegramText, limit: number = DESKTOP_PART_LIMITS[0]): TelegramText[] {
	const parts: TelegramText[] = []; let left = desktopTrim(input);
	for (;;) {
		const cut = desktopCutPart(left, limit);
		if (!cut) break;
		left = desktopTrim(cut.left);
		const part = desktopTrim(cut.sending);
		if (part.text) parts.push(usable(part));
	}
	return parts;
}

export interface SplitBoundary { joiner: SplitJoiner; mergedEntity: boolean; limit: number }

function lastBreakableAtEnd(m: TelegramText): TelegramTextEntity | undefined {
	return m.entities.filter((e) => e.offset + e.length === m.text.length && BREAKABLE.has(e.type)).at(-1);
}
function continuedEntity(previous: TelegramText, next: TelegramText): boolean {
	const last = lastBreakableAtEnd(previous);
	return Boolean(last && next.entities.some((e) => e.offset === 0 && e.type === last.type && (e.language ?? "") === (last.language ?? "")));
}

/** Joins two texts; with `merge`, a block entity cut in two becomes one entity again. */
function joinTexts(a: TelegramText, b: TelegramText, joiner: string, merge: boolean): TelegramText {
	const shift = a.text.length + joiner.length;
	const left = a.entities.map(clone), right = b.entities.map((e) => ({ ...e, offset: e.offset + shift }));
	if (merge) {
		const last = left.filter((e) => e.offset + e.length === a.text.length && BREAKABLE.has(e.type)).at(-1);
		const first = last && right.find((e) => e.offset === shift && e.type === last.type);
		if (last && first) { last.length = first.offset + first.length - last.offset; right.splice(right.indexOf(first), 1); }
	}
	return { text: a.text + joiner + b.text, entities: sortEntities([...left, ...right]) };
}

function reproduces(a: TelegramText, b: TelegramText, joiner: string, limit: number, merge: boolean): number | undefined {
	const cut = desktopCutPart(joinTexts(a, b, joiner, merge), limit);
	if (!cut || cut.level < 0 || cut.position !== a.text.length) return undefined;
	return desktopTrim(cut.sending).text === a.text && desktopTrim(cut.left).text === b.text ? cut.level : undefined;
}

/**
 * The joiner Desktop removed between two consecutive parts, found by re-running its cut rule; undefined when no
 * joiner and limit reproduce `previous` exactly, meaning the two texts were not one split message.
 */
export function chooseSplitJoiner(previous: TelegramText, next: TelegramText, limits: readonly number[] = DESKTOP_PART_LIMITS): SplitBoundary | undefined {
	if (!previous.text || !next.text) return undefined;
	const length = codePointLength(previous.text);
	for (const limit of limits) {
		if (length > limit) continue;
		const variants = continuedEntity(previous, next) ? [true, false] : [false];
		const results = variants.flatMap((merge) => SPLIT_JOINERS.map((joiner) => ({ joiner, merge, level: reproduces(previous, next, joiner, limit, merge) })))
			.filter((result): result is { joiner: SplitJoiner; merge: boolean; level: number } => result.level !== undefined);
		if (!results.length) {
			// A part of exactly the limit that nothing else reproduces is a hard cut: one formatted span covered the
			// whole window and Desktop dropped its formatting.
			if (length === limit) return { joiner: "", mergedEntity: false, limit };
			continue;
		}
		// Several joiners can reproduce the same cut. The lowest reproducing level is the most constrained reading
		// (a weaker break only wins when nothing stronger is in the window); on a tie prefer one block cut in two over
		// two adjacent blocks. At a quote or code block edge a newline and a blank line can be indistinguishable.
		results.sort((x, y) => x.level - y.level || Number(y.merge) - Number(x.merge));
		let pick = results[0]!;
		// A quote or code block edge at the boundary was separated by at least a newline.
		const blockEdge = !pick.merge && (next.entities.some((e) => e.offset === 0 && PRE_OR_QUOTE.has(e.type)) || previous.entities.some((e) => e.offset + e.length === previous.text.length && PRE_OR_QUOTE.has(e.type)));
		if (blockEdge && !pick.joiner.includes("\n")) pick = results.find((r) => !r.merge && r.joiner.includes("\n")) ?? pick;
		return { joiner: pick.joiner, mergedEntity: pick.merge, limit };
	}
	return undefined;
}

/**
 * Joins parts with known joiners, restoring block entities Desktop cut in two. The merge decision is recomputed
 * from the parts, so the same inputs always render the same text.
 */
export function joinSplitParts(parts: readonly TelegramText[], joiners: readonly string[]): TelegramText {
	if (!parts.length) return { text: "", entities: [] };
	let joined: TelegramText = { text: parts[0]!.text, entities: parts[0]!.entities.map(clone) };
	for (let index = 1; index < parts.length; index++) {
		const previous = parts[index - 1]!, part = parts[index]!, joiner = joiners[index - 1] ?? "\n\n";
		const boundary = chooseSplitJoiner(previous, part);
		const merge = Boolean(boundary?.mergedEntity && boundary.joiner === joiner);
		const shift = joined.text.length + joiner.length;
		const right = part.entities.map((e) => ({ ...e, offset: e.offset + shift }));
		const left = joined.entities;
		if (merge) {
			const last = left.filter((e) => e.offset + e.length === joined.text.length && BREAKABLE.has(e.type)).at(-1);
			const first = last && right.find((e) => e.offset === shift && e.type === last.type);
			if (last && first) { last.length = first.offset + first.length - last.offset; right.splice(right.indexOf(first), 1); }
		}
		joined = { text: joined.text + joiner + part.text, entities: sortEntities([...left, ...right]) };
	}
	return joined;
}

/**
 * Entities for a trimmed copy of `raw`: `text` must occur in `raw`; entities are shifted to it and clipped.
 * Returns no entities when `text` is not a substring of `raw`.
 */
export function entitiesForText(raw: string, text: string, entities: readonly TelegramTextEntity[] | undefined): TelegramTextEntity[] {
	if (!entities?.length) return [];
	const start = raw.indexOf(text);
	if (start < 0) return [];
	const end = start + text.length;
	return sortEntities(entities
		.filter((e) => Number.isSafeInteger(e.offset) && Number.isSafeInteger(e.length) && e.offset >= 0 && e.length > 0)
		.map((e) => { const from = Math.max(e.offset, start), to = Math.min(e.offset + e.length, end); return { ...e, offset: from - start, length: to - from }; })
		.filter((e) => e.length > 0));
}

function fence(content: string, minimum: number): string {
	const longest = Math.max(0, ...[...content.matchAll(/`+/g)].map((match) => match[0].length));
	return "`".repeat(Math.max(minimum, longest + 1));
}

function wrapEntity(e: TelegramTextEntity, inner: string): string {
	switch (e.type) {
		case "pre": { const f = fence(inner, 3); return `${f}${e.language ?? ""}\n${inner}\n${f}`; }
		case "code": { const f = fence(inner, 1); return inner.startsWith("`") || inner.endsWith("`") ? `${f} ${inner} ${f}` : `${f}${inner}${f}`; }
		case "bold": return `**${inner}**`;
		case "italic": return `_${inner}_`;
		case "underline": return `<u>${inner}</u>`;
		case "strikethrough": return `~~${inner}~~`;
		case "spoiler": return `||${inner}||`;
		case "text_link": return e.url ? `[${inner}](${e.url})` : inner;
		case "blockquote": case "expandable_blockquote": return inner.split("\n").map((line) => `> ${line}`).join("\n");
		default: return inner; // url, mention, hashtag, email, custom_emoji and similar are already in the text
	}
}

/** Markdown for text with Telegram entities, so code fences, languages, quotes and emphasis survive. */
export function telegramEntitiesToMarkdown(input: TelegramText): string {
	const entities = sortEntities(input.entities.filter((e) => e.length > 0 && e.offset >= 0 && e.offset < input.text.length).map(clone));
	if (!entities.length) return input.text;
	const render = (start: number, end: number, list: TelegramTextEntity[]): string => {
		let out = "", position = start, index = 0;
		while (index < list.length) {
			const e = list[index]!;
			if (e.offset < position) { index++; continue; }
			const entityEnd = Math.min(e.offset + e.length, end);
			const children = list.filter((x, k) => k > index && x.offset >= e.offset && x.offset < entityEnd);
			out += input.text.slice(position, e.offset);
			const inner = e.type === "pre" || e.type === "code" ? input.text.slice(e.offset, entityEnd) : render(e.offset, entityEnd, children);
			out += wrapEntity(e, inner);
			position = entityEnd;
			index = list.indexOf(children.at(-1) ?? e) + 1;
		}
		return out + input.text.slice(position, end);
	};
	return render(0, input.text.length, entities);
}

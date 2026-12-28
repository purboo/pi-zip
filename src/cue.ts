// A retrieval cue, not automatic playback. Never copy old messages, matches, or model
// summaries into a new prompt. Only name lexical anchors already in the current question.
import { RECALL_TOOL } from "./placeholder.ts";
import { SUMMARY_HARD_CHARS, SUMMARY_MARK } from "./summary.ts";
import { type Any, textOf } from "./util.ts";

const CUE = "pi-zip/history-cue";
const FILLER = new Set("the and for what when who which where how why was were are did does can could should would our your you this that with from have has had now before about tell please again last earlier previous latest current recall remember already still use give using".split(" "));
const HAN = /[\u3400-\u9fff]/u;

/** Require a real question and distinctive adjacent terms. A single long word
 * qualifies only for an explicitly retrospective question. No project dictionary. */
function anchors(prompt: string) {
	const result = new Set<string>();
	const retrospective = /\b(?:earlier|previous(?:ly)?|before|remember|recall|agreed)\b|\u4e4b\u524d|\u4e0a\u6b21|\u8fd8\u8bb0\u5f97/i.test(prompt);
	if (!retrospective && !/[?\uff1f]/u.test(prompt)) return [];
	const tokens = prompt.toLowerCase().match(/[\u3400-\u9fff]+|[a-z][a-z0-9_-]{2,31}|[^\s]/gu) ?? [];
	let prev = "";
	for (const word of tokens) {
		if (HAN.test(word)) {
			for (let i = 0; i + 4 <= word.length && result.size < 36; i++) result.add(word.slice(i, i + 4));
			prev = "";
		} else if (word.length >= 3 && !FILLER.has(word)) {
			if (prev && prev.length + word.length >= 7) result.add(`${prev} ${word}`);
			if (retrospective && word.length >= 7) result.add(word);
			prev = word;
		} else prev = "";
		if (result.size >= 36) break;
	}
	const keys = [...result].filter(q => q.length <= 40);
	// Do not silently drop scope (e.g. ask for the eastern project, match the western one).
	return keys.some(k => k.includes(" ")) ? keys.filter(k => k.includes(" ") || HAN.test(k)) : keys;
}

/** A bounded, branch-local scan. Never scan tool outputs. Skip live/repeated topics,
 * ambiguous boundaries and incomplete scans rather than guessing what was hidden. */
function missingAnchor(branch: Any[], candidates: string[]) {
	if (branch.length > 16_384) return;
	const edited = new Set<string>();
	let cut: Any;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (!cut && e?.type === "compaction") cut = e;
		if (e?.type === "context_edit") edited.add(e.targetId);
	}
	if (!cut?.firstKeptEntryId || typeof cut.summary !== "string" || cut.summary.length > SUMMARY_HARD_CHARS || !cut.summary.startsWith(SUMMARY_MARK + "\n")) return;
	const boundary = branch.findIndex(e => e?.id === cut.firstKeptEntryId);
	if (boundary <= 0 || branch.indexOf(cut) <= boundary) return;
	const summary = cut.summary.toLowerCase();
	const keys = candidates.filter(q => !summary.includes(q));
	if (!keys.length) return;
	// English anchors contain only [a-z0-9_ -]; punctuation never enters a pattern.
	const boundaries = keys.map(q => HAN.test(q) ? null : new RegExp(`(?:^|[^a-z0-9_-])${q}(?![a-z0-9_-])`));
	let budget = 128_000;
	const counts = new Map<string, number>();
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		// One cue per visible tail, even across restarts. No in-memory branch state.
		if (i >= boundary && e?.type === "custom_message" && e.customType === CUE) return;
		if (e?.type !== "message" || e.message?.role !== "user" || !e.id || edited.has(e.id)) continue;
		const text = textOf(e.message.content);
		if ((budget -= text.length) < 0) return;
		const lower = text.toLowerCase();
		for (let j = 0; j < keys.length; j++) {
			const key = keys[j];
			if (!lower.includes(key) || (boundaries[j] && !boundaries[j]!.test(lower))) continue;
			// A newer mention might be a correction. Do not nudge if the topic is live.
			counts.set(key, i >= boundary ? Infinity : (counts.get(key) ?? 0) + 1);
		}
	}
	// Prefer the most specific anchor. Extremely common phrases are unhelpful.
	return keys.filter(k => counts.has(k) && counts.get(k)! <= 24).sort((a, b) => b.length - a.length)[0];
}

export function historyCue(event: Any, ctx: Any, tools: () => string[]) {
	try {
		if (event?.messageType !== "user" || typeof event.prompt !== "string" || event.images?.length || event.prompt.length > 512) return;
		const candidates = anchors(event.prompt);
		if (!candidates.length || !tools().includes(RECALL_TOOL)) return;
		const usage = ctx.getContextUsage?.();
		if (usage?.percent >= 90) return;
		const query = missingAnchor(ctx.sessionManager.getBranch(), candidates);
		if (!query) return;
		return { message: {
			customType: CUE, display: false,
			content: `[Earlier context may be missing. Use ${RECALL_TOOL}({requests:${JSON.stringify(query)}}) for user updates OR dialogue for prior answers.]`,
		} };
	} catch { return; } // never block the prompt on an optional hint
}

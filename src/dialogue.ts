// Branch-local, on-demand search for a SINGLE topic. No persisted index and no model calls.
// A question can identify a terse reply, never prove it. Keep both speakers explicit.
import { type Any, safeSlice, textOf } from './util.ts';

const MAX_PAIRS = 4096;
const MAX_CHARS = 1_500_000;
const MAX_QUERY = 256, MAX_KEYS = 8, MAX_TERMS = 48;
const HAN = /\p{Script=Han}/u;
const TOKEN = /\p{Script=Han}+|(?:(?!\p{Script=Han})[\p{L}\p{N}_])+/gu;

// Offsets are in the original UTF-16 string, even for characters that grow on lowercasing.
function tokens(text: string, visit: (term: string, at: number, end: number) => void) {
	for (const match of text.matchAll(TOKEN)) {
		const word = match[0];
		if (!HAN.test(word)) { visit(word.toLowerCase(), match.index, match.index + word.length); continue; }
		let prev = '', at = match.index;
		for (const ch of word) {
			if (prev) visit(prev + ch, at - prev.length, at + ch.length);
			prev = ch;
			at += ch.length;
		}
	}
}

type Field = { text: string; length: number; counts: number[]; positions: number[] };
type Pair = { turn: number; question: Field; reply: Field; literal: boolean; score: number };
export type DialogueStats = { scanned: number; limited: boolean; candidates: number; keys: number; shortened?: true; ignoredTool?: true; skippedGrep?: true };

// Tool input can include a pasted paragraph. Look one code point past the cap
// so a clipped identifier or number never becomes a different search term.
// Keep the ranker strict: a prefix with no usable term must not run a search.
export function fitDialogueQuery(query: string): string {
	const head = safeSlice(query, 0, MAX_QUERY + 2).split('|', MAX_KEYS).join('|');
	const seen = new Set<string>();
	let end = 0, full = false;
	tokens(head, (term, _, until) => {
		if (full) return;
		if (until > MAX_QUERY || (seen.size === MAX_TERMS && !seen.has(term))) {
			full = true;
			return;
		}
		seen.add(term);
		end = until;
	});
	if (!full && head.length <= MAX_QUERY) return head;
	return head.slice(0, end);
}

// Only a completed exchange on this branch. Never stitch an answer across a second
// user, a compaction, another answer, an edit of either speaker or a failed run.
// Tool traffic between the two speakers carries no searchable content.
function exchanges(branch: Any[], add: (q: string, a: string, turn: number) => void) {
	const edited = new Set<string>();
	let turn = 0;
	for (const e of branch) {
		if (e?.type === 'context_edit') edited.add(e.targetId);
		if (e?.type === 'message' && e.message?.role === 'user') turn++;
	}
	const current = turn;
	let answer: Any, ambiguous = false, scanned = 0, left = MAX_CHARS;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e?.type === 'compaction' || e?.type === 'branch_summary') { answer = undefined; ambiguous = false; continue; }
		if (e?.type !== 'message') continue;
		const m = e.message;
		if (m?.role === 'user') {
			const n = turn--, a = answer, skip = ambiguous;
			answer = undefined;
			ambiguous = false;
			if (n === current || skip || !a || !e.id || edited.has(e.id)) continue;
			if (scanned === MAX_PAIRS) return { scanned, limited: true };
			const q = textOf(m.content), reply = textOf(a.content);
			if ((left -= q.length + reply.length) < 0) return { scanned, limited: true };
			if (!q || !reply) continue;
			add(q, reply, n);
			scanned++;
		} else if (m?.role === 'assistant' && m.stopReason === 'stop' && e.id && !edited.has(e.id)) {
			if (answer) ambiguous = true;
			answer = m;
		} else if (m?.role !== 'toolResult' && !(m?.role === 'assistant' && m.stopReason === 'toolUse')) {
			ambiguous = true;
		}
	}
	return { scanned, limited: false };
}

// Keep query-term postings only for the duration of this call. BM25 with each
// speaker's own length norm; per term take the stronger signal, discounting the
// assistant by 75%. An answer repeating a prompt is not independent support.
export function dialogueCandidates(branch: Any[], query: string) {
	if (query.length > MAX_QUERY) throw Error('Use a shorter dialogue topic (up to 256 characters).');
	const keys = query.split('|').map(k => k.trim());
	if (keys.length > MAX_KEYS || keys.some(k => !/[\p{L}\p{N}]/u.test(k))) throw Error('Use 1-8 short keys separated by | (up to 256 characters) for one dialogue topic.');
	// A key with just one Han character needs literal notes, not a fuzzy single-character search.
	const slots = new Map<string, number>();
	const add = (term: string) => { if (!slots.has(term)) slots.set(term, slots.size); };
	tokens(keys[0], add);
	const primarySize = slots.size;
	for (const key of keys.slice(1)) tokens(key, add);
	if (!slots.size || slots.size > MAX_TERMS) throw Error('Use 1-48 words or Han bigrams for dialogue.');
	const primary = keys[0].toLowerCase();
	const df = Array<number>(slots.size).fill(0);
	const pairs: Pair[] = [];
	let questions = 0, replies = 0;
	function field(text: string): Field {
		const counts = df.map(() => 0), positions = df.map(() => -1);
		let length = 0;
		tokens(text, (term, at) => {
			length++;
			const i = slots.get(term);
			if (i === undefined) return;
			if (counts[i]++ === 0) positions[i] = at;
		});
		return { text, length, counts, positions };
	}
	const scan = exchanges(branch, (q, a, turn) => {
		const question = field(q), reply = field(a);
		questions += question.length;
		replies += reply.length;
		let hit = false;
		for (let i = 0; i < df.length; i++) if (question.counts[i] || reply.counts[i]) { df[i]++; hit = true; }
		if (hit) {
			const literal = primarySize > 0 && reply.counts.slice(0, primarySize).every(Boolean) && a.toLowerCase().includes(primary);
			pairs.push({ turn, question, reply, literal, score: 0 });
		}
	});
	const idf = df.map(n => Math.log((scan.scanned + 1) / (n + 0.5)));
	function tf(f: Field, i: number, total: number) {
		const n = f.counts[i];
		return n / (n + 1.2 * (0.25 + 0.75 * f.length * scan.scanned / (total || 1)));
	}
	for (const p of pairs) {
		for (let i = 0; i < df.length; i++) p.score += idf[i] * Math.max(tf(p.question, i, questions), 0.25 * tf(p.reply, i, replies));
	}
	const best = [...pairs].sort((a, b) => b.score - a.score || b.turn - a.turn);
	const selected = new Set(best.slice(0, 1));
	const literal = pairs.find(p => p.literal);
	if (literal) selected.add(literal);
	// Challenge an old hit with the newest exchange sharing its most distinctive
	// anchor. Include a question-side witness even if a literal hit is newer.
	const basis = literal ?? best[0];
	if (basis) {
		let anchor = -1;
		for (let i = 0; i < df.length; i++) {
			if (i === primarySize && anchor >= 0) break;
			if ((basis.question.counts[i] || basis.reply.counts[i]) && (anchor < 0 || df[i] < df[anchor])) anchor = i;
		}
		const newer = pairs.find(p => p.turn > basis.turn && (p.question.counts[anchor] || p.reply.counts[anchor]));
		if (newer) selected.add(newer);
		if (selected.size < 3) {
			const other = best.find(p => !selected.has(p) && p.question.counts.some(Boolean));
			if (other) selected.add(other);
		}
		for (const p of best) { if (selected.size === 3) break; selected.add(p); }
	}
	function excerpt(f: Field, limit: number) {
		if (f.text.length <= limit) return f.text;
		let pos = 0, weight = -1;
		for (const [i, at] of f.positions.entries()) if (at >= 0 && idf[i] > weight) { pos = at; weight = idf[i]; }
		const from = Math.min(Math.max(0, pos - Math.floor(limit / 3)), f.text.length - limit);
		return { excerpt: safeSlice(f.text, from, from + limit) };
	}
	const lines = [...selected].sort((a, b) => b.turn - a.turn).map(p => JSON.stringify({
		turn: p.turn, user: excerpt(p.question, 144), assistant: excerpt(p.reply, 288),
	}));
	const stats: DialogueStats = { ...scan, keys: keys.length, candidates: lines.length };
	return { body: lines.join('\n'), stats };
}

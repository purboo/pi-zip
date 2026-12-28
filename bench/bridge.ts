// Research only. Stateless BM25 ablations over adjacent messages, not a production lookup.
// Pairs carry one owner per message. No tool results, labels or answers enter the index.
export type Exchange = { user: string; assistant: string };
export type Side = keyof Exchange;
export type Ranker = 'user' | 'assistant' | 'together' | 'max' | 'user75' | 'assistant75' | 'cover';
type Posting = { size: number; tf: number[] };

// Preserve identifiers, including their digits; use overlapping Han bigrams without a dictionary.
function* words(s: string) {
	for (const [w] of s.toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}_]+/gu)) {
		if (!/\p{Script=Han}/u.test(w)) { yield w; continue; }
		// Mixed identifiers can also start with a digit or a non-Han letter.
		for (const [part] of w.matchAll(/\p{Script=Han}+|[^\p{Script=Han}]+/gu)) {
			if (!/\p{Script=Han}/u.test(part)) { yield part; continue; }
			const letters = [...part];
			for (let i = 1; i < letters.length; i++) yield letters[i - 1] + letters[i];
		}
	}
}

export function indexOfQuestion(rows: Exchange[], question: string) {
	const terms = [...new Set(words(question))];
	const slots = new Map(terms.map((term, i) => [term, i]));
	function post(s: string): Posting {
		let size = 0;
		const tf: number[] = terms.map(() => 0);
		for (const w of words(s)) {
			size++;
			const i = slots.get(w);
			if (i !== undefined) tf[i]++;
		}
		return { size, tf };
	}
	const postings = rows.map(({ user, assistant }) => {
		const u = post(user), a = post(assistant);
		return { user: u, assistant: a, together: { size: u.size + a.size, tf: u.tf.map((f, i) => f + a.tf[i]) } };
	});
	const n = rows.length;
	function field(side: Side | 'together') {
		const docs = postings.map(p => p[side]);
		const avg = docs.reduce((sum, p) => sum + p.size, 0) / n || 1;
		const idf = terms.map((_, i) => Math.log((n + 1) / (0.5 + docs.filter(p => p.tf[i]).length)));
		return { avg, idf };
	}
	const fields = { user: field('user'), assistant: field('assistant'), together: field('together') };
	// Same k1 and b for every arm, no terms learnt on the evaluation set.
	function weight(doc: Posting, mean: number, i: number) {
		const f = doc.tf[i];
		return f * 2.2 / (f + 1.2 * (0.25 + 0.75 * doc.size / mean));
	}
	function rank(mode: Ranker) {
		const base = mode === 'user' || mode === 'assistant';
		const idf = fields[base ? mode : 'together'].idf;
		const scored = postings.map((p, idx) => {
			let score = 0;
			const weights = mode === 'cover' ? terms.map(() => 0) : [];
			for (let i = 0; i < terms.length; i++) {
				if (!p.together.tf[i]) continue;
				if (mode === 'user' || mode === 'assistant' || mode === 'together') {
					score += idf[i] * weight(p[mode], fields[mode].avg, i);
				} else {
					const u = weight(p.user, fields.user.avg, i), a = weight(p.assistant, fields.assistant.avg, i);
					const w = idf[i] * Math.max(u * (mode === 'assistant75' ? 0.25 : 1), a * (mode === 'user75' || mode === 'cover' ? 0.25 : 1));
					if (mode === 'cover') weights[i] = w;
					score += w;
				}
			}
			return { idx, score, weights };
		}).filter(r => r.score > 0);
		const byScore = (a: typeof scored[number], b: typeof scored[number]) => b.score - a.score || b.idx - a.idx;
		if (mode !== 'cover') return scored.sort(byScore);
		// Greedily diversify just the first five hits. Reduce marginal value of repeated terms;
		// the remainder is left in relevance order, not a ranking of subsequent marginals.
		const count = terms.map(() => 0), head = [];
		while (head.length < 5 && scored.length) {
			const next = scored.map(r => ({ ...r, score: r.weights.reduce((s, w, i) => s + w / (1 + count[i]), 0) })).sort(byScore)[0];
			for (const [i, w] of next.weights.entries()) if (w) count[i]++;
			scored.splice(scored.findIndex(r => r.idx === next.idx), 1);
			head.push(next);
		}
		return [...head, ...scored.sort(byScore)];
	}
	return { rank, terms, postings, fields };
}

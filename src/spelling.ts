// A miss may suggest a spelling variant, but must never change what counts as a
// match. Only ordinary words qualify: no fuzzing numbers, paths, IDs or versions.
function nearbyWord(a: string, b: string, anchored: boolean): boolean {
	if (a.length < 6 || b.length < 6 || a[0] !== b[0] || a[1] !== b[1]) return false;
	let n = 2;
	while (n < a.length && a[n] === b[n]) n++;
	const longest = Math.max(a.length, b.length);
	// A shared stem alone is too weak; require another exact keyword on the same line.
	if (anchored && n >= 6 && longest - n <= 3 && n * 3 >= longest * 2) return true;
	if (longest < 7 || Math.abs(a.length - b.length) > 1 || a.at(-1) !== b.at(-1)) return false;
	return a.slice(n + Number(a.length >= b.length)) === b.slice(n + Number(b.length >= a.length));
}

/** Lazily shared for all queries in one batch, never cached across messages or branches. */
export type SpellingRow = { words?: string[] };

/** An auditable lead after a literal miss. No dictionaries, expanded query syntax or model. */
export function spellingLead(terms: string[], lower: string, row: SpellingRow): string | undefined {
	if (lower.length > 512 || terms.length > 4) return;
	if (terms.length === 1 && !terms[0].includes("-") && (terms[0].length < 6 || !lower.includes(terms[0].slice(0, 2)))) return;
	if (!terms.every(t => /^[a-z]{3,32}(?:-[a-z]{3,32})?$/.test(t))) return;
	const words = row.words ??= (lower.match(/[\p{L}\p{N}_./-]+/gu) ?? [])
		.map(w => w.replace(/[.]$/, "")).filter(w => /^[a-z]{3,32}(?:-[a-z]{3,32})?$/.test(w)).flatMap(w => w.split("-"));
	if (!words.length) return;
	const parts = terms.flatMap(t => t.split("-"));
	const missing = parts.filter(t => !words.includes(t));
	if (!missing.length && parts.length > terms.length) return words.find(w => parts.includes(w));
	if (missing.length !== 1 || parts.length !== terms.length) return;
	return words.find(w => !parts.includes(w) && nearbyWord(missing[0], w, terms.length > 1));
}

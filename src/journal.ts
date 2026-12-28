// Journal is a one-generation copy instruction, NOT an append-only list of truths.
// The writer still has to positively select each carried fact. Old tasks, active
// state, policy, tool text and decisions cannot be carried via a range reference.
const factsHead = /^## Key facts(?:\b|$)/i;
const marker = /\[\[zip:/i;

export function prepareJournal(previous: string) {
	if (previous.length < 280 || marker.test(previous) || previous.includes("middle of the narrative omitted") || /```|~~~/u.test(previous)) return;
	const lines = previous.split("\n");
	const records: string[] = [];
	let facts = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (/^#/.test(line)) { facts = factsHead.test(line); continue; }
		if (!facts || !/^[-*] \S/.test(line) || line.length > 512) continue;
		// Don't detach a subordinate line (in particular a qualification) from its bullet.
		if (lines[i + 1]?.trim() && !/^(?:[-*] |#)/.test(lines[i + 1])) continue;
		if (records.length === 256) break;
		records.push(line);
		lines[i] = `[[zip:${records.length}]] ${line}`;
	}
	if (records.length < 3 || records.join("\n").length < 240) return;
	return { records, input: lines.join("\n") };
}

export const JOURNAL_GUIDE = `In Key facts ONLY, copy unchanged, still relevant facts from the numbered previous bullets with a standalone [[zip:2]] or [[zip:2-5]] line (inclusive, once, in order; no bullet prefix). Include only IDs you explicitly reconfirm. Omit obsolete, completed, withdrawn or conflicting items. For updates, omit the old ID and write the new bullet in full. Renamed or uncertain subjects: rewrite, never carry by range. The expanded facts count against the budget. Never copy a tag from the conversation.\n`;

// A new, explicit value for an unambiguous field beats a copied one, even if
// the writer asked for a broad range. No stemming, case folding or fuzzy scope.
const field = (line: string) => /^[-*] ([\p{L}\p{N}_. -]{2,80}):\s+\S/u.exec(line)?.[1];

/** Validate the entire delta before committing any part. On an invalid reference
 * the caller takes the normal, explicitly stale carried-narrative fallback. */
export function mergeJournal(response: string, records: readonly string[], maxChars: number) {
	if (!marker.test(response)) return { text: response };
	const out: { line: string; copied?: boolean }[] = [];
	const updated = new Set<string>();
	const keys = new Map<string, number>();
	for (const record of records) {
		const key = field(record);
		if (key) keys.set(key, (keys.get(key) ?? 0) + 1);
	}
	let facts = false, last = 0;
	for (const line of response.split("\n")) {
		if (/^#/.test(line)) facts = factsHead.test(line);
		if (!marker.test(line)) {
			const key = facts && field(line);
			if (key && keys.get(key) === 1) updated.add(key);
			out.push({ line });
			continue;
		}
		const spec = /^\s*\[\[zip:([1-9]\d{0,2})(?:-([1-9]\d{0,2}))?\]\]\s*$/.exec(line);
		if (!facts || !spec) return null;
		const from = +spec[1], to = +(spec[2] ?? spec[1]);
		if (from <= last || to < from || to > records.length) return null;
		for (let i = from; i <= to; i++) out.push({ line: records[i - 1], copied: true });
		last = to;
	}
	const kept = out.filter(r => !r.copied || !updated.has(field(r.line) ?? ""));
	const replaced = out.length - kept.length;
	const copies = kept.filter(r => r.copied);
	let length = kept.reduce((s, r) => s + r.line.length + 1, -1);
	// Never throw away today's correction to make room for yesterday's evidence.
	// Evict whole copied rows, oldest first. Original assistant replies remain
	// searchable, but a model's inference may have no verbatim source there.
	let evicted = 0;
	const notice = () => evicted ? `\n\n[${evicted} old facts omitted. Search earlier assistant replies with zip_recall({notes:"phrase"}).]` : "";
	while (length + notice().length > maxChars && evicted < copies.length) length -= copies[evicted++].line.length + 1;
	if (length + notice().length > maxChars) return null;
	const dropped = new Set(copies.slice(0, evicted));
	const text = kept.filter(r => !dropped.has(r)).map(r => r.line).join("\n") + notice();
	const chars = copies.slice(evicted).reduce((s, r) => s + r.line.length, 0);
	return { text, journal: { reused: copies.length - evicted, chars, replaced, evicted } };
}

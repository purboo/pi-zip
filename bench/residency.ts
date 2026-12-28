// Research only. Terminal views of a completed summary, NOT the wire format passed to
// buildCut. In particular a page is not a new tool or a second source of truth.
import { B_NARR_CHARS, handleRowsOf, parseSummary, SUMMARY_HARD_CHARS, SUMMARY_MARK } from "../src/summary.ts";

export const variants = ["full", "dense", "hot", "landmarks", "atlas"] as const;
export type Variant = typeof variants[number];
const directory = /^## (?:Files touched|Commands run|Other tool calls|Folded outputs|Handle index|Entity handle directory)\b/;
const cold = /^## (?:Folded outputs|Handle index|Entity handle directory)\b/;
const users = /^## User requests\b/;
const section = /(?=^## )/m;
type Row = ReturnType<typeof handleRowsOf>[number];

// Compress a *contiguous* run of periodic templates only when the observed
// ordinal and the single variable in each template advance exactly as advertised.
// No normalization of unchanging numbers, indentation, quote status or whitespace.
const linePattern = /^(\d+)\. ([^\d\n{}]*)([1-9]\d{0,7})([^\d\n{}]*)$/;
export function packRequests(text: string) {
	const lines = text.split("\n");
	const parsed = lines.map(l => linePattern.exec(l));
	const out: string[] = [];
	for (let i = 0; i < lines.length;) {
		let best = "", length = 0, saving = 0;
		const start = parsed[i];
		if (start && Number.isSafeInteger(+start[1]) && String(+start[1]) === start[1]) {
			for (let width = 1; width <= 12 && i + width * 4 <= lines.length; width++) {
				let j = i;
				for (; j < lines.length; j++) {
					const row = parsed[j], ref = parsed[i + (j - i) % width];
					if (!row || !ref || row[2] !== ref[2] || row[4] !== ref[4] || row[1] !== String(+start[1] + j - i)
						|| +row[3] !== +ref[3] + Math.floor((j - i) / width)) break;
				}
				const repeats = Math.floor((j - i) / width);
				if (repeats < 4) continue;
				const n = repeats * width;
				const block = [`[Requests ${start[1]}..${parsed[i + n - 1]![1]}: repeat these ${width} lines in order for i=0..${repeats - 1}]`,
					...parsed.slice(i, i + width).map(m => `  ${m![2]}{${m![3]}+i}${m![4]}`)].join("\n");
				const delta = lines.slice(i, i + n).join("\n").length - block.length;
				if (delta > saving) { best = block; length = n; saving = delta; }
			}
		}
		if (!length) out.push(lines[i++]);
		else { out.push(best); i += length; }
	}
	return out.join("\n");
}

// A reference decoder for tests, not a parser for arbitrary session data.
export function unpackRequests(text: string) {
	const lines = text.split("\n"), out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		const m = /^\[Requests (\d+)\.\.(\d+): repeat these (\d+) lines in order for i=0\.\.(\d+)\]$/.exec(lines[i]);
		if (!m) { out.push(lines[i]); continue; }
		const width = +m[3], repeats = +m[4] + 1;
		if (width < 1 || width > 12 || repeats * width > 4096 || +m[1] + repeats * width - 1 !== +m[2]) throw Error("bad range");
		for (let j = 0; j < width * repeats; j++) {
			const row = lines[i + 1 + j % width].slice(2).replace(/\{(\d+)\+i\}/, (_, v) => String(+v + Math.floor(j / width)));
			out.push(`${+m[1] + j}. ${row}`);
		}
		i += width;
	}
	return out.join("\n");
}

// Thin *only* repetitive numbered read paths. Always retain unusual paths, the
// two latest rows per family and non-read operations. Selection sees no queries.
function landmarks(rows: Row[]) {
	const keep = new Set<string>(), counts = new Map<string, number>();
	for (const row of rows.toReversed()) {
		if (row.tool !== "read" || !/\d/.test(row.args)) { keep.add(row.handle); continue; }
		const key = row.args.replace(/\d+/g, "#");
		const rank = (counts.get(key) ?? 0) + 1;
		counts.set(key, rank);
		if (rank <= 2) keep.add(row.handle);
	}
	return keep;
}

// Preserve the original rows for ambiguous labels with timestamps or hints:
// dropping them would turn distinctly named links into an unexplained ID list.
// This deliberately does not claim to preserve every *unique* result's hint.
function disambiguators(removed: string[], all: Row[]) {
	const label = (r: Row) => JSON.stringify([r.tool, r.args]);
	const first = new Map<string, string>(), ambiguous = new Set<string>();
	for (const r of all) {
		const key = label(r);
		if (first.has(key) && first.get(key) !== r.handle) ambiguous.add(key);
		first.set(key, r.handle);
	}
	const selected: string[] = [];
	const ids = new Set<string>();
	for (const part of removed) {
		if (!/^## (?:Folded outputs|Handle index)/.test(part)) continue;
		const [header, ...lines] = part.split("\n");
		for (const line of lines) {
			const [r] = handleRowsOf(`${header}\n${line}`);
			// A folded hint may itself cite another result that has fallen out of the
			// directory. Preserve those rows even if the outer tool label is unique.
			const crossReference = r && (line.match(/\b[0-9][0-9a-z]{9}\b/g) ?? []).some(h => h !== r.handle);
			if (!r || (!crossReference && !(ambiguous.has(label(r)) && (r.when || r.hint)))) continue;
			selected.push(line); ids.add(r.handle);
		}
	}
	return { selected, ids };
}

function entries(rows: Row[]) {
	const groups = new Map<string, string[]>();
	for (const r of rows) {
		const key = `${r.tool} ${r.args}`.trimEnd();
		const list = groups.get(key) ?? [];
		list.push(r.handle);
		groups.set(key, list);
	}
	return [...groups].map(([name, ids]) => `${name}: ${ids.join(" ")}`);
}

// Counterfactual terminal renderer for append-only *synthetic* facts. It reads
// the actual emitted fresh narratives in sequence, not a list of expected facts.
// A delta must not be treated as an active policy. Never use this on live data.
export function journal(cuts: string[], cap = B_NARR_CHARS) {
	const chunks: string[] = [];
	let dropped = 0, view = "";
	for (const [i, cut] of cuts.entries()) {
		const parsed = parseSummary(cut);
		const body = parsed.narrative[0];
		const marker = `## Narrative (model-written)\n${body}`;
		if (!body || parsed.narrative.length !== 1 || !cut.includes(marker)) throw Error("expected a fresh, single narrative");
		chunks.push(`[${i + 1}] ${body}`);
		const title = () => `## Historical notes (oldest first, may be stale; ${dropped} earlier blocks omitted)\n`;
		const budget = Math.min(cap, SUMMARY_HARD_CHARS - cut.length + marker.length);
		while (chunks.length && title().length + chunks.join("\n").length > budget) {
			chunks.shift(); dropped++;
		}
		const replacement = title() + chunks.join("\n");
		if (replacement.length > budget) throw Error("no room for journal header");
		view = cut.replace(marker, () => replacement);
	}
	return { view, dropped };
}

export function project(text: string, variant: Variant) {
	const parts = text.split(section);
	const all = handleRowsOf(text);
	const original = new Set(all.map(r => r.handle));
	const unchanged = { view: text, page: "", ids: original };
	if (variant === "full" || !text.startsWith(SUMMARY_MARK + "\n") || !text.includes("zip_recall")) return unchanged;
	const sparse = variant === "landmarks", atlas = variant === "atlas";
	const removed = parts.filter(s => cold.test(s) || (sparse && s.startsWith("## Files touched")));
	if (!removed.length) return unchanged;
	const hot = parts.filter(s => !removed.includes(s));
	const ids = new Set(hot.flatMap(s => directory.test(s) ? handleRowsOf(s).map(r => r.handle) : []));
	// Most recent table first, then the index and finally the entity history.
	const groups = removed.map(s => ({ s, rows: handleRowsOf(s) }));
	const rows = groups.flatMap(({ s, rows }) => s.startsWith("## Folded outputs") ? rows.toReversed() : [])
		.concat(groups.flatMap(({ s, rows }) => s.startsWith("## Files touched") ? rows.toReversed() : []),
			groups.flatMap(({ s, rows }) => /^## (?:Handle index|Entity handle directory)/.test(s) ? rows : []));
	const detail = atlas ? disambiguators(removed, all) : { selected: [], ids: new Set<string>() };
	for (const id of detail.ids) ids.add(id);
	const retain = sparse ? landmarks(rows.toReversed()) : null;
	const extra: Row[] = [];
	for (const row of rows) {
		if (ids.has(row.handle) || (retain && !retain.has(row.handle)) || (variant === "hot" && extra.length === 4)) continue;
		ids.add(row.handle); extra.push(row);
	}
	const out = hot.map(s => (sparse || atlas) && users.test(s) ? packRequests(s) : s).join("");
	const missing = original.size - ids.size;
	const lines = [...detail.selected, ...entries(extra)];
	const view = out.trimEnd() + (lines.length || missing ? `\n## Output directory (abridged; ${missing} links off page)\n${lines.join("\n")}` : "");
	// Charge *all* original removed sections, including partially duplicated rows,
	// once on first lost hit. It is not a simulation of autonomous tool use.
	return view.length >= text.length ? unchanged : { view, ids, page: removed.join("") };
}

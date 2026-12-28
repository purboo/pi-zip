// Atlas keeps the complete merge input in the compaction's details, not in another
// session or a cache. Only deterministic directory sections are eligible. The wire
// text is still an ordinary, standalone pi-zip summary, even on an older reader.
import { createHash } from "node:crypto";

export interface Atlas {
	v: 1;
	at: number;
	width: number;
	tail: number;
	directory: string;
	table: string;
	stamp: string;
}

type Row = { handle: string; tool: string; args: string; when?: string; hint?: string };
type Reader = (s: string) => Row[];
const stamp = (view: string, a: Omit<Atlas, "stamp">) => createHash("sha256")
	.update(JSON.stringify([view, a.at, a.width, a.tail, a.directory, a.table])).digest("hex");

// A copied footer, edited summary or partially written record must not splice a
// different directory into this branch. The checksum detects drift, not authorship.
export function expandAtlas(view: string, a: Atlas | undefined, cap: number) {
	if (a?.v !== 1 || typeof a.directory !== "string" || typeof a.table !== "string" || view.length > cap
		|| !Number.isSafeInteger(a.at) || !Number.isSafeInteger(a.width) || !Number.isSafeInteger(a.tail)
		|| a.at < 1 || a.width < 0 || a.tail < 0 || a.at + a.width + a.tail > view.length
		|| view.length - a.width - a.tail + a.directory.length + a.table.length > cap || stamp(view, a) !== a.stamp) return view;
	return view.slice(0, a.at) + a.directory + view.slice(a.at + a.width, view.length - a.tail) + a.table;
}

/** The caller supplies the exact generated boundaries. Never locate a directory by
 * scanning arbitrary user text or sections from a model. Preserve all distinct
 * (tool, handle) links and keep disambiguators for look-alike runs. A file row
 * or command already identifying an output is preferred to a second clipped label. */
export function renderAtlas(text: string, at: number, skeletonEnd: number, table: string, read: Reader): { text: string; atlas?: Atlas } {
	const directory = text.slice(at, skeletonEnd);
	if (directory.length + table.length < 800 || !text.endsWith(table)) return { text };
	const prefix = text.slice(0, at);
	const data = text.slice(skeletonEnd, text.length - table.length);
	const hot = read(prefix);
	const label = (r: Row) => JSON.stringify([r.tool, r.args]);
	const key = (r: Row) => `${r.handle}:${r.tool}`;
	const seen = new Set(hot.map(key));
	const first = new Map<string, string>(), ambiguous = new Set<string>();
	const all = [...hot, ...read(directory), ...read(table)];
	for (const r of all) {
		const k = label(r);
		if (first.has(k) && first.get(k) !== r.handle) ambiguous.add(k);
		first.set(k, r.handle);
	}
	const parts: string[] = [];
	let footer = "";
	for (const part of (directory + table).split(/\n(?=## )/)) {
		if (!part) continue;
		const [head, ...rows] = part.split("\n");
		if (head.startsWith("## Entity handle directory")) { parts.push(part); continue; }
		const folded = head.startsWith("## Folded outputs");
		if (!folded && !head.startsWith("## Handle index")) return { text };
		const out: string[] = [];
		for (const [i, line] of rows.entries()) {
			const [r] = read(`${head}\n${line}`);
			// Preserve omission counts, unusual syntax, references inside hints, and
			// the newest two outputs. Preserve failures and test counts even when
			// another section also names the handle. Sliced reads need their offsets.
			// Turn ordinals restart at each cut: a label without a date needs its
			// original hint to distinguish the same operation across generations.
			if (!r || ambiguous.has(label(r)) || r.when?.startsWith("turn ") || (folded && (i >= rows.length - 2 || / · (?:exit [1-9]|timed out|aborted|error|[^·]*\d+ (?:passed|failed))/.test(line)
				|| (r.tool === "read" && /\b(?:offset|limit)=/.test(r.args))))
				|| (line.match(/\b[0-9][0-9a-z]{9}\b/g) ?? []).some(h => h !== r.handle)) {
				out.push(line);
			} else if (!seen.has(key(r))) {
				out.push(`- ${r.handle} · ${r.tool}${r.args ? " " + r.args : ""}`);
			}
			if (r) seen.add(key(r));
		}
		if (folded) footer = "\n## Folded outputs (abridged; see files above)\n" + out.join("\n");
		else if (out.length) parts.push(["## Handle index (older outputs, newest first)", ...out].join("\n"));
	}
	const replacement = parts.length ? "\n" + parts.join("\n") : "";
	if (replacement.length + footer.length + 256 > directory.length + table.length) return { text };
	const after = new Set([...hot, ...read(replacement), ...read(footer)].map(key));
	if (all.some(r => !after.has(key(r)))) return { text };
	const view = prefix + replacement + data + footer;
	const patch = { v: 1 as const, at, width: replacement.length, tail: footer.length, directory, table };
	return { text: view, atlas: { ...patch, stamp: stamp(view, patch) } };
}

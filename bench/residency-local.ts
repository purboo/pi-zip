// Opt-in, aggregate-only local trace replay. No model, network service, remote
// session, clipboard or parent file access. Does not emit paths, prompts or IDs.
import { readdirSync, createReadStream } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { handleRowsOf, SUMMARY_HARD_CHARS, SUMMARY_MARK } from "../src/summary.ts";
import { renderAtlas, expandAtlas } from "../src/atlas.ts";
import { variants, project } from "./residency.ts";
import { meter } from "./token-meter.ts";

type Epoch = { date: string; summary: string; requested: string[]; grep: number; calls: number };
export async function collect(root: string, since: string) {
	const epochs = new Map<string, Epoch>();
	const calls = new Set<string>();
	for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
		if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
		const active = new Map<string, Epoch>();
		const input = createReadStream(join(file.parentPath, file.name));
		for await (const line of createInterface({ input })) {
			let e;
			try { e = JSON.parse(line); } catch { continue; }
			if (!e?.id) continue;
			let epoch = active.get(e.parentId);
			if (e.type === "compaction") {
				// A fork may contain a copy of the same history. Charge each original
				// compaction once, union its descendant calls until the next boundary.
				if (typeof e.timestamp !== "string" || e.timestamp < since || typeof e.summary !== "string"
					|| !e.summary.startsWith(SUMMARY_MARK + "\n") || !e.summary.includes("zip_recall")) continue;
				const key = `${e.id}:${e.timestamp}`;
				epoch = epochs.get(key);
				if (!epoch) {
					epoch = { date: e.timestamp.slice(0, 10), summary: e.summary, requested: [], grep: 0, calls: 0 };
					epochs.set(key, epoch);
				}
			}
			if (!epoch) continue;
			active.set(e.id, epoch);
			if (e.message?.role !== "assistant" || !Array.isArray(e.message.content)) continue;
			for (const call of e.message.content) {
				if (call?.type !== "toolCall" || call.name !== "zip_recall" || !call.id || calls.has(call.id)) continue;
				calls.add(call.id);
				const a = call.arguments ?? {};
				const ids = new Set([a.handle, ...(Array.isArray(a.handles) ? a.handles : [])].filter(h => typeof h === "string" && h));
				if (ids.size) { epoch.calls++; epoch.requested.push(...ids); }
				else if (a.grep) epoch.grep++;
			}
		}
	}
	return [...epochs.values()];
}

export function report(epochs: Epoch[]) {
	const counter = meter();
	const rows = epochs.map(e => {
		const full = project(e.summary, "full");
		const probes = e.requested.filter(h => full.ids.has(h));
		// Check the emitted text separately from the parser's own bookkeeping:
		// a hint or a narrative can quote a handle missing from the directory.
		const surface = e.requested.filter(h => /^[0-9a-z]{10}$/.test(h) && e.summary.includes(h));
		return variants.map(v => {
			const p = v === "full" ? full : project(e.summary, v);
			const misses = probes.filter(h => !p.ids.has(h)).length;
			const lost = surface.filter(h => !p.view.includes(h));
			if (lost.some(h => !p.page.includes(h)) || [...p.ids].some(h => !p.view.includes(h))) throw Error("inconsistent link projection");
			const page = misses || lost.length ? p.page : "";
			counter.add(p.view, page);
			return { view: p.view, page, misses, eligible: probes.length, present: surface.length - lost.length, links: p.ids.size };
		});
	});
	const tokens = counter.measure();
	const sum = (fn: (e: Epoch) => number) => epochs.reduce((a, e) => a + fn(e), 0);
	const arms = variants.map((variant, i) => {
		const r = rows.map(a => a[i]);
		const total = (fn: (p: typeof r[number]) => number) => r.reduce((a, p) => a + fn(p), 0);
		const hits = total(p => p.eligible - p.misses);
		const saved = r.map((p, j) => tokens(rows[j][0].view) - tokens(p.view) - tokens(p.page)).sort((a, b) => a - b);
		return { variant, resident: total(p => tokens(p.view)), pages: total(p => tokens(p.page)),
			medianNetSaved: saved[Math.floor(r.length / 2)], worse: saved.filter(s => s < 0).length,
			links: total(p => p.links), hits, surface: total(p => p.present), pageEpochs: r.filter(p => p.page).length };
	});
	return { summaries: rows.length, grepCalls: sum(e => e.grep), directCalls: sum(e => e.calls), requested: sum(e => e.requested.length),
		epochsWithProbes: rows.filter(r => r[0].eligible).length, arms };
}

// Historical summaries predate the exact construction offsets. For this replay
// ONLY, infer unambiguous boundaries. Count all other cases at full size.
export function replayAtlas(epochs: Epoch[]) {
	const counter = meter();
	let before = 0, after = 0, links = 0, changed = 0;
	const pairs = epochs.map(({ summary, requested }) => {
		let view = summary;
		const offset = (re: RegExp) => [...summary.matchAll(re)].map(m => m.index!);
		const narr = offset(/\n## Narrative\b/g), table = offset(/\n## Folded outputs\b/g);
		const index = offset(/\n## (?:Handle index|Entity handle directory)\b/g);
		const start = index[0] ?? narr[0];
		if (summary.length <= SUMMARY_HARD_CHARS && narr.length === 1 && table.length === 1 && start <= narr[0]
			&& narr[0] < table[0] && !summary.includes("## Folded outputs (abridged")) {
			const p = renderAtlas(summary, start, narr[0], summary.slice(table[0]), handleRowsOf);
			if (expandAtlas(p.text, p.atlas, SUMMARY_HARD_CHARS) !== summary) throw Error("non-reversible projection");
			view = p.text;
			if (view !== summary) changed++;
		}
		const ids = new Set(handleRowsOf(summary).map(r => r.handle));
		if ([...ids].some(h => !view.includes(h))) throw Error("link lost");
		links += ids.size;
		for (const h of requested) if (/^[0-9a-z]{10}$/.test(h) && summary.includes(h)) {
			before++; if (view.includes(h)) after++;
		}
		counter.add(summary, view);
		return [summary, view];
	});
	const t = counter.measure();
	return { epochs: epochs.length, changed, links, directBefore: before, directAfter: after,
		tokensBefore: pairs.reduce((n, [s]) => n + t(s), 0), tokensAfter: pairs.reduce((n, [, s]) => n + t(s), 0),
		worse: pairs.filter(([a, b]) => t(b) > t(a)).length };
}

if (import.meta.main) {
	const flag = (s: string) => process.argv.find(a => a.startsWith(`--${s}=`))?.slice(s.length + 3);
	const root = flag("sessions"), since = flag("since"), split = flag("split");
	if (!root || !since) throw Error("Explicit --sessions=DIR --since=YYYY-MM-DD [--split=YYYY-MM-DD] required");
	const epochs = await collect(root, since);
	if (!epochs.length) throw Error("No eligible compactions");
	for (const part of split ? [epochs.filter(e => e.date < split), epochs.filter(e => e.date >= split)] : [epochs]) {
		if (part.length) console.log(JSON.stringify(process.argv.includes("--production") ? replayAtlas(part) : report(part)));
	}
}

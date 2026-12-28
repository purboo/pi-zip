// Offline, synthetic only. Use --bc=PATH for the paired adapter and --out=DIR to
// export terminal policy views for memory-reader.ts. No real sessions read here.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { chain, readRules } from "./memory.ts";
import { fixture, bcSearch, primaryProbes, score, zipSearch as runZip } from "./recovery.ts";
// These are alternative projections of the complete baseline, never of another projection.
const zipSearch = (b: ReturnType<typeof fixture>, q: string[], w?: string | string[]) => runZip(b, q, w, false);
import { journal, project, variants, unpackRequests } from "./residency.ts";
import { meter } from "./token-meter.ts";
import { handleFor } from "../src/placeholder.ts";
import { handleRowsOf } from "../src/summary.ts";

const flag = (s: string) => process.argv.find(a => a.startsWith(`--${s}=`))?.slice(s.length + 3);
const bc = flag("bc"), out = flag("out");
if (out) mkdirSync(out, { recursive: true });
const counter = meter();
const reports: ((size: (s: string) => number) => object)[] = [];
const users = (text: string) => text.split(/(?=^## )/m).find(s => s.startsWith("## User requests"))!;
const { text } = await chain("policy", 100, false);
for (const v of variants) {
	const { view, ids } = project(text, v);
	assert.deepEqual(readRules(view), readRules(text));
	assert.equal(unpackRequests(users(view)), users(text));
	if (out) writeFileSync(join(out, `${v}-policy.txt`), view);
	counter.add(view);
	reports.push(t => ({ scenario: "policy", variant: v, tokens: t(view), receipt: ids.has(handleFor("result7")), links: ids.size }));
}
for (const scenario of ["overflow", "changes", "churn"] as const) {
	const probes = primaryProbes(scenario);
	const qs = probes.map(p => p.query);
	const batches = fixture(scenario);
	const zip = await zipSearch(batches, qs);
	if (scenario === "overflow") {
		const bare = [...new Set(handleRowsOf(zip.view).map(r => r.handle))].join("\n");
		const sections = zip.view.split(/(?=^## )/m);
		counter.add(bare, ...sections);
		reports.push(t => ({ scenario: "breakdown", bareHandleList: t(bare),
			sections: sections.map(s => ({ header: s.split("\n")[0].slice(0, 30), chars: s.length, tokens: t(s) })) }));
	}
	for (const v of variants) {
		const { view, ids, page } = project(zip.view, v);
		assert.equal(unpackRequests(users(view)), users(zip.view));
		assert.ok(handleRowsOf(zip.view).every(r => ids.has(r.handle) || page.includes(r.handle)));
		const result = score({ view, searches: zip.searches }, probes);
		counter.add(view, page, ...zip.searches);
		reports.push(t => ({ scenario, variant: v, chars: view.length, tokens: t(view), links: ids.size, pageTokens: t(page),
			hits: result.hits, queries: probes.length, searchTokens: zip.searches.reduce((a, s) => a + t(s), 0) }));
	}
	if (bc) {
		const arm = bcSearch(batches, qs, bc);
		for (const [variant, searches] of [["bc", arm.searches], ["bc-wide", arm.expanded]] as const) {
			if (variant === "bc-wide" && scenario !== "churn") continue;
			counter.add(arm.view, ...searches);
			const result = score({ view: arm.view, searches }, probes);
			reports.push(t => ({ scenario, variant, chars: arm.view.length, tokens: t(arm.view), blocks: Object.keys(arm.originals).length,
				hits: result.hits, queries: probes.length, searchTokens: searches.reduce((a, s) => a + t(s), 0) }));
		}
	}
}
// Sensitivity, not a forecast: identical uninformative writer output on both
// sides, changing only block count and payload length. Never compare BC block
// count to Pi handle coverage; one block contains many original messages.
if (bc) for (const rounds of [20, 10, 5]) {
	const batches = fixture("overflow", rounds);
	for (const length of [70, 300, 900, 1800]) {
		const neutral = "Reviewed staging measurements and recorded observations in the report. ".repeat(32).slice(0, length).trim();
		const zip = await zipSearch(batches, [], neutral);
		const base = bcSearch(batches, [], bc, neutral);
		const views = [...variants.map(v => project(zip.view, v).view), base.view];
		counter.add(...views);
		reports.push(t => ({ scenario: "sensitivity", cuts: batches.length, writerChars: neutral.length,
			...Object.fromEntries([...variants, "bc"].map((v, i) => [v, t(views[i])])) }));
	}
}
// Distinct assistant-only evidence, not a repeated prose padding test. Give BC
// a delta per block and Pi either the same delta or an ideal rolling writer.
// Count the repeated output of the latter separately, not as if it were free.
if (bc) for (const perCut of [1, 4, 12]) {
	const batches = fixture("overflow");
	const facts: string[] = [];
	const deltas = batches.map((batch, i) => {
		const lines = Array.from({ length: perCut }, (_, j) => {
			const k = i * perCut + j + 1;
			return `Station ${k} calibration: ${101 + k * 97 % 677} units at ${30 + k * 79 % 349} Hz during rehearsal.`;
		});
		facts.push(...lines);
		const delta = lines.join("\n");
		batch.find(e => e.role === "assistant")!.text = delta;
		return delta;
	});
	const rolling = deltas.map((_, i) => deltas.slice(0, i + 1).join("\n"));
	const base = bcSearch(batches, [], bc, deltas);
	const delta = await zipSearch(batches, [], deltas);
	const notes = journal(delta.branch.filter(e => e.type === "compaction").map(e => e.summary));
	const candidates = [ { variant: "bc-delta", view: base.view, writes: deltas }, { variant: "full-delta", view: delta.view, writes: deltas },
		{ variant: "atlas-journal", view: project(notes.view, "atlas").view, writes: deltas } ];
	if (perCut < 12) { // no ideal full-copy rollup beyond the narrative budget
		const roll = await zipSearch(batches, [], rolling);
		candidates.push({ variant: "full-roll", view: roll.view, writes: rolling }, { variant: "atlas-roll", view: project(roll.view, "atlas").view, writes: rolling });
	}
	for (const { variant, view, writes } of candidates) {
		const visible = facts.filter(f => view.includes(f)).length;
		const dropped = variant === "atlas-journal" ? notes.dropped : 0;
		assert.equal(visible, variant === "full-delta" ? perCut : facts.length - dropped * perCut);
		counter.add(view, ...writes);
		reports.push(t => ({ scenario: "distinct", variant, tokens: t(view), visible, total: facts.length,
			writerTokens: writes.reduce((a, s) => a + t(s), 0) }));
	}
}
const tokens = counter.measure();
for (const report of reports) console.log(JSON.stringify(report(tokens)));

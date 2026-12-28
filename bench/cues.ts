// Offline cue precision/coverage at a real compaction boundary; no provider calls.
import { historyCue } from "../src/cue.ts";
import { searchRequests } from "../src/recall.ts";
import { fixture, zipSearch } from "./recovery.ts";

const probes = {
	overflow: [
		["Which city is our western hub?", "Aspen"],
		["What is the approved release number?", "4.93.6"],
		["Do you remember the allocator?", "scarlet pool"],
		["What license did we settle on?", "EPL-2.0"],
		["What is our eastern hub?", null],
		["What is the retry budget?", null], // visible
		["Which day had cross checks?", null], // visible
		["How do I change the version string?", null],
		["Go ahead and run the test suite.", null],
		["What is a distributed cache?", null],
	],
	changes: [
		["Who owns the north relay?", "Iona again"],
		["Who manages the test relay?", "Mica"],
		["Did our rollout slot change?", "withdrawn"],
		["What is the active render scale?", "1.50"],
		["What is our fallback region?", "Kigali"],
		["What did we decide on the east relay?", null],
		["What is the backup region?", null],
		["How do I handle a queue timeout?", null],
		["Run the tests for our north relay.", null],
		["Did the query optimizer fail?", null],
	],
} as const;

for (const scenario of ["overflow", "changes"] as const) {
	const { branch, view } = await zipSearch(fixture(scenario), []);
	const keep = { id: "live", type: "message", message: { role: "user", content: "Continue." } };
	branch.splice(-1, 1, keep, { type: "compaction", firstKeptEntryId: keep.id, summary: view });
	const stats = { needed: 0, useful: 0, unneeded: 0, unnecessary: 0, maxChars: 0 };
	for (const [prompt, fact] of probes[scenario]) {
		const ctx = { sessionManager: { getBranch: () => branch } };
		const cue = historyCue({ messageType: "user", prompt }, ctx, () => ["zip_recall"])?.message.content;
		const key = cue && /requests:"([^"]+)"/.exec(cue)?.[1];
		const result = key && searchRequests([...branch, { ...keep, id: "ask", message: { role: "user", content: prompt } }], key);
		const needed = fact !== null && !view.includes(fact);
		stats.maxChars = Math.max(stats.maxChars, cue?.length ?? 0);
		if (needed) {
			stats.needed++;
			if (result && result.text.includes(fact)) stats.useful++;
			else console.log("miss", prompt, key);
		} else {
			stats.unneeded++;
			if (cue) { stats.unnecessary++; console.log("unneeded cue", prompt, key); }
		}
	}
	console.log(scenario, stats);
}

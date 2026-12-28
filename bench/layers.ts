// 0.11 production path: deterministic prompts and real cut / recall code. No model
// calls unless --writer is explicitly supplied (synthetic turns only).
import { spawnSync } from "node:child_process";
import { buildBlocks, toolCallIndex, UNIT } from "../src/plan.ts";
import { buildCut, SUMMARY_HARD_CHARS } from "../src/summary.ts";
import { searchNotes } from "../src/recall.ts";
import { meter } from "./token-meter.ts";
import { fixture, zipSearch } from "./recovery.ts";
import { expandAtlas } from "../src/atlas.ts";
import { type Any } from "../src/util.ts";
import assert from "node:assert/strict";

// Use only the order of numbered bullets actually passed to the writer, never
// the expected answers. Single-source assistant facts with no user/tool echo.
export async function stations(rounds: number, perRound: number, writer?: string) {
	const branch: Any[] = [], facts: string[] = [], outputs: string[] = [], cumulative: string[] = [];
	let prior: Any;
	let evicted = 0, reused = 0, carried = 0;
	for (let i = 0; i < rounds; i++) {
		const batch = Array.from({ length: perRound }, (_, j) => {
			const k = i * perRound + j + 1;
			return `Station ${k} calibration: ${101 + k * 97 % 677} units at ${30 + k * 79 % 349} Hz during rehearsal.`;
		});
		facts.push(...batch);
		const entries: Any[] = [];
		if (prior) entries.push({ sourceEntry: prior, messages: [{ role: "compactionSummary", summary: prior.summary }] });
		function add(id: string, message: Any) {
			const sourceEntry = { type: "message", id, message };
			entries.push({ sourceEntry, messages: [message] });
			branch.push(sourceEntry);
		}
		add(`u${i}`, { role: "user", content: "Record each new calibration as a separate durable bullet; all previous calibrations are still needed." });
		add(`a${i}`, { role: "assistant", content: [{ type: "text", text: batch.join("\n") }], stopReason: "stop" });
		const keep = { role: "user", content: "Continue." };
		entries.push({ sourceEntry: { type: "message", id: `u${i + 1}`, message: keep }, messages: [keep] });
		const blocks = buildBlocks(entries);
		const prefixTokens = blocks.slice(0, -1).reduce((n, b) => n + b.tokens, 0);
		const response = (lines: string[]) => "## Key facts to remember\n" + lines.map(l => `- ${l}`).join("\n");
		cumulative.push(response(facts)); // illustrative writer-only comparator, not used to form the delta
		const ctx = { model: { id: "fixture" }, modelRegistry: { complete: async (_: Any, request: Any) => {
			const prompt = request.messages[0].content[0].text;
			const previous = /<previous-narrative[^>]*>\n([\s\S]*?)\n<\/previous-narrative>/.exec(prompt)?.[1] ?? "";
			const tags = previous.match(/^\[\[zip:\d+\]\] /gm)?.length ?? 0;
			// A short or ineligible previous narrative still has to be merged the old way.
			const rewrite = previous.split("\n").filter((l: string) => l.startsWith("- ")).map((l: string) => l.slice(2));
			let text = response([...rewrite, ...batch]).replace("\n", tags ? `\n[[zip:1-${tags}]]\n` : "\n");
			if (writer) {
				const r = spawnSync("pi", ["-p", "--model", writer, "--thinking", "low", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-themes", "--no-prompt-templates", "--system-prompt", request.systemPrompt], { input: prompt, timeout: 90_000, encoding: "utf8" });
				if (r.error || r.status !== 0) throw Error("writer failed");
				text = r.stdout.trim();
			}
			outputs.push(text);
			return { stopReason: "stop", content: [{ type: "text", text }] };
		} } };
		const cut = await buildCut({ blocks, calls: toolCallIndex(blocks), folds: [], cutIdx: blocks.length - 1, firstKeptEntryId: `u${i + 1}`,
			prefixTokens, summaryTokensPlanned: 7000, scale: UNIT, sumTrigger: "cold", ctxTokens: prefixTokens + 3, ctxAfterFolds: prefixTokens + 3, userTurns: 2 }, ctx);
		assert.ok(cut.text.length <= SUMMARY_HARD_CHARS);
		if (!cut.llmOk && cut.llmError !== "invalid or oversized journal reference") throw Error(cut.llmError ?? "unsuccessful writer");
		if (!cut.llmOk) carried++;
		evicted += cut.journal?.evicted ?? 0;
		reused += cut.journal?.reused ?? 0;
		prior = { type: "compaction", id: `s${i}`, summary: cut.text, details: { by: "pi-zip", atlas: cut.atlas } };
		branch.push(prior);
	}
	const visible = facts.filter(f => prior.summary.includes(f)).length;
	const recovered = facts.filter((f, i) => searchNotes(branch, `Station ${i + 1} calibration:`).text.includes(f)).length;
	return { report: { total: facts.length, visible, recovered, reused, evicted, carried }, outputs, cumulative, view: prior.summary as string };
}

if (import.meta.main) {
	const writer = process.argv.find(a => a.startsWith("--writer="))?.slice(9);
	const counter = meter();
	const reports = [];
	for (const n of writer ? [5] : [4, 12]) {
		const run = await stations(writer ? 3 : 20, n, writer);
		counter.add(...run.outputs, ...run.cumulative, run.view);
		reports.push(run);
	}
	const batches = fixture("overflow");
	const full = await zipSearch(batches, [], undefined, false), zip = await zipSearch(batches, []);
	const old = full.branch.filter(e => e.type === "compaction");
	zip.branch.filter(e => e.type === "compaction").forEach((e, i) => assert.equal(expandAtlas(e.summary, e.details.atlas, SUMMARY_HARD_CHARS), old[i].summary));
	counter.add(full.view, zip.view);
	const t = counter.measure();
	console.log(JSON.stringify({ cuts: old.length, before: t(full.view), after: t(zip.view) }));
	for (const run of reports) {
		const cost = (parts: string[]) => parts.reduce((sum, s) => sum + t(s), 0);
		console.log(JSON.stringify({ writer: writer ?? "scripted", ...run.report, resident: t(run.view), emitted: cost(run.outputs),
			...(!writer && !run.report.evicted ? { fullRewrite: cost(run.cumulative) } : {}) }));
	}
}

import { describe, expect, test } from "bun:test";
import { expandAtlas, renderAtlas } from "../src/atlas.ts";
import { mergeJournal, prepareJournal } from "../src/journal.ts";
import { buildBlocks, toolCallIndex, UNIT } from "../src/plan.ts";
import { registerRecallTool, searchNotes } from "../src/recall.ts";
import { buildCut, handleRowsOf, SUMMARY_HARD_CHARS, SUMMARY_MARK } from "../src/summary.ts";
import { recallCallLine } from "../src/ui.ts";
import { type Any, tok4 } from "../src/util.ts";
import { fixture, zipSearch } from "../bench/recovery.ts";
import { stations } from "../bench/layers.ts";

const head = "## Key facts to remember";
const facts = ["- North owner: Aster", "- South owner: Sage", "- North lab owner: Mika", ...Array.from({ length: 9 }, (_, i) => `- Batch ${i}: captured one sample at ${300 + i} degrees.`)];
const previous = ["## Active state", "- done", "## Open todos", "- retry later", head, ...facts].join("\n");

describe("production Atlas", () => {
	test("a full 20-cut chain expands to the unprojected input at every generation, including after JSON serialization", async () => {
		const batches = fixture("churn");
		const raw = await zipSearch(batches, [], undefined, false);
		const run = await zipSearch(batches, []);
		const cuts = (b: Any[]) => b.filter(e => e.type === "compaction");
		const expanded = cuts(raw.branch);
		const compact = cuts(JSON.parse(JSON.stringify(run.branch)));
		expect(compact).toHaveLength(20);
		expect(run.view.length).toBeLessThan(raw.view.length);
		for (const [i, e] of compact.entries()) {
			const a = e.details.atlas;
			expect(expandAtlas(e.summary, a, SUMMARY_HARD_CHARS)).toBe(expanded[i].summary);
			const links = (s: string) => new Set(handleRowsOf(s).map(r => `${r.tool}:${r.handle}`));
			expect(links(e.summary)).toEqual(links(expanded[i].summary));
			if (!a) continue;
			expect(expandAtlas(e.summary + "x", a, SUMMARY_HARD_CHARS)).toBe(e.summary + "x");
			expect(expandAtlas(e.summary, { ...a, table: a.table + "\nextra" }, SUMMARY_HARD_CHARS)).toBe(e.summary);
			expect(expandAtlas(e.summary, { ...a, width: -1 }, SUMMARY_HARD_CHARS)).toBe(e.summary);
			const block = (summary: string, by: string) => buildBlocks([{ sourceEntry: { ...e, details: { by, atlas: a } }, messages: [{ role: "compactionSummary", summary }] }])[0];
			expect(block(e.summary, "pi-zip").atlas).toEqual(a);
			expect(block(e.summary + "edited", "pi-zip").atlas).toBeUndefined();
			expect(block(e.summary, "other").atlas).toBeUndefined();
		}
	});

	test("never drops failures, offsets, embedded references, tests, ambiguous hints or a model's look-alike heading", () => {
		const prefix = SUMMARY_MARK + "\n## Files touched\n(none)";
		const data = "\n## Narrative (model-written)\n## Handle index (not a real directory)\nraw model text";
		const lines = ["read aa · 09-01 12:00 UTC · old snapshot", "read aa · 09-01 12:01 UTC · new snapshot",
			"bash test · 09-01 12:01 UTC · exit 1 · nothing", "read file offset=4 · 09-01 12:01 UTC · slice",
			"read docs · 09-01 12:01 UTC · see 0abcde6789", "bash verify · 09-01 12:01 UTC · 2 passed, 0 failed · done",
			...Array.from({ length: 12 }, (_, i) => `read sample-${i} · 09-01 12:01 UTC · ${"not repeated ".repeat(6)}`)];
		const table = "\n## Folded outputs\n" + lines.map((l, i) => `- ${String(i).padStart(10, "0")} · ${l}`).join("\n");
		const text = prefix + data + table;
		const p = renderAtlas(text, prefix.length, prefix.length, table, handleRowsOf);
		expect(p.atlas).toBeDefined();
		expect(p.text).toContain(data);
		for (const line of lines.slice(0, 6)) expect(p.text).toContain(line);
		expect(expandAtlas(p.text, p.atlas, SUMMARY_HARD_CHARS)).toBe(text);
	});
});

describe("explicit one-generation fact reuse", () => {
	test("only confirmed facts carry, a new value or withdrawal wins even against a broad range", () => {
		const p = prepareJournal(previous)!;
		expect(p.records).toEqual(facts);
		expect(p.input).toContain("[[zip:1]] - North owner: Aster");
		const fresh = mergeJournal(`${head}\n[[zip:1-3]]\n- North owner: withdrawn\n[[zip:6]]`, p.records, 1_000)!;
		expect(fresh.text).toBe([head, facts[1], facts[2], "- North owner: withdrawn", facts[5]].join("\n"));
		expect(fresh.journal).toMatchObject({ reused: 3, replaced: 1, evicted: 0 });
		expect(mergeJournal("Only a new state.", p.records, 80)).toEqual({ text: "Only a new state." });
		expect(prepareJournal(previous.replace(head, "## Open todos"))).toBeUndefined();
		expect(prepareJournal(previous + "\n[[zip:7]]")).toBeUndefined();
	});

	test("rejects malformed, duplicated, backward and out-of-scope ranges atomically", () => {
		for (const text of ["[[zip:1]]", "## Active state\n[[zip:3]]", ...["0", "no", "1-13", "5-2", "1]]\n[[zip:1", "1x"].map(s => `${head}\n[[zip:${s}]]`), `${head}\n- copy [[zip:1]]`]) {
			expect(mergeJournal(text, facts, 1000)).toBeNull();
		}
	});

	test("evict old copied rows, not fresh corrections; never clip a carried row or exceed the cap", () => {
		const end = "- A new release: 17.";
		const merged = mergeJournal(`${head}\n[[zip:1-12]]\n${end}`, facts, 290)!;
		expect(merged.text.length).toBeLessThanOrEqual(290);
		expect(merged.text).toContain(end);
		expect(merged.text).toContain(facts.at(-1)!);
		expect(merged.text).not.toContain(facts[0]);
		expect(merged.text).toContain("old facts omitted");
		expect(merged.journal!.evicted + merged.journal!.reused).toBe(12);
	});

	test("a broken delta falls back to marked stale state in one call; the next writer has to merge it normally", async () => {
		async function next(summary: string, response: string) {
			const prompts: string[] = [];
			const user = { role: "user", content: "What now?" };
			const entries = [{ sourceEntry: { type: "compaction", id: "s", summary }, messages: [{ role: "compactionSummary", summary }] },
				...["a", "keep"].map(id => ({ sourceEntry: { type: "message", id, message: user }, messages: [user] }))];
			const blocks = buildBlocks(entries);
			const ctx = { model: { id: "mock" }, modelRegistry: { complete: async (_: Any, req: Any) => {
				prompts.push(req.messages[0].content[0].text);
				return { stopReason: "stop", content: [{ type: "text", text: response }] };
			} } };
			const cut = await buildCut({ blocks, calls: toolCallIndex(blocks), cutIdx: 2, firstKeptEntryId: "keep", prefixTokens: 10000,
				summaryTokensPlanned: 7000, sumTrigger: "cold", scale: UNIT, ctxTokens: 11000, ctxAfterFolds: 11000, userTurns: 2, folds: [] }, ctx);
			expect(prompts).toHaveLength(1);
			expect(cut.summaryTokens).toBe(tok4(cut.text));
			return { cut, prompt: prompts[0] };
		}
		const raw = `${SUMMARY_MARK}\n## User requests\n1. Start\n## Narrative (model-written)\n${previous}`;
		const a = await next(raw, `${head}\n[[zip:999]]`);
		expect(a.prompt).toContain("[[zip:1]]");
		expect(a.cut.narrativeMode).toBe("carried");
		expect(a.cut.text).toContain("possibly stale");
		expect(a.cut.text).not.toContain("[[zip:");
		const b = await next(a.cut.text, "The request has been completed.");
		expect(b.prompt).not.toContain("[[zip:");
		expect(b.cut.text).not.toContain("North owner");
	});

	test("production chain: no loss before pressure; original replies still recoverable after eviction", async () => {
		const fit = await stations(20, 4), over = await stations(20, 12);
		expect(fit.report).toMatchObject({ total: 80, visible: 80, recovered: 80, evicted: 0, carried: 0 });
		expect(fit.report.reused).toBeGreaterThan(0);
		expect(over.report.evicted).toBeGreaterThan(0);
		expect(over.report.visible + over.report.evicted).toBe(240);
		expect(over.report.recovered).toBe(240);
		expect(over.view).not.toContain("[[zip:");
	});
});

describe("cold assistant notes", () => {
	const reply = (id: string, text: string, stopReason = "stop") => ({ type: "message", id, message: { role: "assistant", stopReason,
		content: [{ type: "thinking", thinking: "Orchid private" }, { type: "text", text }] } });
	const branch = [{ type: "message", id: "u", message: { role: "user", content: "Orchid user" } }, reply("a", "Orchid first"),
		reply("b", "Orchid edited"), { type: "context_edit", targetId: "b" }, reply("c", "Orchid failed", "error"), reply("d", "Orchid pending", "toolUse"),
		{ type: "message", id: "tool", message: { role: "toolResult", content: "Orchid output" } }, { type: "compaction", summary: "Orchid inferred" },
		reply("e", "Orchid latest")];
	test("no bleed from other channels, hidden thinking, failures, edits or tool calls", () => {
		const got = searchNotes(branch, "orchid");
		expect(got.matched).toBe(2);
		expect(got.text.indexOf("latest")).toBeLessThan(got.text.indexOf("first"));
		for (const w of ["private", "failed", "pending", "inferred", "edited", "user", "output"]) expect(got.text).not.toContain("Orchid " + w);
		expect(searchNotes(branch, "orchid first|missing").matched).toBe(1);
		expect(searchNotes([], "orchid").matched).toBe(0);
		expect(() => searchNotes(branch, "x| ")).toThrow();
		expect(() => searchNotes(branch, "a".repeat(257))).toThrow();
	});

	test("explicit tool scope, no inherited file lookup and no accidental recall credit", async () => {
		let tool: Any;
		const calls: Any[] = [];
		registerRecallTool({ registerTool: (t: Any) => tool = t } as Any, { onRecall: (...args) => calls.push(args) });
		const run = (args: Any) => tool.execute("probe", args, undefined, undefined, { sessionManager: { getBranch: () => branch, getHeader: () => { throw Error("no parent"); } } });
		for (const mix of [{ requests: "orchid" }, { handle: "x" }, { grep: "orchid" }, { tool: "read" }]) expect((await run({ notes: "orchid", ...mix })).isError).toBe(true);
		expect((await run({ notes: "orchid", requests: "", handles: [] })).details.resolved).toBe(2);
		expect(calls).toHaveLength(1);
		expect(calls[0][0]).toEqual([]);
		expect(recallCallLine({ notes: "orchid" }, 90, { fg: (_k, s) => s })[0]).toContain("assistant replies");
	});
});

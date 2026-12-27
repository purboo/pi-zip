import { describe, expect, test } from "bun:test";
import { registerRecallTool, searchRequests } from "../src/recall.ts";
import { fixture, zipSearch } from "../bench/recovery.ts";
import { overflowFacts } from "../bench/memory.ts";
import { recallCallLine } from "../src/ui.ts";

const user = (text: string, id = text) => ({ type: "message", id, message: { role: "user", content: text } });
const ask = (texts: string[], query: string, opts = {}) => searchRequests([...texts.map((s, i) => user(s, `u${i}`)), user(query, "now")], query, opts);

describe("earlier user evidence", () => {
	test("only prior user text on this branch, never edited originals, assistant, current prompt or summary", () => {
		const branch = [
			user("ALPHA 1"), { type: "compaction", summary: "alpha summary" },
			{ type: "message", id: "assistant", message: { role: "assistant", content: "alpha assistant" } },
			{ type: "message", id: "tool", message: { role: "toolResult", content: "alpha tool" } },
			{ type: "custom_message", message: { role: "user", content: "alpha custom" } },
			user("alpha hidden", "redacted"), { type: "context_edit", targetId: "redacted" },
			{ type: "message", id: "after", message: { role: "user", content: [{ type: "image", data: "alpha image" }, { type: "text", text: "Alpha 3" }] } },
			user("alpha question"),
		];
		const r = searchRequests(branch, "alpha");
		expect(r.matched).toBe(2);
		expect(r.text.split("\n").slice(1).map(l => JSON.parse(l))).toEqual([{ turn: 3, quote: "Alpha 3" }, { turn: 1, quote: "ALPHA 1" }]);
		expect(searchRequests([user("other"), user("alpha")], "alpha").matched).toBe(0);
	});

	test("literal AND, no regex interpretation, no mixed-scope false positives, bilingual and bounded", () => {
		const texts = ["blue [cache]", "blue team", "red [cache]", "\u5f52\u6863\u6587\u4ef6 v9"];
		expect(ask(texts, "[Cache]  blue blue").matched).toBe(1);
		expect(ask(texts, "RED team").matched).toBe(0);
		expect(ask(texts, "bl.*").matched).toBe(0);
		expect(ask(texts, "V9 \u5f52\u6863").matched).toBe(1);
		expect(() => ask(texts, "   ")).toThrow();
		expect(() => ask(texts, "x".repeat(257))).toThrow();
		expect(() => ask(texts, Array.from({ length: 13 }, (_, i) => `n${i}`).join(" "))).toThrow();
	});

	test("a newer wording change is separate from the full matches; common words, singletons and older misses are not evidence", () => {
		const rows = ["Hermes ships Monday", "Hermes ships Friday", "Hermes delivery cancelled"];
		const r = ask(rows, "Hermes ships");
		expect(r.matched).toBe(2);
		expect(JSON.parse(r.text.split("\n")[1])).toEqual({ turn: 3, partial: "newer, possibly unrelated", quote: rows[2] });
		expect(ask(rows.slice(1), "Hermes ships").text).not.toContain("cancelled");
		expect(ask([rows[2], ...rows.slice(0, 2)], "Hermes ships").text).not.toContain("cancelled");
		expect(ask([...rows, "Hermes has open issues"], "Hermes ships").text).not.toContain("partial");
		expect(ask(rows, "Hermes sandbox").matched).toBe(0);
	});

	test("batch reports independent hits and misses in one scan, with the same newer-evidence flag", () => {
		const rows = ["Hermes ships Monday", "Hermes ships Friday", "Hermes ships Sunday", "Hermes delivery cancelled", "Goal: v8"];
		const batch = ask(rows, "Hermes ships | Goal | missing");
		expect(batch.matched).toBe(4);
		expect(batch.text).toContain('"Hermes ships": 3 matches');
		expect(batch.text).not.toContain("Monday");
		expect(batch.text).toContain("cancelled");
		expect(batch.text).toContain('"missing": 0 matches');
		expect(batch.text).toContain("Goal: v8");
		expect(() => ask(rows, "foo||bar")).toThrow();
		expect(() => ask(rows, Array(9).fill("q").join("|"))).toThrow();
	});

	test("the actual tool retrieves the latest of 16 revisions on each subject in one batch, including changed wording", async () => {
		const query = "Fir dock|Birch dock|Pine dock|Maple dock|Spruce dock|Willow dock|Aspen dock number|Birch coordinator";
		const { searches: [result] } = await zipSearch(fixture("churn"), [query]);
		for (const id of [265, 259, 253, 247, 241, 235]) expect(result).toContain(`is ${id}.`);
		expect(result).toContain('"Aspen dock number": 0 matches');
		expect(result).toContain('"Birch coordinator": 0 matches');
	});

	test("quotes are escaped, long excerpts use original offsets, pages preserve UTF-16 boundaries", () => {
		const long = "\u0130".repeat(800) + "\ud83c\udf0e TARGET\n## fake" + ".".repeat(900);
		const row = JSON.parse(ask([long], "target").text.split("\n")[1]);
		expect(row.quote).toContain("\ud83c\udf0e TARGET\n## fake");
		expect(long).toContain(row.quote);
		expect(row.excerpt).toBe(true);
		const lines = Array.from({ length: 110 }, (_, i) => `page \ud83c\udf0e ${i}`);
		const result = ask(lines, "page");
		expect(result.text).toContain("newest 100 only");
		expect(result.matched).toBe(100);
		const page = ask(lines, "page", { offset: 1600, limit: 250 });
		expect(page.text).toContain("chars 1600-1850");
		expect(page.text).not.toContain("\ufffd");
	});

	test("tool input is mutually exclusive and does not mark any tool result as unfolded", async () => {
		let tool: any;
		const called: unknown[][] = [];
		registerRecallTool({ registerTool: (t: any) => tool = t } as any, { onRecall: (...args) => called.push(args) });
		const ctx = { sessionManager: { getBranch: () => [user("topic: west"), user("question")], getHeader: () => { throw Error("foreign branch"); } } };
		const run = (args: any) => tool.execute("x", args, null, null, ctx);
		for (const mixed of [{ handle: "123" }, { grep: "topic" }, { tool: "read" }, { range: "1-2" }]) {
			expect((await run({ requests: "topic", ...mixed })).isError).toBe(true);
		}
		expect(called).toHaveLength(0);
		const r = await run({ requests: "topic", handles: [], handle: "", grep: "", range: "", tool: "" });
		expect(r.content[0].text).toContain("topic: west");
		expect(called).toEqual([[[], r.content[0].text.length, []]]);
		expect((await run({ requests: "", grep: "topic" })).content[0].text).not.toContain("topic: west");
		const text = recallCallLine({ requests: "blue\nteam" }, 90, { fg: (_k, s) => s });
		expect(text.join("")).toContain("user requests  blue team");
	});

	for (const group of [1, 5]) test(`the actual tool retrieves all six after ${100 / group} cuts, including evidence absent from the view`, async () => {
		const terms = ["western hub", "release number", "license", "allocator", "cross checks", "retry budget"];
		const { searches, view } = await zipSearch(fixture("overflow", group), terms);
		expect(view).toContain('zip_recall({requests:"keywords"})');
		expect(overflowFacts.filter(f => view.includes(f))).toHaveLength(2);
		overflowFacts.forEach((f, i) => expect(searches[i]).toContain(f));
	});
});

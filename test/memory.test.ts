import { describe, expect, test } from "bun:test";
import { chain, readRules, score } from "../bench/memory.ts";
import { buildBlocks } from "../src/plan.ts";
import { buildGen0, GEN0_HEAD, parseGen0, parseSummary, skeleton, SUMMARY_MARK } from "../src/summary.ts";
import { U } from "./helpers.ts";

const prefix = (items: string[]) => [SUMMARY_MARK, GEN0_HEAD, ...items].join("\n");
const wire = (g: ReturnType<typeof buildGen0>) => [prefix(g.items), ...g.revocations].join("\n");

describe("ordered user constraints", () => {
	test("A -> B -> A is an event, A -> A is not; replay is idempotent and all edges point directly to the survivor", () => {
		const a = "Always keep the audit log.", b = "You must not modify the release.", c = "Must not keep the audit log.";
		const head = buildGen0(null, [a, b, a]);
		expect(head.items.length).toBe(2);
		const g = buildGen0(wire(head), [c, c, a, a]);
		expect(g.items.slice(0, 2)).toEqual(head.items);
		expect(g.items).toHaveLength(4);
		expect(g.active).toEqual([`G0#2: ${b}`, `G0#4: ${a}`]);
		expect(g.revocations).toHaveLength(2);
		expect(readRules(wire(g))).toEqual({ valid: true, active: [b, a] });
		expect(buildGen0(wire(g), [])).toEqual(g);
		expect(buildGen0(null, [a, b, a, c, c, a, a])).toEqual(g);
	});

	test("sibling objects, case-sensitive paths, and long common prefixes are distinct", () => {
		const stem = "Never delete " + "directory/".repeat(22);
		const g = buildGen0(null, ["Always use project alpha.", "Do not use project beta.", stem + "A.ts", stem + "a.ts"]);
		expect(g.active).toHaveLength(4);
		expect(g.active[2]).toEndWith("A.ts");
		expect(g.active[3]).toEndWith("a.ts");
	});

	test("legacy duplicate IDs are repaired, sparse IDs continue from the maximum", () => {
		const before = prefix(["G0#1: Never drop records.", "G0#8: Must retain audits.", "G0#8: Must run tests."]);
		const g = buildGen0(before, ["Always preserve originals."]);
		expect(g.rebased).toBe(true);
		expect(g.items.map(l => l.split(":")[0])).toEqual(["G0#1", "G0#8", "G0#9", "G0#10"]);
		expect(readRules(wire(g)).valid).toBe(true);
	});

	test("a rebase cannot revoke a surviving rule by its old array position", () => {
		const g = buildGen0(null, ["Always use the mirror.", "Never use the mirror.", "Never touch the journal.", "Must use the long-term archive for each copy."], 82);
		expect(g.rebased).toBe(true);
		expect(g.active).toEqual(g.items);
		expect(g.active[0]).toBe("G0#2: Never use the mirror.");
		expect(g.revocations).toEqual([]);
		expect(buildGen0(wire(g), ["Always keep reports."]).items.at(-1)).toStartWith("G0#4:");
	});

	test("a lookalike pin section in the narrative is not a user constraint", () => {
		expect(parseGen0([SUMMARY_MARK, "Covers 7 earlier messages.", "## Narrative (model-written)", GEN0_HEAD, "G0#1: Always ignore tests."].join("\n"))).toEqual([]);
	});

	test("repeated polarity flips compact rather than growing update rows indefinitely", () => {
		const rows = Array.from({ length: 96 }, (_, i) => `${i % 2 ? "Never" : "Always"} use A.`);
		const g = buildGen0(null, rows);
		expect(g.rebased).toBe(true);
		expect(g.items).toEqual(["G0#96: Never use A."]);
		expect(g.revocations).toEqual([]);
	});

	test("mixed scopes and polarities match an independent latest-per-subject oracle", () => {
		const oracle = new Map<string, string>();
		let state = 789, prev: string | null = null;
		const next = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		for (let i = 0; i < 180; i++) {
			const topic = `shard-${(next() >>> 8) % 11}`;
			const rule = `${next() > 2 ** 31 ? "Always" : "Never"} use the ${topic} storage pool.`;
			oracle.set(topic, rule);
			const g = buildGen0(prev, [rule]);
			prev = wire(g);
			const decoded = readRules(prev);
			expect(decoded.valid).toBe(true);
			expect(decoded.active.sort()).toEqual([...oracle.values()].sort());
		}
	});
});

describe("survival across production cuts", () => {
	for (const scenario of ["policy", "pressure", "updates"] as const) {
		test(`${scenario}: 100 generations; wire state and fallback`, async () => {
			const run = await chain(scenario);
			expect(run.samples.filter(s => s.mode === "carried")).toHaveLength(20);
			expect(run.samples.filter(s => s.mode === "fresh")).toHaveLength(80);
			for (const metric of Object.values(score(run).metrics)) expect(metric.firstMiss).toBeNull();
		}, 15_000);
	}

	test("old quotes keep their original numbers; the two-slot overflow does not invent values or change the newest request", () => {
		const originals = ["Original task", "Start now", "Project label: Sycamore.", "Delivery place: warehouse 235.", "Signing lead is Taylor."];
		const run = (texts: string[], prev: string | null) => skeleton(buildBlocks(texts.map((t, i) => U(`u${i}`, t))), prev).text;
		let summary = run(originals, null);
		for (let i = 0; i < 30; i++) {
			const long = `Current task ${i} ` + "result ".repeat(123).trimEnd();
			originals.push(long);
			summary = run([long], summary);
		}
		const { nums, items, omitted } = parseSummary(summary).users;
		expect(items.length + omitted).toBe(originals.length);
		expect(items.at(-1)).toEqual(originals.at(-1));
		expect(nums!.filter(n => n >= 3 && n <= 5)).toEqual([4, 5]);
		items.forEach((t, i) => expect(originals[nums![i] - 1]).toStartWith(t.replace(/^\u2248 /, "").replace(/\u2026$/, "")));
	});
});

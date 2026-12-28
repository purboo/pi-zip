import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect } from "../bench/residency-local.ts";
import { journal, packRequests, project, unpackRequests, variants } from "../bench/residency.ts";
import { fixture, zipSearch } from "../bench/recovery.ts";
import { handleRowsOf, SUMMARY_MARK } from "../src/summary.ts";
import { handleFor } from "../src/placeholder.ts";

describe("research projections (never used as the next cut's input)", () => {
	test("expands a periodic request suffix exactly across holes, edits, and changes in quotation status", () => {
		const template = Array.from({ length: 65 }, (_, i) => `${10 + i}. ${i < 13 ? "\u2248 " : ""}test ${i % 2 ? "left" : "right"} ${Math.floor(i / 2) + 17} times.`);
		template[32] = "42. test right 551 times.";
		template[43] = "[... 1 older request omitted ...]";
		template[44] = "54. test right 039 times.";
		const text = template.join("\n") + "\n";
		const packed = packRequests(text);
		expect(packed.length).toBeLessThan(text.length);
		expect(packed).toContain("551 times.");
		expect(packed).toContain("039 times.");
		expect(unpackRequests(packed)).toBe(text);
	});

	test("atlas keeps the original set of links and all request ordinals; tiny is a deliberately lossy control", async () => {
		const { view } = await zipSearch(fixture("overflow"), []);
		const original = new Set(handleRowsOf(view).map(r => r.handle));
		const requests = (s: string) => s.split(/(?=^## )/m).find(part => part.startsWith("## User requests"))!;
		expect(original.size).toBe(100);
		for (const variant of variants) {
			const p = project(view, variant);
			expect(p.view.length).toBeLessThanOrEqual(view.length);
			expect(unpackRequests(requests(p.view))).toBe(requests(view));
			expect([...original].every(h => p.view.includes(h) || p.page.includes(h))).toBe(true);
			if (variant === "atlas" || variant === "dense") {
				expect(p.ids).toEqual(original);
				expect([...original].every(h => p.view.includes(h))).toBe(true);
			}
		}
		const tiny = project(view, "landmarks");
		expect(tiny.ids.has(handleFor("result7"))).toBe(true);
		expect(tiny.ids.has(handleFor("result8"))).toBe(false);
		expect(tiny.page).toContain(handleFor("result8"));
		expect(project(view.replaceAll("zip_recall", "read"), "atlas").page).toBe("");
	});

	test("keep timed disambiguators and handles buried only in a hint, even if they are not parsed rows", () => {
		const text = [SUMMARY_MARK, "Covers 12 earlier messages. Use zip_recall.",
			"## Files touched", "- app.ts (read: 0000000001)",
			"## Folded outputs (dates)",
			"- 0000000001 \u00b7 read app.ts \u00b7 turn 3 \u00b7 first version",
			"- 0000000002 \u00b7 read app.ts \u00b7 turn 4 \u00b7 second version",
			"- 0000000003 \u00b7 read more.ts \u00b7 turn 5 \u00b7 also check 1abcde5678",
			"- 0000000004 \u00b7 read other.ts \u00b7 turn 6 \u00b7 " + "irrelevant ".repeat(50)].join("\n");
		const p = project(text, "atlas");
		expect(p.view.length).toBeLessThan(text.length);
		expect(p.view).toContain("first version");
		expect(p.view).toContain("second version");
		expect(p.view).toContain("1abcde5678");
		expect(p.ids.has("1abcde5678")).toBe(false);
		expect(project(text, "dense").view).not.toContain("1abcde5678");
	});

	test("delta journal counts whole-block losses, never rewrites the rest of the view and rejects carried text", () => {
		const cut = (n: number) => [SUMMARY_MARK, "## User requests", `1. request ${n}`, "## Narrative (model-written)",
			`Record ${n}: value $& ` + "V".repeat(45), "## Folded outputs", "(none)"].join("\n");
		const all = [cut(1), cut(2), cut(3)];
		const { view, dropped } = journal(all, 165);
		expect(dropped).toBe(2);
		expect(view).toContain("2 earlier blocks omitted");
		expect(view).toContain("Record 3: value $&");
		expect(view).not.toContain("Record 2:");
		expect(view).toContain("1. request 3");
		expect(view).toEndWith("## Folded outputs\n(none)");
		expect(journal(all).view).toContain("Record 1: value $&");
		expect(() => journal([cut(1).replace("model-written", "carried forward")])).toThrow();
	});

	test("session replay groups forks by parent ID, drops duplicates, and stops at any newer compaction", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "resident-test-"));
		try {
			const cut = { type: "compaction", id: "cut", timestamp: "2026-01-05", summary: SUMMARY_MARK + "\nUse zip_recall." };
			const call = (parentId: string, id: string, handle: string) => ({ parentId, id, type: "message", message: { role: "assistant", content: [
				{ type: "toolCall", name: "zip_recall", id: `t-${id}`, arguments: { handle, handles: [handle] } },
			] } });
			const data = [cut, call("cut", "a", "one"), { ...cut, parentId: "a", id: "foreign", summary: "foreign" },
				call("foreign", "b", "excluded"), call("cut", "c", "two"), call("unrelated", "d", "excluded")];
			for (const name of ["original", "fork"]) writeFileSync(join(tmp, name + ".jsonl"), data.map(e => JSON.stringify(e)).join("\n"));
			const epochs = await collect(tmp, "2026-01-01");
			expect(epochs).toHaveLength(1);
			expect(epochs[0].requested).toEqual(["one", "two"]);
			expect(await collect(tmp, "2026-02-01")).toHaveLength(0);
		} finally { rmSync(tmp, { recursive: true, force: true }); }
	});
});

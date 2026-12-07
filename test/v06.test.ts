// Regression & property tests for all 7 empirically verified v0.6 breakthroughs.
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeCallArgs, selectSemanticCut, supersededIndices } from "../src/causal.ts";
import { grow, lawOf } from "../src/core.ts";
import { burstEvictRate, cacheQuantumOf, detectQuantum, extractPriceRatio, lawPrices, loadStats, priceRatioOf, record } from "../src/learn.ts";
import { handleFor, makePlaceholder, PH_MAX_CHARS } from "../src/placeholder.ts";
import { buildBlocks, lawTerms, plan, planContext, toolCallIndex } from "../src/plan.ts";
import { extractRegexDnfTrigrams, searchOutputs } from "../src/recall.ts";
import { buildCut, parseSummary, skeleton } from "../src/summary.ts";

const U = (id: string, text: string) => ({ sourceEntry: { id, type: "message", message: { role: "user", content: text, timestamp: 1 } }, messages: [{ role: "user", content: text, timestamp: 1 }] });
const A = (id: string, calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }>, text = "ok") => ({
	sourceEntry: { id, type: "message", message: { role: "assistant", content: [...calls.map((c) => ({ type: "toolCall", ...c })), { type: "text", text }], stopReason: calls.length ? "toolUse" : "stop", timestamp: 2 } },
	messages: [{ role: "assistant", content: [...calls.map((c) => ({ type: "toolCall", ...c })), { type: "text", text }], stopReason: calls.length ? "toolUse" : "stop", timestamp: 2 }],
});
const R = (id: string, toolCallId: string, toolName: string, text: string, isError = false) => ({
	sourceEntry: { id, type: "message", message: { role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 3 } },
	messages: [{ role: "toolResult", toolCallId, toolName, content: [{ type: "text", text }], isError, timestamp: 3 }],
});

describe("v0.6 P1: pure-structural JSON-envelope dominant-payload unpacking + Kronecker + O(m) feature-coverage", () => {
	test("unpacks dominant embedded multi-line payload inside JSON envelopes (zero key hardcoding) within <= PH_MAX_CHARS", () => {
		const report = [
			"# Experiment Report Alpha",
			...Array.from({ length: 120 }, (_, i) => `metric_row_${i}: latency_ms=${(i * 13) % 97} status=ok`),
			"ERROR: timeout_guard breached at checkpoint_42 (p99=812ms)",
			"## Final Conclusion",
			"VERDICT_TOKEN=DELTA_9912 approved for production rollout",
		].join("\n");
		const origJson = JSON.stringify({ id: "job-7", state: "failed", exitCode: 1, output: report, duplicateOut: report });
		const renamedJson = JSON.stringify({ zz_id: "job-7", zz_st: "failed", zz_rc: 1, zz_blob: report, zz_dup: report });
		const ph1 = makePlaceholder(origJson, "subagents", "status", handleFor("e1"), 8, { isError: true })!;
		const ph2 = makePlaceholder(renamedJson, "opaque_tool", "run", handleFor("e2"), 8, { isError: true })!;
		for (const ph of [ph1, ph2]) {
			expect(ph.length).toBeLessThanOrEqual(PH_MAX_CHARS);
			expect(ph).toContain("JSON envelope unpacked");
			expect(ph).toContain("timeout_guard");
			expect(ph).toContain("VERDICT_TOKEN=DELTA_9912");
			expect(ph).toContain("failed");
		}
		// Exact-value dedup keeps only the single shortest path for identical long strings (never unpacks duplicates twice)
		expect(ph1).not.toContain(".duplicateOut");
		expect(ph2).not.toContain(".zz_blob");
	});

	test("unpacks truncated unparseable JSON dominant strings within <= PH_MAX_CHARS", () => {
		const body = Array.from({ length: 90 }, (_, i) => `step_${i}: ok value=${i * 17}`).join("\\n") + "\\nFATAL: ECONNREFUSED 127.0.0.1:9443\\nEND_MARKER_77";
		const trunc = `{"status":"error","job":"w9","payload":"${body} trailing cut off`;
		const ph = makePlaceholder(trunc, "toolx", "arg", handleFor("e3"), 8, { isError: true })!;
		expect(ph.length).toBeLessThanOrEqual(PH_MAX_CHARS);
		expect(ph).toContain("truncated JSON unpacked");
		expect(ph).toContain("ECONNREFUSED");
	});
});

describe("v0.6 P2: lossless 2-Level CGT + Compact Fixed Bloom grep acceleration (I2: 0 false negatives)", () => {
	test("exact parity with brute-force regex scan across 96 outputs, multi-branch ORs, CJK, and negative lookarounds", () => {
		const outputs = Array.from({ length: 96 }, (_, i) => {
			const lines = Array.from({ length: 30 }, (_, l) => `doc ${i} line ${l} val=${(i * 31 + l * 7) % 997}`);
			if (i === 17) lines[12] = "critical: AlphaSignal_X99 triggered in worker";
			if (i === 53) lines[20] = "resolved: BetaMarker_K42 complete";
			if (i === 88) lines[5] = "lookup: \u4e2d\u6587\u6807\u8bb0_Z7 found here";
			if (i === 91) lines[10] = "lookahead_foo_end";
			return { handle: handleFor(`doc_${i}`), text: lines.join("\n"), tool: "bash", label: `bash cmd_${i}`, turn: i + 1 };
		});
		const queries = [
			"AlphaSignal_X99",
			"AlphaSignal_X99|BetaMarker_K42|NoSuchBranch_000",
			"\u4e2d\u6587\u6807\u8bb0_Z7",
			"lookahead_foo(?!bar)",
			"^doc 53 line 20",
			"NonExistent_Pattern_ABC123|StillMissing_XYZ789",
		];
		expect(extractRegexDnfTrigrams("AlphaSignal_X99|BetaMarker_K42", false)).not.toBeNull();
		expect(extractRegexDnfTrigrams("a|b", false)).toBeNull(); // <3 bytes -> conservative fallback
		for (const q of queries) {
			const fast = searchOutputs(outputs, q);
			// Independent ground-truth brute-force count of matching docs
			const re = new RegExp(q, "i");
			const expectedHandles = outputs.filter((o) => o.text.split("\n").some((l) => re.test(l))).map((o) => o.handle).reverse();
			expect(fast.sections.map((s) => s.handle)).toEqual(expectedHandles);
		}
	});
});

describe("v0.6 P3 & P4: causal supersession (S1/S2/S3_tight), Sweep-Line NCut, Prefix-Suffix MP monotonicity", () => {
	test("S1/S2/S3_tight strips cd prefixes, catches error resolution & exact refreshes, keeps distinct parameterized scripts", () => {
		expect(normalizeCallArgs({ command: "cd /tmp/work && bun test src/a.ts" })).toBe("bun test src/a.ts");
		const entries = [
			U("u1", "fix test"),
			A("a1", [{ id: "c1", name: "bash", arguments: { command: "cd /repo && bun test src/a.ts" } }]),
			R("r1", "c1", "bash", "FAIL assertion error", true),
			A("a2", [{ id: "c2", name: "bash", arguments: { command: "bun test src/a.ts" } }]),
			R("r2", "c2", "bash", "10 pass, 0 fail", false),
			A("a3", [{ id: "c3", name: "bash", arguments: { command: "python3 run.py --step 1" } }]),
			R("r3", "c3", "bash", "ok 1", false),
			A("a4", [{ id: "c4", name: "bash", arguments: { command: "python3 run.py --step 2" } }]),
			R("r4", "c4", "bash", "ok 2", false),
		];
		const blocks = buildBlocks(entries);
		const sup = supersededIndices(blocks, toolCallIndex(blocks));
		const idxOf = (id: string) => blocks.findIndex((b) => b.entryId === id);
		expect(sup.s1.has(idxOf("r1"))).toBe(true); // error resolved by c2!
		expect(sup.all.has(idxOf("r2"))).toBe(false);
		expect(sup.all.has(idxOf("r3"))).toBe(false); // distinct step 1 vs step 2 kept!
		expect(sup.all.has(idxOf("r4"))).toBe(false);
	});

	test("Sweep-Line NCut semantic cut selector is 100% deterministic and avoids bisecting shared-entity clusters", () => {
		const entries = [
			U("u1", "investigate auth_token_parser.ts"),
			A("a1", [{ id: "c1", name: "read", arguments: { path: "src/auth_token_parser.ts" } }], "checking auth_token_parser.ts"),
			R("r1", "c1", "read", "auth_token_parser.ts validateJwtSignature"),
			A("a2", [{ id: "c2", name: "edit", arguments: { path: "src/auth_token_parser.ts" } }], "fixed validateJwtSignature in auth_token_parser.ts"),
			R("r2", "c2", "edit", "updated src/auth_token_parser.ts"),
			A("a3", [], "auth_token_parser.ts done"),
			U("u2", "now optimize cache_billing_engine.ts"),
			A("a4", [{ id: "c3", name: "read", arguments: { path: "src/cache_billing_engine.ts" } }], "reading cache_billing_engine.ts"),
			R("r3", "c3", "read", "cache_billing_engine.ts computeRewriteCost"),
		];
		const blocks = buildBlocks(entries);
		const calls = toolCallIndex(blocks);
		const u2Idx = blocks.findIndex((b) => b.entryId === "u2");
		const cands = [blocks.findIndex((b) => b.entryId === "a2"), blocks.findIndex((b) => b.entryId === "a3"), u2Idx];
		const pick1 = selectSemanticCut(blocks, calls, cands);
		const pick2 = selectSemanticCut(blocks, calls, cands);
		expect(pick1).toBe(pick2); // I4 determinism
		expect(pick1).toBe(u2Idx); // clean boundary between auth_token_parser and cache_billing_engine!
	});

	test("Prefix-Suffix Theorem 1B satisfies exact Topkis MP monotonicity across P in [0, 1]", () => {
		const entries: any[] = [U("u0", "start"), A("ax", [], "prose ".repeat(16_000))];
		for (let i = 0; i < 8; i++) {
			entries.push(U(`u${i + 1}`, `turn ${i + 1}`));
			entries.push(A(`a${i + 1}`, [{ id: `c${i + 1}`, name: "bash", arguments: { command: `run_job_${i}` } }]));
			entries.push(R(`r${i + 1}`, `c${i + 1}`, "bash", `job ${i} output line\n`.repeat(500)));
			entries.push(A(`z${i + 1}`, [], "done"));
		}
		entries.push(U("uP", "prev"), A("aP", [], "ok"), U("uN", "now"));
		const pr = lawPrices("automatic", false, { r: 0.0584, w: 1, out: 6, n: 10, lastTs: Date.now() });
		const grid = [0, 0.1, 0.25, 0.49, 0.51, 0.75, 0.9, 1.0];
		const afters = grid.map((pWarm) => {
			const res = plan(entries, { cwd: ".", promptPending: false, coldCap: 40_000, model: { contextWindow: 1_000_000 }, law: { pr, g: 2_500, pWarm } });
			return res ? res.f.ctxAfterFolds : Infinity;
		});
		for (let i = 1; i < afters.length; i++) {
			expect(afters[i]).toBeGreaterThanOrEqual(afters[i - 1] - 1e-6); // A(P1) <= A(P2) unconditionally!
		}
	});
});

describe("v0.6 P5 & P6: summary narrative unstarvation, usage-derived true kappa, 0-FPR quantum & storm guard", () => {
	test("summary drops S1-resolved errors, collapses retries, and unstarves narrative under scale.c > 1", async () => {
		const entries = [
			U("u1", "build and pass tests"),
			A("a1", [{ id: "c1", name: "bash", arguments: { command: "bun test src/alpha.ts" } }]),
			R("r1", "c1", "bash", "FAIL resolved_error_token\nCommand exited with code 1", true),
			A("a2", [{ id: "c2", name: "bash", arguments: { command: "bun test src/alpha.ts" } }]),
			R("r2", "c2", "bash", "10 passed\nCommand exited with code 0", false),
			A("a3", [{ id: "c3", name: "bash", arguments: { command: "bun test src/beta.ts" } }]),
			R("r3", "c3", "bash", "FAIL active_unresolved_error\nCommand exited with code 1", true),
			U("u2", "keep going"),
		];
		const blocks = buildBlocks(entries);
		const sk = skeleton(blocks.slice(0, -1), null, "");
		const parsed = parseSummary(sk.text);
		expect(parsed.errors.items.join("\n")).not.toContain("resolved_error_token"); // S1-resolved error dropped from ## Errors!
		expect(parsed.errors.items.join("\n")).toContain("active_unresolved_error"); // active error preserved!
		expect(sk.text).toContain("(×2)"); // retry chain collapsed!
		expect(parsed.cmds.items.length).toBeGreaterThanOrEqual(2);
		// Verify buildCut unstarves narrative budget when scale.c = 1.8
		let gotMaxTokens = 0;
		const p = planContext(entries, { cwd: ".", promptPending: false, coldCap: 100 });
		if (p) {
			const pCal = { ...p, cutIdx: blocks.length - 1, firstKeptEntryId: "u2", prefixTokens: 10_000, summaryTokensPlanned: 3_800, scale: { O: 0, c: 1.8 } };
			await buildCut(pCal as any, {
				complete: async (_m: any, req: any) => { gotMaxTokens = req.maxTokens; return { content: [{ type: "text", text: "## Decisions\nok" }], stopReason: "stop" }; },
				model: { id: "m", provider: "p" },
				apiKey: "k",
				signal: new AbortController().signal,
			});
			expect(gotMaxTokens).toBeGreaterThan(1_000); // unstarved (was starved to 300 when scale.c=1.8!)
		}
	});

	test("extractPriceRatio, detectQuantum (q=128 & tailOff=2049, 0 FPR on noise), and burstEvictRate persist cleanly via WAL", () => {
		const geminiRatio = extractPriceRatio({ input: 2000, cacheRead: 50_000, cacheWrite: 0, output: 500, cost: { input: 0.005, cacheRead: 0.0073, cacheWrite: 0, output: 0.0075 } });
		expect(geminiRatio).not.toBeNull();
		expect(geminiRatio![0]).toBeCloseTo(0.0584, 3);
		expect(geminiRatio![2]).toBeCloseTo(6.0, 2);

		// Difference-GCD detects q=128 and modal tailOff=2049 with 0 false positives on pseudo-random noise
		expect(detectQuantum(Array.from({ length: 10 }, (_, i) => 12800 + i * 384), [])).toEqual({ q: 128, tailOff: 0 });
		expect(detectQuantum(Array.from({ length: 10 }, (_, i) => 40000 + i * 773), Array.from({ length: 10 }, () => 2049))).toEqual({ q: 1, tailOff: 2049 });
		expect(detectQuantum([10311, 14923, 19841, 24107, 29717, 35111, 41203, 47809], [17, 83, 411, 29, 912, 55, 307, 619])).toEqual({ q: 1, tailOff: 0 });

		// WAL persistence round-trip + storm r_eff check
		const path = join(tmpdir(), `pi-zip-v06-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
		try {
			for (let i = 0; i < 22; i++) {
				record("p/gem", {
					explicit: false,
					total: 50_000,
					priceRatio: geminiRatio!,
					burstAlive: i % 5 !== 0, // 20% storm eviction rate!
					quantumSample: [40_000 + i * 773, 40_000 + i * 773 + 2049],
				}, path);
			}
			const st = loadStats(path);
			const pr = priceRatioOf(st, "p/gem");
			expect(pr?.r).toBeCloseTo(0.0584, 3);
			expect(lawPrices("automatic", false, pr).src).toBe("learned");
			expect(cacheQuantumOf(st, "p/gem").tailOff).toBe(2049);
			const b = burstEvictRate(st, "p/gem");
			expect(b.q0).toBeGreaterThan(0.15);
			expect(b.n).toBeGreaterThan(15);
			// Active-burst competing-risks EOQ raises gain (folds earlier, matching Lean T7_i)
			const learnedPr = lawPrices("automatic", false, pr);
			const calm = lawTerms(70_000, 40_000, 1, null, learnedPr, 2_500, 0, 20_000, 20_000, 0, 0);
			const storm = lawTerms(70_000, 40_000, 1, null, learnedPr, 2_500, 0, 20_000, 20_000, 0, 0.20);
			expect(storm.phi).toBeGreaterThan(calm.phi);
			// Catoni grow() stays smooth and bounded
			expect(grow(2_500, [2_500, 2_500], 500_000).g).toBeLessThan(6_000);
			expect(lawOf([], { model: { provider: "p", id: "gem" }, ent: st.models["p/gem"], g: 2_500, justEdited: false, priceRatio: pr, burstQ0: 0.20 }, 1).burstQ0).toBe(0.20);
		} finally {
			rmSync(path, { force: true });
			rmSync(`${path}.wal`, { recursive: true, force: true });
		}
	});
});

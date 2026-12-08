// Regression & property tests for all 7 empirically verified v0.6 breakthroughs.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join } from "node:path";
import { normalizeCallArgs, selectSemanticCut, supersededIndices } from "../src/causal.ts";
import { grow, lawOf } from "../src/core.ts";
import { burstEvictRate, cacheQuantumOf, detectQuantum, extractPriceRatio, lawPrices, loadStats, priceRatioOf, record } from "../src/learn.ts";
import { clipMid, handleFor, makePlaceholder, PH_MAX_CHARS } from "../src/placeholder.ts";
import { buildBlocks, lawTerms, plan, planContext, quantumFloor, selectPlan, toolCallIndex } from "../src/plan.ts";
import { extractRegexDnfTrigrams, grepMatcher, registerRecallTool, resolveHandlesInBranch, searchOutputs } from "../src/recall.ts";
import { buildCut, parseSummary, skeleton } from "../src/summary.ts";
import { clip, safeSlice } from "../src/util.ts";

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

	test("early warnings never drown out late FATAL errors, and UTF-16 surrogates are never split", () => {
		const log = [
			...Array.from({ length: 160 }, (_, i) => `warning: unused local var_${i} in module_${i}.ts`),
			"FATAL: segfault in worker_pool_99 at checkpoint 42",
			"done emoji line 😀🚀🔥🎉✨🌟💎🎯".repeat(12),
		].join("\n");
		const ph = makePlaceholder(log, "bash", "cargo build", handleFor("e_warn"), 8, { isError: true })!;
		expect(ph.length).toBeLessThanOrEqual(PH_MAX_CHARS);
		expect(ph).toContain("worker_pool_99");
		const hasLoneSurrogate = (s: string) => /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
		expect(hasLoneSurrogate(ph)).toBe(false);
		expect(hasLoneSurrogate(clip("😀".repeat(40), 15))).toBe(false);
		expect(hasLoneSurrogate(clipMid("😀".repeat(40), 15))).toBe(false);
		expect(hasLoneSurrogate(safeSlice("a😀b", 0, 2))).toBe(false);
	});
});

describe("v0.6 P2: lossless 2-Level CGT + Compact Fixed Bloom grep acceleration (I2: 0 false negatives)", () => {
	test("exact parity with brute-force regex scan across 96 outputs, adversarial escapes, Unicode case-folds, and modifiers", () => {
		const outputs = Array.from({ length: 96 }, (_, i) => {
			const lines = Array.from({ length: 30 }, (_, l) => `doc ${i} line ${l} val=${(i * 31 + l * 7) % 997}`);
			if (i === 17) lines[12] = "critical: AlphaSignal_X99 triggered in worker";
			if (i === 53) lines[20] = "resolved: BetaMarker_K42 complete";
			if (i === 70) lines[4] = "hello ABC abcdef \x01xyz code 9abc here";
			if (i === 71) lines[6] = "greek abςcd and unit 10µm and (a+)+abςcd";
			if (i === 72) lines[8] = "result is )abc here and just bar here and say hello world";
			if (i === 73) lines[9] = "line1\nfoo\nline3\nsay ab😀 here";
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
			// All 12 Round-4 Red-Team P0-1 adversarial reproductions (must have 0 false negatives!)
			"\\u0041\\u0042\\u0043",
			"\\x41bcdef",
			"\\cAxyz",
			"\\071abc",
			"ab\u03c3cd",
			"10\u03bcm",
			"(a+)+ab\u03c3cd",
			"([)]abc)",
			"([)]foo)?bar",
			"(?i:hello)",
			"(?-m:^foo$)",
			"ab😀?",
		];
		expect(extractRegexDnfTrigrams("AlphaSignal_X99|BetaMarker_K42", false)).not.toBeNull();
		expect(extractRegexDnfTrigrams("a|b", false)).toBeNull(); // <3 bytes -> conservative fallback
		for (const q of queries) {
			const fast = searchOutputs(outputs, q);
			const { re } = grepMatcher(q);
			const expectedHandles = outputs.filter((o) => o.text.split("\n").some((l) => re.test(l))).map((o) => o.handle).reverse();
			expect(fast.sections.map((s) => s.handle)).toEqual(expectedHandles);
		}
		// Also verify (?-m:^foo$) works on tiny pool (< 64) where safeWholeRe runs directly
		const tiny = searchOutputs([{ handle: handleFor("tiny_mod"), text: "line1\nfoo\nline3", tool: "bash", turn: 1 }], "(?-m:^foo$)");
		expect(tiny.matched).toBe(1);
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

	test("Sweep-Line NCut semantic cut selector centers window on candCuts even when n > 512", () => {
		const entries: any[] = [];
		for (let i = 0; i < 650; i++) {
			const topic = i < 120 ? "alpha_billing_engine.ts" : "beta_search_router.ts";
			entries.push(U(`u${i}`, `work on ${topic}`));
			entries.push(A(`a${i}`, [], `updated ${topic} step_${i}`));
		}
		const blocks = buildBlocks(entries);
		const calls = toolCallIndex(blocks);
		const boundary = blocks.findIndex((b) => b.entryId === "u120");
		const cands = [boundary - 4, boundary - 2, boundary, boundary + 2];
		expect(selectSemanticCut(blocks, calls, cands)).toBe(boundary);
	});

	test("Prefix-Suffix Theorem 1B satisfies exact Topkis MP monotonicity including P = 0 vs P = 0.0001 (P0-2)", () => {
		const entries: any[] = [U("u0", "start"), A("ax", [], "prose ".repeat(22_000))];
		entries.push(U("u1", "t1"), A("a1", [{ id: "c1", name: "bash", arguments: { command: "cmd_1" } }]), R("r1", "c1", "bash", "x\n".repeat(10_000)), A("z1", [], "ok"));
		entries.push(U("u2", "t2"), A("a2", [{ id: "c2", name: "bash", arguments: { command: "cmd_2" } }]), R("r2", "c2", "bash", "y\n".repeat(8_000)), A("z2", [], "ok"));
		entries.push(U("u3", "t3"), A("a3", [{ id: "c3", name: "bash", arguments: { command: "cmd_3" } }]), R("r3", "c3", "bash", "z\n".repeat(14_000)), A("z3", [], "ok"));
		entries.push(U("uP", "prev"), A("aP", [], "ok"), U("uN", "now"));
		const pr = lawPrices("automatic", false, { r: 0.0584, w: 1, out: 6, n: 10, lastTs: Date.now() });
		const grid = [0, 0.0001, 0.1, 0.25, 0.49, 0.51, 0.75, 0.9, 1.0];
		const afters = grid.map((pWarm) => {
			const res = plan(entries, { cwd: ".", promptPending: false, coldCap: 40_000, model: { contextWindow: 1_000_000 }, law: { pr, g: 2_500, pWarm } });
			return res ? res.f.ctxAfterFolds : Infinity;
		});
		for (let i = 1; i < afters.length; i++) {
			expect(afters[i]).toBeGreaterThanOrEqual(afters[i - 1] - 1e-6); // A(P1) <= A(P2) unconditionally!
		}
		// Lean T6_iii quantumFloor conservative lower bound
		expect(quantumFloor(15_000, { q: 128, tailOff: 0 })).toBe(14_976);
		expect(quantumFloor(15_000, { q: 1, tailOff: 2049 })).toBe(12_951);
	});

	test("Round-5 P0-NEW regression: exact materialized Prefix-Suffix preserves MP on mixed dense/repetitive outputs across P=0->0.01 and P=0.01->0.015", () => {
		const dense = Array.from({ length: 300 }, (_, l) => `line_${l} key_${l}=val_${l * 97} ID-${l}-XYZ hash=${(((l + 1) * 2654435761) >>> 0).toString(16)} payload_seg`).join("\n");
		const rep = "ok\n".repeat(Math.floor((dense.length - 120) / 3));
		const entries1 = [
			U("u0", "start"), A("a1", [{ id: "c1", name: "bash", arguments: { command: "dense_cmd" } }]), R("r1", "c1", "bash", dense),
			A("z1", [], "prose ".repeat(22_000)),
			U("u2", "t2"), A("a2", [{ id: "c2", name: "bash", arguments: { command: "rep_cmd" } }]), R("r2", "c2", "bash", rep), A("z2", [], "ok"),
			U("u3", "t3"), A("a3", [], "ok"), U("u4", "t4"), A("a4", [], "ok"), U("u5", "now"),
		];
		const pr = lawPrices("explicit", false);
		const ps = [0, 0.0001, 0.005, 0.01, 0.015, 0.05, 0.25, 0.51, 1.0];
		let prevPlanA = -Infinity, prevSelA = -Infinity;
		for (const pWarm of ps) {
			const o: any = { cwd: ".", promptPending: false, coldCap: 40_000, model: { contextWindow: 1_000_000 }, foldsOnly: true, law: { pr, g: 2_500, pWarm } };
			const q = plan(entries1, o)!;
			const planA = q.f.ctxAfterFolds;
			const selA = selectPlan(q, o)?.ctxAfterFolds ?? q.f.ctxTokens;
			expect(planA).toBeGreaterThanOrEqual(prevPlanA - 1e-6);
			expect(selA).toBeGreaterThanOrEqual(prevSelA - 1e-6);
			prevPlanA = planA;
			prevSelA = selA;
		}
		// Counterexample 2: multi-block superseded dense + repetitive outputs (0.005 -> 0.01 -> 0.015)
		const d180 = Array.from({ length: 180 }, (_, l) => `line_${l} key_${l}=val_${l * 97} ID-${l}-XYZ hash=${(((l + 1) * 2654435761) >>> 0).toString(16)} payload_seg`).join("\n");
		const d500 = Array.from({ length: 500 }, (_, l) => `line_${l} key_${l}=val_${l * 97} ID-${l}-XYZ hash=${(((l + 1) * 2654435761) >>> 0).toString(16)} payload_seg`).join("\n");
		const r180 = "ok\n".repeat(Math.floor((d180.length - 120) / 3));
		const entries2 = [
			U("u0", "start"), A("a1", [{ id: "c1", name: "bash", arguments: { command: "s1_cmd" } }]), R("r1", "c1", "bash", d500),
			A("a1b", [{ id: "c1b", name: "bash", arguments: { command: "s1_cmd" } }]), R("r1b", "c1b", "bash", "ok"),
			A("z1", [], "prose ".repeat(14_000)),
			U("u2", "t2"),
			A("a2a", [{ id: "c2a", name: "bash", arguments: { command: "s2a_cmd" } }]), R("r2a", "c2a", "bash", d180),
			A("a2a2", [{ id: "c2a2", name: "bash", arguments: { command: "s2a_cmd" } }]), R("r2a2", "c2a2", "bash", "ok"),
			A("a2b", [{ id: "c2b", name: "bash", arguments: { command: "s2b_cmd" } }]), R("r2b", "c2b", "bash", d180),
			A("a2b2", [{ id: "c2b2", name: "bash", arguments: { command: "s2b_cmd" } }]), R("r2b2", "c2b2", "bash", "ok"),
			A("z2", [], "prose ".repeat(2_000)),
			U("u3", "t3"),
			A("a3a", [{ id: "c3a", name: "bash", arguments: { command: "s3a_cmd" } }]), R("r3a", "c3a", "bash", r180),
			A("a3a2", [{ id: "c3a2", name: "bash", arguments: { command: "s3a_cmd" } }]), R("r3a2", "c3a2", "bash", "ok"),
			A("a3b", [{ id: "c3b", name: "bash", arguments: { command: "s3b_cmd" } }]), R("r3b", "c3b", "bash", r180),
			A("a3b2", [{ id: "c3b2", name: "bash", arguments: { command: "s3b_cmd" } }]), R("r3b2", "c3b2", "bash", "ok"),
			A("z3", [], "ok"), U("u4", "t4"), A("a4", [], "ok"), U("u5", "t5"), A("a5", [], "ok"), U("u6", "now"),
		];
		prevPlanA = -Infinity;
		prevSelA = -Infinity;
		for (const pWarm of ps) {
			const o: any = { cwd: ".", promptPending: false, coldCap: 38_000, model: { contextWindow: 1_000_000 }, foldsOnly: true, law: { pr, g: 2_500, pWarm } };
			const q = plan(entries2, o)!;
			const planA = q.f.ctxAfterFolds;
			const selA = selectPlan(q, o)?.ctxAfterFolds ?? q.f.ctxTokens;
			expect(planA).toBeGreaterThanOrEqual(prevPlanA - 1e-6);
			expect(selA).toBeGreaterThanOrEqual(prevSelA - 1e-6);
			prevPlanA = planA;
			prevSelA = selA;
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
		// Live non-dead buildCut test verifying scale.c=1.8 unstarves the narrative prompt word budget (was 180 words -> >= 1000 words!)
		let promptText = "";
		const mockPlan: any = {
			blocks,
			calls: toolCallIndex(blocks),
			folds: [],
			cutIdx: blocks.length - 1,
			firstKeptEntryId: "u2",
			prefixTokens: 40_000,
			summaryTokensPlanned: 3_500, // tok4 under c=1.8 (~6,300 real tokens)
			sumTrigger: "cold",
			scale: { O: 0, c: 1.8 },
			ctxTokens: 60_000,
			ctxAfterFolds: 60_000,
			userTurns: 2,
		};
		const cut = await buildCut(mockPlan, {
			model: { id: "m", provider: "p" },
			modelRegistry: { getApiKey: async () => "k", complete: async (_m: any, req: any) => { promptText = JSON.stringify(req); return { content: [{ type: "text", text: "## Decisions\nok" }], stopReason: "stop" }; } },
		}, new AbortController().signal);
		expect(cut.llmOk).toBe(true);
		const wordMatch = /Stay under about (\d+) words/.exec(promptText);
		expect(wordMatch).not.toBeNull();
		expect(Number(wordMatch![1])).toBeGreaterThanOrEqual(1_000);
	});

	test("extractPriceRatio never poisons explicit-cache w=1.25 on warm turns, detectQuantum has 0 FPR, and WAL cleans up cleanly", () => {
		const geminiRatio = extractPriceRatio({ input: 2000, cacheRead: 50_000, cacheWrite: 0, output: 500, cost: { input: 0.005, cacheRead: 0.0073, cacheWrite: 0, output: 0.0075 } });
		expect(geminiRatio).not.toBeNull();
		expect(geminiRatio![0]).toBeCloseTo(0.0584, 3);
		expect(geminiRatio![1]).toBe(0); // unobserved cacheWrite sentinel
		expect(geminiRatio![2]).toBeCloseTo(6.0, 2);
		// Explicit-cache warm turn with small cw=100 (unobserved w -> sentinel 0) MUST keep w=1.25, NOT drop to 1.0!
		const claudeWarm = extractPriceRatio({ input: 300, cacheRead: 50_000, cacheWrite: 100, output: 200, cost: { input: 0.0009, cacheRead: 0.015, cacheWrite: 0.000375, output: 0.003 } });
		expect(claudeWarm).not.toBeNull();
		expect(claudeWarm![1]).toBe(0);
		const claudePr = lawPrices("explicit", false, { r: claudeWarm![0], w: claudeWarm![1], out: claudeWarm![2], n: 5, lastTs: Date.now() });
		expect(claudePr.w).toBe(1.25);
		expect(claudePr.r).toBeCloseTo(0.1, 3);

		// Difference-GCD detects q=128 (m >= 8) and modal tailOff=2049 with 0 false positives on noise or tiny n=7
		expect(detectQuantum(Array.from({ length: 10 }, (_, i) => 12800 + i * 384), [])).toEqual({ q: 128, tailOff: 0 });
		expect(detectQuantum(Array.from({ length: 7 }, (_, i) => 12800 + i * 512), [])).toEqual({ q: 1, tailOff: 0 }); // tiny n=7 guarded!
		expect(detectQuantum(Array.from({ length: 10 }, (_, i) => 40000 + i * 773), Array.from({ length: 10 }, () => 2049))).toEqual({ q: 1, tailOff: 2049 });
		expect(detectQuantum([10311, 14923, 19841, 24107, 29717, 35111, 41203, 47809], [17, 83, 411, 29, 912, 55, 307, 619])).toEqual({ q: 1, tailOff: 0 });

		// WAL persistence round-trip + storm r_eff check + clean WAL dir teardown
		const path = join(tmpdir(), `pi-zip-v06-${process.pid}-${Math.random().toString(36).slice(2)}.json`);
		const walDir = join(dirname(path), `.${basename(path)}.wal`);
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
			const learnedPr = lawPrices("automatic", false, pr);
			const calm = lawTerms(70_000, 40_000, 1, null, learnedPr, 2_500, 0, 20_000, 20_000, 0, 0);
			const storm = lawTerms(70_000, 40_000, 1, null, learnedPr, 2_500, 0, 20_000, 20_000, 0, 0.20);
			expect(storm.phi).toBeGreaterThan(calm.phi);
			expect(grow(2_500, [2_500, 2_500], 500_000).g).toBeLessThan(6_000);
			expect(lawOf([], { model: { provider: "p", id: "gem" }, ent: st.models["p/gem"], g: 2_500, justEdited: false, priceRatio: pr, burstQ0: 0.20, quantum: { q: 1, tailOff: 2049 } }, 1).quantum?.tailOff).toBe(2049);
			// Round-5 RD regression: recording events on model A must NEVER GC model B's learned "automatic" class (even when n === 0)
			record("p/auto_other", { explicit: false, total: 10_000 }, path);
			record("p/gem", { explicit: false, total: 50_000, burstAlive: true }, path);
			expect(loadStats(path).models["p/auto_other"]?.cls).toBe("automatic");
		} finally {
			rmSync(path, { force: true });
			rmSync(walDir, { recursive: true, force: true });
		}
	});
});

describe("v0.6.1 polish: Shannon-surprisal flat JSON array dedup + /fork parentSession recall fallback", () => {
	test("flat JSON arrays deduplicate repeated low-entropy fields, surface rare minority values, and never clip the newest record", () => {
		const agents = Array.from({ length: 21 }, (_, i) => ({
			name: i === 20 ? "worker-k3" : i === 7 ? "owed-reviewer" : `agent-role-${i}`,
			description: `Autonomous specialist #${i} for parallel research and verification runs`,
			model: i === 20 ? "prov-c/model-ultra" : i % 3 === 0 ? "prov-a/model-one" : i % 3 === 1 ? "prov-b/model-two" : "prov-d/model-three",
			source: i === 7 ? "package" : "user",
		}));
		const ph = makePlaceholder(JSON.stringify(agents), "subagents", '{"action":"agents"}', handleFor("a_flat"), 8)!;
		expect(ph.length).toBeLessThanOrEqual(PH_MAX_CHARS);
		// Rare minority enum value ("package") surfaces; majority ("user") appears at most ONCE (zero tail spam)
		expect(ph).toContain('[7].source: "package"');
		expect((ph.match(/\.source: "user"/g) ?? []).length).toBeLessThanOrEqual(1);
		// Repeated model strings appear at most ONCE each
		expect((ph.match(/prov-a\/model-one/g) ?? []).length).toBeLessThanOrEqual(1);
		expect((ph.match(/prov-b\/model-two/g) ?? []).length).toBeLessThanOrEqual(1);
		// Newest item [20] is NEVER dropped when maxChars trims lower-priority backfill
		expect(ph).toContain('[20].name: "worker-k3"');
		expect(ph).toContain('[20].model: "prov-c/model-ultra"');
		// High-cardinality unique names fill the budget instead of repeated constants
		expect((ph.match(/\.name: "/g) ?? []).length).toBeGreaterThanOrEqual(10);

		// Anti-overfit rename test: opaque keys preserve identical structural deduplication
		const renamed = agents.map((a) => ({ zz_n: a.name, zz_d: a.description, zz_m: a.model, zz_s: a.source }));
		const phR = makePlaceholder(JSON.stringify(renamed), "opaque_tool", "list", handleFor("a_flat_r"), 8)!;
		expect(phR.length).toBeLessThanOrEqual(PH_MAX_CHARS);
		expect(phR).toContain('[7].zz_s: "package"');
		expect((phR.match(/\.zz_s: "user"/g) ?? []).length).toBeLessThanOrEqual(1);
		expect(phR).toContain('[20].zz_n: "worker-k3"');
	});

	test("resolveHandlesInBranch and zip_recall fall back cleanly across /fork parentSession chains (multi-hop, cycle-safe, non-session safe)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-zip-fork-"));
		try {
			const gpFile = join(dir, "grandparent.jsonl");
			const pFile = join(dir, "parent.jsonl");
			const cFile = join(dir, "child.jsonl");
			const cycA = join(dir, "cycA.jsonl");
			const cycB = join(dir, "cycB.jsonl");
			const badFile = join(dir, "not-a-session.jsonl");

			const gpBody = "GRANDPARENT_EXACT_BYTES\nline2\n🚀 UTF-16 safe";
			const pBody = "PARENT_EXACT_BYTES\nsecond line";
			const altOrderBody = "ALT_KEY_ORDER_EXACT_BYTES";
			const hGp = handleFor("gp_res1");
			const hP = handleFor("p_res1");
			const hAlt = handleFor("p_alt1");

			// Grandparent has gp_res1 + its assistant toolCall
			writeFileSync(gpFile, [
				JSON.stringify({ type: "session", version: 3, id: "gp", timestamp: "2026-12-01T00:00:00Z", cwd: dir }),
				JSON.stringify({ type: "message", id: "gp_call1", parentId: null, timestamp: "2026-12-01T00:00:01Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc_gp", name: "read", arguments: { path: "/repo/gp.md" } }] } }),
				JSON.stringify({ type: "message", id: "gp_res1", parentId: "gp_call1", timestamp: "2026-12-01T00:00:02Z", message: { role: "toolResult", toolCallId: "tc_gp", toolName: "read", content: [{ type: "text", text: gpBody }] } }),
			].join("\n") + "\n");

			// Parent points to grandparent (relative path!), contains p_res1 and a differently key-ordered entry p_alt1
			writeFileSync(pFile, [
				JSON.stringify({ type: "session", version: 3, id: "p", timestamp: "2026-12-03T00:00:00Z", cwd: dir, parentSession: "grandparent.jsonl" }),
				JSON.stringify({ type: "message", id: "p_call1", parentId: null, timestamp: "2026-12-03T00:00:01Z", message: { role: "assistant", content: [{ type: "toolCall", id: "tc_p", name: "bash", arguments: { command: "git status" } }] } }),
				JSON.stringify({ type: "message", id: "p_res1", parentId: "p_call1", timestamp: "2026-12-03T00:00:02Z", message: { role: "toolResult", toolCallId: "tc_p", toolName: "bash", content: [{ type: "text", text: pBody }] } }),
				JSON.stringify({ id: "p_alt1", type: "message", parentId: "p_res1", timestamp: "2026-12-03T00:00:03Z", message: { role: "toolResult", toolCallId: "tc_missing", toolName: "read", content: [{ type: "text", text: altOrderBody }] } }),
			].join("\n") + "\n");

			// Direct resolveHandlesInBranch on empty child branch walks parent -> grandparent
			const res = resolveHandlesInBranch([], [hP, hGp, hAlt, "missing000"], pFile, cFile);
			expect(res.items[0].text).toBe(pBody);
			expect(res.items[0].label).toBe("bash git status");
			expect(res.entryIds[0]).toBe("p_res1");
			expect(res.items[1].text).toBe(gpBody);
			expect(res.items[1].label).toBe("read /repo/gp.md");
			expect(res.entryIds[1]).toBe("gp_res1");
			expect(res.items[2].text).toBe(altOrderBody);
			expect(res.items[3].text).toBeNull();

			// End-to-end through registerRecallTool execute()
			let toolDef: any;
			const recalled: string[][] = [];
			registerRecallTool({ registerTool: (t: any) => (toolDef = t) } as any, { onRecall: (hs) => recalled.push(hs) });
			const ctx = {
				sessionManager: {
					getBranch: () => [],
					getHeader: () => ({ type: "session", version: 3, id: "child", timestamp: "2026-12-06T00:00:00Z", cwd: dir, parentSession: pFile }),
					getSessionFile: () => cFile,
				},
			};
			const execOut = await toolDef.execute("id1", { handles: [hP, hGp] }, undefined, undefined, ctx);
			expect(execOut.isError).toBe(false);
			expect(execOut.details.resolved).toBe(2);
			expect(execOut.details.missing).toBe(0);
			expect(execOut.content[0].text).toContain(pBody);
			expect(execOut.content[0].text).toContain("bash git status");
			expect(execOut.content[0].text).toContain(gpBody);
			expect(execOut.content[0].text).toContain("read /repo/gp.md");
			expect(recalled[0]).toEqual([hP, hGp]);

			// Cycle guard (A <-> B) terminates cleanly without throwing
			writeFileSync(cycA, JSON.stringify({ type: "session", id: "a", parentSession: cycB }) + "\n");
			writeFileSync(cycB, JSON.stringify({ type: "session", id: "b", parentSession: cycA }) + "\n");
			expect(resolveHandlesInBranch([], ["nope000000"], cycA, cFile).items[0].text).toBeNull();

			// Non-session file guard: refuses to scan files whose header is not type==="session"
			writeFileSync(badFile, JSON.stringify({ type: "message", id: "p_res1", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "SECRET" }] } }) + "\n");
			expect(resolveHandlesInBranch([], [hP], badFile, cFile).items[0].text).toBeNull();

			// Missing parent file: fails silently (A3)
			expect(resolveHandlesInBranch([], [hP], join(dir, "does-not-exist.jsonl"), cFile).items[0].text).toBeNull();

			// Fast path: when handle is already in branch, parentSession is never needed
			const localBranch = [
				{ type: "message", id: "loc1", message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "LOCAL_WIN" }] } },
			];
			const fast = resolveHandlesInBranch(localBranch, [handleFor("loc1")], join(dir, "does-not-exist.jsonl"), cFile);
			expect(fast.items[0].text).toBe("LOCAL_WIN");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

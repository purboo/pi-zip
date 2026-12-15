import { describe, expect, test } from "bun:test";
import { decideEdits, decideTurnEnd } from "../src/core.ts";
import { applyLazyLens, LENS_MARK, makeLazyLens } from "../src/lens.ts";
import { makeMicroPlaceholder, MICRO_MIN_CHARS, MICRO_SWARM_COUNT, PH_MARK } from "../src/placeholder.ts";
import { buildBlocks, plan } from "../src/plan.ts";
import { effectiveHazard } from "../src/run.ts";
import { buildGen0, extractPinnedConstraints, isExploratoryQuestion, skeleton, verifySummaryLedger } from "../src/summary.ts";
import type { Any } from "../src/util.ts";

describe("v0.10.0 Pillar 1: Information-Theoretic Surprisal Lazy Lens", () => {
	test("JSON Shannon surprisal catches arbitrary rare enum values with ZERO error/task keywords", () => {
		const nodes = Array.from({ length: 600 }, (_, i) => ({
			id: `svc-${i.toString().padStart(4, "0")}`,
			zone: "az-1",
			tier: i === 247 ? "omega-rare" : "alpha-steady",
			latency_ms: i === 247 ? 8420 : 12,
			note: i === 247 ? "special-payload-xyz" : "steady-normal-baseline-padding-text",
		}));
		const raw = JSON.stringify({ cluster: "main", nodes }, null, 2);
		expect(raw.length).toBeGreaterThan(25_000);
		// Pass EMPTY taskEntities: detection must rely purely on Shannon surprisal + Welford Z-score
		const lens = makeLazyLens(raw, "read", "cluster.json", "h123456789", new Set());
		expect(lens.startsWith(LENS_MARK)).toBe(true);
		expect(lens.length).toBeLessThan(raw.length * 0.2);
		expect(lens).toContain("Outlier/high-surprisal JSON records (complete):");
		expect(lens).toContain("svc-0247");
		expect(lens).toContain("omega-rare");
		expect(lens).toContain("8420");
		expect(lens).toContain("special-payload-xyz");
	});

	test("Drain log-template surprisal surfaces rare non-error log lines and ignores prose files", () => {
		const lines: string[] = [];
		for (let i = 0; i < 400; i++) {
			lines.push(`2026-12-13T01:00:${String(i % 60).padStart(2, "0")}.000Z INFO worker=${i % 8} req=ab12cd34 status=200 bytes=${200 + i} msg="routine ok seq=${i}"`);
		}
		lines[211] = `2026-12-13T01:03:31.999Z [TRACE_PIVOT] hop=A->B token=PIVOT-9981Z latency_ms=912 outcome=DIVERTED`;
		const logText = lines.join("\n");
		const lens = makeLazyLens(logText, "read", "svc.log", "h987654321", new Set());
		expect(lens).toContain("[TRACE_PIVOT]");
		expect(lens).toContain("PIVOT-9981Z");
		expect(lens.length).toBeLessThan(logText.length * 0.2);
	});

	test("Enclosing structural record expansion preserves full braced record in truncated JSON slices", () => {
		const chunks: string[] = [];
		for (let i = 0; i < 200; i++) {
			if (i === 105) {
				chunks.push(
					`  {\n    "id": "nd-rare-77",\n    "region": "eu-west-1",\n    "state": "CRITICAL_FAULT",\n    "code": "E_RING_SPLIT",\n    "drift_ms": 612\n  },`,
				);
			} else {
				chunks.push(
					`  {\n    "id": "worker-${i}",\n    "region": "eu-west-1",\n    "state": "OK",\n    "code": null,\n    "drift_ms": 0\n  },`,
				);
			}
		}
		// Truncated slice (not valid complete JSON)
		const slice = chunks.join("\n").slice(3);
		const lens = makeLazyLens(slice, "read", "slice.json", "h555555555", new Set());
		expect(lens).toContain("nd-rare-77");
		expect(lens).toContain("CRITICAL_FAULT");
		expect(lens).toContain("E_RING_SPLIT");
		expect(lens).toContain("612");
	});
});

describe("v0.10.0 Pillar 2: Headroom-Aware Room-Preemption Shield & Post-Compaction Calibration", () => {
	test("preempts Pi native room compaction by reserving burst headroom for the next large tool output", () => {
		const big = (tag: string) => `${tag}\n` + Array.from({ length: 650 }, (_, i) => `2026-12-13T00:00:00Z INFO row=${i} payload=00000000000000000000000000000000`).join("\n");
		const m1 = big("FILE_1");
		const m2 = big("FILE_2");
		const m3 = big("FILE_3");
		// 3 x ~51KB files (~38K raw tok4). With tokenizer ratio c=2.0 -> ~76K real tokens on a 111.6K room.
		// Room guard reserves 1.15 * 25.6K (~29.4K) headroom -> roomGuard ~= 82K. Adding a 4th file crosses roomGuard!
		const m4 = big("FILE_4");
		const branch: Any[] = [
			{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "analyze shards" }] } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "f1.log" } }] } },
			{ type: "message", id: "t1", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: m1 }] } },
			{ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "f2.log" } }], usage: { input: 25600, cacheRead: 0, cacheWrite: 0 } } },
			{ type: "message", id: "t2", message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: m2 }] } },
			{ type: "message", id: "a3", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "read", arguments: { path: "f3.log" } }] } },
			{ type: "message", id: "t3", message: { role: "toolResult", toolCallId: "c3", toolName: "read", content: [{ type: "text", text: m3 }] } },
			{ type: "message", id: "a4", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "read", arguments: { path: "f4.log" } }] } },
			{ type: "message", id: "t4", message: { role: "toolResult", toolCallId: "c4", toolName: "read", content: [{ type: "text", text: m4 }] } },
		];
		const msgs = branch.map((e) => e.message);
		const sticky = new Map<string, string>();
		const res = applyLazyLens(msgs, { branch, room: 111_616, stickyCache: sticky });
		expect(res).not.toBeNull();
		expect(res!.lensed).toBeGreaterThanOrEqual(2);
		expect(sticky.size).toBe(res!.lensed);
		// Oldest files lensed first, newest file (t4) kept intact in full focus
		expect(res!.messages[2].content[0].text.startsWith(LENS_MARK)).toBe(true);
		expect(res!.messages[8].content[0].text.startsWith(LENS_MARK)).toBe(false);
	});

	test("resets runningEst at compaction entries so post-compaction tokenizer calibration stays accurate", () => {
		const big = "x".repeat(48_000);
		const branch: Any[] = [
			// Huge pre-compaction history that would dilute prefixEst if not reset at compaction
			{ type: "message", id: "old1", message: { role: "toolResult", toolCallId: "oldc", toolName: "read", content: [{ type: "text", text: "y".repeat(400_000) }] } },
			{ type: "compaction", id: "cmp1", summary: "compact summary" },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.log" } }] } },
			{ type: "message", id: "t1", message: { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: big }] } },
			// Real usage = 24,000 for 12,000 tok4 -> c = 2.0 (only detected if old1 was reset at cmp1!)
			{ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b.log" } }], usage: { input: 24_000, cacheRead: 0, cacheWrite: 0 } } },
			{ type: "message", id: "t2", message: { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: big }] } },
			{ type: "message", id: "a3", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "read", arguments: { path: "c.log" } }] } },
			{ type: "message", id: "t3", message: { role: "toolResult", toolCallId: "c3", toolName: "read", content: [{ type: "text", text: big }] } },
			{ type: "message", id: "a4", message: { role: "assistant", content: [{ type: "toolCall", id: "c4", name: "read", arguments: { path: "d.log" } }] } },
			{ type: "message", id: "t4", message: { role: "toolResult", toolCallId: "c4", toolName: "read", content: [{ type: "text", text: big }] } },
		];
		const activeMsgs = branch.slice(2).map((e) => e.message);
		// Active rawEst = 48K tok4; with c = 2.0 -> 96K real >= roomGuard(110K) (~78K), whereas with c = 1.0 -> 48K < guard!
		const res = applyLazyLens(activeMsgs, { branch, room: 110_000 });
		expect(res).not.toBeNull();
		expect(res!.lensed).toBeGreaterThanOrEqual(1);
	});
});

describe("v0.10.0 Pillar 3: Lindy Marathon Hazard & Pressure-Gated Micro-Bloat Swarm", () => {
	test("effectiveHazard is bit-for-bit identical for normal runs (<20 reqs) and decays monotonically in marathons", () => {
		expect(effectiveHazard(0.06, 0)).toBe(0.06);
		expect(effectiveHazard(0.06, 19)).toBe(0.06);
		expect(effectiveHazard(0, 100)).toBe(0);
		const h30 = effectiveHazard(0.06, 30);
		const h60 = effectiveHazard(0.06, 60);
		const h150 = effectiveHazard(0.06, 150);
		expect(h30).toBeLessThan(0.06);
		expect(h60).toBeLessThan(h30);
		expect(h150).toBeLessThan(h60);
		expect(h150).toBeLessThan(0.015);
	});

	test("makeMicroPlaceholder produces compact <=160c PH_MARK stubs with lossless recall handle", () => {
		expect(makeMicroPlaceholder("too short", "bash", "ls", "abcdefghij")).toBeNull();
		const text = "line\n".repeat(160); // 800 chars, inside [MICRO_MIN_CHARS, 1000]
		expect(text.length).toBeGreaterThanOrEqual(MICRO_MIN_CHARS);
		const ph = makeMicroPlaceholder(text, "bash", "git status", "abcdefghij");
		expect(ph).not.toBeNull();
		expect(ph!.startsWith(PH_MARK)).toBe(true);
		expect(ph!.length).toBeLessThanOrEqual(160);
		expect(ph).toContain('zip_recall("abcdefghij")');
	});

	test("micro-bloat swarm activates ONLY when >= 30 aged small outputs accumulate >= 24KB", () => {
		const mkEntry = (id: string, msg: Any) => ({ sourceEntry: { id, type: "message", message: msg }, messages: [msg] });
		const makeSession = (nSmall: number) => {
			const entries: Any[] = [];
			// Turn 1: nSmall small tool outputs (850 chars each, below normal 1000c MIN_FOLD_CHARS)
			entries.push(mkEntry("u1", { role: "user", content: [{ type: "text", text: "run checks" }], timestamp: 1000 }));
			for (let i = 0; i < nSmall; i++) {
				const cid = `call_${i}`;
				entries.push(mkEntry(`a_${i}`, { role: "assistant", content: [{ type: "toolCall", id: cid, name: "bash", arguments: { command: `check ${i}` } }], timestamp: 1000 + i * 2 }));
				entries.push(mkEntry(`t_${i}`, { role: "toolResult", toolCallId: cid, toolName: "bash", content: [{ type: "text", text: `output_${i}: ${"a".repeat(840)}` }], timestamp: 1001 + i * 2 }));
			}
			// Turn 2 & Turn 3 so Turn 1 is outside PROTECT_USER_TURNS = 2 and context > coldCap (40K)
			entries.push(mkEntry("u2", { role: "user", content: [{ type: "text", text: "turn 2 " + "z".repeat(80_000) }], timestamp: 5000 }));
			entries.push(mkEntry("a2", { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 5001 }));
			entries.push(mkEntry("u3", { role: "user", content: [{ type: "text", text: "turn 3 " + "w".repeat(80_000) }], timestamp: 6000 }));
			entries.push(mkEntry("a3", { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 6001 }));
			return entries;
		};
		// Below threshold (20 small outputs < 30): ZERO small outputs folded
		const smallBelow = plan(makeSession(20), { model: { contextWindow: 200_000 }, scale: { O: 0, c: 1, measured: true }, law: { pr: { w: 1, r: 0.1, out: 1, cls: "explicit" }, g: 2000, pWarm: 0 }, foldsOnly: true });
		expect(smallBelow?.f.folds.length ?? 0).toBe(0);
		// Above threshold (36 small outputs >= 30 and 30.6KB >= 24KB): micro-bloat swarm folds cleanly!
		const smallAbove = plan(makeSession(MICRO_SWARM_COUNT + 6), { model: { contextWindow: 200_000 }, scale: { O: 0, c: 1, measured: true }, law: { pr: { w: 1, r: 0.1, out: 1, cls: "explicit" }, g: 2000, pWarm: 0 }, foldsOnly: true });
		expect(smallAbove).not.toBeNull();
		expect(smallAbove!.f.folds.length).toBeGreaterThanOrEqual(MICRO_SWARM_COUNT);
		expect(smallAbove!.f.folds[0].ph.startsWith(PH_MARK)).toBe(true);
		expect(smallAbove!.f.folds[0].ph.length).toBeLessThanOrEqual(160);
	});
});

describe("v0.10.0 Pillar 4: Summary Hygiene (G0# Question Filter & Clean Deduped DEAD-ENDs)", () => {
	test("filters exploratory brainstorming questions out of G0# while preserving hard constraints", () => {
		expect(isExploratoryQuestion("Should we optimize this to v0.10.0?")).toBe(true);
		expect(isExploratoryQuestion("\u6211\u4eec\u8981\u4e0d\u8981\u7ee7\u7eed\u4f18\u5316\u641e\u51fa 0.10.0?")).toBe(true);
		expect(isExploratoryQuestion("\u80fd\u4e0d\u80fd\u76f4\u63a5\u7528 sub2api? \u6216 fork \u4e00\u4e2a\uff1f")).toBe(true);
		// Hard mandates/prohibitions MUST NOT be filtered
		expect(isExploratoryQuestion("Never touch proofs/FROZEN.sha256")).toBe(false);
		expect(isExploratoryQuestion("\u7981\u6b62\u4fee\u6539\u6570\u636e\u5e93 schema")).toBe(false);
		expect(isExploratoryQuestion("\u4e0d\u8981\u6539\u52a8\u516c\u5171 API \u63a5\u53e3")).toBe(false);

		const users = [
			"\u6211\u4eec\u8981\u4e0d\u8981\u7ee7\u7eed\u4f18\u5316\u641e\u51fa 0.10.0?",
			"\u80fd\u4e0d\u80fd\u76f4\u63a5\u7528 sub2api\uff1f",
			"Never modify proofs/FROZEN.sha256",
		];
		const g0 = buildGen0(null, users);
		expect(g0.items.length).toBe(1);
		expect(g0.items[0]).toBe("G0#1: Never modify proofs/FROZEN.sha256");
		const pinned = extractPinnedConstraints(users, []);
		expect(pinned.length).toBe(1);
		expect(pinned[0]).toContain("Never modify proofs/FROZEN.sha256");
	});

	test("verifySummaryLedger strips duplicate dashes, drops recon-miss probes, and deduplicates repeated failing commands", () => {
		const summary = "## Narrative\nCompleted initial analysis.";
		const deadEnds = [
			"- bash rg -n 'missing' src/: (no output) Command exited with code 1",
			"- bash bwrap --unshare-all sky:test: bwrap: Can't create file /etc/resolv.conf",
			"- bash bwrap --unshare-all sky:test: bwrap: Can't create file /etc/resolv.conf (retry 2)",
			"- bash bwrap --unshare-all sky:test: bwrap: Can't create file /etc/resolv.conf (retry 3)",
			"- bash cargo test: error[E0308]: mismatched types",
		];
		const out = verifySummaryLedger(summary, [], [], deadEnds);
		expect(out).not.toContain("- [DEAD-END] - ");
		expect(out).not.toContain("rg -n");
		const bwrapMatches = out.match(/bwrap/g) ?? [];
		expect(bwrapMatches.length).toBe(2); // command + message once (not 3 duplicate entries!)
		expect(out).toContain("- [DEAD-END] bash bwrap");
		expect(out).toContain("- [DEAD-END] bash cargo test");
	});
});

describe("v0.10.1 Production Soak Hardening", () => {
	test("micro-bloat swarm counts and compactly folds 1,001..2,000 char sub-foldMin outputs while keeping >2,000c full placeholders", () => {
		const mkEntry = (id: string, msg: Any) => ({ sourceEntry: { id, type: "message", message: msg }, messages: [msg] });
		const entries: Any[] = [];
		entries.push(mkEntry("u1", { role: "user", content: [{ type: "text", text: "run suite" }], timestamp: 1000 }));
		// 34 aged outputs of 1,450 chars (in the former 1,001..2,000 dead-zone: tok4 <= 500 foldMin, len > 1000 MIN_FOLD_CHARS)
		for (let i = 0; i < MICRO_SWARM_COUNT + 4; i++) {
			const cid = `mid_${i}`;
			entries.push(mkEntry(`am_${i}`, { role: "assistant", content: [{ type: "toolCall", id: cid, name: "bash", arguments: { command: `probe ${i}` } }], timestamp: 1000 + i * 2 }));
			entries.push(mkEntry(`tm_${i}`, { role: "toolResult", toolCallId: cid, toolName: "bash", content: [{ type: "text", text: `probe_${i}:\n${"x".repeat(1430)}` }], timestamp: 1001 + i * 2 }));
		}
		// 1 normal large output (> 2,000 chars) must still get a multi-line standard placeholder, NOT a 1-line micro stub
		entries.push(mkEntry("abig", { role: "assistant", content: [{ type: "toolCall", id: "cbig", name: "bash", arguments: { command: "big dump" } }], timestamp: 2000 }));
		entries.push(mkEntry("tbig", { role: "toolResult", toolCallId: "cbig", toolName: "bash", content: [{ type: "text", text: Array.from({ length: 80 }, (_, i) => `line ${i}: ${"k".repeat(40)}`).join("\n") }], timestamp: 2001 }));
		entries.push(mkEntry("u2", { role: "user", content: [{ type: "text", text: "t2 " + "z".repeat(80_000) }], timestamp: 5000 }));
		entries.push(mkEntry("a2", { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 5001 }));
		entries.push(mkEntry("u3", { role: "user", content: [{ type: "text", text: "t3 " + "w".repeat(80_000) }], timestamp: 6000 }));
		entries.push(mkEntry("a3", { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 6001 }));

		const out = plan(entries, { model: { contextWindow: 200_000 }, scale: { O: 0, c: 1, measured: true }, law: { pr: { w: 1, r: 0.1, out: 1, cls: "explicit" }, g: 2000, pWarm: 0 }, foldsOnly: true });
		expect(out).not.toBeNull();
		const midFolds = out!.f.folds.filter((f) => f.entryId.startsWith("tm_"));
		expect(midFolds.length).toBeGreaterThanOrEqual(MICRO_SWARM_COUNT);
		expect(midFolds[0].ph.length).toBeLessThanOrEqual(160);
		expect(midFolds[0].ph.includes("\n")).toBe(false);
		const bigFold = out!.f.folds.find((f) => f.entryId === "tbig");
		expect(bigFold).toBeDefined();
		expect(bigFold!.ph.includes("\n")).toBe(true);
	});

	test("decideEdits suppresses competing cold summary production when a ready summary already covers >= 60% of the prefix", () => {
		const mkEntry = (id: string, msg: Any) => ({ sourceEntry: { id, type: "message", message: msg }, messages: [msg] });
		const entries: Any[] = [];
		// 8 large user turns (~32K chars each -> ~10K tokens each, total ~80K tokens)
		for (let t = 1; t <= 8; t++) {
			entries.push(mkEntry(`u${t}`, { role: "user", content: [{ type: "text", text: `turn ${t} ` + "a".repeat(32_000) }], timestamp: t * 1000 }));
			entries.push(mkEntry(`a${t}`, { role: "assistant", content: [{ type: "text", text: `reply ${t} ` + "b".repeat(8_000) }], timestamp: t * 1000 + 500 }));
		}
		const mkOpts = (_cutAt?: string, foldsOnly?: boolean, ready?: readonly string[]) => ({
			o: {
				model: { contextWindow: 200_000 },
				scale: { O: 0, c: 1, measured: true },
				law: { pr: { w: 1, r: 0.1, out: 1, cls: "automatic" as const }, g: 2000, pWarm: 0 },
				foldsOnly,
				ready: ready ? [...ready] : undefined,
			},
			cal: { O: 0, c: 1, measured: true },
		});
		// Without any ready summary, at:"run" cold decision requests producing q.c
		const dEmpty = decideEdits({ at: "run", justEdited: false, pWarm: 0, entries, ready: [], opts: mkOpts });
		expect(dEmpty.produce).not.toBeNull();
		const targetKey = dEmpty.produce!.firstKeptEntryId!;
		const targetNum = Number(targetKey.slice(1));
		expect(targetNum).toBeGreaterThanOrEqual(4);
		// An earlier ready summary at u(targetNum-1) covers >= 75% (>= 60%) of q.c's prefix: at:"run" must NOT spawn a competing summary!
		const earlierKey = `u${targetNum - 1}`;
		const dCovered = decideEdits({ at: "run", justEdited: false, pWarm: 0, entries, ready: [{ key: earlierKey, running: false, summaryTokens: 2000 }], opts: mkOpts });
		expect(dCovered.produce).toBeNull();
	});

	test("summary hygiene filters Chinese interrogative particles without '?', long A-not-A brainstorming lines, and skeleton ## Errors recon misses", () => {
		// Real production soak leaks (encoded with ASCII \u escapes)
		expect(isExploratoryQuestion("check billing, sso \u5417\uff1fagent sso \u4e0d\u80fd\u767b\u9646\u5417")).toBe(true);
		expect(isExploratoryQuestion("agent sso \u4e0d\u80fd\u7528\u4e48")).toBe(true);
		// Long (> 96 char) brainstorming sentence whose only PIN_RE substring is inside "\u80fd\u4e0d\u80fd"
		const longBrainstorm = "\u6211\u7a81\u7136\u5728\u60f3\uff0c\u6211\u4eec\u6709\u51e0\u4e07\u4e2a\u6838\uff0c\u6709\u6ca1\u6709\u7528\u3002\u80fd\u4e0d\u80fd\u7528\u6765\u4f18\u5316\u5b83\uff0c\u7528\u8fd1\u51e0\u5341\u5e74\u7684\u5404\u79cd\u7406\u8bba\u3001\u9876\u4f1a\u8bba\u6587\u3001\u6570\u5b66\u7b49\u4e1c\u897f\u8fdb\u884c\u6df1\u5ea6\u63a2\u7d22\u548c\u7814\u7a76\u5206\u6790\u4e00\u4e0b\uff0c\u987a\u4fbf\u5bf9\u6bd4\u4e0d\u540c\u5b66\u79d1\u7684\u7b97\u6cd5\u6548\u679c\u5e76\u7ed9\u51fa\u4e00\u4e2a\u53ef\u91cf\u5316\u7684\u8bc4\u4f30\u65b9\u6848\u548c\u843d\u5730\u8def\u7ebf\u56fe (extended discussion).";
		expect(longBrainstorm.length).toBeGreaterThan(96);
		expect(isExploratoryQuestion(longBrainstorm)).toBe(true);
		// Polite hard prohibition ("\u522b\u7528") MUST still be preserved!
		expect(isExploratoryQuestion("\u80fd\u4e0d\u80fd\u522b\u7528 deepseek\uff0c\u6362\u6210 cli/neon?")).toBe(false);

		// skeleton() ## Errors must drop low-signal rg exit-1 recon miss while keeping real fatal errors
		const mkEntry = (id: string, msg: Any) => ({ sourceEntry: { id, type: "message", message: msg }, messages: [msg] });
		const blocks = buildBlocks([
			mkEntry("u1", { role: "user", content: [{ type: "text", text: "inspect repo" }], timestamp: 1000 }),
			mkEntry("a1", {
				role: "assistant",
				content: [
					{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "rg -n 'findGitRoot' src/types.d.ts" } },
					{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "rg -n 'secret' /root/protected" } },
					{ type: "toolCall", id: "c3", name: "bash", arguments: { command: "bun test" } },
				],
				timestamp: 1001,
			}),
			mkEntry("r1", { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: true, content: [{ type: "text", text: "(no output)\nCommand exited with code 1" }], timestamp: 1002 }),
			mkEntry("r2", { role: "toolResult", toolCallId: "c2", toolName: "bash", isError: true, content: [{ type: "text", text: "rg: /root/protected: Permission denied (os error 13)\nCommand exited with code 2" }], timestamp: 1003 }),
			mkEntry("r3", { role: "toolResult", toolCallId: "c3", toolName: "bash", isError: true, content: [{ type: "text", text: "TypeError: undefined is not a function\nCommand exited with code 1" }], timestamp: 1004 }),
		]);
		const sk = skeleton(blocks, null);
		const errSec = sk.text.slice(sk.text.indexOf("## Errors"));
		expect(errSec).not.toContain("findGitRoot");
		expect(errSec).toContain("Permission denied");
		expect(errSec).toContain("TypeError");
	});
});

describe("v0.10.2 Low-r Room Rescue & riskBlocked Rent Accounting", () => {
	const mkEntry = (id: string, msg: Any) => ({ sourceEntry: { id, type: "message", message: msg }, messages: [msg] });
	const buildLowRSession = () => {
		const entries: Any[] = [];
		// 4 older turns (~85K tokens prose + ~30K tokens foldable tool outputs) before 2 protected turns (~85K tokens)
		for (let t = 1; t <= 4; t++) {
			entries.push(mkEntry(`u${t}`, { role: "user", content: [{ type: "text", text: `turn ${t} task` }], timestamp: t * 10_000 }));
			for (let j = 0; j < 6; j++) {
				const cid = `c_${t}_${j}`;
				entries.push(mkEntry(`a_${t}_${j}`, {
					role: "assistant",
					content: [
						{ type: "text", text: `reasoning ${t}.${j} ` + "p".repeat(14_000) },
						{ type: "toolCall", id: cid, name: "bash", arguments: { command: `step ${t} ${j}` } },
					],
					timestamp: t * 10_000 + j * 100,
				}));
				entries.push(mkEntry(`r_${t}_${j}`, {
					role: "toolResult",
					toolCallId: cid,
					toolName: "bash",
					content: [{ type: "text", text: `output_${t}_${j}:\n` + "o".repeat(5_200) }],
					timestamp: t * 10_000 + j * 100 + 50,
				}));
			}
		}
		// 2 protected turns (~85K tokens total) -> total ~200K tokens
		entries.push(mkEntry("u5", { role: "user", content: [{ type: "text", text: "protected turn 5" }], timestamp: 50_000 }));
		entries.push(mkEntry("a5", { role: "assistant", content: [{ type: "text", text: "work5 " + "q".repeat(120_000) }], timestamp: 50_500 }));
		entries.push(mkEntry("u6", { role: "user", content: [{ type: "text", text: "protected turn 6" }], timestamp: 60_000 }));
		entries.push(mkEntry("a6", { role: "assistant", content: [{ type: "text", text: "work6 " + "r".repeat(220_000) }], timestamp: 60_500 }));
		return entries;
	};

	test("riskBlocked=true returns full v.folds so decideEdits accrues full missed fold savings into rentNext", () => {
		const entries = buildLowRSession();
		const pr = { w: 1, r: 0.05, input: 1, out: 5, cls: "automatic" as const };
		const model = { contextWindow: 272_000 };
		const cal = { O: 0, c: 1, real: 0, est: 0, source: "default" as const, oSource: "default" as const };
		const qWarm = plan(entries, { cwd: ".", model, reserve: 16_384, scale: cal, law: { pr, g: 1_400, pWarm: 1, h: 0.0164 } });
		const qCold = plan(entries, { cwd: ".", model, reserve: 16_384, scale: cal, law: { pr, g: 1_400, pWarm: 0, h: 0.0164 } });
		expect(qWarm).not.toBeNull();
		expect(qWarm!.f.riskBlocked).toBe(true);
		// Must retain the full foldable set rather than collapsing to a 1-item tail fragment
		expect(qWarm!.f.folds.length).toBe(qCold!.f.folds.length);
		expect(qWarm!.f.folds.length).toBeGreaterThanOrEqual(20);
		const d = decideEdits({
			at: "turn_end", justEdited: false, pWarm: 1, entries, ready: [],
			opts: (_c, foldsOnly, ready) => ({
				o: { cwd: ".", model, reserve: 16_384, scale: cal, rent: 0, law: { pr, g: 1_400, pWarm: 1, h: 0.0164 }, foldsOnly, ready: ready ? [...ready] : undefined },
				cal,
			}),
		});
		expect(d.p).toBeNull();
		// Full missed fold savings (~28K tokens) accrue into rentNext (not collapsed to ~200 tokens)
		expect(d.rentNext).toBeGreaterThan(20_000);
	});

	test("low-r room-pressure rescue triggers at room while staying P-monotone and LW-sound", () => {
		const entries = buildLowRSession();
		const pr = { w: 1, r: 0.05, input: 1, out: 5, cls: "automatic" as const };
		const model = { contextWindow: 272_000 }; // room = 247,424
		const mkOpts = (O: number, pWarm: number) => (_c?: string, foldsOnly?: boolean, ready?: readonly string[]) => {
			const cal = { O, c: 1, real: 0, est: 0, source: "default" as const, oSource: "default" as const };
			return {
				o: { cwd: ".", model, reserve: 16_384, scale: cal, rent: 0, trace: [] as Any[], law: { pr, g: 1_400, pWarm, h: 0.0164 }, foldsOnly, ready: ready ? [...ready] : undefined },
				cal,
			};
		};

		// 1. Below room (~200K): warm summary does not pay yet (normal economic hold)
		const dMid = decideTurnEnd({ failed: false, justEdited: false, pWarm: 1, ready: [], entries, opts: mkOpts(0, 1), q90Ms: () => 30_000, reqMs: 12_000, turnReqs: 30 });
		expect(dMid.room).toBeNull();
		expect(dMid.produce).toBeNull();

		// 2. At room (~249K >= 247.4K): room rescue finds the profitable full-plan cut even though standalone summary Phi<1
		const dRoom = decideTurnEnd({ failed: false, justEdited: false, pWarm: 1, ready: [], entries, opts: mkOpts(49_000, 1), q90Ms: () => 30_000, reqMs: 12_000, turnReqs: 30 });
		expect(dRoom.room).not.toBeNull();
		expect(dRoom.room!.firstKeptEntryId).toBe("u5");

		// 3. LW & MP verification across P grid at room: trace has summary immediately before accepted cut plan, monotone in P
		for (const p of [0, 0.25, 0.5, 0.75, 1]) {
			const { o } = mkOpts(49_000, p)();
			const q = plan(entries, o);
			expect(q?.c).not.toBeNull();
			expect(q!.c!.firstKeptEntryId).toBe("u5");
			const last = o.trace[o.trace.length - 1];
			const prev = o.trace[o.trace.length - 2];
			expect(last.where).toBe("plan");
			expect(last.cut).toBe(true);
			expect(last.ok).toBe(true);
			expect(prev.where).toBe("summary");
		}
	});
});

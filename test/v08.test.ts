import { describe, expect, test } from "bun:test";
import { computeBlockRelevance } from "../src/causal.ts";
import { lawPrices } from "../src/learn.ts";
import { handleFor, makePlaceholder, pickKeyLines } from "../src/placeholder.ts";
import { buildBlocks, cliffGain, extractModelTiers, lawTerms, planContext, toolCallIndex, type PriceTier } from "../src/plan.ts";
import { extractPinnedConstraints } from "../src/summary.ts";
import { A, R, U } from "./helpers.ts";

describe("v0.8.0: Veinott-Harrison price cliff awareness (P-free, Topkis MP safe)", () => {
	test("extractModelTiers parses pi-ai cost.tiers and ignores flat models", () => {
		expect(extractModelTiers({ cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } })).toBeUndefined();
		const tiers = extractModelTiers({
			cost: {
				input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75,
				tiers: [
					{ inputTokensAbove: 200_000, input: 6, output: 22.5, cacheRead: 0.6, cacheWrite: 7.5 },
					{ inputTokensAbove: 100_000, input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, // flat no-op
				],
			},
		});
		expect(tiers).toEqual([{ above: 200_000, mr: 2, mw: 2, mo: 1.5 }]);
	});

	test("cliffGain is 0 below cliff, positive when crossing cliff, nondecreasing in D, and strictly P-free", () => {
		const pr = lawPrices("explicit", false);
		const tiers: PriceTier[] = [{ above: 200_000, mr: 2, mw: 2, mo: 1.5 }];
		// Both below cliff -> 0
		expect(cliffGain(tiers, 180_000, 120_000, pr, 2_500, 0)).toBe(0);
		// Both above cliff -> 0
		expect(cliffGain(tiers, 260_000, 210_000, pr, 2_500, 0)).toBe(0);
		// Crossing 200K cliff from 220K -> 150K saves substantial cliff rent
		const g1 = cliffGain(tiers, 220_000, 180_000, pr, 2_500, 0);
		const g2 = cliffGain(tiers, 220_000, 140_000, pr, 2_500, 0);
		expect(g1).toBeGreaterThan(100_000);
		expect(g2).toBeGreaterThan(g1); // monotone in D = B - A

		// Without tiers, warm lawTerms at B=220K -> A=160K (D=60K, g=4K, T=160K) does not pay; with 200K 2x cliff it pays!
		const flat = lawTerms(220_000, 160_000, 0.9, null, pr, 4_000, 0, 160_000);
		const cliff = lawTerms(220_000, 160_000, 0.9, null, pr, 4_000, 0, 160_000, 20_000, 0, 0, tiers);
		expect(flat.ok).toBe(false);
		expect(cliff.ok).toBe(true);
		expect(cliff.phi).toBeGreaterThan(1);
	});
});

describe("v0.8.0: Tishby Observed-Y placeholder & Khuller-Moss-Naor dual-greedy", () => {
	test("downstream grounded identifiers lift otherwise-buried lines into the 1280-char placeholder", () => {
		const lines: string[] = ["header line"];
		for (let i = 1; i <= 180; i++) {
			if (i === 95) {
				lines.push("row 95 status=ok node=quorum_shard_alpha_95 checksum=9f8e7d6c5b4a");
			} else {
				lines.push(`row ${i} metric_alpha=${i * 17} metric_beta=${i * 31} status=normal`);
			}
		}
		lines.push("footer line");
		const big = lines.join("\n");
		const ds = new Set(["quorum_shard_alpha_95", "9f8e7d6c5b4a"]);
		const picked = pickKeyLines(big, 6, 800, ds);
		expect(picked.some((k) => k.text.includes("quorum_shard_alpha_95"))).toBe(true);
		const ph = makePlaceholder(big, "read", "data.log", "h123456789", 6, { downstreamTokens: ds });
		expect(ph).not.toBeNull();
		expect(ph!.length).toBeLessThanOrEqual(1280);
		expect(ph!).toContain("quorum_shard_alpha_95");
	});
});

describe("v0.8.0: ACT-R activation + S3-FIFO probation/ghost promotion", () => {
	test("referenced outputs get higher activation (>1), old unreferenced outputs demote to 0.5, recalled promotes >= 2.0", () => {
		const entries: any[] = [];
		let id = 1;
		const nextId = () => `e${id++}`;
		const mkCall = (toolCallId: string, path: string) => {
			const m = { role: "assistant", content: [{ type: "toolCall", id: toolCallId, name: "read", arguments: { path } }] };
			return { sourceEntry: { id: nextId(), type: "message", message: m }, messages: [m] };
		};
		const mkAsst = (text: string) => {
			const m = { role: "assistant", content: [{ type: "text", text }] };
			return { sourceEntry: { id: nextId(), type: "message", message: m }, messages: [m] };
		};
		const mkRes = (trId: string, toolCallId: string, body: string) => {
			const m = { role: "toolResult", toolCallId, toolName: "read", isError: false, content: [{ type: "text", text: body }] };
			return { sourceEntry: { id: trId, type: "message", message: m }, messages: [m] };
		};
		const mkPair = (toolCallId: string, path: string, body: string, followText: string) => {
			entries.push(mkCall(toolCallId, path));
			const trId = nextId();
			entries.push(mkRes(trId, toolCallId, body));
			entries.push(mkAsst(followText));
			return trId;
		};
		entries.push(U(nextId(), "investigate"));
		const trAnchor = mkPair("c1", "src/anchor_mod.ts", "export const ANCHOR_TOKEN_XYZ = 42;\n" + "x".repeat(4000), "Noted ANCHOR_TOKEN_XYZ in src/anchor_mod.ts");
		const trNoise = mkPair("c2", "logs/noise_dump.txt", "random_unreferenced_blob_999\n" + "y".repeat(4000), "Moving on to next check.");
		// Add 6 more assistant steps so trNoise reaches age >= 6 with 0 downstream refs
		for (let i = 0; i < 6; i++) {
			entries.push(mkAsst(`step ${i} referencing ANCHOR_TOKEN_XYZ again`));
		}
		const blocks = buildBlocks(entries);
		const calls = toolCallIndex(blocks);
		const bAnchor = blocks.find((b) => b.entryId === trAnchor)!;
		const bNoise = blocks.find((b) => b.entryId === trNoise)!;

		const rel1 = computeBlockRelevance(blocks, calls);
		expect(rel1.downstream.get(bAnchor.idx)?.has("anchor_token_xyz")).toBe(true);
		expect(rel1.activation.get(bAnchor.idx)!).toBeGreaterThan(1.3);
		expect(rel1.activation.get(bNoise.idx)!).toBe(0.5);

		// Ghost promotion when recalled
		const recalled = new Set([handleFor(trNoise)]);
		const rel2 = computeBlockRelevance(blocks, calls, recalled, handleFor);
		expect(rel2.activation.get(bNoise.idx)!).toBeGreaterThanOrEqual(2.0);
	});
});

describe("v0.8.0: Anti-forgetting pinned constraints (tier-0 root retention + polarity supersession)", () => {
	test("preserves earliest 2 root constraints past 12 items and marks polarity reversals as [superseded]", () => {
		const reqs: string[] = [
			"Must keep legacy_api_v1 strictly compatible.",
			"Never modify proofs/FROZEN.sha256.",
			"Always enable strict_cache_mode for billing.",
		];
		for (let i = 1; i <= 12; i++) {
			reqs.push(`Must validate checkpoint_rule_${i} before release.`);
		}
		reqs.push("Never enable strict_cache_mode for billing.");
		const pinned = extractPinnedConstraints(reqs, []);
		expect(pinned.length).toBeLessThanOrEqual(12);
		// Earliest 2 root constraints survive past 12 newer constraints!
		expect(pinned.some((l) => l.includes("legacy_api_v1"))).toBe(true);
		expect(pinned.some((l) => l.includes("proofs/FROZEN.sha256"))).toBe(true);

		// Polarity reversal marking on a smaller list where both fit
		const rev = extractPinnedConstraints([
			"Always enable strict_cache_mode for billing.",
			"Never enable strict_cache_mode for billing.",
		], []);
		expect(rev[0]).toContain("[superseded]");
		expect(rev[1]).not.toContain("[superseded]");
	});
});

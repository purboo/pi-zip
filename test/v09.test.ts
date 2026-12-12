import { describe, expect, test } from "bun:test";
import { applyLazyLens, extractTaskEntities, LENS_MARK, makeLazyLens } from "../src/lens.ts";
import { handleFor } from "../src/placeholder.ts";
import { buildGen0, GEN0_HEAD, LEDGER_HEAD, REVOKES_HEAD, skeleton, SUMMARY_MARK, verifySummaryLedger } from "../src/summary.ts";
import { lv18RevisitWeight } from "../src/causal.ts";
import { buildBlocks } from "../src/plan.ts";
import { type Any } from "../src/util.ts";

const U = (id: string, text: string) => {
	const m = { role: "user", content: [{ type: "text", text }], timestamp: 1000 };
	return { sourceEntry: { id, type: "message", message: m }, messages: [m] };
};
const A = (id: string, text = "ok") => {
	const m = { role: "assistant", content: [{ type: "text", text }], timestamp: 1001 };
	return { sourceEntry: { id, type: "message", message: m }, messages: [m] };
};

describe("v0.9.0 Track A: Coverage-Preserving Zero-Waste Lazy Lens", () => {
	test("does not trigger below price cliff guard", () => {
		const msg = { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "x".repeat(40_000) }] };
		const branch = [
			{ id: "e1", type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "big.json" } }] } },
			{ id: "e2", type: "message", message: msg },
		];
		const res = applyLazyLens([msg], { branch, tiers: [{ above: 200_000, mr: 2, mw: 2, mo: 1.5 }] });
		expect(res).toBeNull();
	});

	test("triggers near 200K price cliff, preserves JSON alert/entity fields & exact lossless handle, never mutates input", () => {
		const records: Record<string, Any> = {};
		for (let i = 0; i < 1600; i++) {
			records[`svc_${i}`] = { status: "ok", port: 8000 + i, payload: "a".repeat(220) };
		}
		records["svc_alpha_991"] = { status: "CRITICAL_MISMATCH", port: 9991, token: "deadbeef991" };
		const bigJson = JSON.stringify({ meta: { env: "prod" }, services: records }, null, 2);
		expect(bigJson.length).toBeGreaterThan(400_000);

		const userMsg = { role: "user", content: [{ type: "text", text: "Inspect svc_alpha_991 and report any CRITICAL_MISMATCH token." }] };
		const asstMsg = { role: "assistant", content: [{ type: "toolCall", id: "call-big", name: "read", arguments: { path: "snapshot.json" } }] };
		const trMsg = { role: "toolResult", toolCallId: "call-big", toolName: "read", content: [{ type: "text", text: bigJson }] };
		const filler = { role: "toolResult", toolCallId: "call-fill", toolName: "bash", content: [{ type: "text", text: "noise\n".repeat(40_000) }] };

		const branch = [
			{ id: "u1", type: "message", message: userMsg },
			{ id: "a1", type: "message", message: asstMsg },
			{ id: "r-big", type: "message", message: trMsg },
			{ id: "r-fill", type: "message", message: filler },
		];
		const inputMsgs = [userMsg, asstMsg, trMsg, filler];
		const res = applyLazyLens(inputMsgs, {
			branch,
			tiers: [{ above: 200_000, mr: 2, mw: 2, mo: 1.5 }],
		});
		expect(res).not.toBeNull();
		expect(res!.lensed).toBeGreaterThanOrEqual(1);
		expect(res!.savedTok).toBeGreaterThan(50_000);
		// Original array untouched
		expect((trMsg.content[0] as Any).text.length).toBe(bigJson.length);
		// Lensed content keeps exact handle, alert field, and task entity match
		const lensedText = (res!.messages[2].content[0] as Any).text as string;
		expect(lensedText.startsWith(LENS_MARK)).toBe(true);
		expect(lensedText).toContain(handleFor("r-big"));
		expect(lensedText).toContain("svc_alpha_991");
		expect(lensedText).toContain("CRITICAL_MISMATCH");
		expect(lensedText).toContain("zip_recall");
	});

	test("never lenses zip_recall results", () => {
		const zrMsg = { role: "toolResult", toolCallId: "c-zr", toolName: "zip_recall", content: [{ type: "text", text: "x".repeat(700_000) }] };
		const branch = [{ id: "e-zr", type: "message", message: zrMsg }];
		const res = applyLazyLens([zrMsg], {
			branch,
			tiers: [{ threshold: 200_000, input: 2, cacheRead: 0.2, cacheWrite: 2, output: 10 }],
		});
		expect(res).toBeNull();
	});

	test("extractTaskEntities & makeLazyLens preserve error lines and task entity windows in logs", () => {
		const lines = Array.from({ length: 1200 }, (_, i) => `2026-12-12 INFO worker-${i} heartbeat ok`);
		lines[612] = "2026-12-12 ERROR payment_gateway_v7 checksum_fail code=E_7741";
		const ents = extractTaskEntities([{ role: "user", content: [{ type: "text", text: "Find payment_gateway_v7 failure code" }] }]);
		expect(ents.has("payment_gateway_v7")).toBe(true);
		const lens = makeLazyLens(lines.join("\n"), "bash", "cat app.log", "abc1234567", ents);
		expect(lens).toContain("E_7741");
		expect(lens).toContain("L613:");
		expect(lens).toContain('zip_recall("abc1234567"');
	});
});

describe("v0.9.0 Track B: Append-Only Gen-0 Cold Prefix (byte-prefix stability across compactions)", () => {
	test("Gen-0 prefix stays byte-for-byte identical across compactions and records revocations in Gen-1", () => {
		const b1 = buildBlocks([
			U("u1", "You must always use strict TypeScript and never use Redis for caching."),
			A("a1", "Understood."),
		]);
		const s1 = skeleton(b1, null);
		expect(s1.text).toContain(GEN0_HEAD);
		expect(s1.text).toContain("G0#1:");
		// Gen-0 appears BEFORE variable Covers counter
		expect(s1.text.indexOf(GEN0_HEAD)).toBeLessThan(s1.text.indexOf("Covers "));

		// Exact byte prefix of gen1 up through its Gen-0 block
		const gen1Prefix = [SUMMARY_MARK, GEN0_HEAD, ...s1.gen0.items].join("\n");
		expect(s1.text.startsWith(gen1Prefix)).toBe(true);

		// Generation 2: user reverses Redis constraint ("Instead, always use Redis for caching")
		const b2 = buildBlocks([
			U("u2", "Instead, always use Redis for caching and keep port 8222 locked."),
			A("a2", "Switched to Redis."),
		]);
		const s2 = skeleton(b2, s1.text);
		// Byte-Prefix Property: s2 starts with exact gen1Prefix (zero in-place mutation of G0#1!)
		expect(s2.text.startsWith(gen1Prefix)).toBe(true);
		expect(s2.gen0.rebased).toBe(false);
		expect(s2.text).toContain("G0#2:");
		expect(s2.text).toContain(REVOKES_HEAD);
		expect(s2.text).toContain("Revokes G0#1");
	});
});

describe("v0.9.0 Track C: Closed-Loop Verifiable State Ledger & LV18 Revisit Weights", () => {
	test("verifySummaryLedger hard-injects active constraints, revocations, and dead-ends missed by narrative", () => {
		const g = buildGen0(null, [
			"Must never write to production database prod_db_01.",
			"Override: now use replica_db_02 instead of production database prod_db_01.",
		]);
		const weakSummary = "## Narrative (model-written)\nWe discussed some database work and ran tests.";
		const verified = verifySummaryLedger(weakSummary, g.active, g.revocations, ["bash deploy.sh -> exit 1: EACCES /var/lib/prod"]);
		expect(verified).toContain(LEDGER_HEAD);
		expect(verified).toContain("replica_db_02");
		expect(verified).toContain("EACCES /var/lib/prod");
	});

	test("verifySummaryLedger injects nothing when narrative already covers all invariants", () => {
		const fullSummary = "## Narrative (model-written)\nMust never touch prod_db_01; always route reads to replica_db_02.";
		const verified = verifySummaryLedger(fullSummary, ["G0#1: Must never touch prod_db_01"], [], []);
		expect(verified).toBe(fullSummary);
	});

	test("lv18RevisitWeight is bounded, monotone in recall rate, and P-independent", () => {
		const wLow = lv18RevisitWeight(20, 0);
		const wMid = lv18RevisitWeight(10, 2);
		const wHigh = lv18RevisitWeight(10, 8);
		expect(wLow).toBeLessThan(wMid);
		expect(wMid).toBeLessThan(wHigh);
		expect(wLow).toBeGreaterThanOrEqual(0.74);
		expect(wHigh).toBeLessThanOrEqual(1.66);
	});
});

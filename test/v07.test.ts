import { describe, expect, test } from "bun:test";
import { checkEdits } from "../src/core.ts";
import { lawPrices } from "../src/learn.ts";
import { buildBlocks, compactionRoom, plan, planContext, UNIT } from "../src/plan.ts";
import { A, R, U } from "./helpers.ts";

describe("v0.7.0: Room-Pressure S2 Hysteresis (prevents ceiling-hugging cache thrashing)", () => {
	// 4 turns reading the exact same rotating log file (`data/live_feed.log`) with 30K real tokens each.
	// With model contextWindow = 128K -> compactionRoom = 103,424.
	// Turn 1 (30K) starts inside MIN_EXPECT (8192) on automatic caches (locked by MH).
	// Turns 3 & 4 (60K) are inside PROTECT_USER_TURNS = 2.
	// Total unedited = ~120K >= room (103,424).
	const big = 120_000; // chars -> 30,000 tokens at UNIT scale
	const makeCall = (id: string, callId: string) => {
		const m = { role: "assistant", content: [{ type: "text", text: "reading" }, { type: "toolCall", id: callId, name: "read", arguments: { path: "data/live_feed.log" } }] };
		return { sourceEntry: { id, type: "message", message: m }, messages: [m] };
	};
	const makeRead = (id: string, callId: string) => {
		const m = { role: "toolResult", toolCallId: callId, toolName: "read", isError: false, content: [{ type: "text", text: "line-entry-payload\n".repeat(Math.ceil(big / 19)).slice(0, big) }] };
		return { sourceEntry: { id, type: "message", message: m }, messages: [m] };
	};
	const makeBranch = () => [
		U("u1", "Batch 1"), makeCall("a1", "c1"), makeRead("r1", "c1"), A("a1b"),
		U("u2", "Batch 2"), makeCall("a2", "c2"), makeRead("r2", "c2"), A("a2b"),
		U("u3", "Batch 3"), makeCall("a3", "c3"), makeRead("r3", "c3"), A("a3b"),
		U("u4", "Batch 4"), makeCall("a4", "c4"), makeRead("r4", "c4"),
	];

	const autoLaw = (pWarm: number) => ({ pr: lawPrices("automatic", false), g: 10_000, pWarm });

	test("below compactionRoom: previous-turn S2 output stays protected (PW preserved)", () => {
		const ctx = makeBranch();
		const bigWindowModel = { provider: "p", id: "m", contextWindow: 260_000 };
		expect(compactionRoom(bigWindowModel)).toBeGreaterThan(200_000);
		const q = plan(ctx, { cwd: "/tmp", model: bigWindowModel, scale: UNIT, law: autoLaw(0.9) });
		expect(q).not.toBeNull();
		const foldedIds = q!.f.folds.map((f) => f.entryId);
		// r1 locked by MH (< MIN_EXPECT), r2 eligible (!protected), r3 protected (prev turn, < room), r4 current turn
		expect(foldedIds).toContain("r2");
		expect(foldedIds).not.toContain("r1");
		expect(foldedIds).not.toContain("r3");
		expect(foldedIds).not.toContain("r4");
	});

	test("at/above compactionRoom: previous-turn S2 exact-refresh joins the forced fold to clear headroom, while MH and current turn stay intact", () => {
		const ctx = makeBranch();
		const tightModel = { provider: "p", id: "m", contextWindow: 128_000 };
		expect(compactionRoom(tightModel)).toBe(103_424);
		const p = planContext(ctx, { cwd: "/tmp", model: tightModel, scale: UNIT, law: autoLaw(0.9), application: true, rent: 0 });
		expect(p).not.toBeNull();
		const foldedIds = p!.folds.map((f) => f.entryId);
		// Both r2 (unprotected) AND r3 (prev turn S2 exact-refresh) fold in one shot, clearing ~60K headroom!
		expect(foldedIds).toContain("r2");
		expect(foldedIds).toContain("r3");
		// MH (r1 < MIN_EXPECT) and current turn (r4) are strictly untouched.
		expect(foldedIds).not.toContain("r1");
		expect(foldedIds).not.toContain("r4");
		expect(p!.ctxAfterFolds).toBeLessThan(70_000);
		// Independent guard (checkEdits) accepts the plan cleanly.
		const blocks = buildBlocks(ctx);
		expect(checkEdits(blocks, p!.userTurns, p!.folds, null, "/tmp")).toBeNull();
	});

	test("MP monotonicity holds across P grid under room-pressure S2 hysteresis", () => {
		const ctx = makeBranch();
		const tightModel = { provider: "p", id: "m", contextWindow: 128_000 };
		const grid = [0, 0.25, 0.5, 0.75, 0.9, 1].map((pw) =>
			planContext(ctx, { cwd: "/tmp", model: tightModel, scale: UNIT, law: autoLaw(pw), application: true, rent: 0 }),
		);
		for (let i = 0; i < grid.length; i++) {
			for (let j = i + 1; j < grid.length; j++) {
				if (!grid[j]) continue;
				expect(grid[i]).not.toBeNull();
				const lowIds = new Set(grid[i]!.folds.map((f) => f.entryId));
				for (const f of grid[j]!.folds) expect(lowIds.has(f.entryId)).toBe(true);
			}
		}
	});
});

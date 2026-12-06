// Learned cache survival and regime class (learn.ts): counts only, monotone in the gap, censoring, forgetting, persistence.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	callLatencyQ90, compactWal, describe as describeSurvival, HALF_LIFE, HAZARD_MAX, hazardRate, loadStats, pWarm,
	record, recordSessionLen, recordSysKill, sample, sysKillRate, walDirFor, WALL_HALF_LIFE_MS, writeJsonAtomic,
} from "../src/learn.ts";

const tmpFile = () => join(tmpdir(), `pi-zip-surv-${process.pid}-${Math.random().toString(36).slice(2)}.json`);

describe("learned cache survival", () => {
	let path = "";
	beforeEach(() => (path = tmpFile()));
	afterEach(() => {
		rmSync(path, { force: true });
		rmSync(walDirFor(path), { recursive: true, force: true });
	});

	test("Claude: a 360 s return that reads nothing is dead; the class is explicit from the first write", () => {
		const e = record("relay/claude", { explicit: true, total: 50_000, gapS: 360, alive: sample(49_000, 0, 50_000) }, path);
		expect(e.cls).toBe("explicit");
		expect(pWarm(e, 360, 300).p).toBeLessThan(0.5);
		expect(pWarm(e, 200, 300)).toEqual({ p: 1, src: "prior" }); // shorter gaps keep the declared TTL
		// inside the declared TTL a lone miss is noise (warm misses happen); repeated misses override it
		const miss = () => record("x/declared-1h", { explicit: true, total: 50_000, gapS: 400, alive: false }, path);
		expect(pWarm(miss(), 400, 3600).p).toBeCloseTo(2 / 3);
		expect(pWarm(miss(), 400, 3600).p).toBeCloseTo(0.5, 1);
		const three = miss();
		expect(pWarm(three, 400, 3600).p).toBeLessThan(0.5);
		expect(pWarm(three, 2000, 3600).p).toBeLessThan(0.5); // monotone: longer gaps are no more alive than a dead one
		// glm-flash-like noise: 8 hits and 2 misses at 70 s stay warm
		for (let i = 0; i < 10; i++) record("g/flash", { explicit: false, total: 50_000, gapS: 70, alive: i % 5 !== 0 }, path);
		expect(pWarm(loadStats(path).models["g/flash"], 70, 300).p).toBeGreaterThan(0.75);
	});

	test("GLM: one alive read at 365 s makes every shorter gap warm, longer gaps keep the prior", () => {
		const e = record("zhipu/glm", { explicit: false, total: 60_000, gapS: 365, alive: true }, path);
		expect(pWarm(e, 340, 300)).toMatchObject({ src: "learned" });
		expect(pWarm(e, 340, 300).p).toBeGreaterThanOrEqual(0.5);
		expect(pWarm(e, 900, 300)).toEqual({ p: 0, src: "prior" });
		expect(describeSurvival(e, 300)).toContain("360-420s 0.80 n1");
	});

	test("a gap beyond the last bin's upper edge (2 h) is not recorded, and is planned from the declared TTL, not from the last bin (GC)", () => {
		// a cache seen alive at 110 min (long tier) says nothing about 156 min
		const e = record("anthropic/long", { explicit: true, total: 50_000, gapS: 6608, alive: true }, path);
		expect(pWarm(e, 6608, 3600).p).toBeGreaterThan(0.5); // inside the observed range: learned
		expect(pWarm(e, 9364, 3600)).toEqual({ p: 0, src: "prior" }); // old code: 0.8, 'learned' from an open-ended bin
		// a model that declares more than 2 h keeps its declaration beyond it
		expect(pWarm(e, 9364, 86_400)).toMatchObject({ src: "prior" });
		expect(pWarm(e, 9364, 86_400).p).toBe(1);
		// nothing is recorded at or beyond the edge (the class still is), and an old file's open-ended bin keeps loading
		const n = loadStats(path).models["anthropic/long"].n;
		record("anthropic/long", { explicit: true, total: 50_000, gapS: 9364, alive: true }, path);
		expect(loadStats(path).models["anthropic/long"].n).toBe(n);
		expect(describeSurvival(e, 3600)).toContain("5400-7200s");
	});

	test("censoring: small prompts, misses right after our own edit, and prompts someone else shrank prove nothing", () => {
		expect(sample(5_000, 0, 6_000)).toBeNull(); // the shared system prefix alone could explain it
		expect(sample(50_000, 0, 60_000, true)).toBeNull(); // after our edit, class unknown: the provider may not look back that far
		expect(sample(50_000, 0, 60_000, true, "explicit")).toBeNull(); // a breakpoint cache looks back only ~20 blocks
		expect(sample(50_000, 0, 60_000, true, "automatic")).toBe(false); // a prefix cache reads any untouched head: a miss is dead
		expect(sample(50_000, 30_000, 60_000, true)).toBe(true); // ... but a read of the untouched prefix proves the cache alive
		expect(sample(50_000, 0, 30_000)).toBeNull(); // Pi compacted in between
		expect(sample(50_000, 20_000, 30_000)).toBe(true);
		expect(sample(50_000, 0, 60_000)).toBe(false);
		const e = record("p/m", { explicit: false, total: 60_000, gapS: 400, alive: null }, path);
		expect(e.n).toBe(0);
		expect(e.bins).toEqual({});
		expect(record("p/m", { explicit: false, total: 60_000, gapS: 10, alive: true }, path).n).toBe(0); // below 30 s: not a return
	});

	test("shared-prefix floor: a read counts only when it AND our untouched prefix clear half of max(expect, MIN_EXPECT) (live GLM samples)", () => {
		// alive: the read covers a 6.3-7.7K untouched prefix and is far above any shared prefix (dead-cache reads: 0 / 704 / 1792 / 3200)
		for (const [e, r] of [[6_390, 7_808], [6_310, 8_448], [7_719, 9_792], [6_983, 9_216]]) expect(sample(e, r, 30_000, true, "automatic")).toBe(true);
		// censored: the read is the shared system prefix (it may exceed a tiny expect), or our own prefix is too small to own a big read
		for (const [e, r] of [[1_576, 1_792], [908, 1_792], [2_448, 3_968], [1_338, 2_816], [1_000, 6_000]]) expect(sample(e, r, 30_000, true, "automatic")).toBeNull();
		expect(sample(6_670, 1_792, 22_640, true, "automatic")).toBeNull(); // a miss below MIN_EXPECT: the floor could be half of it
		expect(sample(9_648, 1_792, 40_608, true, "automatic")).toBe(false); // an untouched head >= MIN_EXPECT not read: dead
		expect(sample(9_648, 5_000, 40_608, true, "automatic")).toBe(true);
	});

	test("forgetting: an observation counts half after HALF_LIFE newer ones in its bin; the curve stays monotone", () => {
		record("p/m", { explicit: false, total: 60_000, gapS: 400, alive: true }, path);
		let e = record("p/m", { explicit: false, total: 60_000, gapS: 400, alive: false }, path);
		for (let i = 1; i < HALF_LIFE; i++) e = record("p/m", { explicit: false, total: 60_000, gapS: 400, alive: false }, path);
		expect(e.bins["7"][0]).toBeCloseTo(0.5, 2);
		record("q/m", { explicit: false, total: 60_000, gapS: 1000, alive: true }, path);
		const q = record("q/m", { explicit: false, total: 60_000, gapS: 100, alive: false }, path);
		expect(pWarm(q, 100, 300).p).toBeCloseTo(pWarm(q, 1000, 300).p); // a contradiction is pooled, never inverted
	});

	test("call duration and prefix size survive a restart without changing class or survival", () => {
		record("cache/model", { explicit: true, total: 50_000, gapS: 360, alive: true }, path);
		record("cache/model", { explicit: false, total: 0, call: { ms: 40_000, tokens: 80_000 } }, path);
		const first = loadStats(path).models["cache/model"];
		expect(first.call).toEqual({ ms: 40_000, tokens: 80_000 });
		expect(first.cls).toBe("explicit");
		expect(first.n).toBe(1);
		record("cache/model", { explicit: false, total: 0, call: { ms: Infinity, tokens: 80_000 } }, path);
		expect(loadStats(path).models["cache/model"].call).toEqual(first.call);
		record("cache/model", { explicit: false, total: 0, call: { ms: 20_000, tokens: 40_000 } }, path);
		expect(loadStats(path).models["cache/model"].call).toEqual({ ms: 38_000, tokens: 76_000 });
	});

	test("persistence round-trip, and a corrupt or malformed file is ignored (then rewritten)", () => {
		record("a/b", { explicit: true, total: 60_000, gapS: 365, alive: false }, path);
		const f = loadStats(path);
		expect(f.models["a/b"]).toEqual({ cls: "explicit", n: 1, bins: { "7": [0, 1] } });
		expect(JSON.parse(readFileSync(path, "utf8")).models["a/b"].bins["7"]).toEqual([0, 1]); // counts only: no content, no paths
		writeFileSync(path, "{not json");
		expect(loadStats(path)).toEqual({ v: 1, models: {} });
		writeFileSync(path, JSON.stringify({ v: 1, models: { "a/b": { cls: "weird", n: "x", bins: { "7": [1, -1], "99": [1, 1], "3": [2, 1] } } } }));
		expect(loadStats(path).models["a/b"]).toEqual({ n: 0, bins: { "3": [2, 1] } });
		writeFileSync(path, "[]");
		expect(record("a/b", { explicit: false, total: 60_000, gapS: 365, alive: true }, path).n).toBe(1);
		expect(loadStats(path).models["a/b"].cls).toBe("automatic");
	});

	test("entries with no survival sample (n = 0) of other models are dropped when the file is saved, unless their class is explicit (sticky); the model in use keeps its class (2026-10-11 item 5)", () => {
		record("tried/once", { explicit: false, total: 50_000 }, path); // an automatic class, no gap sample
		expect(loadStats(path).models["tried/once"]).toEqual({ cls: "automatic", n: 0, bins: {} }); // in use: kept (its class survives a restart)
		record("explicit/once", { explicit: true, total: 50_000 }, path); // an explicit class, no gap sample
		record("x/used", { explicit: true, total: 50_000, gapS: 365, alive: true }, path);
		const f = loadStats(path);
		expect(Object.keys(f.models).sort()).toEqual(["explicit/once", "x/used"]); // the automatic n = 0 entry goes; the explicit one stays (sticky)
		expect(f.models["explicit/once"]).toEqual({ cls: "explicit", n: 0, bins: {} });
		expect(f.models["x/used"].n).toBe(1);
		// an entry with samples is never dropped
		record("y/other", { explicit: false, total: 60_000, gapS: 365, alive: false }, path);
		expect(Object.keys(loadStats(path).models).sort()).toEqual(["explicit/once", "x/used", "y/other"]);
	});

	test("writeJsonAtomic sweeps stale sibling .tmp files (>5 min old) while keeping fresh ones", () => {
		const dir = join(tmpdir(), `pi-zip-atomic-${process.pid}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(dir, { recursive: true });
		try {
			const target = join(dir, "cache-survival.json");
			const stale = `${target}.111.tmp`;
			const fresh = `${target}.222.tmp`;
			const other = join(dir, "other.999.tmp");
			writeFileSync(stale, "");
			writeFileSync(fresh, "");
			writeFileSync(other, "");
			const old = new Date(Date.now() - 600_000);
			utimesSync(stale, old, old);
			utimesSync(other, old, old);
			writeJsonAtomic(target, { v: 1, models: {} });
			expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ v: 1, models: {} });
			expect(existsSync(stale)).toBe(false);
			expect(existsSync(fresh)).toBe(true);
			expect(existsSync(other)).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("7-day wall-clock decay halves stale weights across an idle week", () => {
		const realNow = Date.now;
		const t0 = 1_700_000_000_000;
		Date.now = () => t0;
		try {
			record("decay/m", { explicit: false, total: 50_000, gapS: 100, alive: true }, path);
			Date.now = () => t0 + WALL_HALF_LIFE_MS;
			const e = record("decay/m", { explicit: false, total: 50_000, gapS: 100, alive: false }, path);
			const expectedAlive = 0.5 * 2 ** (-1 / HALF_LIFE);
			expect(e.bins["1"][0]).toBeCloseTo(expectedAlive, 2);
			expect(e.bins["1"][1]).toBeCloseTo(1, 2);
		} finally {
			Date.now = realNow;
		}
	});

	test("2-float Betting e-CUSUM resists 9% noise and detects abrupt TTL shortening/lengthening with one-sided soft reset", () => {
		// Establish warm baseline at bin 1 (100s) and bin 5 (310s), plus bin 7 (400s)
		for (let i = 0; i < 12; i++) {
			record("cusum/m", { explicit: false, total: 60_000, gapS: 100, alive: true }, path);
			record("cusum/m", { explicit: false, total: 60_000, gapS: 310, alive: i !== 5 }, path); // ~8.3% noise
			record("cusum/m", { explicit: false, total: 60_000, gapS: 400, alive: true }, path);
		}
		const before = loadStats(path).models["cusum/m"];
		expect(pWarm(before, 310, 300).p).toBeGreaterThan(0.8);
		const bin1Before = before.bins["1"][0];
		// Provider cuts TTL abruptly at bin 5 (310s): 6 consecutive misses must trigger one-sided reset for j >= 5 while leaving j < 5 intact
		let after = before;
		for (let i = 0; i < 6; i++) after = record("cusum/m", { explicit: false, total: 60_000, gapS: 310, alive: false }, path);
		expect(pWarm(after, 310, 300).p).toBeLessThan(0.5);
		expect(after.bins["1"][0]).toBeCloseTo(bin1Before, 2); // shorter bin j < 5 untouched
		expect(after.bins["7"][0]).toBeLessThan(before.bins["7"][0] * 0.25); // longer bin j > 5 soft-reset

		// Symmetric: established dead bin at bin 7 (400s) followed by TTL extension (consecutive hits) resets j <= 7
		for (let i = 0; i < 10; i++) record("cusum/up", { explicit: false, total: 60_000, gapS: 400, alive: false }, path);
		expect(pWarm(loadStats(path).models["cusum/up"], 400, 300).p).toBeLessThan(0.2);
		let up = loadStats(path).models["cusum/up"];
		for (let i = 0; i < 6; i++) up = record("cusum/up", { explicit: false, total: 60_000, gapS: 400, alive: true }, path);
		expect(pWarm(up, 400, 300).p).toBeGreaterThan(0.6);
	});

	test("sysKillRate, callLatencyQ90 and hazardRate track metadata cleanly without polluting Entry schema", () => {
		// Automatic prior Beta(8, 1) => 8/9 ≈ 0.889; 2 non-kills drop below 0.85
		expect(sysKillRate(loadStats(path), "auto/m", "automatic").rate).toBeCloseTo(8 / 9, 2);
		recordSysKill("auto/m", false, path);
		recordSysKill("auto/m", false, path);
		expect(sysKillRate(loadStats(path), "auto/m", "automatic").rate).toBeLessThan(0.85);
		// Explicit has no optimistic prior (needs n >= 5)
		expect(sysKillRate(loadStats(path), "exp/m", "explicit")).toEqual({ rate: 0, n: 0 });
		for (let i = 0; i < 5; i++) recordSysKill("exp/m", true, path);
		expect(sysKillRate(loadStats(path), "exp/m", "explicit").rate).toBeCloseTo(1, 2);
		expect(sysKillRate(loadStats(path), "exp/m", "explicit").n).toBeGreaterThanOrEqual(4.9);
		// Q90 dual-EWMA latency
		record("lat/m", { explicit: false, total: 50_000, call: { ms: 10_000, tokens: 50_000 } }, path);
		record("lat/m", { explicit: false, total: 50_000, call: { ms: 25_000, tokens: 50_000 } }, path);
		const q90 = callLatencyQ90(loadStats(path), "lat/m", 80_000)!;
		expect(q90).toBeGreaterThan(18_000);
		// Hazard rate: data-driven (0 until >= 5 completed sessions), then adaptive median clamped at HAZARD_MAX = 0.05
		expect(hazardRate(loadStats(path), "tui")).toBe(0);
		expect(hazardRate(loadStats(path), "non-tui")).toBe(0);
		for (const n of [10, 12, 14, 15, 16]) recordSessionLen("non-tui", n, path);
		expect(hazardRate(loadStats(path), "non-tui")).toBe(HAZARD_MAX); // 1/14 > 0.05 -> clamped
		for (const n of [400, 500, 600, 700, 800]) recordSessionLen("tui", n, path);
		expect(hazardRate(loadStats(path), "tui")).toBeCloseTo(1 / 600, 5);
		// Entry schema stays strictly { cls?, bins, n, call? }
		const keys = Object.keys(loadStats(path).models["lat/m"]).sort();
		expect(keys).toEqual(["bins", "call", "cls", "n"]);
	});

	test("Gate G5: 50 concurrent processes writing WAL CRDT shards lose 0 samples, tolerate torn lines, and GC dead shards", async () => {
		const workers = 50, perWorker = 20;
		const code = `
			import { record } from ${JSON.stringify(join(import.meta.dir, "../src/learn.ts"))};
			const p = process.env.P!;
			for (let i = 0; i < ${perWorker}; i++) record("stress/m", { explicit: false, total: 60000, gapS: 100, alive: i % 2 === 0 }, p);
		`;
		const t0 = performance.now();
		const procs = Array.from({ length: workers }, () => Bun.spawn(["bun", "-e", code], { env: { ...process.env, P: path }, stdout: "ignore", stderr: "pipe" }));
		const codes = await Promise.all(procs.map((p) => p.exited));
		const elapsedMs = performance.now() - t0;
		expect(codes.every((c) => c === 0)).toBe(true);
		// Inject a dead-PID shard with a valid line + torn incomplete trailing line
		const deadShard = join(walDirFor(path), "events.99999999.dead00.ndjson");
		appendFileSync(deadShard, `${JSON.stringify({ v: 2, ts: Date.now(), k: "stress/m", b: 1, a: 1 })}\n{"v":2,"ts":123,"torn`);
		expect(compactWal(path)).toBe(true);
		const st = loadStats(path);
		expect(st.models["stress/m"].n).toBe(workers * perWorker + 1); // 0 lost samples across 50 concurrent processes!
		// Dead shard had a torn trailing line (not yet absorbed to EOF), remove torn bytes and verify full GC on clean dead shard
		const cleanDead = join(walDirFor(path), "events.99999998.dead01.ndjson");
		appendFileSync(cleanDead, `${JSON.stringify({ v: 2, ts: Date.now(), k: "stress/m", b: 1, a: 1 })}\n`);
		expect(compactWal(path)).toBe(true);
		expect(existsSync(cleanDead)).toBe(false); // dead PID shard garbage-collected
		expect(loadStats(path).models["stress/m"].n).toBe(workers * perWorker + 2);
		expect(elapsedMs).toBeLessThan(20_000);
		// Snapshot file itself contains valid JSON
		expect(JSON.parse(readFileSync(path, "utf8")).v).toBe(1);
		expect(readdirSync(walDirFor(path)).some((f) => f === "events.99999998.dead01.ndjson")).toBe(false);
	}, 25_000);
});


// What the prompt cache costs and how long it lives, learned from the provider's own usage reports. Counts only, never content.
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type Any, clamp } from "./util.ts";

/** explicit: the provider reports cacheWrite (a write premium, Anthropic style); automatic: it never does (prefix cache, writes cost input). */
export type CacheClass = "explicit" | "automatic";

/** Prices of one prefix token in units of the input price: r = cache read, w = rewrite, out = output. */
export interface Prices { r: number; w: number; input: number; out: number; cls: CacheClass; src: "class" | "default" | "learned" }

/** Price ratios to input per cache class. explicit = Anthropic list multipliers (read 0.1, 5-min write 1.25, 1-h write 2: kappa = w/r - 1
 *  = 11.5 / 19); automatic: r = 0.2 (kappa = 4 fallback when unbilled; billed models learn exact r/w/out ratios from usage.cost). */
export const CLASS_RATIOS: Record<CacheClass, { r: number; w: number }> = { explicit: { r: 0.1, w: 1.25 }, automatic: { r: 0.2, w: 1 } };

/** The law's price ratios (homogeneous in input price = 1). When real non-zero usage.cost ratios have been observed for a known model
 *  class (`ratio`), uses the exact observed ratios (`src: "learned"`, substituting class defaults for any unobserved `w === 0` or `out === 0`
 *  sentinel so explicit-cache warm turns without `cacheWrite` never poison `w`); otherwise falls back to CLASS_RATIOS (`src: "class" | "default"`). */
export function lawPrices(cls: CacheClass | undefined, longTier: boolean, ratio: PriceRatioStat | undefined = undefined): Prices {
	const k: CacheClass = cls ?? "explicit";
	const d = CLASS_RATIOS[k];
	const w = k === "explicit" && longTier ? 2 : d.w;
	if (cls && ratio && ratio.n >= 1 && ratio.r > 0 && ratio.r < 0.99) {
		const obsW = ratio.w >= 1 ? ratio.w : d.w;
		const rw = k === "explicit" && longTier ? Math.max(2, obsW) : k === "automatic" ? 1 : obsW;
		const ro = ratio.out > 0 ? ratio.out : 4 * rw;
		if (rw > ratio.r) return { r: ratio.r, w: rw, input: 1, out: ro, cls: k, src: "learned" };
	}
	return { r: d.r, w, input: 1, out: 4 * d.w, cls: k, src: cls ? "class" : "default" };
}

// ---- cache survival ------------------------------------------------------------------------------------------------
/** Gap bins (s): [GAP_EDGES[i], GAP_EDGES[i+1]). Edges sit on the known TTL tiers (300 s, 3600 s): a deterministic TTL never splits a bin.
 *  The last edge closes the last bin: a gap at or beyond it (2 h) is outside what was ever observed, it is not recorded and it is planned
 *  from the declared TTL (a cache seen alive at 110 min says nothing about 156 min). */
export const GAP_EDGES = [30, 60, 120, 180, 240, 300, 330, 360, 420, 480, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200];
export const HALF_LIFE = 16; // observations per bin: old evidence counts half after 16 newer ones in the same bin (a provider may change its TTL)
export const WALL_HALF_LIFE_MS = 7 * 86_400_000; // 7-day wall-clock half-life so stale regime counts decay even during quiet stretches
const ECUSUM_THETA = 30;
const ECUSUM_MIN_N = 5;
const ECUSUM_SOFT_RESET = 0.15;
const PRIOR_WEIGHT = { alive: 2, dead: 0.25 };
export const MIN_EXPECT = 8192;

export interface Entry { cls?: CacheClass; bins: Record<string, [number, number]>; n: number; call?: { ms: number; tokens: number } } // bin index -> [alive, dead] (decayed counts)
export interface BinMeta { lastTs: number; n: number; eDown: number; eUp: number }
export interface SysKillStat { hit: number; total: number; lastTs: number }
export interface CallRateStat { mu: number; mad: number; n: number; lastTs: number } // ms per 1K prefix tokens
export interface PriceRatioStat { r: number; w: number; out: number; n: number; lastTs: number } // usage.cost-derived ratios (input = 1)
export interface BurstStat { alive: number; dead: number; n: number; lastTs: number } // sub-30s active-burst cache survival (separate from GAP_EDGES)
export interface QuantumStat { q: number; tailOff: number; crs: number[]; diffs: number[]; lastTs: number } // KV-cache block quantum & relative tail offset
export interface StatsMeta {
	binMeta: Record<string, Record<string, BinMeta>>;
	sysKill: Record<string, SysKillStat>;
	callRate: Record<string, CallRateStat>;
	sessionLen: { tui: number[]; "non-tui": number[] };
	priceRatio: Record<string, PriceRatioStat>;
	burst: Record<string, BurstStat>;
	quantum: Record<string, QuantumStat>;
}
interface WalState { offsets: Record<string, number> }
export interface StatsFile { v: 1; models: Record<string, Entry> }

const META_SYM = Symbol("pi-zip.stats.meta");
const WAL_SYM = Symbol("pi-zip.stats.wal");
const PROCESS_START_TS = Date.now().toString(36);
const SHARD_NAME = `events.${process.pid}.${PROCESS_START_TS}.ndjson`;
const SHARD_RE = /^events\.(\d+)\.[a-z0-9]+\.ndjson$/;
const LEASE_MS = 10_000;
const WIN_DEAD_SHARD_MS = 120_000;
const WAL_COMPACT_SHARDS = 16;
const WAL_COMPACT_BYTES = 256 * 1024;
const WAL_COMPACT_EVENTS = 64;
const CACHE_TTL_MS = 5_000;
const SESSION_LEN_CAP = 64;
export const HAZARD_MAX = 0.05;

interface WalEvent {
	v: 2;
	ts: number;
	k: string;
	ex?: 1;
	tot?: number;
	b?: number;
	a?: 0 | 1;
	sk?: 0 | 1;
	call?: [number, number];
	mode?: "tui" | "non-tui";
	n?: number;
	pr?: [number, number, number]; // observed [r, w, out] ratios from usage.cost
	ba?: 0 | 1; // sub-30s active-burst survival observation (never shifts GAP_EDGES)
	qc?: [number, number]; // clean warm [cacheRead, prevTot] for GCD block quantum & tail-offset discovery
}

const emptyMeta = (): StatsMeta => ({ binMeta: {}, sysKill: {}, callRate: {}, sessionLen: { tui: [], "non-tui": [] }, priceRatio: {}, burst: {}, quantum: {} });
const attachMeta = (f: StatsFile, meta: StatsMeta, wal?: WalState): StatsFile => {
	Object.defineProperty(f, META_SYM, { value: meta, enumerable: false, configurable: true });
	if (wal) Object.defineProperty(f, WAL_SYM, { value: wal, enumerable: false, configurable: true });
	return f;
};
export const statsMetaOf = (f: StatsFile | undefined): StatsMeta => ((f as Any)?.[META_SYM] as StatsMeta | undefined) ?? emptyMeta();
const walStateOf = (f: StatsFile | undefined): WalState | undefined => (f as Any)?.[WAL_SYM] as WalState | undefined;

/** Pi's agent directory (settings.json, sessions): PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export const agentDir = (): string => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

export const statsPath = (): string => process.env.PI_ZIP_CACHE_STATS || join(agentDir(), "pi-zip", "cache-survival.json");

export const walDirFor = (path = statsPath()): string => join(dirname(path), `.${basename(path)}.wal`);

/** ES2023's Array.prototype.findLastIndex (Node >= 18 and Bun have it); tsconfig's lib is ES2022, so it is typed here (types only). */
interface FindLastIndex { findLastIndex(predicate: (value: number, index: number) => boolean): number }
export const binOf = (gapS: number): number => {
	const i = (GAP_EDGES as number[] & FindLastIndex).findLastIndex((e) => gapS >= e);
	return i >= GAP_EDGES.length - 1 ? -1 : i; // -1 = below the first edge or at/above the last: not recorded
};
const fin = (x: Any): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;

function parseMeta(raw: Any): StatsMeta {
	const m = emptyMeta();
	if (!raw || typeof raw !== "object") return m;
	if (raw.binMeta && typeof raw.binMeta === "object") {
		for (const [k, bm] of Object.entries<Any>(raw.binMeta)) {
			if (!bm || typeof bm !== "object") continue;
			const out: Record<string, BinMeta> = {};
			for (const [b, v] of Object.entries<Any>(bm)) {
				if (v && fin(v.lastTs) && fin(v.n) && fin(v.eDown) && fin(v.eUp)) {
					out[b] = { lastTs: v.lastTs, n: v.n, eDown: Math.max(1, v.eDown), eUp: Math.max(1, v.eUp) };
				}
			}
			if (Object.keys(out).length) m.binMeta[k] = out;
		}
	}
	if (raw.sysKill && typeof raw.sysKill === "object") {
		for (const [k, v] of Object.entries<Any>(raw.sysKill)) {
			if (v && fin(v.hit) && fin(v.total) && fin(v.lastTs)) m.sysKill[k] = { hit: v.hit, total: v.total, lastTs: v.lastTs };
		}
	}
	if (raw.callRate && typeof raw.callRate === "object") {
		for (const [k, v] of Object.entries<Any>(raw.callRate)) {
			if (v && fin(v.mu) && fin(v.mad) && fin(v.n) && fin(v.lastTs)) m.callRate[k] = { mu: v.mu, mad: v.mad, n: v.n, lastTs: v.lastTs };
		}
	}
	if (raw.sessionLen && typeof raw.sessionLen === "object") {
		for (const mode of ["tui", "non-tui"] as const) {
			const arr = raw.sessionLen[mode];
			if (Array.isArray(arr)) m.sessionLen[mode] = arr.filter((x: Any) => fin(x) && x >= 1).slice(-SESSION_LEN_CAP);
		}
	}
	if (raw.priceRatio && typeof raw.priceRatio === "object") {
		for (const [k, v] of Object.entries<Any>(raw.priceRatio)) {
			if (v && fin(v.r) && v.r > 0 && fin(v.w) && v.w >= 0 && fin(v.out) && v.out >= 0 && fin(v.n) && fin(v.lastTs)) {
				m.priceRatio[k] = { r: v.r, w: v.w, out: v.out, n: v.n, lastTs: v.lastTs };
			}
		}
	}
	if (raw.burst && typeof raw.burst === "object") {
		for (const [k, v] of Object.entries<Any>(raw.burst)) {
			if (v && fin(v.alive) && fin(v.dead) && fin(v.n) && fin(v.lastTs)) {
				m.burst[k] = { alive: v.alive, dead: v.dead, n: v.n, lastTs: v.lastTs };
			}
		}
	}
	if (raw.quantum && typeof raw.quantum === "object") {
		for (const [k, v] of Object.entries<Any>(raw.quantum)) {
			if (v && fin(v.q) && v.q >= 1 && fin(v.tailOff) && fin(v.lastTs)) {
				const crs = Array.isArray(v.crs) ? v.crs.filter((x: Any) => fin(x) && x > 0).slice(-16) : [];
				const diffs = Array.isArray(v.diffs) ? v.diffs.filter((x: Any) => fin(x)).slice(-16) : [];
				m.quantum[k] = { q: Math.round(v.q), tailOff: Math.round(v.tailOff), crs, diffs, lastTs: v.lastTs };
			}
		}
	}
	return m;
}

const QUANTUM_CANDS = [2048, 1024, 512, 256, 128, 64] as const;
const binomCoeff = (n: number, k: number): number => {
	if (k < 0 || k > n) return 0;
	const kk = Math.min(k, n - k);
	let res = 1;
	for (let i = 1; i <= kk; i++) res = (res * (n - kk + i)) / i;
	return res;
};

/** 0.0000%-FPR Difference-GCD block quantum q and modal relative tail offset (prevTot - cr) detector over a 16-sample ring. */
export function detectQuantum(crs: readonly number[], diffs: readonly number[]): { q: number; tailOff: number } {
	let q = 1;
	const m = crs.length;
	if (m >= 8) {
		for (const cand of QUANTUM_CANDS) {
			if (m < 12 && cand > 256) continue; // avoid small-sample power-of-2 multiple overshoot (e.g. 512 on n=7)
			const resCounts = new Map<number, number>();
			for (let i = 0; i < m; i++) {
				const r = crs[i] % cand;
				resCounts.set(r, (resCounts.get(r) ?? 0) + 1);
			}
			let bestCnt = 0;
			for (const c of resCounts.values()) if (c > bestCnt) bestCnt = c;
			if (bestCnt >= 6 && bestCnt / m >= 0.75) {
				const pNull = binomCoeff(m, bestCnt) * Math.pow(1 / cand, bestCnt - 1);
				if (pNull <= 1e-6) { q = cand; break; }
			}
		}
	}
	let tailOff = 0;
	const nd = diffs.length;
	if (q === 1 && nd >= 5) {
		const counts = new Map<number, number>();
		for (let i = 0; i < nd; i++) {
			const d = diffs[i];
			if (d >= 64) counts.set(d, (counts.get(d) ?? 0) + 1);
		}
		let modeD = 0, modeCnt = 0;
		for (const [d, c] of counts) if (c > modeCnt || (c === modeCnt && d > modeD)) { modeD = d; modeCnt = c; }
		if (modeCnt >= 5 && modeCnt / nd >= 0.50) {
			const pNull = binomCoeff(nd, modeCnt) * Math.pow(1 / modeD, modeCnt - 1);
			if (pNull <= 1e-5) tailOff = modeD;
		}
	}
	return { q, tailOff };
}

function parseSnapshot(path: string): { file: StatsFile; meta: StatsMeta; wal?: WalState; valid: boolean; exists: boolean; mtimeMs: number; mtimeNs: bigint; size: number } {
	let st: ReturnType<typeof statSync> | undefined;
	let mtimeNs = 0n;
	try {
		st = statSync(path);
		mtimeNs = statSync(path, { bigint: true }).mtimeNs;
	} catch { return { file: attachMeta({ v: 1, models: {} }, emptyMeta()), meta: emptyMeta(), valid: false, exists: false, mtimeMs: 0, mtimeNs: 0n, size: 0 }; }
	try {
		const j = JSON.parse(readFileSync(path, "utf8"));
		const out: StatsFile = { v: 1, models: {} };
		if (j?.v !== 1 || typeof j.models !== "object" || !j.models || Array.isArray(j.models)) {
			return { file: attachMeta(out, emptyMeta()), meta: emptyMeta(), valid: false, exists: true, mtimeMs: st.mtimeMs, mtimeNs, size: st.size };
		}
		for (const [k, e] of Object.entries<Any>(j.models)) {
			const bins: Entry["bins"] = {};
			for (const [b, c] of Object.entries<Any>(e?.bins ?? {})) {
				if (Number(b) < GAP_EDGES.length - 1 && GAP_EDGES[Number(b)] !== undefined && Array.isArray(c) && fin(c[0]) && fin(c[1])) bins[b] = [c[0], c[1]];
			}
			out.models[k] = {
				bins,
				n: fin(e?.n) ? e.n : 0,
				...(fin(e?.call?.ms) && e.call.ms > 0 && fin(e?.call?.tokens) && e.call.tokens > 0 ? { call: { ms: e.call.ms, tokens: e.call.tokens } } : {}),
				...(e?.cls === "explicit" || e?.cls === "automatic" ? { cls: e.cls } : {}),
			};
		}
		const meta = parseMeta(j.meta);
		let wal: WalState | undefined;
		if (j.wal && typeof j.wal === "object" && j.wal.offsets && typeof j.wal.offsets === "object") {
			const offsets: Record<string, number> = {};
			for (const [s, off] of Object.entries<Any>(j.wal.offsets)) if (fin(off)) offsets[s] = off;
			wal = { offsets };
		}
		return { file: attachMeta(out, meta, wal), meta, wal, valid: true, exists: true, mtimeMs: st.mtimeMs, mtimeNs, size: st.size };
	} catch {
		return { file: attachMeta({ v: 1, models: {} }, emptyMeta()), meta: emptyMeta(), valid: false, exists: true, mtimeMs: st.mtimeMs, mtimeNs, size: st.size };
	}
}

function applyEvent(f: StatsFile, meta: StatsMeta, ev: WalEvent): boolean {
	if (!ev || ev.v !== 2 || !fin(ev.ts)) return false;
	let dirty = false;
	if ((ev.mode === "tui" || ev.mode === "non-tui") && fin(ev.n) && ev.n >= 1) {
		const arr = meta.sessionLen[ev.mode];
		arr.push(Math.round(ev.n));
		if (arr.length > SESSION_LEN_CAP) arr.splice(0, arr.length - SESSION_LEN_CAP);
		dirty = true;
	}
	const key = ev.k;
	if (!key) return dirty;
	const hasModelPayload = ev.ex === 1 || (fin(ev.tot) && ev.tot >= 2048) || (ev.b !== undefined && ev.b >= 0) || ev.call !== undefined || ev.sk !== undefined || ev.pr !== undefined || ev.ba !== undefined || ev.qc !== undefined;
	if (!hasModelPayload) return dirty;
	const e = (f.models[key] ??= { bins: {}, n: 0 });
	if (Array.isArray(ev.call) && fin(ev.call[0]) && ev.call[0] > 0 && fin(ev.call[1]) && ev.call[1] > 0) {
		const [ms, tokens] = ev.call;
		e.call = e.call ? { ms: 0.9 * e.call.ms + 0.1 * ms, tokens: 0.9 * e.call.tokens + 0.1 * tokens } : { ms, tokens };
		const rate = ms / Math.max(tokens / 1000, 1);
		const prev = meta.callRate[key];
		if (!prev) meta.callRate[key] = { mu: rate, mad: Math.max(20, rate * 0.25), n: 1, lastTs: ev.ts };
		else {
			const alpha = 0.15;
			const mu = (1 - alpha) * prev.mu + alpha * rate;
			const mad = (1 - alpha) * prev.mad + alpha * Math.abs(rate - prev.mu);
			meta.callRate[key] = { mu: +mu.toFixed(2), mad: +mad.toFixed(2), n: prev.n + 1, lastTs: Math.max(prev.lastTs, ev.ts) };
		}
		dirty = true;
	}
	const hadCls = !!e.cls;
	if (ev.ex === 1 && e.cls !== "explicit") (e.cls = "explicit"), (dirty = true);
	else if (!e.cls && fin(ev.tot) && ev.tot >= 2048) (e.cls = "automatic"), (dirty = true);
	if (ev.sk === 0 || ev.sk === 1) {
		const prev = meta.sysKill[key];
		const wDecay = prev && ev.ts > prev.lastTs ? 2 ** (-(ev.ts - prev.lastTs) / WALL_HALF_LIFE_MS) : 1;
		const hit = (prev ? prev.hit * wDecay : 0) + ev.sk;
		const total = (prev ? prev.total * wDecay : 0) + 1;
		meta.sysKill[key] = { hit: +hit.toFixed(3), total: +total.toFixed(3), lastTs: Math.max(prev?.lastTs ?? 0, ev.ts) };
		dirty = true;
	}
	if (Array.isArray(ev.pr) && fin(ev.pr[0]) && ev.pr[0] > 0 && ev.pr[0] < 0.99 && fin(ev.pr[1]) && ev.pr[1] >= 0 && fin(ev.pr[2]) && ev.pr[2] >= 0) {
		const [r, w, out] = ev.pr;
		const prev = meta.priceRatio[key];
		if (!prev) {
			meta.priceRatio[key] = { r: +r.toFixed(5), w: w >= 1 ? +w.toFixed(4) : 0, out: out > 0 ? +out.toFixed(4) : 0, n: 1, lastTs: ev.ts };
		} else {
			const a = 0.2;
			const nextW = w >= 1 ? (prev.w >= 1 ? (1 - a) * prev.w + a * w : w) : prev.w;
			const nextOut = out > 0 ? (prev.out > 0 ? (1 - a) * prev.out + a * out : out) : prev.out;
			meta.priceRatio[key] = {
				r: +((1 - a) * prev.r + a * r).toFixed(5),
				w: +nextW.toFixed(4),
				out: +nextOut.toFixed(4),
				n: prev.n + 1,
				lastTs: Math.max(prev.lastTs, ev.ts),
			};
		}
		dirty = true;
	}
	if (ev.ba === 0 || ev.ba === 1) {
		const prev = meta.burst[key];
		const wDecay = prev && ev.ts > prev.lastTs ? 2 ** (-(ev.ts - prev.lastTs) / WALL_HALF_LIFE_MS) : 1;
		const obsDecay = 2 ** (-1 / 32);
		const dec = wDecay * obsDecay;
		const alive = (prev ? prev.alive * dec : 0) + (ev.ba === 1 ? 1 : 0);
		const dead = (prev ? prev.dead * dec : 0) + (ev.ba === 0 ? 1 : 0);
		meta.burst[key] = { alive: +alive.toFixed(3), dead: +dead.toFixed(3), n: (prev?.n ?? 0) + 1, lastTs: Math.max(prev?.lastTs ?? 0, ev.ts) };
		dirty = true;
	}
	if (Array.isArray(ev.qc) && fin(ev.qc[0]) && ev.qc[0] > 0 && fin(ev.qc[1]) && ev.qc[1] >= MIN_EXPECT) {
		const [cr, pt] = ev.qc;
		const prev = meta.quantum[key] ?? { q: 1, tailOff: 0, crs: [], diffs: [], lastTs: 0 };
		const crs = [...prev.crs.slice(-15), Math.round(cr)];
		const diff = pt - cr;
		const diffs = diff >= 0 && cr >= 0.8 * pt ? [...prev.diffs.slice(-15), Math.round(diff)] : prev.diffs;
		const det = detectQuantum(crs, diffs);
		meta.quantum[key] = { q: det.q, tailOff: det.tailOff, crs, diffs, lastTs: Math.max(prev.lastTs, ev.ts) };
		dirty = true;
	}
	if (typeof ev.b === "number" && ev.b >= 0 && ev.b < GAP_EDGES.length - 1 && (ev.a === 0 || ev.a === 1)) {
		const b = ev.b, bs = String(b), alive = ev.a === 1;
		const bmMap = (meta.binMeta[key] ??= {});
		const bm = (bmMap[bs] ??= { lastTs: 0, n: 0, eDown: 1, eUp: 1 });
		let [a, d] = e.bins[bs] ?? [0, 0];
		const wDecay = bm.lastTs > 0 && ev.ts > bm.lastTs ? 2 ** (-(ev.ts - bm.lastTs) / WALL_HALF_LIFE_MS) : 1;
		const obsDecay = 2 ** (-1 / HALF_LIFE);
		// 2-Float Betting e-CUSUM: only bet once the bin has an established baseline (n >= 5)
		if (bm.n >= ECUSUM_MIN_N) {
			const tot = a + d;
			const p0 = clamp(tot > 0 ? a / tot : 0.5, 0.15, 0.85);
			const qDown = Math.max(0.05, p0 - 0.25);
			const qUp = Math.min(0.95, p0 + 0.25);
			const lrDown = alive ? qDown / p0 : (1 - qDown) / (1 - p0);
			const lrUp = alive ? qUp / p0 : (1 - qUp) / (1 - p0);
			bm.eDown = Math.max(1, Math.min(1e6, +(bm.eDown * lrDown).toFixed(4)));
			bm.eUp = Math.max(1, Math.min(1e6, +(bm.eUp * lrUp).toFixed(4)));
			if (bm.eDown >= ECUSUM_THETA) {
				// TTL shortened: one-sided soft reset of this bin and all longer-gap bins (j >= b)
				for (const [jb, jc] of Object.entries(e.bins)) {
					if (Number(jb) >= b) {
						e.bins[jb] = [+(jc[0] * ECUSUM_SOFT_RESET).toFixed(3), +(jc[1] * ECUSUM_SOFT_RESET).toFixed(3)];
						if (bmMap[jb]) (bmMap[jb].eDown = 1), (bmMap[jb].eUp = 1);
					}
				}
				[a, d] = e.bins[bs] ?? [0, 0];
			} else if (bm.eUp >= ECUSUM_THETA) {
				// TTL lengthened: one-sided soft reset of this bin and all shorter-gap bins (j <= b)
				for (const [jb, jc] of Object.entries(e.bins)) {
					if (Number(jb) <= b) {
						e.bins[jb] = [+(jc[0] * ECUSUM_SOFT_RESET).toFixed(3), +(jc[1] * ECUSUM_SOFT_RESET).toFixed(3)];
						if (bmMap[jb]) (bmMap[jb].eDown = 1), (bmMap[jb].eUp = 1);
					}
				}
				[a, d] = e.bins[bs] ?? [0, 0];
			}
		}
		const decay = wDecay * obsDecay;
		e.bins[bs] = [+(a * decay + (alive ? 1 : 0)).toFixed(3), +(d * decay + (alive ? 0 : 1)).toFixed(3)];
		e.n++;
		bm.n++;
		bm.lastTs = Math.max(bm.lastTs, ev.ts);
		dirty = true;
	}
	const shouldGc = dirty && (!hadCls || ev.ex === 1 || (typeof ev.b === "number" && ev.b >= 0) || Array.isArray(ev.call));
	if (shouldGc) {
		for (const [k, x] of Object.entries(f.models)) {
			if (k !== key && !(x.n > 0) && x.cls !== "explicit" && !x.call && !meta.sysKill[k] && !meta.priceRatio[k] && !meta.burst[k] && !meta.quantum[k]) delete f.models[k];
		}
	}
	return dirty;
}

interface ShardScan {
	shards: { name: string; full: string; pid: number; size: number; mtimeMs: number }[];
	events: WalEvent[];
	nextOffsets: Record<string, number>;
	totalWalBytes: number;
	walDirMtimeMs: number;
}

function scanWal(path: string, wal: WalState | undefined, legacyCutoffTs: number, legacySnapMtimeNs = 0n): ShardScan {
	const dir = walDirFor(path);
	const out: ShardScan = { shards: [], events: [], nextOffsets: { ...(wal?.offsets ?? {}) }, totalWalBytes: 0, walDirMtimeMs: 0 };
	let names: string[];
	try {
		out.walDirMtimeMs = statSync(dir).mtimeMs;
		names = readdirSync(dir);
	} catch { return out; }
	const rows: { ev: WalEvent; shard: string; idx: number }[] = [];
	for (const name of names) {
		const m = SHARD_RE.exec(name);
		if (!m) continue;
		const full = join(dir, name);
		let st: ReturnType<typeof statSync>;
		let shardMtimeNs = 0n;
		try {
			st = statSync(full);
			shardMtimeNs = statSync(full, { bigint: true }).mtimeNs;
		} catch { continue; }
		out.totalWalBytes += st.size;
		out.shards.push({ name, full, pid: Number(m[1]), size: st.size, mtimeMs: st.mtimeMs });
		// When a non-WAL snapshot exists on disk, any shard not modified after it has no newer events.
		if (!wal && legacySnapMtimeNs > 0n && shardMtimeNs <= legacySnapMtimeNs) {
			out.nextOffsets[name] = st.size;
			continue;
		}
		const startOff = wal ? (wal.offsets[name] ?? 0) : 0;
		if (st.size <= startOff) {
			out.nextOffsets[name] = Math.min(startOff, st.size);
			continue;
		}
		let buf: Buffer;
		try { buf = readFileSync(full); } catch { continue; }
		const slice = buf.subarray(startOff);
		const lastNl = slice.lastIndexOf(0x0a);
		if (lastNl < 0) continue; // partial line only: wait for newline
		const completeEnd = startOff + lastNl + 1;
		out.nextOffsets[name] = completeEnd;
		const text = slice.subarray(0, lastNl).toString("utf8");
		let idx = 0;
		for (const line of text.split("\n")) {
			idx++;
			if (!line) continue;
			try {
				const ev = JSON.parse(line) as WalEvent;
				if (!wal && legacyCutoffTs > 0 && ev.ts <= legacyCutoffTs) continue;
				rows.push({ ev, shard: name, idx });
			} catch { /* skip torn/corrupt line */ }
		}
	}
	rows.sort((a, b) => a.ev.ts - b.ev.ts || (a.shard < b.shard ? -1 : a.shard > b.shard ? 1 : a.idx - b.idx));
	out.events = rows.map((r) => r.ev);
	return out;
}

interface CacheEntry { at: number; snapMtime: number; snapSize: number; walDirMtime: number; walBytes: number; file: StatsFile }
const statsCache = new Map<string, CacheEntry>();

function walFingerprint(path: string): { dirMtime: number; bytes: number } {
	const dir = walDirFor(path);
	try {
		const dirMtime = statSync(dir).mtimeMs;
		let bytes = 0;
		for (const name of readdirSync(dir)) {
			if (!SHARD_RE.test(name)) continue;
			try { bytes += statSync(join(dir, name)).size; } catch {}
		}
		return { dirMtime, bytes };
	} catch { return { dirMtime: 0, bytes: 0 }; }
}

/** The persisted stats (snapshot + lock-free WAL shards merged in memory); a missing, unreadable or malformed file is ignored (empty). */
export function loadStats(path = statsPath()): StatsFile {
	const now = Date.now();
	let snapMtime = 0, snapSize = 0;
	try { const st = statSync(path); snapMtime = st.mtimeMs; snapSize = st.size; } catch {}
	const wf = walFingerprint(path);
	const cached = statsCache.get(path);
	if (cached && Math.abs(now - cached.at) < CACHE_TTL_MS && cached.snapMtime === snapMtime && cached.snapSize === snapSize && cached.walDirMtime === wf.dirMtime && cached.walBytes === wf.bytes) {
		return cached.file;
	}
	const snap = parseSnapshot(path);
	// If snapshot file exists on disk but is corrupt/malformed, ignore stale WAL and return empty cleanly.
	if (snap.exists && !snap.valid) {
		statsCache.set(path, { at: now, snapMtime, snapSize, walDirMtime: wf.dirMtime, walBytes: wf.bytes, file: snap.file });
		return snap.file;
	}
	const legacyCutoff = snap.valid && !snap.wal ? Math.ceil(snap.mtimeMs) : 0;
	const scan = scanWal(path, snap.wal, legacyCutoff, snap.valid && !snap.wal ? snap.mtimeNs : 0n);
	for (const ev of scan.events) applyEvent(snap.file, snap.meta, ev);
	attachMeta(snap.file, snap.meta, { offsets: scan.nextOffsets });
	statsCache.set(path, { at: now, snapMtime, snapSize, walDirMtime: wf.dirMtime, walBytes: wf.bytes, file: snap.file });
	return snap.file;
}

/** Was the cache alive after the gap? `expect` = prefix tokens this request re-sent unchanged (the previous prompt, or the untouched prefix
 *  before our first edit), `total` = this prompt, `cls` = the model's cache class. One bar, half of max(expect, MIN_EXPECT):
 *  alive = the read AND our own unchanged prefix both clear it (a read the shared prefix cannot explain; a smaller untouched prefix still
 *  counts when the read covers it: live GLM 6.3K expected, 7.8-9.8K read), dead = a read below half of an expect of at least MIN_EXPECT.
 *  null = censored: too small to tell, the prompt shrank under someone else's edit, or a miss after our own edit on a breakpoint cache
 *  (explicit: the provider looks back only ~20 blocks from the last breakpoint; an automatic prefix cache reads any untouched head). */
export function sample(expect: number, cacheRead: number, total = Infinity, edited = false, cls?: CacheClass): boolean | null {
	const e = Math.min(expect, total), bar = 0.5 * Math.max(e, MIN_EXPECT);
	if (cacheRead >= bar && e >= bar) return true;
	if (!(e >= MIN_EXPECT)) return null;
	return total >= expect && (!edited || cls === "automatic") ? false : null;
}

const STALE_TMP_MS = 300_000;
const cleanedPaths = new Set<string>();

function renameAtomic(tmp: string, path: string): void {
	for (let attempt = 0; attempt < 4; attempt++) {
		try { renameSync(tmp, path); return; } catch (err: Any) {
			const code = err?.code;
			if ((code === "EPERM" || code === "EBUSY") && attempt < 3) {
				const until = Date.now() + 8 * (attempt + 1);
				while (Date.now() < until) { /* short sync backoff on Windows NTFS contention */ }
				continue;
			}
			throw err;
		}
	}
}

/** Atomic JSON write via temp file + rename, removing the temp file on failure and sweeping stale `*.tmp` siblings once per path. */
export function writeJsonAtomic(path: string, value: unknown): void {
	const dir = dirname(path), base = basename(path);
	const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(tmp, JSON.stringify(value));
		renameAtomic(tmp, path);
	} catch {
		try { unlinkSync(tmp); } catch {}
		return;
	}
	if (!cleanedPaths.has(path)) {
		cleanedPaths.add(path);
		const cutoff = Date.now() - STALE_TMP_MS;
		try {
			for (const name of readdirSync(dir)) {
				if (!name.startsWith(`${base}.`) || !name.endsWith(".tmp")) continue;
				const full = join(dir, name);
				try { if (statSync(full).mtimeMs < cutoff) unlinkSync(full); } catch {}
			}
		} catch {}
	}
}

function isProcessDead(pid: number, mtimeMs: number, now: number): boolean {
	if (pid === process.pid) return false;
	if (process.platform === "win32") return now - mtimeMs > WIN_DEAD_SHARD_MS;
	try { process.kill(pid, 0); return false; } catch (err: Any) { return err?.code === "ESRCH"; }
}

function acquireLease(lockPath: string): boolean {
	const tryCreate = (): boolean => {
		try {
			const fd = openSync(lockPath, "wx");
			try { writeFileSync(fd, `${process.pid}:${Date.now()}\n`); } finally { closeSync(fd); }
			return true;
		} catch { return false; }
	};
	if (tryCreate()) return true;
	try {
		const st = statSync(lockPath);
		if (Date.now() - st.mtimeMs > LEASE_MS) {
			try { unlinkSync(lockPath); } catch {}
			return tryCreate();
		}
	} catch {}
	return false;
}

function serializeSnapshot(f: StatsFile, meta: StatsMeta, offsets: Record<string, number>): Record<string, unknown> {
	const hasMeta = Object.keys(meta.binMeta).length > 0 || Object.keys(meta.sysKill).length > 0 || Object.keys(meta.callRate).length > 0 || meta.sessionLen.tui.length > 0 || meta.sessionLen["non-tui"].length > 0 || Object.keys(meta.priceRatio).length > 0 || Object.keys(meta.burst).length > 0 || Object.keys(meta.quantum).length > 0;
	const hasWal = Object.keys(offsets).length > 0;
	return { v: 1, models: f.models, ...(hasMeta ? { meta } : {}), ...(hasWal ? { wal: { offsets } } : {}) };
}

/** Merge WAL shards into the JSON snapshot under a 10s atomic lease and garbage-collect dead shards. */
export function compactWal(path = statsPath(), seedOffsets?: Record<string, number>): boolean {
	const dir = walDirFor(path);
	try { mkdirSync(dir, { recursive: true }); } catch { return false; }
	const lockPath = join(dir, "compact.lock");
	if (!acquireLease(lockPath)) return false;
	try {
		const snap = parseSnapshot(path);
		const baseWal: WalState | undefined = snap.valid && snap.wal ? snap.wal : seedOffsets ? { offsets: seedOffsets } : undefined;
		const legacyCutoff = !baseWal && snap.exists ? Math.ceil(snap.mtimeMs) : 0;
		const legacyNs = !baseWal && snap.exists ? snap.mtimeNs : 0n;
		const scan = scanWal(path, baseWal, legacyCutoff, legacyNs);
		for (const ev of scan.events) applyEvent(snap.file, snap.meta, ev);
		const now = Date.now();
		const offsets: Record<string, number> = { ...scan.nextOffsets };
		// Persist snapshot BEFORE unlinking dead shards so a crash never loses absorbed events
		writeJsonAtomic(path, serializeSnapshot(snap.file, snap.meta, offsets));
		for (const s of scan.shards) {
			if (s.name === SHARD_NAME) continue;
			if (!isProcessDead(s.pid, s.mtimeMs, now)) continue;
			// Only remove once every byte of the dead shard has been absorbed
			let curSize = s.size;
			try { curSize = statSync(s.full).size; } catch { continue; }
			if ((offsets[s.name] ?? 0) >= curSize) {
				try { unlinkSync(s.full); delete offsets[s.name]; } catch {}
			}
		}
		statsCache.delete(path);
		return true;
	} finally {
		try { unlinkSync(lockPath); } catch {}
	}
}

const nextEventTs = (minTs = 0): number => Math.max(Date.now(), minTs);

function appendWalEvent(path: string, ev: WalEvent): number {
	const dir = walDirFor(path);
	const shard = join(dir, SHARD_NAME);
	let before = 0;
	try {
		mkdirSync(dir, { recursive: true });
		try { before = statSync(shard).size; } catch {}
		appendFileSync(shard, `${JSON.stringify(ev)}\n`, { flag: "a" });
	} catch { /* ignore unreadable dir; callers fall back gracefully */ }
	statsCache.delete(path);
	return before;
}

function maybeCompact(path: string, forceCreate: boolean, seedOffsets?: Record<string, number>): void {
	if (forceCreate) { compactWal(path, seedOffsets); return; }
	const dir = walDirFor(path);
	try {
		let shards = 0, bytes = 0;
		for (const name of readdirSync(dir)) {
			if (!SHARD_RE.test(name)) continue;
			shards++;
			try { bytes += statSync(join(dir, name)).size; } catch {}
		}
		if (shards > WAL_COMPACT_SHARDS || bytes > WAL_COMPACT_BYTES) compactWal(path);
	} catch {}
}

const walEventCounter = new Map<string, number>();

/** Fold one response into the stats via lock-free per-process WAL shard + periodic leased compaction. Returns the model's entry. */
export function record(
	key: string,
	u: { explicit: boolean; total: number; gapS?: number; alive?: boolean | null; call?: { ms: number; tokens: number }; sysKill?: boolean; sessionLen?: { mode: "tui" | "non-tui"; reqs: number }; priceRatio?: [number, number, number]; burstAlive?: boolean; quantumSample?: [number, number] },
	path = statsPath(),
): Entry {
	const snap = parseSnapshot(path);
	const needBootstrap = !snap.valid || !snap.wal;
	const b = u.gapS !== undefined && typeof u.alive === "boolean" ? binOf(u.gapS) : -1;
	const hasCall = !!(u.call && fin(u.call.ms) && u.call.ms > 0 && fin(u.call.tokens) && u.call.tokens > 0);
	const hasSysKill = typeof u.sysKill === "boolean";
	const hasSess = !!(u.sessionLen && fin(u.sessionLen.reqs) && u.sessionLen.reqs >= 1);
	const hasPr = !!(u.priceRatio && fin(u.priceRatio[0]) && u.priceRatio[0] > 0 && u.priceRatio[0] < 0.99 && fin(u.priceRatio[1]) && u.priceRatio[1] >= 0 && fin(u.priceRatio[2]) && u.priceRatio[2] >= 0);
	const hasBurst = typeof u.burstAlive === "boolean";
	const hasQc = !!(u.quantumSample && fin(u.quantumSample[0]) && u.quantumSample[0] > 0 && fin(u.quantumSample[1]) && u.quantumSample[1] >= MIN_EXPECT);
	const willDirty = hasCall || u.explicit || u.total >= 2048 || b >= 0 || hasSysKill || hasSess || hasPr || hasBurst || hasQc;
	if (willDirty) {
		const ev: WalEvent = {
			v: 2,
			ts: nextEventTs(),
			k: key,
			...(u.explicit ? { ex: 1 as const } : {}),
			...(u.total >= 2048 ? { tot: Math.round(u.total) } : {}),
			...(b >= 0 ? { b, a: (u.alive ? 1 : 0) as 0 | 1 } : {}),
			...(hasSysKill ? { sk: (u.sysKill ? 1 : 0) as 0 | 1 } : {}),
			...(hasCall ? { call: [u.call!.ms, u.call!.tokens] as [number, number] } : {}),
			...(hasSess ? { mode: u.sessionLen!.mode, n: Math.round(u.sessionLen!.reqs) } : {}),
			...(hasPr ? { pr: u.priceRatio } : {}),
			...(hasBurst ? { ba: (u.burstAlive ? 1 : 0) as 0 | 1 } : {}),
			...(hasQc ? { qc: [Math.round(u.quantumSample![0]), Math.round(u.quantumSample![1])] as [number, number] } : {}),
		};
		const before = appendWalEvent(path, ev);
		const cnt = (walEventCounter.get(path) ?? 0) + 1;
		walEventCounter.set(path, cnt);
		const seed = needBootstrap && snap.exists ? { [SHARD_NAME]: before } : undefined;
		const classTransition = !!(key && !snap.file.models[key]?.cls && (u.explicit || u.total >= 2048));
		maybeCompact(path, needBootstrap || classTransition || b >= 0 || cnt >= WAL_COMPACT_EVENTS, seed);
		if (cnt >= WAL_COMPACT_EVENTS) walEventCounter.set(path, 0);
	}
	const f = loadStats(path);
	return f.models[key] ?? { bins: {}, n: 0 };
}

/** Extract observed [r, w, out] price ratios (normalized to input = 1) from a billed assistant usage object, or null when unbilled.
 *  Uses 0 sentinel for unobserved w (cw < 200 or cost.cacheWrite <= 0) and unobserved out (output < 50 or cost.output <= 0)
 *  so explicit-cache warm turns without large cacheWrite never poison w = 1.25 -> 1.0 or pollute out EWMA. */
export function extractPriceRatio(u: Any): [number, number, number] | null {
	const c = u?.cost;
	if (!c || typeof c !== "object") return null;
	const inp = Number(u.input) || 0, cr = Number(u.cacheRead) || 0, cw = Number(u.cacheWrite) || 0, out = Number(u.output) || 0;
	const ci = Number(c.input) || 0, ccr = Number(c.cacheRead) || 0, ccw = Number(c.cacheWrite) || 0, co = Number(c.output) || 0;
	if (!(inp >= 200 && ci >= 1e-4 && cr >= 1000 && ccr > 0)) return null;
	const pi = ci / inp;
	const r = (ccr / cr) / pi;
	if (!(Number.isFinite(r) && r >= 0.005 && r <= 0.95)) return null;
	let w = 0;
	if (cw >= 200 && ccw > 0) {
		const rawW = (ccw / cw) / pi;
		if (Number.isFinite(rawW) && rawW >= 1 && rawW <= 4) w = +rawW.toFixed(4);
	}
	let o = 0;
	if (out >= 50 && co > 0) {
		const rawO = (co / out) / pi;
		if (Number.isFinite(rawO) && rawO >= 0.5 && rawO <= 25) o = +rawO.toFixed(4);
	}
	return [+r.toFixed(5), w, o];
}

/** Persisted observed price ratios for `key`, if any. */
export const priceRatioOf = (f: StatsFile | undefined, key: string): PriceRatioStat | undefined => (key ? statsMetaOf(f).priceRatio[key] : undefined);

/** Empirical sub-30s active-burst full eviction rate q0 = dead / (alive + dead) with 7-day wall decay (separate from GAP_EDGES). */
export function burstEvictRate(f: StatsFile | undefined, key: string): { q0: number; n: number } {
	const st = key ? statsMetaOf(f).burst[key] : undefined;
	if (!st || st.n <= 0) return { q0: 0, n: 0 };
	const now = Date.now();
	const wDecay = now > st.lastTs ? 2 ** (-(now - st.lastTs) / WALL_HALF_LIFE_MS) : 1;
	const a = st.alive * wDecay, d = st.dead * wDecay, tot = a + d;
	return { q0: tot > 0 ? d / tot : 0, n: tot };
}

/** Discovered KV-cache block quantum q and modal relative tail offset (prevTot - cr) for `key`. */
export function cacheQuantumOf(f: StatsFile | undefined, key: string): { q: number; tailOff: number } {
	const st = key ? statsMetaOf(f).quantum[key] : undefined;
	return st ? { q: st.q, tailOff: st.tailOff } : { q: 1, tailOff: 0 };
}

/** Record a single mid-session msg:system prefix-kill observation (killed = cr === 0). */
export function recordSysKill(key: string, killed: boolean, path = statsPath()): void {
	if (!key) return;
	record(key, { explicit: false, total: 0, sysKill: killed }, path);
}

/** Record a session's completed request count (by UI mode) for finite-horizon hazard rate h estimation. */
export function recordSessionLen(mode: "tui" | "non-tui", reqs: number, path = statsPath()): void {
	if (!fin(reqs) || reqs < 1) return;
	const snap = parseSnapshot(path);
	const before = appendWalEvent(path, { v: 2, ts: nextEventTs(), k: "", mode, n: Math.round(reqs) });
	const needBootstrap = !snap.valid || !snap.wal;
	maybeCompact(path, needBootstrap, needBootstrap && snap.exists ? { [SHARD_NAME]: before } : undefined);
}

/** Empirical P(msg:system prefix-0 change kills cache) with Beta(8, 1) prior for automatic caches and raw count n. */
export function sysKillRate(f: StatsFile | undefined, key: string, cls?: CacheClass): { rate: number; n: number } {
	const st = statsMetaOf(f).sysKill[key];
	const now = Date.now();
	const wDecay = st && now > st.lastTs ? 2 ** (-(now - st.lastTs) / WALL_HALF_LIFE_MS) : 1;
	const hit = (st?.hit ?? 0) * wDecay, total = (st?.total ?? 0) * wDecay;
	const priorA = cls === "automatic" ? 8 : 0, priorB = cls === "automatic" ? 1 : 0;
	const denom = total + priorA + priorB;
	return { rate: denom > 0 ? (hit + priorA) / denom : 0, n: total };
}

/** Dual-EWMA Q90 summary latency estimate (ms) for a prefix of `prefixTokens` tokens. */
export function callLatencyQ90(f: StatsFile | undefined, key: string, prefixTokens: number): number | undefined {
	const st = statsMetaOf(f).callRate[key];
	if (st && st.n >= 1) {
		const perK = st.mu + 1.65 * st.mad;
		return Math.max(8_000, Math.round(perK * Math.max(prefixTokens / 1000, 1)));
	}
	const legacy = f?.models[key]?.call;
	if (legacy && legacy.tokens > 0) {
		return Math.max(8_000, Math.round((legacy.ms / legacy.tokens) * prefixTokens * 1.4));
	}
	return undefined;
}

/** Data-driven finite-horizon session termination hazard rate h = min(0.05, 1 / medianSessionLen(mode)); 0 until >= 5 sessions observed. */
export function hazardRate(f: StatsFile | undefined, mode: "tui" | "non-tui"): number {
	const arr = statsMetaOf(f).sessionLen[mode];
	if (!arr || arr.length < 5) return 0;
	const sorted = [...arr].sort((a, b) => a - b);
	const mid = sorted.length >> 1;
	const med = sorted.length % 2 ? sorted[mid] : 0.5 * (sorted[mid - 1] + sorted[mid]);
	return Math.min(HAZARD_MAX, 1 / Math.max(med, 1));
}

/** Monotone (non-increasing in the gap) survival per observed bin: (alive + m x prior) / (n + m), pooled adjacent violators. */
export function curve(e: Entry | undefined, priorS: number): { bin: number; p: number; n: number }[] {
	const pts = Object.entries(e?.bins ?? {}).map(([b, [a, d]]) => {
		const i = Number(b), mid = Math.sqrt(GAP_EDGES[i] * (GAP_EDGES[i + 1] ?? 2 * GAP_EDGES[i])), pi = mid <= priorS ? 1 : 0;
		const m = pi ? PRIOR_WEIGHT.alive : PRIOR_WEIGHT.dead;
		return { bins: [i], p: (a + m * pi) / (a + d + m), w: a + d + m };
	}).sort((x, y) => x.bins[0] - y.bins[0]);
	const st: typeof pts = [];
	for (const q of pts) {
		st.push(q);
		while (st.length > 1 && st[st.length - 2].p < st[st.length - 1].p) {
			const y = st.pop()!, x = st.pop()!;
			st.push({ bins: [...x.bins, ...y.bins], p: (x.p * x.w + y.p * y.w) / (x.w + y.w), w: x.w + y.w });
		}
	}
	return st.flatMap((q) => q.bins.map((bin) => ({ bin, p: q.p, n: (e!.bins[bin][0] + e!.bins[bin][1]) })));
}

/** P(the cache survived a gap of gapS). Observed bin: its monotone estimate. Otherwise the declared TTL (cold start = today's rule), clamped
 *  between the nearest observed bins below and above (an alive read at 365 s makes every shorter gap warm; a miss makes longer ones dead). */
export function pWarm(e: Entry | undefined, gapS: number, priorS: number): { p: number; src: "prior" | "learned" } {
	const prior = gapS <= priorS ? 1 : 0;
	const c = curve(e, priorS), b = gapS >= GAP_EDGES[GAP_EDGES.length - 1] ? GAP_EDGES.length - 1 : binOf(gapS);
	const at = c.find((x) => x.bin === b);
	if (at) return { p: at.p, src: "learned" };
	const hi = c.filter((x) => x.bin < b).at(-1)?.p ?? 1, lo = c.find((x) => x.bin > b)?.p ?? 0;
	const p = clamp(prior, lo, hi);
	return { p, src: p === prior ? "prior" : "learned" };
}

/** /zip text: class and the learned curve ("360-420s 0.80 n1"). */
export function describe(e: Entry | undefined, priorS: number): string {
	const c = curve(e, priorS);
	const bins = c.map((x) => `${GAP_EDGES[x.bin]}-${GAP_EDGES[x.bin + 1] ?? "∞"}s ${x.p.toFixed(2)} n${Math.round(x.n * 10) / 10}`).join(", ");
	return `survival ${bins || `none learned yet (declared TTL ${Math.round(priorS)} s)`} · ${e?.n ?? 0} sample${e?.n === 1 ? "" : "s"}`;
}

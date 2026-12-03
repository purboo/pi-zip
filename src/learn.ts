// What the prompt cache costs and how long it lives, learned from the provider's own usage reports. Counts only, never content.
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { type Any, clamp } from "./util.ts";

/** explicit: the provider reports cacheWrite (a write premium, Anthropic style); automatic: it never does (prefix cache, writes cost input). */
export type CacheClass = "explicit" | "automatic";

/** Prices of one prefix token in units of the input price: r = cache read, w = rewrite, out = output. */
export interface Prices { r: number; w: number; input: number; out: number; cls: CacheClass; src: "class" | "default" }

/** Price ratios to input per cache class. explicit = Anthropic list multipliers (read 0.1, 5-min write 1.25, 1-h write 2: kappa = w/r - 1
 *  = 11.5 / 19); automatic: r = 0.2 (kappa = 4: GLM's own ratio 0.186 -> 4.38 is the only automatic provider measured; the class spans
 *  kappa 1..9 and its geometric centre 3 was worse on quality). Output = 4 x the class's 5-min write: 5 (= 50 r) / 4 (= 20 r). */
export const CLASS_RATIOS: Record<CacheClass, { r: number; w: number }> = { explicit: { r: 0.1, w: 1.25 }, automatic: { r: 0.2, w: 1 } };

/** The class ratios, never Pi's price table (model.cost): the law is homogeneous in prices, so ratios are all it needs, and true prices
 *  instead of the class ratios moved the bill by 0.0-1.0%. w: explicit 1.25, or 2 on the 1-h tier; automatic 1. The class comes from the
 *  usage reports (learned, persisted). Before the first response of a model the class is not known: the explicit ratios (src
 *  "default"), the conservative side for a warm decision (the larger rewrite premium); the first request to a model is cold anyway
 *  (P = 0), where the law allows any fold whatever the premium. */
export function lawPrices(cls: CacheClass | undefined, longTier: boolean): Prices {
	const k: CacheClass = cls ?? "explicit";
	const d = CLASS_RATIOS[k];
	const w = k === "explicit" && longTier ? 2 : d.w;
	return { r: d.r, w, input: 1, out: 4 * d.w, cls: k, src: cls ? "class" : "default" };
}

// ---- cache survival ------------------------------------------------------------------------------------------------
/** Gap bins (s): [GAP_EDGES[i], GAP_EDGES[i+1]). Edges sit on the known TTL tiers (300 s, 3600 s): a deterministic TTL never splits a bin.
 *  The last edge closes the last bin: a gap at or beyond it (2 h) is outside what was ever observed, it is not recorded and it is planned
 *  from the declared TTL (a cache seen alive at 110 min says nothing about 156 min). */
export const GAP_EDGES = [30, 60, 120, 180, 240, 300, 330, 360, 420, 480, 600, 900, 1200, 1800, 2700, 3600, 5400, 7200];
export const HALF_LIFE = 16; // observations per bin: old evidence counts half after 16 newer ones in the same bin (a provider may change its TTL)
// The declared TTL as pseudo-observations. Asymmetric because the signal is: a read of the re-sent prefix cannot happen on a dead cache,
// but warm misses do (GLM 4-9%, glm-flash ~22%, research round 5). Beyond the TTL one clean read overrides it (weight 1/4: one hit -> 0.8);
// inside it a lone miss does not (weight 2: one miss -> 0.67, two -> 0.5, three -> 0.4). Otherwise one random miss flips a warm bin to
// dead, the next returns there fold, and a miss right after a fold is censored: nothing would ever correct it (live smoke, glm-5.3-flash).
const PRIOR_WEIGHT = { alive: 2, dead: 0.25 };
// Prefix tokens a sample needs: far above the shared prefix other sessions keep warm (system prompt + tools, ~2-4K; live GLM reads on dead
// caches: 0 / 704 / 1792 / 3200). Also the head every edit leaves untouched on an automatic cache (plan.ts), so returns stay observable.
export const MIN_EXPECT = 8192;

export interface Entry { cls?: CacheClass; bins: Record<string, [number, number]>; n: number; call?: { ms: number; tokens: number } } // bin index -> [alive, dead] (decayed counts)
interface File { v: 1; models: Record<string, Entry> }

/** Pi's agent directory (settings.json, sessions): PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export const agentDir = (): string => process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

export const statsPath = (): string => process.env.PI_ZIP_CACHE_STATS || join(agentDir(), "pi-zip", "cache-survival.json");

/** ES2023's Array.prototype.findLastIndex (Node >= 18 and Bun have it); tsconfig's lib is ES2022, so it is typed here (types only). */
interface FindLastIndex { findLastIndex(predicate: (value: number, index: number) => boolean): number }
export const binOf = (gapS: number): number => {
	const i = (GAP_EDGES as number[] & FindLastIndex).findLastIndex((e) => gapS >= e);
	return i >= GAP_EDGES.length - 1 ? -1 : i; // -1 = below the first edge or at/above the last: not recorded
};
const fin = (x: Any) => typeof x === "number" && Number.isFinite(x) && x >= 0;

/** The persisted stats; a missing, unreadable or malformed file is ignored (empty). */
export function loadStats(path = statsPath()): File {
	try {
		const j = JSON.parse(readFileSync(path, "utf8"));
		const out: File = { v: 1, models: {} };
		if (j?.v !== 1 || typeof j.models !== "object" || !j.models) return out;
		for (const [k, e] of Object.entries<Any>(j.models)) {
			const bins: Entry["bins"] = {};
			for (const [b, c] of Object.entries<Any>(e?.bins ?? {})) if (Number(b) < GAP_EDGES.length - 1 && GAP_EDGES[Number(b)] !== undefined && Array.isArray(c) && fin(c[0]) && fin(c[1])) bins[b] = [c[0], c[1]];
			out.models[k] = { bins, n: fin(e?.n) ? e.n : 0, ...(fin(e?.call?.ms) && e.call.ms > 0 && fin(e?.call?.tokens) && e.call.tokens > 0 ? { call: { ms: e.call.ms, tokens: e.call.tokens } } : {}), ...(e?.cls === "explicit" || e?.cls === "automatic" ? { cls: e.cls } : {}) };
		}
		return out;
	} catch {
		return { v: 1, models: {} };
	}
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

/** Atomic JSON write via temp file + rename, removing the temp file on failure and sweeping stale `*.tmp` siblings once per path. */
export function writeJsonAtomic(path: string, value: unknown): void {
	const dir = dirname(path), base = basename(path);
	const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
	try {
		mkdirSync(dir, { recursive: true });
		writeFileSync(tmp, JSON.stringify(value));
		renameSync(tmp, path);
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

/** Fold one response into the stats (re-read, update, atomic write: concurrent sessions share the file). Returns the model's entry. */
export function record(key: string, u: { explicit: boolean; total: number; gapS?: number; alive?: boolean | null; call?: { ms: number; tokens: number } }, path = statsPath()): Entry {
	const f = loadStats(path);
	const e = (f.models[key] ??= { bins: {}, n: 0 });
	let dirty = false;
	if (u.call && fin(u.call.ms) && u.call.ms > 0 && fin(u.call.tokens) && u.call.tokens > 0) {
		e.call = e.call ? { ms: 0.9 * e.call.ms + 0.1 * u.call.ms, tokens: 0.9 * e.call.tokens + 0.1 * u.call.tokens } : u.call;
		dirty = true;
	}
	if (u.explicit && e.cls !== "explicit") (e.cls = "explicit"), (dirty = true); // sticky: a write premium once reported stays
	else if (!e.cls && u.total >= 2048) (e.cls = "automatic"), (dirty = true);
	const b = u.gapS !== undefined && typeof u.alive === "boolean" ? binOf(u.gapS) : -1;
	if (b >= 0) {
		const decay = 2 ** (-1 / HALF_LIFE);
		const [a, d] = e.bins[b] ?? [0, 0];
		e.bins[b] = [+(a * decay + (u.alive ? 1 : 0)).toFixed(3), +(d * decay + (u.alive ? 0 : 1)).toFixed(3)];
		e.n++;
		dirty = true;
	}
	if (dirty) {
		// entries of other models with no survival sample (n = 0: only a class, from a model tried once) are dropped, except an explicit
		// class or measured call time: another live process may rely on them; the model being recorded keeps its own, so its class survives a restart while it is in use
		for (const [k, x] of Object.entries(f.models)) if (k !== key && !(x.n > 0) && x.cls !== "explicit" && !x.call) delete f.models[k];
		writeJsonAtomic(path, f);
	}
	return e;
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
	// beyond the last edge: no bin, the declared TTL decides (clamped by the newest bin below, as for an unobserved bin)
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

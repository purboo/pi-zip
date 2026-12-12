// Causal provenance supersession (S1/S2/S3_tight) & O(N+|E|) Sweep-Line NCut semantic compaction cut selector.
// Pure-structural, zero tool-name hardcoding, 100% branch-deterministic (I4), sub-millisecond on active sessions.
import type { Block, Calls } from "./plan.ts";
import { type Any, textOf } from "./util.ts";

const LEAD_CD_RE = /^\s*cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;|\n)\s*/;
const TOKEN_SPLIT_RE = /[^A-Za-z0-9_./:-]+/;
const STOP_TOK = new Set(["cd", "sh", "bash", "env", "set", "true", "false", "null", "the", "and", "for", "with", "from"]);

/** Strip leading `cd <dir> (&&|;|\n)` chains and collapse whitespace for structural argument comparison. */
export function normalizeCallArgs(args: Any): string {
	if (!args || typeof args !== "object") return "";
	let raw = "";
	if (typeof args.command === "string") raw = args.command;
	else if (typeof args.code === "string") raw = args.code;
	else if (typeof args.path === "string" || typeof args.file_path === "string") {
		const p = String(args.path ?? args.file_path);
		const off = args.offset !== undefined ? `:${args.offset}` : "";
		const lim = args.limit !== undefined ? `+${args.limit}` : "";
		const pat = typeof args.pattern === "string" ? ` ${args.pattern}` : "";
		raw = `${p}${off}${lim}${pat}`;
	} else {
		try { raw = JSON.stringify(args); }
		catch { raw = ""; }
	}
	let s = raw.trim();
	for (let k = 0; k < 3 && LEAD_CD_RE.test(s); k++) s = s.replace(LEAD_CD_RE, "");
	return s.replace(/\s+/g, " ").trim().slice(0, 600);
}

/** Tokenize a normalized argument string into a compact set for Jaccard similarity. */
export function argTokens(normArgs: string): Set<string> {
	const out = new Set<string>();
	if (!normArgs) return out;
	for (const part of normArgs.toLowerCase().split(TOKEN_SPLIT_RE)) {
		if ((part.length >= 2 || /^\d+$/.test(part)) && !STOP_TOK.has(part)) {
			out.add(part);
			if (out.size >= 48) break;
		}
	}
	return out;
}

export function tokenJaccard(a: Set<string>, b: Set<string>): number {
	if (!a.size || !b.size) return 0;
	let inter = 0;
	const [small, big] = a.size <= b.size ? [a, b] : [b, a];
	for (const x of small) if (big.has(x)) inter++;
	return inter / (a.size + b.size - inter);
}

export interface SupersessionResult {
	all: Set<number>; // union S1 u S2 u S3_tight
	s1: Set<number>; // error resolved by a later non-error call of same tool with exact or Jaccard >= 0.70 args
	s2: Set<number>; // exact-args refresh by a later non-error call of same tool
	s3: Set<number>; // tight burst retry within deltaAsst <= 10 (isError || argJaccard >= 0.70)
}

/**
 * Pure-structural tool-provenance supersession (zero tool-name hardcoding):
 *   S1: error output superseded by a later non-error call of same tool with exact or Jaccard >= 0.70 args
 *   S2: output superseded by a later non-error call of same tool with identical normalized args (len >= 2)
 *   S3_tight: output superseded within <= 10 assistant steps by same tool with (i.isError || argJaccard >= 0.70)
 */
export function supersededIndices(blocks: Block[], calls: Calls): SupersessionResult {
	const s1 = new Set<number>(), s2 = new Set<number>(), s3 = new Set<number>(), all = new Set<number>();
	interface Rec { idx: number; asst: number; tool: string; norm: string; toks: Set<string>; isError: boolean }
	const byTool = new Map<string, Rec[]>();
	let asst = 0;
	for (const b of blocks) {
		if (b.kind === "assistant") { asst++; continue; }
		if (b.kind !== "toolResult") continue;
		const call = calls.get(b.msg.toolCallId);
		const tool = call?.name ?? b.msg.toolName ?? "";
		if (!tool) continue;
		const norm = normalizeCallArgs(call?.args);
		const rec: Rec = { idx: b.idx, asst, tool, norm, toks: argTokens(norm), isError: !!b.msg.isError };
		let arr = byTool.get(tool);
		if (!arr) byTool.set(tool, (arr = []));
		arr.push(rec);
	}
	for (const arr of byTool.values()) {
		if (arr.length < 2) continue;
		// O(N) exact clean map for S2 & exact S1 (eliminates O(N^2) blowup on 3,000-call marathon branches)
		const lastCleanExact = new Map<string, number>();
		for (let i = 0; i < arr.length; i++) {
			if (!arr[i].isError && arr[i].norm.length >= 2) lastCleanExact.set(arr[i].norm, i);
		}
		for (let i = 0; i < arr.length - 1; i++) {
			const a = arr[i];
			const lastClean = a.norm.length >= 2 ? (lastCleanExact.get(a.norm) ?? -1) : -1;
			if (lastClean > i) {
				s2.add(a.idx);
				all.add(a.idx);
				if (a.isError) s1.add(a.idx);
			}
			// Bounded forward scan: S3_tight only checks deltaAsst <= 10; fuzzy S1 only scans when a.isError (<= 32 calls ahead)
			const maxScan = a.isError && !s1.has(a.idx) ? Math.min(arr.length, i + 33) : arr.length;
			for (let j = i + 1; j < maxScan; j++) {
				const b = arr[j];
				const da = b.asst - a.asst;
				if (da > 10 && (!a.isError || s1.has(a.idx))) break;
				const exact = a.norm.length >= 2 && a.norm === b.norm;
				const sim = exact ? 1 : tokenJaccard(a.toks, b.toks);
				if (a.isError && !b.isError && !s1.has(a.idx) && (exact || sim >= 0.70)) {
					s1.add(a.idx);
					all.add(a.idx);
				}
				if (da <= 10 && !s3.has(a.idx) && (a.isError ? (exact || sim >= 0.50) : sim >= 0.70)) {
					s3.add(a.idx);
					all.add(a.idx);
				}
				if (s3.has(a.idx) && (!a.isError || s1.has(a.idx))) break;
			}
		}
	}
	return { all, s1, s2, s3 };
}

// ---- WeakMap-cached technical entity extraction + O(N+|E|) Sweep-Line NCut Semantic Cut Selector ----
const ENTITY_PATH_RE = /(?:\/[A-Za-z0-9_.-]+){2,}|\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|py|rs|go|lean|md|json|jsonl|yml|yaml|toml|sh|sql|css|html)\b/g;
const ENTITY_ID_RE = /\b[A-Z]{2,}-[A-Z0-9-]{2,}\b|\b01[0-9A-Z]{24}\b|\b[a-z][a-z0-9]*(?:_[a-z0-9]+){1,4}\b|\b[a-z][a-zA-Z0-9]{2,}[A-Z][a-zA-Z0-9]{2,}\b/g;
const MAX_ENTITIES_PER_BLOCK = 32;
const NCUT_MAX_WINDOW = 512; // cap active sweep window so even pathological 24K uncompacted branches run in < 2 ms

const entityCache = new WeakMap<object, string[]>();

function extractTextEntities(s: string, out: Set<string>) {
	if (!s || out.size >= MAX_ENTITIES_PER_BLOCK) return;
	const sample = s.length > 4_000 ? s.slice(0, 2_500) + "\n" + s.slice(-1_500) : s;
	for (const m of sample.matchAll(ENTITY_PATH_RE)) {
		out.add(m[0].toLowerCase());
		if (out.size >= MAX_ENTITIES_PER_BLOCK) return;
	}
	for (const m of sample.matchAll(ENTITY_ID_RE)) {
		if (m[0].length >= 5 && m[0].length <= 64) {
			out.add(m[0].toLowerCase());
			if (out.size >= MAX_ENTITIES_PER_BLOCK) return;
		}
	}
}

export function blockEntities(b: Block, calls: Calls): string[] {
	const keyObj = b.raw ?? b.msg;
	if (keyObj && typeof keyObj === "object") {
		const hit = entityCache.get(keyObj);
		if (hit) return hit;
	}
	const set = new Set<string>();
	if (b.kind === "toolResult") {
		const call = calls.get(b.msg.toolCallId);
		if (call?.args) extractTextEntities(normalizeCallArgs(call.args), set);
		extractTextEntities(textOf((b.raw ?? b.msg).content), set);
	} else {
		extractTextEntities(textOf(b.msg?.content), set);
		if (b.kind === "assistant" && Array.isArray(b.msg?.content)) {
			for (const c of b.msg.content) {
				if (c?.type === "toolCall" && c.arguments) extractTextEntities(normalizeCallArgs(c.arguments), set);
			}
		}
	}
	const arr = [...set];
	if (keyObj && typeof keyObj === "object") entityCache.set(keyObj, arr);
	return arr;
}

/** Structural phase boundary bonus B_struct(k) in [0, 1]: prefers user turns & post-final-answer boundaries over mid-loop cuts. */
function structuralBoundaryBonus(blocks: Block[], k: number): number {
	const cur = blocks[k];
	const prev = k > 0 ? blocks[k - 1] : null;
	if (cur.kind === "user") return 1.0;
	if (prev?.kind === "assistant" && prev.msg?.stopReason !== "toolUse") return 0.75;
	if (cur.kind === "other" && cur.msg?.role === "custom") return 0.65;
	return 0.0;
}

/**
 * Pure-JS deterministic O(N + |E|) Sweep-Line Entity NCut + Structural Phase Bonus selector over feasible cuts `candCuts`.
 * Strictly operates within the caller's economic feasible window (A(k) <= coldCap, Phi >= 1) and never violates I4/TR/NA.
 */
export function selectSemanticCut(blocks: Block[], calls: Calls, candCuts: number[]): number {
	if (candCuts.length <= 1) return candCuts[0];
	const n = blocks.length;
	// Center the NCUT_MAX_WINDOW sweep around candCuts so long uncompacted sessions (n > 512) never lose entity edges around early cuts
	const mid = (candCuts[0] + candCuts[candCuts.length - 1]) >> 1;
	const winStart = Math.max(0, Math.min(Math.max(0, n - NCUT_MAX_WINDOW), mid - (NCUT_MAX_WINDOW >> 1)));
	const winEnd = Math.min(n, winStart + NCUT_MAX_WINDOW);
	const winLen = winEnd - winStart;

	// Build recency-decayed entity co-occurrence edges within [winStart, winEnd) via sweep-line difference arrays
	const cutDiff = new Float64Array(winLen + 1);
	const deg = new Float64Array(winLen);
	const lastSeen = new Map<string, Array<{ relIdx: number; asst: number }>>();
	let asst = 0;

	for (let i = winStart; i < winEnd; i++) {
		const b = blocks[i];
		if (b.kind === "assistant") asst++;
		if (b.kind === "summary") continue;
		const rel = i - winStart;
		const ents = blockEntities(b, calls);
		for (let e = 0; e < ents.length; e++) {
			const ent = ents[e];
			let hist = lastSeen.get(ent);
			if (!hist) {
				lastSeen.set(ent, [{ relIdx: rel, asst }]);
				continue;
			}
			// Connect to up to the 3 most recent prior occurrences (O(1) edges per entity occurrence!)
			const from = Math.max(0, hist.length - 3);
			for (let p = from; p < hist.length; p++) {
				const u = hist[p].relIdx;
				if (u >= rel) continue;
				const da = Math.max(0, asst - hist[p].asst);
				const w = Math.pow(0.97, da);
				// Edge (u, rel) crosses every cut k with u < k <= rel
				cutDiff[u + 1] += w;
				cutDiff[rel + 1] -= w;
				deg[u] += w;
				deg[rel] += w;
			}
			hist.push({ relIdx: rel, asst });
			if (hist.length > 6) hist.shift();
		}
	}

	const cutWeight = new Float64Array(winLen + 1);
	const volLeft = new Float64Array(winLen + 1);
	let accCut = 0, accVol = 0;
	for (let r = 0; r < winLen; r++) {
		accCut += cutDiff[r];
		cutWeight[r] = Math.max(0, accCut);
		volLeft[r] = accVol;
		accVol += deg[r];
	}
	const totalVol = accVol;

	const ncuts = candCuts.map((k) => {
		const r = k - winStart;
		if (r <= 0 || r >= winLen || totalVol <= 1e-9) return 0;
		const vL = volLeft[r], vR = totalVol - vL;
		if (vL <= 1e-9 || vR <= 1e-9) return 0;
		return cutWeight[r] * (1 / vL + 1 / vR);
	});
	let minN = Infinity, maxN = -Infinity;
	for (const v of ncuts) {
		if (v < minN) minN = v;
		if (v > maxN) maxN = v;
	}
	const span = maxN - minN;
	const kMin = candCuts[0], kMax = candCuts[candCuts.length - 1];
	const kSpan = Math.max(1, kMax - kMin);

	let bestK = candCuts[0], bestScore = Infinity;
	for (let i = 0; i < candCuts.length; i++) {
		const k = candCuts[i];
		const normNcut = span > 1e-9 ? (ncuts[i] - minN) / span : 0;
		const bStruct = structuralBoundaryBonus(blocks, k);
		const drift = (k - kMin) / kSpan;
		const score = normNcut - bStruct + 0.15 * drift;
		if (score < bestScore) {
			bestScore = score;
			bestK = k;
		}
	}
	return bestK;
}

const STRUCT_ID_RE = /\b(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]{2,}|[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,6}|[A-Z][A-Z0-9_]{2,}(?:-[A-Za-z0-9_]+)*|[a-z]+_[a-z0-9_]{2,}|[a-z]+[A-Z][A-Za-z0-9]{2,}|[0-9a-f]{7,40})\b/g;

/** Extract up to `cap` structural identifiers (paths, UPPER_KEYS, snake_case, camelCase, 7+ hex) from text. */
export function extractGroundedIds(text: string, cap = 48): Set<string> {
	const out = new Set<string>();
	if (!text) return out;
	const sample = text.length > 24_000 ? `${text.slice(0, 14_000)}\n${text.slice(-10_000)}` : text;
	STRUCT_ID_RE.lastIndex = 0;
	let m: RegExpExecArray | null;
	while ((m = STRUCT_ID_RE.exec(sample)) !== null) {
		const tok = m[0].toLowerCase();
		if (tok.length < 4 || STOP_TOK.has(tok) || /^\d+$/.test(tok)) continue;
		out.add(tok);
		if (out.size >= cap) break;
	}
	return out;
}

/**
 * Tishby Observed-Y & ACT-R / S3-FIFO Structural Reference Index (O(N + T), P-independent, deterministic I4).
 * Computes in one pass:
 *   - downstream: per toolResult block.idx, grounded identifiers appearing in LATER non-tool messages (observed relevance Y)
 *   - activation: per toolResult block.idx, ACT-R base-level activation multiplier in [0.5, 2.5]:
 *       * referenced later -> 1.0 + 0.55 * ln(1 + sum (now - tau + 1)^(-0.5)), capped at 2.5
 *       * S3-FIFO quick demotion: age >= 6 with 0 downstream references -> 0.5 (one-hit wonder)
 *       * S3-FIFO ghost promotion: handle in `recalled` -> >= 2.0
 */
/**
 * Lykouris-Vassilvitskii (ICML 2018) learning-augmented revisit weight (v0.9.0 Track C-2).
 * Smooth empirical Bayesian revisit rate h_hat = (recalled + 0.5) / (folded + 5.0), blended with
 * conservative worst-case weight 1.0 via robustness parameter lambda = 0.35. Strictly P-independent.
 */
export function lv18RevisitWeight(folded: number, recalled: number, lambda = 0.35): number {
	const h = (Math.max(0, recalled) + 0.5) / (Math.max(0, folded) + 5.0);
	const pred = Math.max(0.6, Math.min(2.0, 0.6 + 2.8 * h));
	const lam = Math.max(0, Math.min(1, lambda));
	return (1 - lam) * pred + lam * 1.0;
}

export function computeBlockRelevance(
	blocks: Block[],
	calls: Calls,
	recalled?: ReadonlySet<string>,
	handleOf?: (entryId: string) => string,
): { downstream: Map<number, Set<string>>; activation: Map<number, number> } {
	const downstream = new Map<number, Set<string>>();
	const activation = new Map<number, number>();
	if (!blocks.length) return { downstream, activation };

	// 1. Collect candidate toolResult ids & document frequencies across toolResults
	const trIds = new Map<number, Set<string>>();
	const df = new Map<string, number>();
	const postings = new Map<string, number[]>();
	let totalAsst = 0;
	const blockAsst = new Int32Array(blocks.length);
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		if (b.kind === "assistant") totalAsst++;
		blockAsst[i] = totalAsst;
		if (b.kind !== "toolResult" || b.edited) continue;
		const ids = extractGroundedIds(textOf((b.raw ?? b.msg).content), 48);
		if (!ids.size) continue;
		trIds.set(b.idx, ids);
		for (const id of ids) {
			df.set(id, (df.get(id) ?? 0) + 1);
			let arr = postings.get(id);
			if (!arr) postings.set(id, (arr = []));
			arr.push(b.idx);
		}
	}

	// 2. Scan non-tool messages (assistant text + toolCall args + user text) for reference events (i, tau)
	const refPower = new Map<number, number>();
	const refCount = new Map<number, number>();
	for (let i = 0; i < blocks.length; i++) {
		const b = blocks[i];
		if (b.kind !== "assistant" && b.kind !== "user") continue;
		const parts: string[] = [textOf(b.msg?.content)];
		if (b.kind === "assistant" && Array.isArray(b.msg?.content)) {
			for (const c of b.msg.content) {
				if (c?.type === "toolCall" && c.arguments) parts.push(normalizeCallArgs(c.arguments));
			}
		}
		const msgIds = extractGroundedIds(parts.join("\n"), 64);
		if (!msgIds.size) continue;
		const tau = blockAsst[i];
		const decay = 1 / Math.sqrt(Math.max(1, totalAsst - tau + 1));
		for (const id of msgIds) {
			const freq = df.get(id) ?? 0;
			if (freq === 0 || freq > 4) continue;
			const list = postings.get(id);
			if (!list) continue;
			for (const trIdx of list) {
				if (trIdx >= b.idx) continue; // only LATER non-tool messages count as downstream Y
				let ds = downstream.get(trIdx);
				if (!ds) downstream.set(trIdx, (ds = new Set()));
				if (ds.size < 48) ds.add(id);
				refPower.set(trIdx, (refPower.get(trIdx) ?? 0) + decay);
				refCount.set(trIdx, (refCount.get(trIdx) ?? 0) + 1);
			}
		}
	}

	// 3. Convert to bounded P-independent ACT-R + S3-FIFO + LV18 activation multiplier
	const toolFolded = new Map<string, number>();
	const toolRecalled = new Map<string, number>();
	for (const b of blocks) {
		if (b.kind !== "toolResult") continue;
		const t = String(calls.get(b.msg?.toolCallId)?.name ?? b.msg?.toolName ?? "tool");
		if (b.edited || b.ours) toolFolded.set(t, (toolFolded.get(t) ?? 0) + 1);
		if (recalled && handleOf && b.entryId && recalled.has(handleOf(b.entryId))) {
			toolRecalled.set(t, (toolRecalled.get(t) ?? 0) + 1);
		}
	}
	for (const b of blocks) {
		if (b.kind !== "toolResult") continue;
		const refs = refCount.get(b.idx) ?? 0;
		const pwr = refPower.get(b.idx) ?? 0;
		let mult = 1.0;
		if (refs > 0) {
			mult = Math.min(2.5, 1.0 + 0.55 * Math.log(1 + pwr));
		} else if (b.age >= 6) {
			mult = 0.5; // S3-FIFO probation quick demotion for unreferenced one-hit wonders
		}
		const t = String(calls.get(b.msg?.toolCallId)?.name ?? b.msg?.toolName ?? "tool");
		const fCnt = toolFolded.get(t) ?? 0;
		const rCnt = toolRecalled.get(t) ?? 0;
		if (fCnt > 0 || rCnt > 0) {
			mult = Math.max(0.5, Math.min(2.5, mult * lv18RevisitWeight(fCnt, rCnt)));
		}
		if (recalled && handleOf && b.entryId && recalled.has(handleOf(b.entryId))) {
			mult = Math.max(mult, 2.0); // S3-FIFO ghost promotion
		}
		activation.set(b.idx, mult);
	}
	return { downstream, activation };
}

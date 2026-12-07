// Placeholders (F2): tool + args + size + pure-structural key lines/fields + TOC + handle. Zero tool/key hardcoding; <= PH_MAX_CHARS.
import { createHash } from "node:crypto";
import type { Block, Calls } from "./plan.ts";
import { type FileRecall, fileRecallHow } from "./recallfile.ts";
import { type Any, attempt, clip, fmtWhen, safeSlice, textOf } from "./util.ts";

export const PH_MARK = "[folded by pi-zip";
export const RECALL_TOOL = "zip_recall";
export const PH_MAX_CHARS = 1_280; // hard placeholder budget (<= 320 tok4)
const MIN_FOLD_CHARS = 1000; // shorter outputs are never worth a placeholder

/** Deterministic recall handle for a session entry id: 10-char base36 of sha256("pi-zip:"+id)[0..12). */
export function handleFor(entryId: string): string {
	const hex = createHash("sha256").update(`pi-zip:${entryId}`).digest("hex").slice(0, 12);
	return BigInt("0x" + hex).toString(36).padStart(Math.ceil(48 / Math.log2(36)), "0").slice(-10);
}

export interface KeyLine {
	no: number;
	text: string;
	why: "error" | "id" | "first" | "last";
}

const PHI = (Math.sqrt(5) - 1) / 2;
const FATAL_ERR_RE = /\b(?:fatal|panic|traceback|exception|error|fail(?:ed|ure)?|segfault|enoent|enospc|eacces|econnrefused)\b/i;
const WARN_LINE_RE = /\bwarning\b/i;
const ERROR_LINE_RE = /error|fail|exception|warning|traceback|panic|fatal/i;
const ID_LINE_RE = /\b[A-Z]{2,}-[A-Z0-9-]{3,}\b/;
const KEYVAL_LINE_RE = /\b[A-Za-z_][A-Za-z0-9_.-]*=(?:"[^"]*"|\S+)/;
const LABEL_NUM_RE = /\b[A-Za-z][A-Za-z0-9_. \/-]{0,30}:\s*-?\d|\b-?\d[\d.,]*\s+(?:ms|s|kb|mb|gb|tokens?|bytes|lines)\b/i;
const HEADING_LINE_RE = /^(?:#{1,4}\s+\S|={3,}\s*\S|-{3,}\s*\S|\[\s*[A-Z]{2,})/;
const HEXISH_RE = /\b[0-9a-f]{8,}\b/gi;
const ENTITY_VAL_RE = /(?:\/[A-Za-z0-9_.-]+){2,}|\b[A-Za-z0-9_.-]+\.[a-z]{1,5}\b|\b[A-Z]{2,}-[A-Z0-9-]{2,}\b|\b[0-9A-Za-z]{20,}\b/;
const PROSE_HELP_RE = /\b(?:use|run|call|pass|try|press|see|specify|provide|omit)\b.{3,80}\b(?:to|for|with|when|instead)\b/i;
const ERR_VAL_RE = /\b(?:error|failed|failure|exception|traceback|timed out|timeout|aborted|enoent|enospc|eacces|econnrefused|panic|fatal)\b/i;
const LINE_SCAN_CAP = 2_048; // bound per-line regex/template cost so 50 MB single-line blobs never stall the event loop

const headOf = (line: string): string => (line.length > LINE_SCAN_CAP ? safeSlice(line, 0, LINE_SCAN_CAP) : line);

const hexLike = (line: string): boolean => {
	const s = headOf(line);
	for (const m of s.matchAll(HEXISH_RE)) if (/[a-f]/i.test(m[0]) && /\d/.test(m[0])) return true;
	return false;
};

/** Normalize numbers, hex hashes, UUIDs, and timestamps to detect repetitive log/warning spam templates. */
const normTemplate = (line: string): string =>
	headOf(line)
		.trim()
		.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<T>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<U>")
		.replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b/gi, "<H>")
		.replace(/\b\d+(?:\.\d+)?\b/g, "<N>")
		.replace(/\s+/g, " ");

/** Full UTF-16 trigram hashes (preserves Unicode/CJK distinctiveness without collisions). */
function trigramHashes(s: string): number[] {
	const t = s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 120);
	const out: number[] = [];
	const seen = new Set<number>();
	for (let i = 0; i <= t.length - 3; i++) {
		const h = (Math.imul(t.charCodeAt(i), 961) + Math.imul(t.charCodeAt(i + 1), 31) + t.charCodeAt(i + 2)) >>> 0;
		if (!seen.has(h)) {
			seen.add(h);
			out.push(h);
		}
	}
	return out;
}

interface SubmodCand {
	no: number;
	leafIdx: number;
	text: string;
	why: KeyLine["why"];
	rel: number;
	cost: number;
	dup: number;
	feats: number[];
}

/** Collect up to maxCands candidates from text using structural salience + Golden-Ratio Kronecker full-doc fill. */
function collectLineCands(text: string, maxCands = 128, leafIdx = 0, lineClip = 160): SubmodCand[] {
	const lines = text.split("\n");
	const L = lines.length;
	if (!L) return [];
	const scanIdx: number[] = [];
	if (L > 2_000) {
		const seenI = new Set<number>();
		for (let i = 0; i < Math.min(200, L); i++) { seenI.add(i); scanIdx.push(i); }
		for (let i = Math.max(0, L - 80); i < L; i++) if (!seenI.has(i)) { seenI.add(i); scanIdx.push(i); }
		for (let k = 1; scanIdx.length < 2_000 && k < 3_000; k++) {
			const idx = Math.floor(((k * PHI) % 1) * L);
			if (!seenI.has(idx)) { seenI.add(idx); scanIdx.push(idx); }
		}
		scanIdx.sort((a, b) => a - b);
	} else {
		for (let i = 0; i < L; i++) scanIdx.push(i);
	}

	const tplCount = new Map<string, number>();
	const tplFirst = new Map<string, number>();
	const tplLast = new Map<string, number>();
	for (const i of scanIdx) {
		const s = lines[i].trim();
		if (!s) continue;
		const t = normTemplate(s);
		tplCount.set(t, (tplCount.get(t) ?? 0) + 1);
		if (!tplFirst.has(t)) tplFirst.set(t, i);
		tplLast.set(t, i);
	}

	const cands: SubmodCand[] = [];
	const seenNo = new Set<number>();
	const pushIdx = (i: number) => {
		if (i < 0 || i >= L || seenNo.has(i + 1) || cands.length >= maxCands) return;
		const s = headOf(lines[i]);
		if (!s.trim()) return;
		const t = normTemplate(s);
		const cnt = tplCount.get(t) ?? 1;
		if (cnt >= 3 && i !== tplFirst.get(t) && i !== tplLast.get(t)) return;
		seenNo.add(i + 1);
		const isFirst = i === 0, isLast = i === L - 1;
		const isFatal = FATAL_ERR_RE.test(s);
		const isWarn = !isFatal && WARN_LINE_RE.test(s);
		const isErr = isFatal || isWarn || ERROR_LINE_RE.test(s);
		const isHead = HEADING_LINE_RE.test(s.trim());
		const isId = ID_LINE_RE.test(s) || hexLike(s) || KEYVAL_LINE_RE.test(s) || LABEL_NUM_RE.test(s);
		const why: KeyLine["why"] = isFirst ? "first" : isLast ? "last" : isErr ? "error" : "id";
		let rel = isFirst ? 2.5 : isLast ? 3.0 : isFatal ? 4.8 : isErr ? 2.6 : isHead ? 2.2 : isId ? 2.0 : 0.7;
		if (cnt >= 3 && i === tplLast.get(t)) rel += 0.3;
		const dup = cnt >= 3 && i === tplFirst.get(t) ? cnt : 0;
		const shown = clip(s, lineClip);
		const dupLen = dup ? ` (×${dup} similar)`.length : 0;
		const cost = String(i + 1).length + 2 + shown.length + dupLen + 1;
		cands.push({ no: i + 1, leafIdx, text: s, why, rel, cost, dup, feats: trigramHashes(s) });
	};

	pushIdx(0);
	pushIdx(L - 1);
	// Scan FATAL/ERROR lines first across up to 50,000 lines (reserving head + tail error slots so early warnings never drown out late FATALs)
	const errCap = Math.min(L, 50_000);
	const fatalHits: number[] = [];
	for (let i = 0; i < errCap; i++) if (FATAL_ERR_RE.test(headOf(lines[i]))) fatalHits.push(i);
	if (fatalHits.length <= 48) {
		for (const i of fatalHits) pushIdx(i);
	} else {
		for (let j = 0; j < 24; j++) pushIdx(fatalHits[j]);
		for (let j = fatalHits.length - 24; j < fatalHits.length; j++) pushIdx(fatalHits[j]);
	}
	// Then warnings (capped so repetitive warnings cannot crowd out headings/ids/Kronecker diversity)
	let warnAdded = 0;
	for (const i of scanIdx) {
		if (warnAdded >= 16 || cands.length >= maxCands) break;
		const h = headOf(lines[i]);
		if (WARN_LINE_RE.test(h) && !FATAL_ERR_RE.test(h)) {
			const before = cands.length;
			pushIdx(i);
			if (cands.length > before) warnAdded++;
		}
	}
	for (const i of scanIdx) if (HEADING_LINE_RE.test(headOf(lines[i]).trim())) pushIdx(i);
	for (const i of scanIdx) {
		const s = headOf(lines[i]);
		if (ID_LINE_RE.test(s) || hexLike(s) || KEYVAL_LINE_RE.test(s) || LABEL_NUM_RE.test(s)) pushIdx(i);
	}
	for (let k = 1; cands.length < maxCands && k < 400; k++) pushIdx(Math.floor(((k * PHI) % 1) * L));
	return cands;
}

/**
 * O(m) Cost-Normalized Concave Feature-Coverage Greedy (CELF lazy queue, monotone submodular: F(S) = sum_u ln(1 + c_u(S)) + 2*sum rel_i).
 * Deterministic (I4), zero O(m^2) similarity matrix, beats facility location on both recall coverage and latency.
 */
function packSubmodLines(cands: SubmodCand[], maxLines: number, budgetChars: number, forceEndpoints = false): SubmodCand[] {
	const m = cands.length;
	if (!m || maxLines <= 0 || budgetChars < 28) return [];
	const featCnt = new Map<number, number>();
	const used = new Uint8Array(m);
	const sel: number[] = [];
	let rem = budgetChars;

	const take = (idx: number) => {
		sel.push(idx);
		used[idx] = 1;
		rem -= cands[idx].cost;
		const fs = cands[idx].feats;
		for (let k = 0; k < fs.length; k++) featCnt.set(fs[k], (featCnt.get(fs[k]) ?? 0) + 1);
	};

	if (forceEndpoints) {
		const i0 = cands.findIndex((c) => c.why === "first");
		if (i0 >= 0 && sel.length < maxLines && cands[i0].cost <= rem) take(i0);
		const iL = cands.findIndex((c) => c.why === "last");
		if (iL >= 0 && !used[iL] && sel.length < maxLines && cands[iL].cost <= rem) take(iL);
	}
	// Guarantee up to 2 highest-salience error lines (descending rel -> FATAL beats warning, earliest tie-break for A1) survive before cost-ratio greedy
	const errOrder = Array.from({ length: m }, (_, i) => i)
		.filter((i) => !used[i] && cands[i].why === "error")
		.sort((a, b) => cands[b].rel - cands[a].rel || cands[a].no - cands[b].no);
	let errKept = 0;
	for (const i of errOrder) {
		if (errKept >= 2 || sel.length >= maxLines) break;
		if (cands[i].cost <= rem) {
			take(i);
			errKept++;
		}
	}

	const margGain = (idx: number): number => {
		let cov = 0;
		const fs = cands[idx].feats;
		for (let k = 0; k < fs.length; k++) {
			const c = featCnt.get(fs[k]) ?? 0;
			cov += c === 0 ? 0.6931471805599453 : Math.log(1 + 1 / (1 + c));
		}
		return cov + 2.0 * cands[idx].rel;
	};

	const q: Array<{ i: number; key: number; round: number }> = [];
	for (let i = 0; i < m; i++) {
		if (used[i]) continue;
		q.push({ i, key: margGain(i) / cands[i].cost, round: 0 });
	}
	q.sort((x, y) => y.key - x.key || x.i - y.i);

	let round = 0;
	while (q.length && sel.length < maxLines && rem >= 28) {
		const top = q.shift()!;
		if (used[top.i] || cands[top.i].cost > rem) continue;
		if (top.round === round) {
			take(top.i);
			round++;
		} else {
			top.key = margGain(top.i) / cands[top.i].cost;
			top.round = round;
			let lo = 0, hi = q.length;
			while (lo < hi) {
				const mid = (lo + hi) >>> 1;
				if (q[mid].key > top.key || (q[mid].key === top.key && q[mid].i < top.i)) lo = mid + 1;
				else hi = mid;
			}
			q.splice(lo, 0, top);
		}
	}
	return sel.map((i) => cands[i]).sort((a, b) => a.leafIdx - b.leafIdx || a.no - b.no);
}

/**
 * Deterministic key lines with template-normalized deduplication, Golden-Ratio Kronecker full-doc candidate fill, and O(m)
 * cost-normalized concave feature-coverage packing. Collapses spam templates (count >= 3) into first+last with `(×N similar)`.
 */
export function pickKeyLines(text: string, keep = 8, budgetChars = 10_000): Array<KeyLine & { dup?: number }> {
	const lines = text.split("\n");
	if (keep <= 0 || !lines.length) return [];
	const cands = collectLineCands(text, 128, 0, 160);
	const picked = packSubmodLines(cands, keep, budgetChars, true);
	return picked.map((c) => ({ no: c.no, text: c.text, why: c.why, ...(c.dup ? { dup: c.dup } : {}) }));
}

export const dedupAndPickLines = pickKeyLines;

// ---- Step 1 & 2 (M4): Generic JSON envelope unwrapping + pure structural S_struct(v) JSON field selection -------------
const JSON_ERR_KEY = /error|err$|fail|exception|warning|traceback/i;
const JSON_MAX_CHARS = 2_000_000;
const JSON_MAX_LEAVES = 20_000;
const JSON_MAX_DEPTH = 64;
const JSON_VAL = 110;

interface Leaf {
	path: string;
	parent: string;
	key: string;
	depth: number;
	value: unknown;
	arraySlot?: { arrPath: string; idx: number; len: number };
}

const BANNER_ENTITY_RE = /(?:\/[A-Za-z0-9_.-]+){2,}|^\s*at\s+\S+|\b(?:function|class|def|struct|error|exception|traceback)\b/i;

/**
 * Step 1 (M4): Unwrap a single-line JSON payload preceded by up to 9 short wrapper/blank banner lines (e.g. script runner headers),
 * zero tool-name hardcoding. Returns null when text is already multi-line formatted or not a JSON envelope.
 */
export function unwrapEnvelope(text: string): { json: string; unwrapped: boolean } | null {
	const t = text.trim();
	if (!t || t.length > JSON_MAX_CHARS) return null;
	if (/^[[{]/.test(t)) {
		const lines = t.split("\n");
		if (lines.length > 3 && !lines.some((l) => l.length > 500)) return null;
		return { json: t, unwrapped: false };
	}
	const lines = text.split("\n");
	const maxScan = Math.min(10, lines.length);
	for (let i = 1; i < maxScan; i++) {
		const cand = lines[i].trim();
		if (cand.length < 500 || !/^[[{]/.test(cand)) continue;
		const headOk = lines.slice(0, i).every((l) => l.length < 160 && !BANNER_ENTITY_RE.test(l));
		if (!headOk) continue;
		const tail = lines.slice(i + 1).filter((l) => l.trim());
		if (tail.length <= 2 && tail.every((l) => l.length < 160)) return { json: cand, unwrapped: true };
	}
	return null;
}

/** Pure-structural fallback for a truncated single-line JSON blob (e.g. >= 1000 chars clipped mid-stream by a runner):
 *  extracts top-level/key-value pairs with unescaped newlines so placeholders stay readable instead of raw escaped JSON. */
function truncatedJsonFields(raw: string, keep: number): string[] | null {
	if (raw.length < 1000 || !/^[[{]/.test(raw)) return null;
	const out: string[] = [];
	const seen = new Set<string>();
	const kvRe = /"([A-Za-z0-9_.-]{1,40})"\s*:\s*(?:"((?:[^"\\]|\\.){1,400})"|(-?\d+(?:\.\d+)?|true|false|null))/g;
	let m: RegExpExecArray | null;
	while ((m = kvRe.exec(raw)) !== null && out.length < keep * 3) {
		const k = m[1];
		const vRaw = m[2] !== undefined ? m[2].replace(/\\n/g, " ↵ ").replace(/\\t/g, " ").replace(/\\"/g, '"') : m[3];
		if (!vRaw || vRaw === "null" || vRaw === "false" || vRaw === "0") continue;
		if (seen.has(k)) continue;
		seen.add(k);
		const shown = m[2] !== undefined ? JSON.stringify(clip(vRaw, JSON_VAL)) : vRaw;
		out.push(`.${k}: ${shown}`);
	}
	return out.length >= 2 ? out.slice(0, keep) : null;
}

/** Normalized Shannon entropy H_val in [0, 1] over up to first 200 chars of a string value. */
function shannonNorm(s: string): number {
	const n = Math.min(s.length, 200);
	if (n <= 1) return 0;
	const freq = new Map<number, number>();
	for (let i = 0; i < n; i++) {
		const c = s.charCodeAt(i);
		freq.set(c, (freq.get(c) ?? 0) + 1);
	}
	let h = 0;
	for (const cnt of freq.values()) {
		const p = cnt / n;
		h -= p * Math.log2(p);
	}
	return Math.min(1, h / Math.log2(Math.min(n, 64)));
}

/**
 * Pure structural JSON key-field selection (zero tool names, zero private key blacklists):
 * S_struct(v) = 4.0*I_err + 2.5*V_peer + 2.0*H_val + 1.5*I_entity - 3.0*I_staticTree - 2.0*I_proseHelp (+ recency bonus).
 */
export function jsonKeyFields(text: string, keep = 8, byPriority = false): string[] | null {
	if (keep <= 0) return null;
	const env = unwrapEnvelope(text);
	if (!env) return null;
	let doc: unknown;
	try {
		doc = JSON.parse(env.json);
	} catch {
		return truncatedJsonFields(env.json, keep);
	}
	if (!doc || typeof doc !== "object") return null;
	const leaves: Leaf[] = [];
	const arrKeyVals = new Map<string, { vals: Set<string>; count: number; totalItems: number }>();
	const staticBranchStats = new Map<string, { leaves: number; longStr: number; err: number; depth: number; inArray: boolean }>();

	const walk = (v: unknown, path: string, parent: string, key: string, depth: number, arrSlot?: { arrPath: string; idx: number; len: number }) => {
		if (leaves.length >= JSON_MAX_LEAVES) return;
		if (v && typeof v === "object" && depth < JSON_MAX_DEPTH) {
			if (Array.isArray(v)) {
				if (!v.length) {
					leaves.push({ path, parent, key, depth, value: v, arraySlot: arrSlot });
					return;
				}
				const len = v.length;
				for (let i = 0; i < len; i++) {
					const item = v[i];
					const slot = item && typeof item === "object" && !Array.isArray(item) ? { arrPath: path || "$", idx: i, len } : arrSlot;
					walk(item, `${path}[${i}]`, path, key, depth + 1, slot);
				}
			} else {
				const ents = Object.entries(v as object);
				if (!ents.length) {
					leaves.push({ path, parent, key, depth, value: v, arraySlot: arrSlot });
					return;
				}
				for (const [k, x] of ents) {
					const seg = /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `.${JSON.stringify(k)}`;
					walk(x, `${path}${seg}`, path, k, depth + 1, arrSlot);
				}
			}
		} else {
			leaves.push({ path, parent, key, depth, value: v, arraySlot: arrSlot });
			if (arrSlot && arrSlot.len >= 2 && key) {
				const ak = `${arrSlot.arrPath}\u0000${key}`;
				const st = arrKeyVals.get(ak) ?? { vals: new Set<string>(), count: 0, totalItems: arrSlot.len };
				st.count++;
				if (st.vals.size < 64) st.vals.add(typeof v === "string" ? v.slice(0, 60) : String(v));
				arrKeyVals.set(ak, st);
			}
			// Track top-level non-array object subtrees (e.g. static config/metadata dicts) purely by structure
			const topBranch = /^\.[A-Za-z_$][\w$]*/.exec(path)?.[0] ?? "";
			if (topBranch && depth >= 2) {
				const bs = staticBranchStats.get(topBranch) ?? { leaves: 0, longStr: 0, err: 0, depth: 0, inArray: false };
				bs.leaves++;
				bs.depth = Math.max(bs.depth, depth);
				if (arrSlot) bs.inArray = true;
				if (typeof v === "string" && v.length > 80) bs.longStr++;
				if (typeof v === "string" && ERR_VAL_RE.test(v)) bs.err++;
				staticBranchStats.set(topBranch, bs);
			}
		}
	};
	walk(doc, "", "", "", 0);

	const empty = (v: unknown) => v === null || v === false || v === "" || v === 0 || (typeof v === "object" && !!v && !Object.keys(v).length);
	const scored: Array<{ i: number; score: number; isErr: boolean; isLong: boolean; peerVar: number }> = [];
	let lastLongIdx = -1;
	for (let i = leaves.length - 1; i >= 0; i--) {
		const v = leaves[i].value;
		if (typeof v === "string" && v.length > JSON_VAL) { lastLongIdx = i; break; }
	}
	for (let i = 0; i < leaves.length; i++) {
		const lf = leaves[i];
		if (empty(lf.value)) continue;
		const str = typeof lf.value === "string" ? lf.value : typeof lf.value === "number" || typeof lf.value === "boolean" ? String(lf.value) : "";
		const isErr = (JSON_ERR_KEY.test(lf.key) && !empty(lf.value)) || (typeof lf.value === "string" && ERR_VAL_RE.test(lf.value) && !PROSE_HELP_RE.test(lf.value));
		let peerVar = 0;
		let isDiscreteState = false;
		let isLatestArrItem = false;
		if (lf.arraySlot && lf.arraySlot.len >= 2) {
			const ak = `${lf.arraySlot.arrPath}\u0000${lf.key}`;
			const st = arrKeyVals.get(ak);
			if (st && st.count >= 2) {
				const u = st.vals.size;
				peerVar = u <= 1 ? 0 : (u - 1) / Math.max(1, st.count - 1);
				// Pure structural discrete state enum: 2..8 distinct short scalar values across >=3 homogeneous array items (zero key-name hardcoding)
				if (u >= 2 && u <= 8 && st.count >= 3 && typeof lf.value !== "object" && str.length <= 40) {
					peerVar = Math.max(peerVar, 1.0);
					isDiscreteState = true;
				}
			}
			isLatestArrItem = lf.arraySlot.idx === lf.arraySlot.len - 1;
		}
		const hVal = str.length >= 2 ? shannonNorm(str) : 0;
		const isEntity = typeof lf.value === "string" && ENTITY_VAL_RE.test(lf.value) && lf.value.length <= 160;
		const topBranch = /^\.[A-Za-z_$][\w$]*/.exec(lf.path)?.[0] ?? "";
		const bs = topBranch ? staticBranchStats.get(topBranch) : undefined;
		// Static scalar configuration subtree: non-array nested object of >=3 short scalar leaves with zero errors and zero long payloads
		const isStaticTree = !!(bs && !bs.inArray && bs.leaves >= 3 && bs.longStr === 0 && bs.err === 0 && lf.depth >= 2 && !isErr);
		const isProseHelp = typeof lf.value === "string" && lf.value.length >= 24 && PROSE_HELP_RE.test(lf.value);
		const isLong = typeof lf.value === "string" && lf.value.length > JSON_VAL;

		let score =
			(isErr ? 4.0 : 0) +
			2.5 * peerVar +
			(isDiscreteState ? 2.2 : 0) +
			2.0 * hVal +
			(isEntity ? 1.5 : 0) -
			(isStaticTree ? 3.0 : 0) -
			(isProseHelp ? 2.0 : 0);
		// Recency & newest-record preference for array elements and trailing result string
		if (lf.arraySlot) score += isLatestArrItem ? 1.4 : -0.6;
		if (i === lastLongIdx) score += 1.2;
		scored.push({ i, score, isErr, isLong, peerVar });
	}
	if (!scored.length) return [];
	// Higher score first; tie-break by earlier field order within the same object, else recency across records
	scored.sort((a, b) => {
		if (Math.abs(b.score - a.score) > 0.35) return b.score - a.score;
		const la = leaves[a.i], lb = leaves[b.i];
		if (la.parent === lb.parent) return a.i - b.i;
		return b.i - a.i;
	});

	const picked: number[] = [];
	const pickedSet = new Set<number>();
	const seenKey = new Set<string>();
	const add = (idx: number) => {
		if (picked.length >= keep || pickedSet.has(idx)) return;
		picked.push(idx);
		pickedSet.add(idx);
	};
	// 1. Always admit error leaves first
	for (const s of scored) if (s.isErr) add(s.i);
	// 2. Admit top positive-signal structural fields while diversifying keys across array records
	for (const s of scored) {
		if (picked.length >= keep) break;
		if (s.score <= 0 && picked.length > 0) continue;
		const lf = leaves[s.i];
		const kSig = `${lf.arraySlot?.arrPath ?? lf.parent}\u0000${lf.key}`;
		if (lf.arraySlot && seenKey.has(kSig) && !s.isErr) continue;
		seenKey.add(kSig);
		add(s.i);
	}
	// 3. Ensure identity siblings of the newest selected record are represented if slots remain
	const newest = picked.length ? Math.max(...picked) : -1;
	if (newest >= 0 && picked.length < keep) {
		const par = leaves[newest].parent;
		for (let i = 0; i < leaves.length && picked.length < keep; i++) {
			const lf = leaves[i];
			if (lf.parent === par && typeof lf.value !== "object" && String(lf.value).length <= 60 && !empty(lf.value)) add(i);
		}
	}
	// 4. Fill remaining slots only with positive-signal leaves (never backfill penalized static config or help prose when signal exists)
	for (const s of scored) if (picked.length < keep && (s.score > 0 || picked.length === 0)) add(s.i);

	const show = (v: unknown) => {
		if (typeof v !== "string") {
			try { return clip(JSON.stringify(v) ?? String(v), JSON_VAL); }
			catch { return Array.isArray(v) ? "[…]" : "{…}"; }
		}
		// Unescape embedded newlines/markdown cleanly so trailing conclusions of giant embedded strings stay readable
		const s = v.replace(/\\n/g, "\n").replace(/\s+/g, " ").trim();
		return s.length > JSON_VAL ? JSON.stringify("…" + s.slice(-(JSON_VAL - 1))) : JSON.stringify(s);
	};
	const order = byPriority ? picked : [...picked].sort((a, b) => a - b);
	return order.map((i) => `${clipMid(leaves[i].path || "(root)", 54)}: ${show(leaves[i].value)}`);
}

const TOC_HEADING_RE = /^(?:#{1,4}\s+(.+)|={3,}\s*([^=\n]{2,60}?)\s*={3,}|(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const\s+\w+\s*=\s*(?:async\s*)?\(|def|fn|pub\s+fn|struct|impl)\s+([A-Za-z_][\w$]*))/;

/**
 * Step 4 (M4): Compact line-number Table of Contents for Markdown headings, `===` banners, or top-level code declarations.
 * Emits `TOC: L12 ... | L88 ...` (<= maxChars) only when >= 2 distinct anchors exist.
 */
export function extractToc(text: string, maxChars = 140): string {
	const lines = text.split("\n");
	const cap = Math.min(lines.length, 3_000);
	const anchors: string[] = [];
	for (let i = 0; i < cap && anchors.length < 8; i++) {
		const m = TOC_HEADING_RE.exec(headOf(lines[i]).trim());
		if (!m) continue;
		const title = (m[1] ?? m[2] ?? m[3] ?? "").replace(/\s+/g, " ").trim();
		if (!title || title.length < 2) continue;
		anchors.push(`L${i + 1} ${clip(title, 26)}`);
	}
	if (anchors.length < 2) return "";
	let out = `TOC: ${anchors[0]}`;
	let count = 1;
	for (let i = 1; i < anchors.length; i++) {
		const next = `${out} | ${anchors[i]}`;
		if (next.length > maxChars) break;
		out = next;
		count++;
	}
	return count >= 2 ? out : "";
}

/** Collapse whitespace and cut to `n` chars keeping head AND tail (surrogate-pair safe). */
export function clipMid(s: string, n: number): string {
	const raw = s.length > n * 6 + 512 ? safeSlice(s, 0, n * 3 + 256) + " " + safeSlice(s, s.length - (n * 3 + 256)) : s;
	const clean = raw.replace(/\s+/g, " ").trim();
	if (clean.length <= n) return clean;
	const head = Math.ceil((n - 1) * 0.6);
	const tail = Math.max(0, n - 1 - head);
	return safeSlice(clean, 0, head) + "…" + (tail > 0 ? safeSlice(clean, clean.length - tail) : "");
}

const ARG_CHARS = 90;

/** A leading `cd <dir> &&` or `cd <dir>;` (the dir quoted or not), the prefix a whole session of commands often shares. */
const CD_RE = /^\s*cd\s+("[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/;
export const cdDirOf = (cmd: string): string | null => CD_RE.exec(cmd)?.[1] ?? null;
/** The `cd <dir>` prefixes at least two of these commands share (they say nothing that tells the rows apart), sorted. */
export function sharedCdDirs(cmds: string[]): Set<string> {
	const n = new Map<string, number>();
	for (const c of cmds) {
		const d = cdDirOf(c);
		if (d) n.set(d, (n.get(d) ?? 0) + 1);
	}
	return new Set([...n].filter(([, k]) => k >= 2).map(([d]) => d).sort());
}
/** The `cd <dir>` prefix rows may leave out: only when exactly one dir is shared by these commands and no other dir was left out
 *  earlier (`earlier` = the dirs an earlier summary's heading names). With two dirs in play, `cd` is what tells rows apart: kept. */
export function strippableCdDirs(cmds: string[], earlier: string[] = []): Set<string> {
	const s = sharedCdDirs(cmds);
	if (s.size !== 1) return new Set();
	const [d] = s;
	return earlier.every((e) => e === d) ? s : new Set();
}

const HEREDOC_RE = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;
const ECHO_RE = /^\s*(?:echo|printf|print\(|console\.log\()/;
function heredocLabel(cmd: string): string | null {
	const lines = cmd.split("\n");
	const m = HEREDOC_RE.exec(lines[0]);
	if (!m || lines.length < 2) return null;
	let end = lines.findIndex((l, i) => i > 0 && l.trim() === m[2]);
	if (end < 0) end = lines.length;
	const body = lines.slice(1, end).filter((l) => l.trim());
	const after = lines.slice(end + 1).join(" ").trim();
	const comment = body.find((l) => /^\s*(#(?!!)|\/\/)\s*\S/.test(l));
	const echo = body.find((l) => ECHO_RE.test(l));
	const gist = comment ?? echo ?? body.slice(-2).join(" ");
	return `${lines[0].trim()} … ${gist.trim()}${after ? ` ${m[2]} ${after}` : ""}`;
}

/** A command as a label: a `cd` prefix shared with other rows (`shared`) dropped, a heredoc shown by its gist, clipped in the middle. */
export function cmdLabel(cmd: string, n = ARG_CHARS, shared?: Set<string>): string {
	const d = cdDirOf(cmd);
	const c = d && shared?.has(d) ? cmd.replace(CD_RE, "") : cmd;
	return clipMid(heredocLabel(c) ?? c, n);
}

const CODE_TOOL_RE = /\btools(?:\.([A-Za-z_]\w*)|\[['"]([A-Za-z_][\w-]*)['"]\])/g;
const CODE_BANNER_RE = /['"`](===[^'"`\n]{2,60}===)['"`]/;
const CODE_BOILERPLATE_RE = /^(?:import\b|const\s+[A-Z_][A-Z0-9_]*\s*=\s*['"`][^'"`\n]+['"`]\s*;?$|const\s+\w+\s*=\s*['"`]\/[^'"`\n]+['"`]\s*;?$|[}\])`'",;.\s]+$)/;
const CODE_GIST_RE = /\b(?:tools(?:\.[A-Za-z_]\w*|\[['"][A-Za-z_][\w-]*['"]\])|text|console\.log)\s*\(/;

/** A code-tool script shown by the tools it invokes and the line that tells look-alike scripts apart. */
export function codeLabel(code: string, n = ARG_CHARS): string {
	const tools: string[] = [];
	for (const m of code.matchAll(CODE_TOOL_RE)) {
		const name = m[1] ?? m[2];
		if (name && !tools.includes(name)) {
			tools.push(name);
			if (tools.length >= 4) break;
		}
	}
	const lines = code.split("\n").map((l) => l.trim()).filter((l) => l);
	const comment = lines.find((l) => /^\/\/\s*\S/.test(l))?.replace(/^\/\/\s*/, "");
	const banner = CODE_BANNER_RE.exec(code)?.[1]?.replace(/^=+\s*|\s*=+$/g, "").trim();
	const callIdx = lines.findIndex((l) => CODE_GIST_RE.test(l) && !/^text\(\s*\[\s*$/.test(l));
	const callLine = callIdx < 0 ? undefined : (/[({]\s*$/.test(lines[callIdx]) && lines[callIdx + 1]
		? `${lines[callIdx]} ${lines[callIdx + 1]}` : lines[callIdx])
		.replace(/^(?:(?:const|let|var)\s+\S+\s*=\s*)?(?:await\s+)?tools(?:\.[A-Za-z_]\w*|\[['"][A-Za-z_][\w-]*['"]\])\s*\(\s*\{?\s*/, "");
	const nonBoiler = lines.find((l) => !CODE_BOILERPLATE_RE.test(l));
	const gist = comment ?? banner ?? callLine ?? nonBoiler ?? lines[0] ?? "";
	const prefix = tools.length ? `[${tools.join(",")}]` : "";
	const body = prefix && gist ? `${prefix} ${gist}` : prefix || gist;
	return clipMid(body, n);
}

export function shortArgs(args: Any, n = ARG_CHARS, shared?: Set<string>): string {
	if (!args || typeof args !== "object") return "";
	if (typeof args.command === "string") return cmdLabel(args.command, n, shared);
	if (typeof args.code === "string") return codeLabel(args.code, n);
	const path = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : null;
	if (path !== null && typeof args.pattern !== "string") {
		const num = (k: string) => (typeof args[k] === "number" && Number.isFinite(args[k]) ? (args[k] as number) : undefined);
		const off = num("offset"), lim = num("limit");
		const start = off ?? 1;
		const win = off !== undefined || lim !== undefined ? `:${start}${lim !== undefined ? `-${start + lim - 1}` : ""}` : "";
		return clipMid(path, n) + win;
	}
	if (typeof args.pattern === "string") return clipMid(args.pattern + (args.path ? " " + args.path : ""), n);
	return attempt(() => clipMid(JSON.stringify(args), n), "");
}

/**
 * Rows that would show the same label: for each output, the first line (its `preferred` key lines first, then every line in order) that
 * no other of these outputs contains and that is not one of the `taken` labels already shown; null when there is none.
 */
export function distinctLines(texts: string[], preferred: string[][] = [], taken: string[] = [], n = 90, maxLines = 2000): Array<string | null> {
	const norm = (l: string) => clip(l, n);
	const linesOf = texts.map((t, i) => [...(preferred[i] ?? []), ...t.split("\n", maxLines)].map(norm).filter((l) => l));
	const count = new Map<string, number>();
	for (const ls of linesOf) for (const l of new Set(ls)) count.set(l, (count.get(l) ?? 0) + 1);
	const used = new Set(taken.map(norm));
	return linesOf.map((ls) => ls.find((l) => count.get(l) === 1 && !used.has(l)) ?? null);
}

const COUNT_RE = /\b(\d+)\s+(passed|passing|pass|failed|failing|fail|skipped|errors?)\b/gi;
const COUNT_ORDER = ["passed", "failed", "skipped", "errors"];

/**
 * Step 5 (M4): Universal deterministic one-line outcome across tools (exit codes, timeout/abort, test counts, error flag).
 * Landmine 6: only `tool === "bash"` emits `exit 0` when `isError === false`; non-bash tools stay silent on clean non-counted outputs.
 */
export function outcomeHint(text: string, tool: string, isError?: boolean): string {
	const tail = text.slice(-2000);
	const parts: string[] = [];
	const ex = [...tail.matchAll(/Command exited with code (\d+)/g)].pop();
	if (ex) parts.push(`exit ${ex[1]}`);
	else if (/Command timed out/.test(tail)) parts.push("timed out");
	else if (/Command aborted/.test(tail)) parts.push("aborted");
	else if (isError === true) parts.push("error");
	else if (tool === "bash" && isError === false) parts.push("exit 0");
	const last = new Map<string, string>();
	for (const m of tail.matchAll(COUNT_RE)) {
		const w = m[2].toLowerCase();
		last.set(w.startsWith("pass") ? "passed" : w.startsWith("fail") ? "failed" : w === "skipped" ? "skipped" : "errors", m[1]);
	}
	if (last.has("passed") || last.has("failed")) parts.push(COUNT_ORDER.filter((k) => last.has(k)).map((k) => `${last.get(k)} ${k}`).join(", "));
	return parts.join(", ");
}

/** When a block's message was written (ms), if it says: tool results carry Pi's timestamp. */
export function blockTime(b: Block): number | undefined {
	const t = Number(b.raw?.timestamp ?? b.msg?.timestamp);
	return Number.isFinite(t) && t > 0 ? t : undefined;
}
/** The time label of an output: its UTC time (MM-DD HH:MM UTC), else (no timestamp) its user turn as counted in the projection. */
export const whenLabel = (at?: number, turn?: number): string => (at ? fmtWhen(at) : turn ? `turn ${turn}` : "");

export interface PlaceholderMeta {
	at?: number;
	turn?: number;
	isError?: boolean;
	noRecall?: boolean;
	file?: FileRecall;
}

const countNewlines = (s: string): number => {
	let nl = 0;
	for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) nl++;
	return nl;
};

const unescapeJsonFragment = (raw: string): string =>
	raw.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\"/g, '"').replace(/\\\\/g, "\\");

/** Normalize an embedded JSON string payload into multi-line text for Kronecker + submodular packing (head+tail safe for >28KB single-line blobs). */
function normalizeEmbeddedText(val: string): string {
	let s = val;
	if (countNewlines(s) < 2 && s.includes("\\n")) s = s.replace(/\\r\\n/g, "\n").replace(/\\n/g, "\n").replace(/\\t/g, "\t");
	if (countNewlines(s) < 2 && s.length >= 500) {
		const chunks: string[] = [];
		const step = 140;
		if (s.length <= 28_000) {
			for (let pos = 0; pos < s.length && chunks.length < 200; pos += step) chunks.push(safeSlice(s, pos, pos + step));
		} else {
			for (let pos = 0; pos < 14_000; pos += step) chunks.push(safeSlice(s, pos, pos + step));
			for (let pos = Math.max(14_000, s.length - 14_000); pos < s.length; pos += step) chunks.push(safeSlice(s, pos, pos + step));
		}
		return chunks.join("\n");
	}
	return s;
}

/** O(n) state-machine extractor for truncated unparseable JSON: captures short metadata + longest string value >= 500 chars. */
function inspectTruncatedJson(raw: string): { metaLines: string[]; dominant: { key: string; text: string } | null } | null {
	if (raw.length < 1000 || !/^[[{]/.test(raw)) return null;
	const metaLines: string[] = [];
	const seenK = new Set<string>();
	let bestKey = "", bestRawVal = "";
	const n = raw.length;
	let i = 0, scanned = 0;
	const readQuoted = (start: number) => {
		let j = start + 1;
		while (j < n) {
			const c = raw.charCodeAt(j);
			if (c === 92) { j += 2; continue; }
			if (c === 34) return { val: raw.slice(start + 1, j), end: j + 1, terminated: true };
			j++;
		}
		return { val: raw.slice(start + 1), end: n, terminated: false };
	};
	while (i < n && scanned < 2000) {
		if (raw.charCodeAt(i) !== 34) { i++; continue; }
		const kq = readQuoted(i);
		i = kq.end;
		if (!kq.terminated) break;
		let j = i;
		while (j < n && raw.charCodeAt(j) <= 32) j++;
		if (j >= n || raw.charCodeAt(j) !== 58) continue;
		scanned++;
		j++;
		while (j < n && raw.charCodeAt(j) <= 32) j++;
		if (j < n && raw.charCodeAt(j) === 34) {
			const vq = readQuoted(j);
			i = vq.end;
			if (vq.val.length > bestRawVal.length) { bestRawVal = vq.val; bestKey = kq.val; }
			if (vq.val.length > 0 && vq.val.length <= 160 && !seenK.has(kq.val) && metaLines.length < 10 && kq.val.length <= 40) {
				seenK.add(kq.val);
				const clean = unescapeJsonFragment(vq.val).replace(/\s+/g, " ").trim();
				if (clean) metaLines.push(`.${kq.val}: ${JSON.stringify(clip(clean, 90))}`);
			}
		} else if (j < n) {
			const pm = /^(-?\d+(?:\.\d+)?|true|false|null)/.exec(raw.slice(j, j + 32));
			if (pm) {
				i = j + pm[0].length;
				if (pm[0] !== "null" && pm[0] !== "false" && pm[0] !== "0" && !seenK.has(kq.val) && metaLines.length < 10 && kq.val.length <= 40) {
					seenK.add(kq.val);
					metaLines.push(`.${kq.val}: ${pm[0]}`);
				}
			}
		}
	}
	const dominant = bestRawVal.length >= 500 ? { key: bestKey || "(str)", text: unescapeJsonFragment(bestRawVal) } : null;
	return dominant || metaLines.length >= 2 ? { metaLines, dominant } : null;
}

/** Walk a parsed JSON value once, collecting leaves, array peer variance, and static-subtree structure (zero key hardcoding). */
function walkJsonDoc(doc: unknown) {
	const leaves: Leaf[] = [];
	const arrKeyVals = new Map<string, { vals: Set<string>; count: number; totalItems: number }>();
	const staticBranchStats = new Map<string, { leaves: number; longStr: number; err: number; depth: number; inArray: boolean }>();
	const walk = (v: unknown, path: string, parent: string, key: string, depth: number, arrSlot?: { arrPath: string; idx: number; len: number }) => {
		if (leaves.length >= JSON_MAX_LEAVES) return;
		if (v && typeof v === "object" && depth < JSON_MAX_DEPTH) {
			if (Array.isArray(v)) {
				if (!v.length) { leaves.push({ path, parent, key, depth, value: v, arraySlot: arrSlot }); return; }
				const len = v.length;
				for (let i = 0; i < len; i++) {
					const item = v[i];
					const slot = item && typeof item === "object" && !Array.isArray(item) ? { arrPath: path || "$", idx: i, len } : arrSlot;
					walk(item, `${path}[${i}]`, path, key, depth + 1, slot);
				}
			} else {
				const ents = Object.entries(v as object);
				if (!ents.length) { leaves.push({ path, parent, key, depth, value: v, arraySlot: arrSlot }); return; }
				for (const [k, x] of ents) {
					const seg = /^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : `.${JSON.stringify(k)}`;
					walk(x, `${path}${seg}`, path, k, depth + 1, arrSlot);
				}
			}
		} else {
			leaves.push({ path, parent, key, depth, value: v, arraySlot: arrSlot });
			if (arrSlot && arrSlot.len >= 2 && key) {
				const ak = `${arrSlot.arrPath}\u0000${key}`;
				const st = arrKeyVals.get(ak) ?? { vals: new Set<string>(), count: 0, totalItems: arrSlot.len };
				st.count++;
				if (st.vals.size < 64) st.vals.add(typeof v === "string" ? v.slice(0, 60) : String(v));
				arrKeyVals.set(ak, st);
			}
			const topBranch = /^\.[A-Za-z_$][\w$]*/.exec(path)?.[0] ?? "";
			if (topBranch && depth >= 2) {
				const bs = staticBranchStats.get(topBranch) ?? { leaves: 0, longStr: 0, err: 0, depth: 0, inArray: false };
				bs.leaves++;
				bs.depth = Math.max(bs.depth, depth);
				if (arrSlot) bs.inArray = true;
				if (typeof v === "string" && v.length > 80) bs.longStr++;
				if (typeof v === "string" && ERR_VAL_RE.test(v)) bs.err++;
				staticBranchStats.set(topBranch, bs);
			}
		}
	};
	walk(doc, "", "", "", 0);
	return { leaves, arrKeyVals, staticBranchStats };
}

/** Pure-structural JSON field selector (compact metadata header when unpacking, or budget-filled pure JSON). */
function pickJsonMeta(
	walked: ReturnType<typeof walkJsonDoc>,
	opts: { maxFields: number; maxChars: number; valClip: number; excludeValues?: Set<string>; excludeMinStrLen?: number; headTailClip?: boolean },
): string[] {
	const { leaves, arrKeyVals, staticBranchStats } = walked;
	const empty = (v: unknown) => v === null || v === false || v === "" || v === 0 || (typeof v === "object" && !!v && !Object.keys(v).length);
	const scored: Array<{ i: number; score: number; isErr: boolean }> = [];
	for (let i = 0; i < leaves.length; i++) {
		const lf = leaves[i];
		if (empty(lf.value)) continue;
		if (typeof lf.value === "string") {
			if (opts.excludeValues?.has(lf.value)) continue;
			if (opts.excludeMinStrLen !== undefined && lf.value.length >= opts.excludeMinStrLen) continue;
		}
		const str = typeof lf.value === "string" ? lf.value : typeof lf.value === "number" || typeof lf.value === "boolean" ? String(lf.value) : "";
		const isErr = (JSON_ERR_KEY.test(lf.key) && !empty(lf.value)) || (typeof lf.value === "string" && ERR_VAL_RE.test(lf.value) && !PROSE_HELP_RE.test(lf.value));
		let peerVar = 0, isDiscreteState = false, isLatestArrItem = false;
		if (lf.arraySlot && lf.arraySlot.len >= 2) {
			const st = arrKeyVals.get(`${lf.arraySlot.arrPath}\u0000${lf.key}`);
			if (st && st.count >= 2) {
				const u = st.vals.size;
				peerVar = u <= 1 ? 0 : (u - 1) / Math.max(1, st.count - 1);
				if (u >= 2 && u <= 8 && st.count >= 3 && typeof lf.value !== "object" && str.length <= 40) {
					peerVar = Math.max(peerVar, 1.0);
					isDiscreteState = true;
				}
			}
			isLatestArrItem = lf.arraySlot.idx === lf.arraySlot.len - 1;
		}
		const hVal = str.length >= 2 ? shannonNorm(str) : 0;
		const isEntity = typeof lf.value === "string" && ENTITY_VAL_RE.test(lf.value) && lf.value.length <= 160;
		const topBranch = /^\.[A-Za-z_$][\w$]*/.exec(lf.path)?.[0] ?? "";
		const bs = topBranch ? staticBranchStats.get(topBranch) : undefined;
		const isStaticTree = !!(bs && !bs.inArray && bs.leaves >= 3 && bs.longStr === 0 && bs.err === 0 && lf.depth >= 2 && !isErr);
		const isProseHelp = typeof lf.value === "string" && lf.value.length >= 24 && PROSE_HELP_RE.test(lf.value);
		let score = (isErr ? 4.0 : 0) + 2.5 * peerVar + (isDiscreteState ? 2.2 : 0) + 2.0 * hVal + (isEntity ? 1.5 : 0) - (isStaticTree ? 3.0 : 0) - (isProseHelp ? 2.0 : 0);
		if (lf.arraySlot) score += isLatestArrItem ? 1.4 : -0.3;
		if (opts.excludeValues && str.length <= 64 && lf.depth <= 2) score += 0.8;
		scored.push({ i, score, isErr });
	}
	if (!scored.length) return [];
	scored.sort((a, b) => {
		if (Math.abs(b.score - a.score) > 0.35) return b.score - a.score;
		const la = leaves[a.i], lb = leaves[b.i];
		return la.parent === lb.parent ? a.i - b.i : b.i - a.i;
	});
	const picked: number[] = [], pickedSet = new Set<number>(), seenKey = new Set<string>(), seenVal = new Set<string>();
	const add = (idx: number) => {
		if (picked.length >= opts.maxFields || pickedSet.has(idx)) return;
		const v = leaves[idx].value;
		if (typeof v === "string" && v.length >= 24) {
			if (seenVal.has(v)) return;
			seenVal.add(v);
		}
		picked.push(idx);
		pickedSet.add(idx);
	};
	for (const s of scored) if (s.isErr) add(s.i);
	for (const s of scored) {
		if (picked.length >= opts.maxFields) break;
		if (s.score <= 0 && picked.length > 0) continue;
		const lf = leaves[s.i];
		const kSig = `${lf.arraySlot?.arrPath ?? lf.parent}\u0000${lf.key}`;
		if (lf.arraySlot && seenKey.has(kSig) && !s.isErr) continue;
		seenKey.add(kSig);
		add(s.i);
	}
	for (const s of scored) if (picked.length < opts.maxFields && (s.score > 0 || picked.length === 0)) add(s.i);
	const show = (v: unknown) => {
		if (typeof v !== "string") {
			try { return clip(JSON.stringify(v) ?? String(v), opts.valClip); }
			catch { return Array.isArray(v) ? "[…]" : "{…}"; }
		}
		const s = v.replace(/\\n/g, " ↵ ").replace(/\s+/g, " ").trim();
		if (s.length <= opts.valClip) return JSON.stringify(s);
		return opts.headTailClip ? JSON.stringify(clipMid(s, opts.valClip)) : JSON.stringify("…" + s.slice(-(opts.valClip - 1)));
	};
	const ordered = opts.excludeValues ? picked : [...picked].sort((a, b) => a - b);
	const out: string[] = [];
	let used = 0;
	for (const idx of ordered) {
		const line = `${clipMid(leaves[idx].path || "(root)", 54)}: ${show(leaves[idx].value)}`;
		if (used + line.length + 1 > opts.maxChars) {
			if (!out.length && opts.maxChars >= 36) out.push(clip(line, opts.maxChars - 1));
			break;
		}
		out.push(line);
		used += line.length + 1;
	}
	return out;
}

/**
 * Pure-structural placeholder hard-capped at <= PH_MAX_CHARS (1,280 chars / <= 320 tok4).
 * Unpacks dominant embedded multi-line strings inside JSON envelopes (and truncated JSON) with Golden-Ratio Kronecker
 * candidate fill + O(m) cost-normalized concave feature-coverage packing; zero tool/key hardcoding, 100% deterministic (I4).
 */
export function makePlaceholder(text: string, tool: string, args: string, handle: string, keep = 8, meta: PlaceholderMeta = {}): string | null {
	if (text.length <= MIN_FOLD_CHARS) return null;
	const lines = text.split("\n").length;
	const outcome = outcomeHint(text, tool, meta.isError);
	const when = whenLabel(meta.at, meta.turn);
	const header = `${PH_MARK} · ${tool}${args ? " " + args : ""}${when ? ` · ${when}` : ""}${outcome ? ` · ${outcome}` : ""} · ${text.length} chars, ${lines} lines · handle ${handle}]`;
	const footer = meta.file
		? `Original kept byte for byte, even after summaries or compaction, in ${meta.file.dir}/${handle}.txt: ${fileRecallHow(meta.file)}; prefer that to re-running or re-reading. Do not guess its content.`
		: !meta.noRecall
		? `Original kept byte for byte, recallable even after summaries or compaction: ${RECALL_TOOL}("${handle}") is instant, free, no side effects; prefer it to re-running or re-reading. Do not guess its content.`
		: `Original not shown (${RECALL_TOOL} is not enabled in this session): re-read the file or re-run the read-only command if you need it. Do not guess its content.`;

	const maxPackLines = keep <= 3 ? Math.max(0, keep) : Math.min(24, keep * 3);
	const totalAvail = Math.max(0, PH_MAX_CHARS - (header.length + 1 + footer.length) - 4);
	let intro = "";
	let rawBodyLines: string[] = [];
	let tocLine = "";
	let handledAsJson = false;

	const env = keep > 0 ? attempt(() => unwrapEnvelope(text), null) : null;
	if (env) {
		let parsed: unknown;
		let parseOk = false;
		try {
			parsed = JSON.parse(env.json);
			parseOk = !!(parsed && typeof parsed === "object");
		} catch {
			parseOk = false;
		}
		if (parseOk) {
			handledAsJson = true;
			const walked = walkJsonDoc(parsed);
			const byVal = new Map<string, { path: string; val: string; len: number; nl: number }>();
			for (const lf of walked.leaves) {
				if (typeof lf.value !== "string" || lf.value.length < 300) continue;
				const prev = byVal.get(lf.value);
				if (!prev || lf.path.length < prev.path.length) {
					byVal.set(lf.value, { path: lf.path || "(root)", val: lf.value, len: lf.value.length, nl: countNewlines(lf.value) });
				}
			}
			const distinctLong = [...byVal.values()].sort((a, b) => {
				const am = a.nl >= 2 || a.val.includes("\\n") ? 1 : 0;
				const bm = b.nl >= 2 || b.val.includes("\\n") ? 1 : 0;
				return bm - am || b.len - a.len;
			});
			const maxMulti = distinctLong.find((x) => x.nl >= 2 || x.val.includes("\\n"))?.len ?? 0;

			if (maxMulti >= 400 && distinctLong.length > 0) {
				const chosen = distinctLong.slice(0, 2);
				const excludeVals = new Set<string>(chosen.map((c) => c.val));
				intro = "JSON envelope unpacked (structural metadata + key payload lines):";
				let bodyBudget = Math.max(0, totalAvail - intro.length - 1);
				const metaCap = Math.min(160, Math.floor(bodyBudget * 0.42));
				const metaLines = metaCap >= 48
					? pickJsonMeta(walked, { maxFields: 6, maxChars: metaCap, valClip: 72, excludeValues: excludeVals, excludeMinStrLen: 400, headTailClip: true })
					: [];
				bodyBudget = Math.max(0, bodyBudget - metaLines.reduce((a, l) => a + l.length + 1, 0));

				const normTexts = chosen.map((c) => normalizeEmbeddedText(c.val));
				const tocRaw = attempt(() => extractToc(normTexts[0], 130), "");
				if (tocRaw && bodyBudget >= tocRaw.length + 140) {
					tocLine = tocRaw;
					bodyBudget -= tocLine.length + 1;
				}
				const leafHeaders = chosen.map((c, li) => `${clipMid(c.path, 40)} (${normTexts[li].split("\n").length}L):`);
				const hdrReserve = leafHeaders.reduce((a, h) => a + h.length + 1, 0);
				const packBudget = Math.max(40, bodyBudget - hdrReserve);
				const perLeafCands = Math.max(48, Math.floor(128 / chosen.length));
				const allCands: SubmodCand[] = [];
				for (let li = 0; li < chosen.length; li++) allCands.push(...collectLineCands(normTexts[li], perLeafCands, li, 160));
				const packed = packSubmodLines(allCands, maxPackLines, packBudget, false);
				rawBodyLines = [...metaLines];
				let curLeaf = -1;
				for (const k of packed) {
					if (k.leafIdx !== curLeaf) { curLeaf = k.leafIdx; rawBodyLines.push(leafHeaders[curLeaf]); }
					rawBodyLines.push(`${k.no}: ${clip(k.text, 160)}${k.dup ? ` (×${k.dup} similar)` : ""}`);
				}
			} else {
				intro = `key fields kept (JSON; path: value, long strings show their end; up to ${keep}):`;
				const bodyBudget = Math.max(0, totalAvail - intro.length - 1);
				rawBodyLines = pickJsonMeta(walked, { maxFields: Math.max(keep, 24), maxChars: bodyBudget, valClip: 135, headTailClip: false });
				if (!rawBodyLines.length) handledAsJson = false;
			}
		} else {
			const trInfo = attempt(() => inspectTruncatedJson(env.json), null);
			if (trInfo) {
				handledAsJson = true;
				if (trInfo.dominant) {
					intro = "truncated JSON unpacked (structural metadata + key payload lines):";
					let bodyBudget = Math.max(0, totalAvail - intro.length - 1);
					const metaCap = Math.min(160, Math.floor(bodyBudget * 0.35));
					const metaLines: string[] = [];
					let mu = 0;
					for (const ml of trInfo.metaLines) {
						if (mu + ml.length + 1 > metaCap) break;
						metaLines.push(ml);
						mu += ml.length + 1;
					}
					bodyBudget = Math.max(0, bodyBudget - mu);
					const normTxt = normalizeEmbeddedText(trInfo.dominant.text);
					const tocRaw = attempt(() => extractToc(normTxt, 130), "");
					if (tocRaw && bodyBudget >= tocRaw.length + 140) {
						tocLine = tocRaw;
						bodyBudget -= tocLine.length + 1;
					}
					const pathTag = `.${clipMid(trInfo.dominant.key, 36)} (${normTxt.split("\n").length}L, truncated):`;
					const packed = packSubmodLines(collectLineCands(normTxt, 128, 0, 160), maxPackLines, Math.max(40, bodyBudget - pathTag.length - 1), false);
					rawBodyLines = [...metaLines, pathTag, ...packed.map((k) => `${k.no}: ${clip(k.text, 160)}${k.dup ? ` (×${k.dup} similar)` : ""}`)];
				} else {
					intro = `key fields kept (JSON; path: value, long strings show their end; up to ${keep}):`;
					rawBodyLines = trInfo.metaLines;
				}
			}
		}
	}

	if (!handledAsJson) {
		const tocRaw = attempt(() => extractToc(text, 140), "");
		intro = `key lines kept (original line numbers; up to ${keep}):`;
		let bodyBudget = Math.max(0, totalAvail - intro.length - 1);
		if (tocRaw && bodyBudget >= tocRaw.length + 120) {
			tocLine = tocRaw;
			bodyBudget -= tocLine.length + 1;
		}
		const keys = pickKeyLines(text, maxPackLines, bodyBudget);
		if (!keys.length) intro = "";
		rawBodyLines = keys.map((k) => `${k.no}: ${clip(k.text, 160)}${k.dup ? ` (×${k.dup} similar)` : ""}`);
	}

	// Strictly enforce <= PH_MAX_CHARS (1,280) on 100% of outputs
	let budget = Math.max(0, PH_MAX_CHARS - (header.length + 1 + (intro ? intro.length + 1 : 0) + (tocLine ? tocLine.length + 1 : 0) + footer.length));
	const keptBody: string[] = [];
	for (const l of rawBodyLines) {
		if (l.length + 1 <= budget) { keptBody.push(l); budget -= l.length + 1; }
		else if (budget >= 28) { keptBody.push(clip(l, budget - 1)); budget = 0; break; }
		else break;
	}
	const parts = [header];
	if (intro && keptBody.length) parts.push(intro, ...keptBody);
	if (tocLine) parts.push(tocLine);
	parts.push(footer);
	let out = parts.join("\n");
	if (out.length > PH_MAX_CHARS) {
		out = `${header}\n${footer}`;
		if (out.length > PH_MAX_CHARS) out = safeSlice(out, 0, PH_MAX_CHARS);
	}
	return out;
}

/** The lines that describe an output in a summary row, the most telling first: JSON key fields (structural priority), else key lines. */
export function keyTexts(text: string, keep = 8): string[] {
	const f = attempt(() => jsonKeyFields(text, keep, true), null);
	if (f?.length) return f;
	const keys = attempt(() => dedupAndPickLines(text, keep), pickKeyLines(text, keep));
	const best = keys.find((k) => k.why === "error" || k.why === "id") ?? keys[0];
	return best ? [best.text, ...keys.filter((k) => k !== best).map((k) => k.text)] : [];
}

/** Placeholder for a toolResult block (null for image results, entries without an id, or short outputs). */
export function makePlaceholderFor(b: Block, calls: Calls, keep = 8, noRecall = false, file?: FileRecall): string | null {
	const content = b.msg.content;
	if (Array.isArray(content) && content.some((c: Any) => c?.type !== "text")) return null;
	if (!b.entryId) return null;
	const call = calls.get(b.msg.toolCallId);
	return makePlaceholder(textOf(content), call?.name ?? b.msg.toolName ?? "tool", call ? shortArgs(call.args) : "", handleFor(b.entryId), keep, { at: blockTime(b), turn: b.userTurn, isError: !!b.msg.isError, noRecall, file });
}

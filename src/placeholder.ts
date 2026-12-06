// Placeholders (F2): tool + args + size + pure-structural key lines/fields + TOC + handle. Zero tool/key hardcoding; <= PH_MAX_CHARS.
import { createHash } from "node:crypto";
import type { Block, Calls } from "./plan.ts";
import { type FileRecall, fileRecallHow } from "./recallfile.ts";
import { type Any, attempt, clip, fmtWhen, textOf } from "./util.ts";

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

const ERROR_LINE_RE = /error|fail|exception|warning/i;
const ID_LINE_RE = /\b[A-Z]{2,}-[A-Z0-9-]{3,}\b/;
const KEYVAL_LINE_RE = /\b[A-Za-z_][A-Za-z0-9_.-]*=(?:"[^"]*"|\S+)/;
const LABEL_NUM_RE = /\b[A-Za-z][A-Za-z0-9_. \/-]{0,30}:\s*-?\d|\b-?\d[\d.,]*\s+(?:ms|s|kb|mb|gb|tokens?|bytes|lines)\b/i;
const HEXISH_RE = /\b[0-9a-f]{8,}\b/gi;
const ENTITY_VAL_RE = /(?:\/[A-Za-z0-9_.-]+){2,}|\b[A-Za-z0-9_.-]+\.[a-z]{1,5}\b|\b[A-Z]{2,}-[A-Z0-9-]{2,}\b|\b[0-9A-Za-z]{20,}\b/;
const PROSE_HELP_RE = /\b(?:use|run|call|pass|try|press|see|specify|provide|omit)\b.{3,80}\b(?:to|for|with|when|instead)\b/i;
const ERR_VAL_RE = /\b(?:error|failed|failure|exception|traceback|timed out|timeout|aborted|enoent|enospc|eacces|econnrefused|panic|fatal)\b/i;

const hexLike = (line: string): boolean => {
	for (const m of line.matchAll(HEXISH_RE)) if (/[a-f]/i.test(m[0]) && /\d/.test(m[0])) return true;
	return false;
};

/** Normalize numbers, hex hashes, UUIDs, and timestamps to detect repetitive log/warning spam templates. */
const normTemplate = (line: string): string =>
	line
		.trim()
		.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<T>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<U>")
		.replace(/\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b/gi, "<H>")
		.replace(/\b\d+(?:\.\d+)?\b/g, "<N>")
		.replace(/\s+/g, " ");

const trigrams = (s: string): Set<string> => {
	const t = s.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 140);
	const out = new Set<string>();
	for (let i = 0; i <= t.length - 3; i++) out.add(t.slice(i, i + 3));
	return out;
};

const jaccard = (a: Set<string>, b: Set<string>): number => {
	if (!a.size || !b.size) return 0;
	let inter = 0;
	for (const x of a) if (b.has(x)) inter++;
	return inter / (a.size + b.size - inter);
};

/**
 * Step 3 (M4): Deterministic key lines with template-normalized deduplication + 3-gram Jaccard greedy MMR (lambda = 0.7).
 * Selects first line, error/warning lines, id/kv/metric lines, and last line; collapses spam templates (count >= 3) into
 * first+last with `(×N similar)` so repetitive log floods cannot monopolize placeholder slots.
 */
export function pickKeyLines(text: string, keep = 8): Array<KeyLine & { dup?: number }> {
	const lines = text.split("\n");
	if (keep <= 0 || !lines.length) return [];
	const capScan = Math.min(lines.length, 2_000);
	const tplCount = new Map<string, number>();
	const tplFirst = new Map<string, number>();
	const tplLast = new Map<string, number>();
	for (let i = 0; i < capScan; i++) {
		const s = lines[i].trim();
		if (!s) continue;
		const t = normTemplate(s);
		tplCount.set(t, (tplCount.get(t) ?? 0) + 1);
		if (!tplFirst.has(t)) tplFirst.set(t, i);
		tplLast.set(t, i);
	}
	const tailStart = Math.max(capScan, lines.length - 40);
	for (let i = tailStart; i < lines.length; i++) {
		const s = lines[i].trim();
		if (!s) continue;
		const t = normTemplate(s);
		tplCount.set(t, (tplCount.get(t) ?? 0) + 1);
		if (!tplFirst.has(t)) tplFirst.set(t, i);
		tplLast.set(t, i);
	}
	type Cand = { no: number; text: string; why: KeyLine["why"]; rel: number; dup: number; tri: Set<string> };
	const cands: Cand[] = [];
	const seenNo = new Set<number>();
	const pushIdx = (i: number) => {
		if (i < 0 || i >= lines.length || seenNo.has(i + 1)) return;
		const s = lines[i];
		if (!s.trim()) return;
		const t = normTemplate(s);
		const cnt = tplCount.get(t) ?? 1;
		if (cnt >= 3 && i !== tplFirst.get(t) && i !== tplLast.get(t)) return;
		seenNo.add(i + 1);
		const isFirst = i === 0, isLast = i === lines.length - 1;
		const isErr = ERROR_LINE_RE.test(s);
		const isId = ID_LINE_RE.test(s) || hexLike(s) || KEYVAL_LINE_RE.test(s) || LABEL_NUM_RE.test(s);
		const why: KeyLine["why"] = isFirst ? "first" : isLast ? "last" : isErr ? "error" : "id";
		let rel = isFirst ? 2.5 : isLast ? 3.0 : isErr ? 4.0 : isId ? 2.0 : 0.6;
		if (cnt >= 3 && i === tplLast.get(t)) rel += 0.3;
		cands.push({ no: i + 1, text: s, why, rel, dup: cnt >= 3 && i === tplFirst.get(t) ? cnt : 0, tri: trigrams(s) });
	};
	pushIdx(0);
	pushIdx(lines.length - 1);
	for (let i = 1; i < capScan - 1 && cands.length < 128; i++) if (ERROR_LINE_RE.test(lines[i])) pushIdx(i);
	for (let i = tailStart; i < lines.length - 1 && cands.length < 128; i++) {
		if (ERROR_LINE_RE.test(lines[i]) || ID_LINE_RE.test(lines[i]) || LABEL_NUM_RE.test(lines[i])) pushIdx(i);
	}
	for (let i = 1; i < capScan - 1 && cands.length < 128; i++) {
		const s = lines[i];
		if (ID_LINE_RE.test(s) || hexLike(s) || KEYVAL_LINE_RE.test(s) || LABEL_NUM_RE.test(s)) pushIdx(i);
	}
	const picked: Cand[] = [];
	const used = new Set<number>();
	const pickFirst = cands.find((c) => c.no === 1);
	const pickLast = cands.find((c) => c.no === lines.length);
	if (pickFirst && picked.length < keep) (picked.push(pickFirst), used.add(pickFirst.no));
	if (pickLast && !used.has(pickLast.no) && picked.length < keep) (picked.push(pickLast), used.add(pickLast.no));
	const lambda = 0.7;
	while (picked.length < keep) {
		let best: Cand | null = null, bestScore = -Infinity;
		for (const c of cands) {
			if (used.has(c.no)) continue;
			let maxSim = 0;
			for (const p of picked) {
				const sim = jaccard(c.tri, p.tri);
				if (sim > maxSim) maxSim = sim;
			}
			const score = lambda * c.rel - (1 - lambda) * 4.0 * maxSim;
			if (score > bestScore || (score === bestScore && best && c.no < best.no)) {
				best = c;
				bestScore = score;
			}
		}
		if (!best) break;
		picked.push(best);
		used.add(best.no);
	}
	return picked.sort((a, b) => a.no - b.no).map((c) => ({ no: c.no, text: c.text, why: c.why, ...(c.dup ? { dup: c.dup } : {}) }));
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
		const m = TOC_HEADING_RE.exec(lines[i].trim());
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

/** Collapse whitespace and cut to `n` chars keeping head AND tail (the distinguishing part of a path or command is often its end). */
export function clipMid(s: string, n: number): string {
	s = s.replace(/\s+/g, " ").trim();
	if (s.length <= n) return s;
	const head = Math.ceil((n - 1) * 0.6);
	return s.slice(0, head) + "…" + s.slice(s.length - (n - 1 - head));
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

/**
 * Step 6 (M4): Pure-structural placeholder hard-capped at <= PH_MAX_CHARS (1,280 chars / <= 320 tok4).
 * Stored once in context_edit; silent fallback to pickKeyLines on any parse error.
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

	const fields = attempt(() => jsonKeyFields(text, keep), null);
	const useJson = !!(fields && fields.length);
	const keys = useJson ? [] : pickKeyLines(text, keep);
	const toc = useJson ? "" : attempt(() => extractToc(text, 140), "");

	const intro = useJson
		? `key fields kept (JSON; path: value, long strings show their end; up to ${keep}):`
		: keys.length ? `key lines kept (original line numbers; up to ${keep}):` : "";
	const rawBodyLines = useJson
		? fields!
		: keys.map((k) => {
			const dupNote = (k as Any).dup ? ` (×${(k as Any).dup} similar)` : "";
			return `${k.no}: ${clip(k.text, 110)}${dupNote}`;
		});

	// Enforce PH_MAX_CHARS = 1,280 strictly by fitting Body + optional TOC inside remaining budget
	const fixedLen = header.length + 1 + (intro ? intro.length + 1 : 0) + footer.length;
	let budget = Math.max(0, PH_MAX_CHARS - fixedLen);
	const tocLine = toc && budget >= toc.length + 120 ? toc : "";
	if (tocLine) budget -= tocLine.length + 1;

	const keptBody: string[] = [];
	for (const l of rawBodyLines) {
		const need = l.length + 1;
		if (need <= budget) {
			keptBody.push(l);
			budget -= need;
		} else if (budget >= 28) {
			keptBody.push(clip(l, budget - 1));
			budget = 0;
			break;
		} else break;
	}
	const parts = [header];
	if (intro && keptBody.length) parts.push(intro, ...keptBody);
	if (tocLine) parts.push(tocLine);
	parts.push(footer);
	return parts.join("\n");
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

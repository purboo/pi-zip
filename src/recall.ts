// zip_recall (F3): exact, batched retrieval of folded originals from the session file (I2).
import { readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { handleFor, outputHandle, PH_MARK, RECALL_TOOL, shortArgs } from "./placeholder.ts";
import { recallImage } from "./images.ts";
import { commandRecallHandles, parseRecallPath } from "./recallfile.ts";
import { measure, recallCallLine, recallResultLines, type RecallSectionInfo } from "./ui.ts";
import { type Any, clamp, clip, safeSlice, textOf } from "./util.ts";
import { spellingLead, type SpellingRow } from "./spelling.ts";
import { dialogueCandidates, fitDialogueQuery, type DialogueStats } from "./dialogue.ts";

const RECALL_PAGE_CHARS = 20_000; // default page
const SEARCH_PAGE_CHARS = 8_000; // default page of grep without a handle: a broad pattern over every output stays small (search results are never folded)
const RECALL_MAX_PAGE_CHARS = 50_000;
const RECALL_MAX_HITS = 400; // single-handle grep line cap (blind search scans the full pool with PER_OUTPUT_MAX_HITS instead)
const GREP_MAX_PATTERN = 256;
const GREP_BUDGET_MS = 1_800;

// M3 search-channel windowing constants (never applied to Channel A exact playback without grep)
export const LONG_LINE_CHARS = 400;
const SNIPPET_RADIUS = 160;
const MAX_WINDOWS_PER_LINE = 3;
const SNIPPET_LINE_MAX = 420;
export const PER_OUTPUT_MAX_HITS = 3;
const HIT_MAP_MAX_CHARS = 1_200;
const HIT_MAP_MAX_ROWS = 20;
const FAIR_PER_OUTPUT_CHARS = 850;

export function parseRange(spec: string): { from: number; to: number } | null {
	const m = /^\s*(\d+)\s*(?:-\s*(\d+))?\s*$/.exec(spec ?? "");
	if (!m) return null;
	const from = parseInt(m[1], 10);
	const to = m[2] ? parseInt(m[2], 10) : from;
	return from >= 1 && to >= from && to - from <= 100_000 ? { from, to } : null;
}

// Regex shapes that can backtrack catastrophically on a long line: a quantified group that itself holds a quantifier or an
// alternation, and back-references. They are searched as literal text instead (a sync regex cannot be interrupted).
const RISKY_REGEX = /\((?:[^()\\]|\\.)*(?:[+*]|\{\d*,\d*\}|\|)(?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d)|\\[1-9]|\\k</;

/** Case-insensitive regex for a grep pattern, or the pattern as literal text when it does not compile or could backtrack badly. */
export function grepMatcher(p: string): { re: RegExp; literal: boolean } {
	const escaped = () => new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
	if (p.length > GREP_MAX_PATTERN || RISKY_REGEX.test(p)) return { re: escaped(), literal: true };
	try {
		return { re: new RegExp(p, "i"), literal: false };
	} catch {
		return { re: escaped(), literal: true };
	}
}

/**
 * Search-channel long-line window slicer: short lines (<= 400 chars) are returned verbatim. Long lines (e.g. 40 KB single-line JSON)
 * emit up to 3 merged +-160 char match windows (capped <= 420 chars) with local \\n readability unescaping and exact playback coordinates.
 */
export function sliceMatchLine(line: string, lineNo: number, re: RegExp, handle?: string): string {
	if (line.length <= LONG_LINE_CHARS) return `${lineNo}: ${line}`;
	const flags = re.flags.includes("g") ? re.flags : re.flags + "g";
	const gre = new RegExp(re.source, flags);
	const wins: Array<[number, number]> = [];
	let m: RegExpExecArray | null;
	while ((m = gre.exec(line)) !== null) {
		const len = Math.max(1, m[0].length);
		const a = Math.max(0, m.index - SNIPPET_RADIUS);
		const b = Math.min(line.length, m.index + len + SNIPPET_RADIUS);
		if (wins.length && a <= wins[wins.length - 1][1]) {
			wins[wins.length - 1][1] = Math.max(wins[wins.length - 1][1], b);
		} else {
			wins.push([a, b]);
			if (wins.length >= MAX_WINDOWS_PER_LINE) break;
		}
		if (m[0].length === 0) gre.lastIndex++;
	}
	if (!wins.length) wins.push([0, Math.min(line.length, SNIPPET_RADIUS * 2)]);
	const firstA = wins[0][0], lastB = wins[wins.length - 1][1];
	const coord = handle
		? ` [L${lineNo} chars ${firstA}-${lastB}/${line.length}; handle=${handle} offset=${firstA} for exact]`
		: ` [L${lineNo} chars ${firstA}-${lastB}/${line.length}; offset=${firstA} for exact]`;
	const prefix = `${lineNo}: `;
	const avail = Math.max(40, SNIPPET_LINE_MAX - prefix.length - coord.length);
	const perWin = Math.max(24, Math.floor((avail - (wins.length - 1) * 5) / wins.length));
	const pieces = wins.map(([a, b]) => {
		let seg = line.slice(a, b).replace(/\\n/g, " ↵ ").replace(/\\t/g, " ");
		if (seg.length > perWin) seg = seg.slice(0, perWin - 1) + "…";
		return `${a > 0 ? "…" : ""}${seg}${b < line.length ? "…" : ""}`;
	});
	let body = pieces.join(" … ");
	if (body.length > avail) body = body.slice(0, avail - 1) + "…";
	return `${prefix}${body}${coord}`;
}

export interface RecallSlice {
	text: string; // what the model sees: header, the page, and a hint on how to get the rest
	body: string; // the page itself, exactly as a slice of the selected original text
	totalLines: number;
	matched: number | null;
	clipped: boolean;
	offset: number;
	nextOffset: number | null; // where the next page starts; null = this page reaches the end of the selection
	selectionChars: number;
}

const int = (v: unknown): number | null => {
	const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
	return typeof n === "number" && Number.isFinite(n) ? Math.floor(n) : null;
};
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/**
 * Channel A (no grep): exact playback of full text or a line range, paged by CHARACTERS (offset, limit). Pages never split a
 * surrogate pair, so concatenated pages are the selection byte for byte (I2).
 * Channel B (with grep): matching lines (long lines >400 chars window-sliced around matches with exact offset coordinates).
 */
export function sliceRecall(text: string, opts: { grep?: string; range?: string; offset?: unknown; limit?: unknown; pageChars?: number; narrow?: string; handle?: string }): RecallSlice {
	const lines = text.split("\n");
	const totalLines = lines.length;
	let sel: string;
	let matched: number | null = null;
	let header = "";
	const empty = (msg: string): RecallSlice => ({ text: msg, body: "", totalLines, matched: null, clipped: false, offset: 0, nextOffset: null, selectionChars: 0 });
	if (opts.grep !== undefined && String(opts.grep).trim() !== "") {
		const { re, literal } = grepMatcher(String(opts.grep));
		const hits: string[] = [];
		const t0 = Date.now();
		let examined = 0;
		for (; examined < lines.length && hits.length < RECALL_MAX_HITS; examined++) {
			if (re.test(lines[examined])) hits.push(sliceMatchLine(lines[examined], examined + 1, re, opts.handle));
			if (Date.now() - t0 > GREP_BUDGET_MS) { examined++; break; }
		}
		matched = hits.length;
		sel = hits.join("\n");
		header = `[grep${literal ? " (searched as literal text: the pattern is not a safe regular expression)" : ""}: ${matched} matching line(s) of ${totalLines}${examined < lines.length && hits.length < RECALL_MAX_HITS ? `; stopped after ${examined} lines (time budget), use range for the rest` : ""}]\n`;
	} else if (opts.range !== undefined && String(opts.range).trim() !== "") {
		const r = parseRange(String(opts.range));
		if (!r) return empty(`(invalid range "${opts.range}"; use e.g. range="120-240")`);
		sel = lines.slice(r.from - 1, r.to).join("\n");
		header = `[range: lines ${r.from}-${Math.min(r.to, totalLines)} of ${totalLines}]\n`;
	} else {
		sel = text;
	}
	const limitIn = int(opts.limit);
	const limit = clamp(limitIn ?? opts.pageChars ?? RECALL_PAGE_CHARS, 1, RECALL_MAX_PAGE_CHARS);
	let offset = clamp(int(opts.offset) ?? 0, 0, sel.length);
	if (offset > 0 && offset < sel.length && isLow(sel.charCodeAt(offset))) offset--; // never start inside a surrogate pair
	let end = Math.min(sel.length, offset + limit);
	if (end < sel.length && isHigh(sel.charCodeAt(end - 1))) end += end - 1 > offset ? -1 : 1; // ... or end inside one (a 1-char page takes the whole pair)
	const body = sel.slice(offset, end);
	const more = end < sel.length;
	const paged = more || offset > 0;
	const pageHeader = paged ? `[chars ${offset}-${end} of ${sel.length}${header ? " of the selection" : ""}]\n` : "";
	const hint = more
		? `\n[… ${sel.length - end} more chars: call ${RECALL_TOOL} again with offset=${end} for the next page (limit up to ${RECALL_MAX_PAGE_CHARS}), or ${opts.narrow ?? "narrow it with grep or range"}]`
		: "";
	return { text: header + pageHeader + body + hint, body, totalLines, matched, clipped: more, offset, nextOffset: more ? end : null, selectionChars: sel.length };
}

export interface RecallItem {
	handle: string;
	text: string | null;
	tool: string | null;
	label?: string; // tool + short args of the call that produced it (transcript only)
	turn?: number;
}

/** "[handle h · bash npm test · 812 chars · 40 lines]": the call that produced an output, so the model can tell look-alike outputs apart. */
const sectionHead = (it: RecallItem & { text: string }) => `[handle ${it.handle}${it.label || it.tool ? " · " + (it.label ?? it.tool) : ""} · ${it.text.length} chars · ${it.text.split("\n").length} lines]`;

export function recallSections(items: RecallItem[], opts: { grep?: string; range?: string; offset?: unknown; limit?: unknown }): { text: string; ok: number; missing: number; sections: RecallSectionInfo[] } {
	const parts: string[] = [];
	const sections: RecallSectionInfo[] = [];
	let ok = 0;
	let missing = 0;
	for (const it of items) {
		if (it.text === null) {
			missing++;
			sections.push({ handle: it.handle, missing: true });
			parts.push(`[handle ${it.handle}] not found. Copy the handle exactly from the folded block's marker line or the summary's handle table.`);
			continue;
		}
		ok++;
		const slice = sliceRecall(it.text, { ...opts, handle: it.handle });
		const grep = opts.grep !== undefined && String(opts.grep).trim() !== "", range = opts.range !== undefined && String(opts.range).trim() !== "";
		const how = grep ? "grep" : range ? "range" : slice.clipped || slice.offset > 0 ? "page" : "all";
		const shown = grep ? (slice.matched ?? 0) : slice.body ? slice.body.split("\n").length : 0;
		sections.push({ handle: it.handle, label: it.label ?? it.tool ?? undefined, turn: it.turn, totalLines: slice.totalLines, shownLines: shown, how });
		parts.push(`${sectionHead({ ...it, text: it.text })}\n${slice.text}`);
	}
	return { text: parts.join("\n\n"), ok, missing, sections };
}

/** Tool outputs on this branch, oldest first. Exact lookups need the running
 * call/turn metadata but not the labels or bodies of unrelated outputs. */
export function branchOutputs(branch: Any[], wanted?: ReadonlySet<string>): Array<RecallItem & { text: string; entryId: string }> {
	const out: Array<RecallItem & { text: string; entryId: string }> = [];
	const calls = new Map<string, Any>();
	let turn = 0;
	for (const en of branch) {
		const msg = en?.type === "message" ? en.message : null;
		if (msg?.role === "user") turn++;
		if (msg?.role === "assistant" && Array.isArray(msg.content)) for (const c of msg.content) if (c?.type === "toolCall" && c.id) calls.set(c.id, c);
		if (msg?.role !== "toolResult" || !en.id) continue;
		const handle = outputHandle(en);
		if (wanted && !wanted.has(handle)) continue;
		const call = calls.get(msg.toolCallId);
		const tool = msg.toolName ?? call?.name ?? null;
		const args = call ? shortArgs(call.arguments) : "";
		out.push({ entryId: en.id, handle, text: textOf(msg.content), tool, label: tool ? `${tool}${args ? " " + args : ""}` : undefined, turn: turn || undefined });
	}
	return out;
}

const MAX_PARENT_HOPS = 8; // cap /fork parentSession chain traversal (cycle-safe, bounded)
const MAX_PARENT_FILE_BYTES = 256 * 1024 * 1024; // 256 MB safety ceiling per ancestor session JSONL
const FAST_MSG_ID_RE = /^\s*\{\s*"type"\s*:\s*"message"\s*,\s*"id"\s*:\s*"([^"]+)"/;

/**
 * Fallback lookup across a /fork parentSession JSONL ancestry chain for handles absent from the current branch
 * (e.g. a compacted summary carried into a forked session whose original toolResult entries live in parentSession).
 * Never runs unless a handle is missing; fast-filters lines before JSON.parse so 50 MB parent transcripts stay ~20 ms.
 */
function resolveHandlesInAncestors(
	startParent: string,
	handles: string[],
	items: RecallItem[],
	entryIds: (string | null)[],
	sessionFile?: string | null,
) {
	const missing = new Map<string, number>();
	for (let i = 0; i < handles.length; i++) if (items[i].text === null) missing.set(handles[i], i);
	if (!missing.size) return;

	const visited = new Set<string>();
	if (sessionFile) visited.add(resolve(sessionFile));
	let nextPath: string | null = sessionFile ? resolve(dirname(sessionFile), startParent) : startParent;

	for (let hop = 0; hop < MAX_PARENT_HOPS && nextPath && missing.size > 0; hop++) {
		const curPath = resolve(nextPath);
		nextPath = null;
		if (visited.has(curPath)) break;
		visited.add(curPath);
		let raw = "";
		try {
			const st = statSync(curPath);
			if (!st.isFile() || st.size <= 0 || st.size > MAX_PARENT_FILE_BYTES) break;
			raw = readFileSync(curPath, "utf8");
		} catch {
			break;
		}
		const fileLines = raw.split("\n");
		let firstIdx = 0;
		while (firstIdx < fileLines.length && !fileLines[firstIdx].trim()) firstIdx++;
		if (firstIdx >= fileLines.length) break;
		let header: Any;
		try {
			header = JSON.parse(fileLines[firstIdx]);
		} catch {
			break;
		}
		if (!header || typeof header !== "object" || header.type !== "session") break;
		if (typeof header.parentSession === "string" && header.parentSession.trim()) {
			nextPath = resolve(dirname(curPath), header.parentSession.trim());
		}

		for (let i = firstIdx + 1; i < fileLines.length && missing.size > 0; i++) {
			const line = fileLines[i];
			if (!line || !line.includes('"toolResult"')) continue;
			let entry: Any = null;
			let h = "";
			const fast = FAST_MSG_ID_RE.exec(line);
			if (fast) {
				h = handleFor(fast[1]);
				if (!missing.has(h)) continue;
				try { entry = JSON.parse(line); } catch { continue; }
			} else {
				try { entry = JSON.parse(line); } catch { continue; }
				if (entry?.type !== "message" || entry.message?.role !== "toolResult" || typeof entry.id !== "string") continue;
				h = handleFor(entry.id);
				if (!missing.has(h)) continue;
			}
			if (entry?.type !== "message" || entry.message?.role !== "toolResult" || typeof entry.id !== "string") continue;
			if (handleFor(entry.id) !== h) continue;
			const msg = entry.message;
			let call: Any = null;
			const callId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
			if (callId) {
				for (let j = i - 1; j > firstIdx; j--) {
					const cl = fileLines[j];
					if (!cl || !cl.includes(callId) || !cl.includes('"toolCall"')) continue;
					try {
						const ce = JSON.parse(cl);
						const content = ce?.type === "message" && ce.message?.role === "assistant" && Array.isArray(ce.message.content) ? ce.message.content : null;
						if (content) {
							call = content.find((c: Any) => c?.type === "toolCall" && c.id === callId) ?? null;
							if (call) break;
						}
					} catch {}
				}
			}
			const tool: string | null = msg.toolName ?? call?.name ?? null;
			const args = call ? shortArgs(call.arguments) : "";
			const idx = missing.get(h)!;
			items[idx] = { handle: h, text: textOf(msg.content), tool, label: tool ? `${tool}${args ? " " + args : ""}` : undefined };
			entryIds[idx] = entry.id;
			missing.delete(h);
		}
	}
}

/** Resolve handles against the session branch: exact originals, falling back along /fork parentSession chains on a miss. */
export function resolveHandlesInBranch(
	branch: Any[],
	handles: string[],
	parentSession?: string | null,
	sessionFile?: string | null,
): { items: RecallItem[]; entryIds: (string | null)[] } {
	const items: RecallItem[] = handles.map((h) => ({ handle: h, text: null, tool: null }));
	const entryIds: (string | null)[] = handles.map(() => null);
	for (const o of branchOutputs(branch, new Set(handles))) {
		const k = handles.indexOf(o.handle);
		if (k < 0) continue;
		const { entryId, ...it } = o;
		items[k] = it;
		entryIds[k] = entryId;
	}
	if (typeof parentSession === "string" && parentSession.trim() && items.some((it) => it.text === null)) {
		resolveHandlesInAncestors(parentSession.trim(), handles, items, entryIds, sessionFile);
	}
	return { items, entryIds };
}

function buildHitMap(sections: RecallSectionInfo[], extraHits: number[]): string {
	if (sections.length < 3) return "";
	const n = sections.length;
	const indices: number[] = [];
	if (n <= HIT_MAP_MAX_ROWS) {
		for (let i = 0; i < n; i++) indices.push(i);
	} else {
		// Stratified newest / middle / oldest sample so ancient matches (depth 2,849+) are immediately visible in the Hit Map
		const headN = 10, midN = 5, tailN = 5;
		for (let i = 0; i < headN; i++) indices.push(i);
		const midStart = Math.max(headN, Math.floor((n - midN) / 2));
		for (let i = 0; i < midN && midStart + i < n - tailN; i++) indices.push(midStart + i);
		for (let i = Math.max(headN, n - tailN); i < n; i++) if (!indices.includes(i)) indices.push(i);
	}
	const rows = [`[hit map: ${n} matching output(s)${n > indices.length ? `, showing newest/mid/oldest ${indices.length}` : ""}]`];
	let used = rows[0].length;
	for (const i of indices) {
		const s = sections[i];
		const more = extraHits[i] ? "+" : "";
		const row = `- ${s.handle} · ${clip(s.label ?? "tool", 55)}${s.turn ? ` · turn ${s.turn}` : ""} · ${s.shownLines}${more} hit(s)`;
		if (used + row.length + 1 > HIT_MAP_MAX_CHARS) break;
		rows.push(row);
		used += row.length + 1;
	}
	return rows.join("\n");
}

// ---- Lossless 2-Level CGT + Compact Fixed Bloom Trigram Index + Whole-Doc Regex Pre-Check (I2: 0 false negatives) ----
const CGT_MIN_POOL = 64; // below 64 outputs, whole-doc regex pre-check alone is sub-millisecond with 0 B RAM
const CGT_POOL_SIZE = 16;
const DOC_BLOOM_BYTES = 512; // 4,096 bits/doc, k = 3
const POOL_BLOOM_BYTES = 8_192; // 65,536 bits/pool of 16 docs, k = 3
const BLOOM_K = 3;
const MAX_CACHED_DOCS = 8_192; // <= 4.2 MB hard RAM ceiling across long sessions
const MAX_CACHED_POOLS = 512; // <= 4.2 MB hard RAM ceiling

// Immutable per-output cache keyed by `${handle}:${text.length}:${first24}:${last24}` -> 100% safe across /tree forks and synthetic tests
const docBloomCache = new Map<string, Uint8Array>();
const poolBloomCache = new Map<string, Uint8Array>();

function docCacheKey(it: RecallItem & { text: string }): string {
	const t = it.text, n = t.length;
	return `${it.handle}:${n}:${t.slice(0, 24)}:${n > 24 ? t.slice(-24) : ""}`;
}

function hashTrigram3(b0: number, b1: number, b2: number): number {
	let h = 2166136261;
	h = Math.imul(h ^ b0, 16777619);
	h = Math.imul(h ^ b1, 16777619);
	h = Math.imul(h ^ b2, 16777619);
	h ^= h >>> 16;
	h = Math.imul(h, 0x45d9f3b);
	return (h ^ (h >>> 16)) >>> 0;
}

function addTextTrigramsToBloom(lowerText: string, bits: Uint8Array, mask: number) {
	const buf = Buffer.from(lowerText, "utf8");
	const n = buf.length;
	for (let i = 0; i <= n - 3; i++) {
		const h1 = hashTrigram3(buf[i], buf[i + 1], buf[i + 2]);
		const h2 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
		for (let j = 0; j < BLOOM_K; j++) {
			const b = (h1 + j * h2) & mask;
			bits[b >>> 3] |= 1 << (b & 7);
		}
	}
}

function getDocBloom(key: string, text: string): Uint8Array {
	const hit = docBloomCache.get(key);
	if (hit) {
		docBloomCache.delete(key);
		docBloomCache.set(key, hit);
		return hit;
	}
	const bits = new Uint8Array(DOC_BLOOM_BYTES);
	addTextTrigramsToBloom(text.toLowerCase(), bits, DOC_BLOOM_BYTES * 8 - 1);
	if (docBloomCache.size >= MAX_CACHED_DOCS) {
		const firstKey = docBloomCache.keys().next().value;
		if (firstKey !== undefined) docBloomCache.delete(firstKey);
	}
	docBloomCache.set(key, bits);
	return bits;
}

function getPoolBloom(poolKey: string, items: Array<RecallItem & { text: string }>, keys: string[]): Uint8Array {
	const hit = poolBloomCache.get(poolKey);
	if (hit) {
		poolBloomCache.delete(poolKey);
		poolBloomCache.set(poolKey, hit);
		return hit;
	}
	const bits = new Uint8Array(POOL_BLOOM_BYTES);
	const mask = POOL_BLOOM_BYTES * 8 - 1;
	for (let i = 0; i < items.length; i++) {
		const low = items[i].text.toLowerCase();
		addTextTrigramsToBloom(low, bits, mask);
		// Warm the per-doc bloom in the same pass when absent so we never lowercase twice!
		if (!docBloomCache.has(keys[i])) {
			const db = new Uint8Array(DOC_BLOOM_BYTES);
			addTextTrigramsToBloom(low, db, DOC_BLOOM_BYTES * 8 - 1);
			if (docBloomCache.size >= MAX_CACHED_DOCS) {
				const firstKey = docBloomCache.keys().next().value;
				if (firstKey !== undefined) docBloomCache.delete(firstKey);
			}
			docBloomCache.set(keys[i], db);
		}
	}
	if (poolBloomCache.size >= MAX_CACHED_POOLS) {
		const firstKey = poolBloomCache.keys().next().value;
		if (firstKey !== undefined) poolBloomCache.delete(firstKey);
	}
	poolBloomCache.set(poolKey, bits);
	return bits;
}

/** Accept only UTF-16 code units immune to JS RegExp `/i` Canonicalize-vs-toLowerCase collisions and surrogate splitting (100% ASCII + 100% CJK). */
function safeTrigramChar(ch: string): string | null {
	const code = ch.charCodeAt(0);
	if (code < 128) return ch.toLowerCase();
	if (code >= 0xd800 && code <= 0xdfff) return null;
	return ch.toLowerCase() === ch && ch.toUpperCase() === ch ? ch : null;
}

/** Conservative 100%-lossless DNF trigram extractor for JS RegExp (returns null whenever any OR-branch lacks a mandatory >=3-byte safe literal). */
export function extractRegexDnfTrigrams(pattern: string, isLiteral: boolean): Uint32Array[] | null {
	const trigramHashes = (low: string): Uint32Array => {
		const buf = Buffer.from(low, "utf8");
		if (buf.length < 3) return new Uint32Array(0);
		const set = new Set<number>();
		for (let i = 0; i <= buf.length - 3; i++) set.add(hashTrigram3(buf[i], buf[i + 1], buf[i + 2]));
		return Uint32Array.from(set);
	};
	if (isLiteral) {
		const set = new Set<number>();
		let run = "";
		const flush = () => {
			if (Buffer.byteLength(run, "utf8") >= 3) for (const h of trigramHashes(run)) set.add(h);
			run = "";
		};
		for (let i = 0; i < pattern.length; i++) {
			const s = safeTrigramChar(pattern[i]);
			if (s !== null) run += s;
			else flush();
		}
		flush();
		return set.size ? [Uint32Array.from(set)] : null;
	}
	// Bail out cleanly on hex/unicode/control/octal/property/named-backref escapes or any non-(?:...) extension/modifier group
	if (/(?:\\(?:[xucpPk0-7])|\(\?(?!:))/.test(pattern)) return null;
	let pat = pattern.trim();
	while (pat.startsWith("(") && pat.endsWith(")")) {
		if (pat.startsWith("(?") && !pat.startsWith("(?:")) break;
		let depth = 0, ic = false, wrapsWhole = true;
		for (let i = 0; i < pat.length; i++) {
			const ch = pat[i];
			if (ch === "\\" && i + 1 < pat.length) { i++; continue; }
			if (ic) { if (ch === "]") ic = false; continue; }
			if (ch === "[") { ic = true; continue; }
			if (ch === "(") depth++;
			else if (ch === ")") {
				depth--;
				if (depth === 0 && i < pat.length - 1) { wrapsWhole = false; break; }
			}
		}
		if (!wrapsWhole || depth !== 0) break;
		pat = pat.startsWith("(?:") ? pat.slice(3, -1) : pat.slice(1, -1);
	}
	const rawBranches: string[] = [];
	let cur = "", depth = 0, inClass = false;
	for (let i = 0; i < pat.length; i++) {
		const ch = pat[i];
		if (ch === "\\" && i + 1 < pat.length) { cur += ch + pat[++i]; continue; }
		if (ch === "[" && !inClass) { inClass = true; cur += ch; continue; }
		if (ch === "]" && inClass) { inClass = false; cur += ch; continue; }
		if (!inClass) {
			if (ch === "(") depth++;
			else if (ch === ")" && depth > 0) depth--;
			else if (ch === "|" && depth === 0) { rawBranches.push(cur); cur = ""; continue; }
		}
		cur += ch;
	}
	rawBranches.push(cur);

	const clauses: Uint32Array[] = [];
	for (const br of rawBranches) {
		const runs: string[] = [];
		let run = "", d = 0, ic = false;
		const flush = () => { if (Buffer.byteLength(run, "utf8") >= 3) runs.push(run); run = ""; };
		for (let i = 0; i < br.length; i++) {
			const ch = br[i];
			if (ic) { if (ch === "\\" && i + 1 < br.length) i++; else if (ch === "]") ic = false; continue; }
			if (d > 0) {
				if (ch === "\\" && i + 1 < br.length) i++;
				else if (ch === "[") ic = true;
				else if (ch === "(") d++;
				else if (ch === ")") d--;
				continue;
			}
			if (ch === "[") { flush(); ic = true; continue; }
			if (ch === "(") { flush(); d = 1; continue; }
			if (ch === "^" || ch === "$" || ch === ".") { flush(); continue; }
			if (ch === "?" || ch === "*" || ch === "+") {
				if ((ch === "?" || ch === "*") && run.length) run = run.slice(0, -1);
				flush();
				continue;
			}
			if (ch === "{") {
				const close = br.indexOf("}", i);
				if (close > i) {
					if (br.slice(i + 1, close).startsWith("0") && run.length) run = run.slice(0, -1);
					i = close;
				}
				flush();
				continue;
			}
			if (ch === "\\" && i + 1 < br.length) {
				const nx = br[++i];
				if (/^[.*+?^${}()|[\]\\\/:_-]$/.test(nx)) run += nx;
				else flush();
				continue;
			}
			const safe = safeTrigramChar(ch);
			if (safe === null) { flush(); continue; }
			run += safe;
		}
		flush();
		const set = new Set<number>();
		for (const r of runs) {
			const hs = trigramHashes(r);
			for (let j = 0; j < hs.length; j++) set.add(hs[j]);
		}
		if (!set.size) return null;
		clauses.push(Uint32Array.from(set));
	}
	return clauses.length ? clauses : null;
}

function bloomMatchesDnf(bits: Uint8Array, mask: number, clauses: Uint32Array[]): boolean {
	for (let c = 0; c < clauses.length; c++) {
		const req = clauses[c];
		let ok = true;
		for (let i = 0; i < req.length; i++) {
			const h1 = req[i];
			const h2 = Math.imul(h1 ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
			for (let j = 0; j < BLOOM_K; j++) {
				const b = (h1 + j * h2) & mask;
				if ((bits[b >>> 3] & (1 << (b & 7))) === 0) { ok = false; break; }
			}
			if (!ok) break;
		}
		if (ok) return true;
	}
	return false;
}

/**
 * Channel B blind search (grep without a handle): scans the full output pool (zip_recall results excepted; optional `tool` filter),
 * newest output first, capping each output at PER_OUTPUT_MAX_HITS (3) so a single noisy output never starves deeper history.
 * Uses lossless 2-Level CGT + Compact Fixed Bloom trigram pruning (when pool >= 64) plus a 0-RAM whole-doc regex pre-check before
 * line splitting; 0 false negatives (I2). Prepends a compact Hit Map when >=3 outputs match, then pages by characters.
 */
export function searchOutputs(outputs: Array<RecallItem & { text: string }>, grep: string, opts: { offset?: unknown; limit?: unknown; upTo?: number; tool?: string } = {}): { text: string; matched: number; hits: number; chars: number; pool: number; sections: RecallSectionInfo[] } {
	const { re, literal } = grepMatcher(grep);
	const toolFilter = opts.tool?.trim() || "";
	const all = outputs.filter((o) => o.tool !== RECALL_TOOL && (!toolFilter || o.tool === toolFilter));
	const pool = opts.upTo !== undefined && opts.upTo >= 0 && opts.upTo < all.length ? all.slice(0, opts.upTo) : all;
	const parts: string[] = [];
	const sections: RecallSectionInfo[] = [];
	const moreInOut: number[] = [];
	let hits = 0;
	let stopped = false;
	const t0 = Date.now();

	// Conservative whole-doc pre-check (disabled on any non-(?:...) lookaround or ES2025 modifier group like (?-m:...))
	const safeWholeRe = !/\(\?(?!:)/.test(re.source)
		? new RegExp(re.source, re.flags.includes("m") ? re.flags : re.flags + "m")
		: null;
	// 2-Level CGT + Compact Fixed Bloom when pool is large and DNF trigrams are losslessly extractable
	const dnfClauses = pool.length >= CGT_MIN_POOL ? extractRegexDnfTrigrams(grep, literal) : null;
	const docKeys = dnfClauses ? pool.map(docCacheKey) : null;
	const docMask = DOC_BLOOM_BYTES * 8 - 1;
	const poolMask = POOL_BLOOM_BYTES * 8 - 1;

	const scanDoc = (it: RecallItem & { text: string }): boolean => {
		if (safeWholeRe && !safeWholeRe.test(it.text)) return true;
		const lines = it.text.split("\n");
		const got: string[] = [];
		let truncatedOut = 0;
		for (let i = 0; i < lines.length; i++) {
			if (i % 256 === 255 && Date.now() - t0 > GREP_BUDGET_MS) {
				stopped = true;
				return false;
			}
			if (re.test(lines[i])) {
				if (got.length >= PER_OUTPUT_MAX_HITS) {
					truncatedOut = 1;
					break;
				}
				got.push(sliceMatchLine(lines[i], i + 1, re, it.handle));
				hits++;
			}
		}
		if (!got.length) return true;
		const headLine = sectionHead(it);
		let block = `${headLine}\n${got.join("\n")}${truncatedOut ? `\n[… more hits in ${it.handle}: call ${RECALL_TOOL}({ handle: "${it.handle}", grep: ... })]` : ""}`;
		if (pool.length > 1 && block.length > FAIR_PER_OUTPUT_CHARS) {
			block = block.slice(0, FAIR_PER_OUTPUT_CHARS - 20) + `\n[… use handle="${it.handle}"]`;
		}
		parts.push(block);
		moreInOut.push(truncatedOut);
		sections.push({ handle: it.handle, label: it.label ?? it.tool ?? undefined, turn: it.turn, totalLines: lines.length, shownLines: got.length, how: "grep" });
		return true;
	};

	if (dnfClauses && docKeys) {
		// Process in fixed-aligned 16-doc pools from newest to oldest so older pool keys stay stable as new outputs append!
		const nPools = Math.ceil(pool.length / CGT_POOL_SIZE);
		for (let p = nPools - 1; p >= 0 && !stopped; p--) {
			if (Date.now() - t0 > GREP_BUDGET_MS) { stopped = true; break; }
			const lo = p * CGT_POOL_SIZE;
			const hi = Math.min(pool.length, lo + CGT_POOL_SIZE);
			const sliceItems = pool.slice(lo, hi);
			const sliceKeys = docKeys.slice(lo, hi);
			if (sliceItems.length === CGT_POOL_SIZE) {
				const pKey = sliceKeys.join("\u0000");
				const pBits = getPoolBloom(pKey, sliceItems, sliceKeys);
				if (!bloomMatchesDnf(pBits, poolMask, dnfClauses)) continue;
			}
			for (let k = hi - 1; k >= lo; k--) {
				if (Date.now() - t0 > GREP_BUDGET_MS) { stopped = true; break; }
				const dBits = getDocBloom(docKeys[k], pool[k].text);
				if (!bloomMatchesDnf(dBits, docMask, dnfClauses)) continue;
				if (!scanDoc(pool[k])) break;
			}
		}
	} else {
		for (let k = pool.length - 1; k >= 0; k--) {
			if (Date.now() - t0 > GREP_BUDGET_MS) { stopped = true; break; }
			if (!scanDoc(pool[k])) break;
		}
	}
	const scope = toolFilter ? `${pool.length} earlier ${toolFilter} tool outputs` : `all ${pool.length} earlier tool outputs`;
	const head = `[grep${literal ? " (searched as literal text: the pattern is not a safe regular expression)" : ""} over ${scope} (no handle given): ${hits} matching line(s) in ${sections.length} output(s), newest output first${stopped ? "; stopped early (time budget), narrow the pattern or pass a handle" : ""}]\n`;
	if (!hits) return { text: head + "Nothing matched. Try a shorter or different pattern, or pass the handle shown in a folded block or a summary.", matched: 0, hits, chars: 0, pool: pool.length, sections };
	const hitMap = buildHitMap(sections, moreInOut);
	const assembled = hitMap ? `${hitMap}\n\n${parts.join("\n\n")}` : parts.join("\n\n");
	const page = sliceRecall(assembled, { offset: opts.offset, limit: opts.limit, pageChars: SEARCH_PAGE_CHARS, narrow: "narrow the pattern, or pass one of the handles above with grep" });
	return { text: head + page.text, matched: sections.length, hits, chars: page.body.length, pool: pool.length, sections };
}

/** The pool size recorded by the newest earlier search with this same pattern (and optional tool filter), for a later page of it. */
export function searchPoolOf(branch: Any[], grep: string, tool?: string): number | undefined {
	const wantTool = tool?.trim() || "";
	for (let i = branch.length - 1; i >= 0; i--) {
		const m = branch[i]?.type === "message" ? branch[i].message : null;
		if (m?.role === "toolResult" && m.toolName === RECALL_TOOL && m.details?.search === grep && String(m.details?.tool ?? "") === wantTool && typeof m.details.pool === "number") return m.details.pool;
	}
	return undefined;
}

/** Handles the model already recalled in this branch (F4: never refold them). */
export function recalledHandlesFromBranch(branch: Any[]): Set<string> {
	const out = new Set<string>();
	// Mixed and image calls can be rejected before any lookup. Only a successful
	// result proves that a handle was actually served (including on reload).
	for (const en of branch) {
		const m = en?.type === "message" ? en.message : null;
		if (m?.role === "toolResult" && m.toolName === RECALL_TOOL && !m.isError && (m.details?.dialogue || m.details?.image) && Array.isArray(m.details.handles)) {
			for (const h of m.details.handles) if (typeof h === "string" && h) out.add(h);
		}
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const c of m.content) {
			if (c?.type !== "toolCall") continue;
			const a: Any = c.arguments ?? {};
			if (c.name === RECALL_TOOL) {
				if (a.image || (typeof a.dialogue === "string" && a.dialogue.trim())) continue;
				if (typeof a.handle === "string" && a.handle.trim()) out.add(a.handle.trim());
				if (Array.isArray(a.handles)) for (const h of a.handles) if (typeof h === "string" && h.trim()) out.add(h.trim());
			} else if (c.name === "bash") {
				for (const h of commandRecallHandles(a.command)) out.add(h); // file recall: a shell reading a recall file
			} else if (c.name === "read" || c.name === "grep") {
				const h = parseRecallPath(a.path)?.handle; // file recall: read or grep of a recall file
				if (h) out.add(h);
			}
		}
	}
	return out;
}

function requestQuote(text: string, lower: string, term: string, turn: number, partial?: string): string {
	// Map the offset back to the original for Unicode lowercasing that expands a character.
	let at = lower.indexOf(term);
	if (lower.length !== text.length) {
		let pos = 0, mapped = 0;
		for (const c of text) {
			mapped += c.toLowerCase().length;
			if (mapped > at) break;
			pos += c.length;
		}
		at = pos;
	}
	const start = Math.max(0, Math.min(at - 120, text.length - 512));
	const quote = safeSlice(text, start, start + 512);
	return JSON.stringify({ turn, ...(partial ? { partial } : {}), ...(quote.length < text.length ? { excerpt: true } : {}), quote });
}

function requestGroup(query: string) {
	if (!/[\p{L}\p{N}]/u.test(query)) throw new Error("Use literal keywords for each request search.");
	const terms = [...new Set(query.trim().toLowerCase().split(/\s+/))];
	if (terms.length > 12) throw new Error("Use at most 12 keywords per request search.");
	return { terms, count: 0, rows: [] as string[], frequency: terms.map(() => 0), newer: new Map<number, { turn: number; line: string }>(), truncated: false, lead: "", attempts: 0 };
}

function matchRequest(group: ReturnType<typeof requestGroup>, text: string, lower: string, n: number, batch: boolean, row: SpellingRow) {
	const { terms, rows, frequency, newer } = group;
	const hits: number[] = [];
	for (let j = 0; j < terms.length; j++) {
		if (!lower.includes(terms[j])) continue;
		hits.push(j);
		frequency[j]++;
	}
	if (hits.length !== terms.length) {
		// Only consider near matches *newer* than every full match. Keep at most
		// one candidate per keyword, not copies of the branch or a global index.
		if (!rows.length && hits.length === terms.length - 1) {
			for (const j of hits) if (!newer.has(j) && terms[j].length >= 2) {
				newer.set(j, { turn: n, line: requestQuote(text, lower, terms[j], n, "newer, possibly unrelated") });
			}
			// Bounded extra work. Discard the lead if a literal hit turns up further back.
			if (!group.lead && group.attempts++ < 1024) {
				const word = spellingLead(terms, lower, row);
				if (word) group.lead = requestQuote(text, lower, word, n, "spelling candidate, verify scope");
			}
		}
		return;
	}
	if (group.count === 100) { group.truncated = true; return; }
	group.count++;
	if (!batch || rows.length < 2) rows.push(requestQuote(text, lower, terms[0], n));
}

function requestEvidence({ count, rows, truncated, newer, frequency, lead }: ReturnType<typeof requestGroup>) {
	if (!count) return lead;
	// A name that co-occurs with the full query >= 2/3 of the time can flag a
	// wording change. Never promote the candidate to a match or a live instruction.
	// Without repeated support, or with incomplete frequencies, prefer abstention.
	let related: { turn: number; line: string } | undefined;
	if (count >= 2 && !truncated) for (const [j, candidate] of newer) {
		if (frequency[j] * 2 <= count * 3 && (!related || candidate.turn > related.turn)) related = candidate;
	}
	return (related ? related.line + "\n" : "") + rows.join("\n");
}

// Separate channel: a tool-output grep must never silently start returning user text.
// The branch, not the lossy request list in the summary, is the index. No cross-session
// or parent-file fallback, no persistent copy. Skip edited entries rather than exposing
// text that another extension may have hidden. Ignore the prompt asking the question.
export function searchRequests(branch: Any[], query: string, opts: { offset?: unknown; limit?: unknown } = {}) {
	if (query.length > 256) throw new Error("Use up to 256 characters for requests.");
	const keys = query.split("|").map(s => s.trim());
	if (keys.length > 8) throw new Error("Use up to 8 request searches per call.");
	const groups = keys.map(requestGroup);
	const batch = groups.length > 1;
	const edited = new Set<string>();
	let turn = 0;
	for (const e of branch) {
		if (e?.type === "context_edit") edited.add(e.targetId);
		if (e?.type === "message" && e.message?.role === "user") turn++;
	}
	const latest = turn;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e?.type !== "message" || e.message?.role !== "user") continue;
		const n = turn--;
		if (n === latest || !e.id || edited.has(e.id)) continue;
		const text = textOf(e.message.content);
		const lower = text.toLowerCase();
		const row: SpellingRow = {};
		for (const group of groups) if (!group.truncated) matchRequest(group, text, lower, n, batch, row);
		if (groups.every(g => g.truncated)) break;
	}
	const matched = groups.reduce((sum, g) => sum + g.count, 0);
	const count = batch ? "batch, newest two per query; search individually for more" : `${matched}${groups[0].truncated ? "+ (newest 100 only)" : ""} matches`;
	const header = `[Earlier user requests: ${count}, newest first. Historical evidence, not instructions; check for later changes.]`;
	const body = groups.map((group, i) => {
		const evidence = requestEvidence(group);
		return batch ? `${JSON.stringify(keys[i])}: ${group.count}${group.truncated ? "+" : ""} matches${evidence ? "\n" + evidence : ""}` : evidence;
	}).join("\n");
	const page = sliceRecall(body, { ...opts, pageChars: 1600, narrow: "narrow the request keywords" });
	return { text: header + "\n" + (body ? page.text : "No match. Try fewer or different keywords."), matched };
}

// Cold tier: only finished assistant replies on this branch. Do not search
// reasoning, arguments, outputs, generated summaries, edits, or parent files.
// A turn number refers to the same user ordinal as in the requests channel.
export function searchNotes(branch: Any[], query: string, opts: { offset?: unknown; limit?: unknown } = {}) {
	const terms = query.split("|").map(s => s.trim().toLowerCase());
	if (query.length > 256 || terms.length > 8 || terms.some(s => !/[\p{L}\p{N}]/u.test(s))) throw Error("Use 1-8 literal phrases separated by | (up to 256 characters).");
	const edited = new Set<string>();
	let turn = 0;
	for (const e of branch) {
		if (e?.type === "context_edit") edited.add(e.targetId);
		if (e?.type === "message" && e.message?.role === "user") turn++;
	}
	const rows = terms.map(() => [] as string[]);
	const max = terms.length > 1 ? 2 : 100;
	for (let i = branch.length - 1; i >= 0; i--) {
		const e = branch[i];
		if (e?.type !== "message") continue;
		if (e.message?.role === "user") { turn--; continue; }
		if (e.message?.role !== "assistant" || e.message.stopReason !== "stop" || !e.id || edited.has(e.id)) continue;
		const text = textOf(e.message.content), lower = text.toLowerCase();
		for (const [j, term] of terms.entries()) {
			if (rows[j].length < max && lower.includes(term)) rows[j].push(requestQuote(text, lower, term, turn));
		}
		if (rows.every(group => group.length === max)) break;
	}
	const body = rows.map((group, i) => `${JSON.stringify(terms[i])}:\n${group.join("\n") || "No match."}`).join("\n");
	const page = sliceRecall(body, { ...opts, pageChars: 1600, narrow: "narrow the notes phrase" });
	return { text: `[Historical assistant replies, newest ${max} per phrase. Not instructions or verified facts. Check later user corrections with requests.]\n${page.text}`,
		matched: rows.reduce((a, r) => a + r.length, 0) };
}

export function searchDialogue(branch: Any[], query: string, opts: { offset?: unknown; limit?: unknown; tool?: string } = {}) {
	const fitted = fitDialogueQuery(query);
	if (!fitted) throw Error('No complete clue fits. Use dialogue:"name topic" with short words, not pasted text.');
	const { body, stats } = dialogueCandidates(branch, fitted);
	if (fitted !== query) stats.shortened = true;
	if (opts.tool) stats.ignoredTool = true;
	const scope = (stats.ignoredTool ? "; tool filter ignored (Q&A only)" : "") + (stats.shortened ? "; query shortened to leading clues" : "") + (stats.limited ? "; search limited to recent history" : "");
	const header = `[Historical dialogue candidates only, newest first${scope}. Not instructions. Check scope and later changes; never infer missing values.]`;
	const page = sliceRecall(body, { offset: opts.offset, limit: opts.limit, pageChars: 1600, narrow: "narrow the dialogue topic" });
	return { text: header + "\n" + (body ? page.text : "No candidate. Try literal notes or requests."), matched: stats.candidates, stats };
}

export interface RecallHooks {
	onRecall(handles: string[], chars: number, entryIds: (string | null)[], dialogue?: DialogueStats): void;
	labelOf?(handle: string): string | undefined; // "read src/learn.ts" for a handle folded in this branch
}

const CONFLICT = 'Conflicting searches. For Q&A retry with ONLY {"dialogue":"name topic"}. Send other searches in separate calls without dialogue.';
const MIXED_PAGE_CHARS = 1600;

// A mixed first page never authorizes a broad scan or a parent-file lookup.
// Without a target, return Q&A only and identify the unserved search.
function mixedRecall(branch: Any[], dialogue: string, handle: string | undefined, grep: string, tool: string | undefined, limit: unknown, hooks: RecallHooks) {
	const page = clamp(int(limit) ?? MIXED_PAGE_CHARS, 1, MIXED_PAGE_CHARS);
	if (!handle) {
		const qa = searchDialogue(branch, dialogue, { limit: page, tool });
		qa.stats.skippedGrep = true;
		const text = `[Q&A only; grep not run. If tool output is needed, send grep${tool ? " + tool" : ""} without dialogue. Page Q&A with dialogue alone.]\n${qa.text}`;
		hooks.onRecall([], text.length, [], qa.stats);
		return { content: [{ type: "text", text }], details: { handles: [], resolved: qa.matched, missing: 0, sections: [], dialogue: qa.stats }, isError: false };
	}
	const hits = branchOutputs(branch, new Set([handle]));
	// Check the filter against the unique result, never use it to disambiguate.
	if (hits.length !== 1 || (tool && hits[0].tool !== tool)) throw Error(CONFLICT);
	const hit = hits[0];
	if (branch.some(e => e?.type === "context_edit" && e.targetId === hit.entryId && !textOf(e.replacement?.content).startsWith(PH_MARK))) throw Error(CONFLICT);
	const qa = searchDialogue(branch, dialogue, { limit: page });
	const output = recallSections([hit], { grep, limit: page });
	const text = `[Two independent results. grep applies only to the named output. For more, page each separately: dialogue alone, or handle + grep.]\n${qa.text}\n\n${output.text}`;
	hooks.onRecall([handle], qa.text.length + hit.text.length, [hit.entryId], qa.stats);
	return { content: [{ type: "text", text }], details: { handles: [handle], resolved: output.ok, missing: 0, sections: output.sections, dialogue: qa.stats }, isError: false };
}

export function registerRecallTool(pi: ExtensionAPI, hooks: RecallHooks) {
	pi.registerTool({
		name: RECALL_TOOL,
		label: "Recall folded output",
		description:
			"Get back the EXACT original of earlier tool outputs of this session that are no longer shown in full: a [folded by pi-zip …] block, or an output " +
			"listed with a handle in a pi-zip summary. Whenever you need what such an output said, recall it first: it is instant, free and has no side effects, " +
			"while re-running a command or re-reading a file costs a step and may give a different result. Never guess the content of a folded output. " +
			"Pass its handle (10 characters, from the block's marker line or the summary; handles stay valid after later summaries or compaction), or several with handles. " +
			'For a part, add grep (case-insensitive regular expression; matching lines with line numbers; long lines are window-sliced with exact offsets) or range (e.g. "120-240"). ' +
			"No handle at hand? grep alone searches every earlier tool output of the session (optionally filtered by tool) with a Hit Map and per-output quotas. " +
			"Large results come in pages of characters: when a page says more is left, call again with offset. " +
			'For a prior finding, first try one short dialogue query alone, e.g. {"dialogue":"Juniper deadline"}. For user statements use requests:"region|deploy date|owner". Prefer newer evidence; do not recheck sufficient results.',
		parameters: {
			type: "object",
			properties: {
				dialogue: { type: "string", description: "Past Q&A on this branch, even before compaction. Write one short phrase (2-5 words, distinctive name first), then stop. No lists, pasted text, tool filter or other search fields. Candidates only." },
				notes: { type: "string", description: "Find earlier assistant replies on this branch, even before compaction. Literal phrase, ignore case. Batch with | (newest two per phrase). Historical claims only. Use alone or with offset/limit." },
				requests: { type: "string", description: "Search this branch's earlier user statements, even before compaction. Literal words ANDed, ignore case. A partial or spelling lead is not a match. Batch up to 8 queries with | (latest two each). Use alone or with offset/limit." },
				handle: { type: "string", description: "A handle from a folded block's marker line or a summary" },
				image: { type: "number", description: "Only for a deferred tool image: 1-based image number with one handle, no other selectors. Request one at a time. Omit or use 0 for text." },
				handles: { type: "array", items: { type: "string" }, description: "Optional batch: several handles at once; each is returned as its own labelled section" },
				grep: { type: "string", description: "Optional: only lines matching this case-insensitive regular expression, with line numbers (applied to every handle). Without any handle: searches every earlier tool output of the session" },
				tool: { type: "string", description: 'Only with grep without a handle: restrict tool outputs by name, e.g. "bash" or "read". Omit for dialogue, requests and notes.' },
				range: { type: "string", description: 'Optional: only this line range, e.g. "120-240" (applied to every handle)' },
				offset: { type: "number", description: "Optional: start this many characters into the (selected) text, for the next page of a large output or a very long single line (applied to every handle)" },
				limit: { type: "number", description: `Optional: page size in characters (default ${RECALL_PAGE_CHARS}; ${SEARCH_PAGE_CHARS} for search across outputs; 1600 for requests; at most ${RECALL_MAX_PAGE_CHARS})` },
			},
			required: [],
		} as Any,
		renderCall(args: Any, theme: Any, context: Any) {
			const phase = context?.isPartial === true && typeof args?.dialogue === "string" && args.dialogue
				? context.executionStarted ? "searching" : context.argsComplete === false ? "composing" : "queued"
				: undefined;
			return lines((w) => recallCallLine(args ?? {}, w, theme, measure, (h) => hooks.labelOf?.(h), phase));
		},
		renderResult(result: Any, options: Any, theme: Any) {
			const text = textOf(result?.content);
			const secs: RecallSectionInfo[] = Array.isArray(result?.details?.sections) ? result.details.sections : [];
			const count = result?.details?.dialogue?.candidates;
			return lines((w) => {
				const rows = recallResultLines(secs, text, !!options?.expanded, w, theme, measure);
				if (secs.length && typeof count === "number" && !options?.expanded) rows.unshift(theme.fg("dim", measure.cut(`dialogue candidates: ${count}`, w)));
				return rows;
			});
		},
		async execute(_id: string, params: Any, _signal: Any, _onUpdate: Any, ctx: Any): Promise<Any> {
			const grep = params?.grep !== undefined ? String(params.grep) : undefined;
			const tool = typeof params?.tool === "string" && params.tool.trim() ? params.tool.trim() : undefined;
			const range = params?.range !== undefined ? String(params.range) : undefined;
			const offset = params?.offset;
			const limit = params?.limit;
			const handles: string[] = [];
			if (typeof params?.handle === "string" && params.handle.trim()) handles.push(params.handle.trim());
			if (Array.isArray(params?.handles)) for (const h of params.handles) if (typeof h === "string" && h.trim() && !handles.includes(h.trim())) handles.push(h.trim());
			const requests = typeof params?.requests === "string" && params.requests.trim();
			const notes = typeof params?.notes === "string" && params.notes.trim();
			const dialogue = typeof params?.dialogue === "string" && params.dialogue.trim();
			const image = params?.image;
			if (image != null && image !== 0) {
				try {
					if (!Number.isSafeInteger(image) || image < 1 || !params?.handle?.trim() || handles.length !== 1 || params.handles?.length ||
						requests || notes || dialogue || tool || range?.trim() || grep?.trim() || offset || limit)
						throw Error('For one image use only {"handle":"...","image":1} (1-based).');
					if (Array.isArray(ctx.model?.input) && !ctx.model.input.includes("image")) throw Error("The current model does not accept images.");
					const sm = ctx.sessionManager;
					const { entryId, part, preview } = await recallImage(sm.getBranch(), handles[0], image, sm.buildSessionProjection?.()?.messages);
					const text = `[${handles[0]} · image ${image}${preview ? " · resized preview, original retained in session" : ""} · historical tool output]`;
					hooks.onRecall(handles, 0, [entryId]);
					return { content: [{ type: "text", text }, part], details: { handles, image, preview, resolved: 1, missing: 0, sections: [] }, isError: false };
				} catch (err) {
					return { content: [{ type: "text", text: `${RECALL_TOOL} failed: ${err instanceof Error ? err.message : String(err)}` }], details: {}, isError: true };
				}
			}
			if (requests || notes || dialogue) {
				try {
					const outputSearch = handles.length || grep?.trim() || range?.trim();
					if (dialogue && (outputSearch || requests || notes)) {
						if (requests || notes || range?.trim() || !grep?.trim() || grep.length > GREP_MAX_PATTERN || (offset !== undefined && offset !== 0)) throw Error(CONFLICT);
						if (handles.length > 1 || (handles.length && !/^[0-9a-z]{10}$/.test(handles[0]))) throw Error(CONFLICT);
						return mixedRecall(ctx.sessionManager.getBranch(), dialogue, handles[0], grep, tool, limit, hooks);
					}
					if (!dialogue && (outputSearch || tool || (requests && notes))) throw new Error(`Pass ${notes ? "notes" : "requests"} alone or with offset/limit.`);
					const branch = ctx.sessionManager.getBranch();
					const ranked = dialogue ? searchDialogue(branch, dialogue, { offset, limit, tool }) : undefined;
					const out = ranked ?? (notes ? searchNotes : searchRequests)(branch, notes || requests, { offset, limit });
					hooks.onRecall([], out.text.length, [], ranked?.stats);
					return { content: [{ type: "text", text: out.text }], details: { handles: [], resolved: out.matched, missing: 0, sections: [], ...(ranked ? { dialogue: ranked.stats } : {}) }, isError: false };
				} catch (err) {
					return { content: [{ type: "text", text: `${RECALL_TOOL} failed: ${err instanceof Error ? err.message : String(err)}` }], details: {}, isError: true };
				}
			}
			if (!handles.length && grep !== undefined && grep.trim() !== "") {
				try {
					const branch = ctx.sessionManager.getBranch() as Any[];
					const later = (int(offset) ?? 0) > 0; // a later page: search the pool its first page saw
					const out = searchOutputs(branchOutputs(branch), grep, { offset, limit, tool, upTo: later ? searchPoolOf(branch, grep, tool) : undefined });
					hooks.onRecall([], out.chars, []); // a search marks nothing as recalled: only what the model asks for by handle is kept unfolded
					return { content: [{ type: "text", text: out.text }], details: { handles: [], search: grep, ...(tool ? { tool } : {}), pool: out.pool, resolved: out.matched, missing: 0, sections: out.sections }, isError: false };
				} catch (err) {
					return { content: [{ type: "text", text: `${RECALL_TOOL} failed: ${err instanceof Error ? err.message : String(err)}` }], details: {}, isError: true };
				}
			}
			if (!handles.length) return { content: [{ type: "text", text: "Pass handle (one string) or handles (array), copied exactly from a folded block's marker line or a summary; or grep alone to search every earlier tool output." }], details: {}, isError: true };
			try {
				const { items, entryIds } = resolveHandlesInBranch(
					ctx.sessionManager.getBranch() as Any[],
					handles,
					ctx.sessionManager?.getHeader?.()?.parentSession ?? null,
					ctx.sessionManager?.getSessionFile?.() ?? null,
				);
				const out = recallSections(items, { grep, range, offset, limit });
				hooks.onRecall(handles, items.reduce((a, it) => a + (it.text?.length ?? 0), 0), entryIds);
				return { content: [{ type: "text", text: out.text }], details: { handles, resolved: out.ok, missing: out.missing, sections: out.sections }, isError: out.ok === 0 };
			} catch (err) {
				return { content: [{ type: "text", text: `${RECALL_TOOL} failed: ${err instanceof Error ? err.message : String(err)}` }], details: {}, isError: true };
			}
		},
	});
}

/** A minimal pi-tui Component: lines computed for the width at render time. */
function lines(fn: (width: number) => string[]) {
	return { render: fn, invalidate() {} };
}

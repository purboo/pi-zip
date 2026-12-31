// Coverage-Preserving Zero-Waste Lazy Lens (v0.9.0 Track A + v0.10.0 Surprisal & Room-Preemption Shield).
// View-layer Turn-0 information bottleneck: activates ONLY when estimated context approaches a model price cliff
// (e.g. 200K 2x tier) or window room limit, compressing oversized low-entropy tool outputs into a high-coverage
// information-theoretic lens (Shannon categorical/template surprisal + Welford numeric outlier + enclosing block
// closure) while preserving 100% byte-lossless recall via zip_recall(handle, grep/range).

import { handleFor, PH_MARK, RECALL_TOOL } from "./placeholder.ts";
import { sizeOf, wireTokensOf, type PriceTier, type Scale } from "./plan.ts";
import { type Any, clip, textOf, tok4 } from "./util.ts";

export const LENS_MARK = "[lazy lens by pi-zip";
export const LENS_MIN_CHARS = 14_000;
export const LENS_MAX_CHARS = 6_400;
const CLIFF_GUARD_RATIO = 0.80;
const CLIFF_TARGET_RATIO = 0.65;
const ROOM_GUARD_MAX_RATIO = 0.85;
const ROOM_GUARD_MIN_RATIO = 0.60;
const ROOM_TARGET_MAX_RATIO = 0.68;
const ROOM_TARGET_MIN_RATIO = 0.42;

const ERR_RE = /\b(error|err|fail(?:ed|ure)?|exception|panic|fatal|warn(?:ing)?|traceback|denied|refused|timeout|invalid|mismatch|corrupt|critical|violation)\b/i;
const STOP_WORDS = new Set([
	"the", "and", "for", "that", "this", "with", "from", "have", "your", "into", "only", "must", "should", "will",
	"please", "file", "files", "read", "write", "edit", "bash", "json", "text", "line", "lines", "output", "result",
	"true", "false", "null", "undefined", "return", "const", "function", "import", "export", "class", "type",
]);

/** Extract high-signal task query entities (Y_task) from recent user & assistant messages. O(L). */
export function extractTaskEntities(messages: readonly Any[]): Set<string> {
	const ents = new Set<string>();
	let usersSeen = 0;
	let asstSeen = 0;
	for (let i = messages.length - 1; i >= 0 && (usersSeen < 3 || asstSeen < 2); i--) {
		const m = messages[i];
		if (!m) continue;
		if (m.role === "user" && usersSeen < 3) usersSeen++;
		else if (m.role === "assistant" && asstSeen < 2) asstSeen++;
		else continue;
		const txt = textOf(m.content);
		if (!txt) continue;
		// Capture identifiers, paths, error codes, hex hashes, dotted keys, numbers >= 3 digits
		const matches = txt.match(/[A-Za-z_][A-Za-z0-9_.-]{2,48}|[0-9a-f]{6,40}|\b\d{3,}\b/g);
		if (!matches) continue;
		for (const raw of matches) {
			const low = raw.toLowerCase();
			if (STOP_WORDS.has(low) || low.length < 3) continue;
			ents.add(low);
			if (ents.size >= 80) return ents;
		}
	}
	return ents;
}

/**
 * O(N) Shannon Surprisal + Welford numeric Z-score outlier scanner for homogeneous/semi-homogeneous JSON object arrays.
 * Zero hardcoded keywords: detects rare categorical enum values (p <= 0.08, surprisal >= 3.64 bits), extreme numeric
 * deviations (|x - mu| >= 3.5 sigma), error-like fields, and Y_task matches, emitting COMPLETE compact JSON records.
 */
function scanJsonObjectArray(
	arr: readonly unknown[],
	path: string,
	entities: ReadonlySet<string>,
	maxRecords = 16,
): { typical: string | null; outliers: string[] } {
	const MAX_SCAN = 4_000;
	const n = Math.min(arr.length, MAX_SCAN);
	if (n < 4) return { typical: null, outliers: [] };

	// Pass 1: per-key categorical frequency histograms (bounded cardinality) + Welford numeric stats
	const MAX_CARD = Math.min(48, Math.max(8, Math.ceil(n * 0.40)));
	const catFreq = new Map<string, Map<string, number> | null>(); // null = high-cardinality key (e.g. id/uuid), skipped for surprisal
	const numStats = new Map<string, { n: number; mean: number; m2: number }>();
	let objCount = 0;

	for (let i = 0; i < n; i++) {
		const item = arr[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		objCount++;
		const rec = item as Record<string, unknown>;
		for (const k of Object.keys(rec)) {
			const v = rec[k];
			if (v === null || typeof v === "string" || typeof v === "boolean") {
				const existing = catFreq.get(k);
				if (existing === null) continue;
				const map = existing ?? new Map<string, number>();
				if (!existing) catFreq.set(k, map);
				const sv = typeof v === "string" ? (v.length > 96 ? v.slice(0, 96) : v) : String(v);
				const prev = map.get(sv);
				if (prev !== undefined) {
					map.set(sv, prev + 1);
				} else if (map.size >= MAX_CARD) {
					catFreq.set(k, null);
				} else {
					map.set(sv, 1);
				}
			} else if (typeof v === "number" && Number.isFinite(v)) {
				let st = numStats.get(k);
				if (!st) { st = { n: 0, mean: 0, m2: 0 }; numStats.set(k, st); }
				st.n++;
				const delta = v - st.mean;
				st.mean += delta / st.n;
				st.m2 += delta * (v - st.mean);
			}
		}
	}
	if (objCount < 4) return { typical: null, outliers: [] };

	// Filter categorical keys to those with a real dominant mode (p_max >= 0.50 and >= 2 distinct values)
	const activeCat = new Map<string, Map<string, number>>();
	for (const [k, map] of catFreq) {
		if (!map || map.size < 2) continue;
		let maxC = 0;
		for (const c of map.values()) if (c > maxC) maxC = c;
		if (maxC / objCount >= 0.50) activeCat.set(k, map);
	}
	const activeNum = new Map<string, { mean: number; sd: number }>();
	for (const [k, st] of numStats) {
		if (st.n < 8) continue;
		const sd = Math.sqrt(st.m2 / Math.max(1, st.n - 1));
		if (sd > 1e-9) activeNum.set(k, { mean: st.mean, sd });
	}

	// Pass 2: score each object by total Shannon surprisal + numeric Z-score + ERR_RE + taskEntities
	const scored: Array<{ idx: number; score: number }> = [];
	let typicalIdx = -1;
	for (let i = 0; i < n; i++) {
		const item = arr[i];
		if (!item || typeof item !== "object" || Array.isArray(item)) continue;
		const rec = item as Record<string, unknown>;
		let score = 0;
		let entHits = 0;
		let errHit = false;
		for (const k of Object.keys(rec)) {
			const v = rec[k];
			const cat = activeCat.get(k);
			if (cat && (v === null || typeof v === "string" || typeof v === "boolean")) {
				const sv = typeof v === "string" ? (v.length > 96 ? v.slice(0, 96) : v) : String(v);
				const cnt = cat.get(sv) ?? 1;
				const p = cnt / objCount;
				if (p <= 0.08) score += -Math.log2(Math.max(p, 1e-6));
			} else if (typeof v === "number" && Number.isFinite(v)) {
				const ns = activeNum.get(k);
				if (ns) {
					const z = Math.abs(v - ns.mean) / ns.sd;
					if (z >= 3.5) score += Math.min(12, z * 1.5);
				}
			}
			if (typeof v === "string") {
				if (!errHit && ERR_RE.test(v)) { score += 10; errHit = true; }
				if (entities.size > 0 && entHits < 3 && v.length <= 160) {
					const low = v.toLowerCase();
					for (const e of entities) {
						if (low.includes(e)) { score += 5; entHits++; break; }
					}
				}
			}
		}
		if (score > 0) scored.push({ idx: i, score });
		else if (typicalIdx < 0) typicalIdx = i;
	}

	scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
	const outliers = scored.slice(0, maxRecords).map(({ idx }) => `  ${path}[${idx}] = ${clip(JSON.stringify(arr[idx]), 360)}`);
	const typical = typicalIdx >= 0 ? `  Typical ${path}[${typicalIdx}] = ${clip(JSON.stringify(arr[typicalIdx]), 220)}` : null;
	return { typical, outliers };
}

/** Extract high-signal JSON structural overview + full outlier records without losing schema awareness. */
function jsonLensLines(text: string, entities: ReadonlySet<string>, budget: number): string[] | null {
	const t = text.trimStart();
	if (!t.startsWith("{") && !t.startsWith("[")) return null;
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return null; }

	const out: string[] = [];
	let used = 0;
	const push = (line: string): boolean => {
		const s = clip(line, 380);
		if (used + s.length + 1 > budget) return false;
		out.push(s);
		used += s.length + 1;
		return true;
	};

	if (Array.isArray(parsed)) {
		push(`JSON Array: length=${parsed.length}`);
		if (parsed.length > 0 && parsed[0] && typeof parsed[0] === "object" && !Array.isArray(parsed[0])) {
			push(`Item[0] keys: ${Object.keys(parsed[0] as Record<string, unknown>).slice(0, 24).join(", ")}`);
		}
	} else if (parsed && typeof parsed === "object") {
		const keys = Object.keys(parsed as Record<string, unknown>);
		push(`JSON Object: ${keys.length} top-level keys: ${keys.slice(0, 32).join(", ")}${keys.length > 32 ? ", ..." : ""}`);
	}

	const outliers: string[] = [];
	const matched: string[] = [];
	const samples: string[] = [];
	let visited = 0;
	const MAX_VISIT = 4_000;

	const walk = (val: unknown, path: string, depth: number) => {
		if (visited >= MAX_VISIT || depth > 5) return;
		visited++;
		if (val === null || typeof val !== "object") {
			const vs = String(val);
			const pathLow = path.toLowerCase();
			const valLow = vs.toLowerCase();
			let hit = ERR_RE.test(path) || ERR_RE.test(vs);
			if (!hit && entities.size > 0) {
				for (const e of entities) {
					if (pathLow.includes(e) || (vs.length <= 160 && valLow.includes(e))) { hit = true; break; }
				}
			}
			if (hit && matched.length < 36) {
				matched.push(`  ${path} = ${clip(JSON.stringify(val), 160)}`);
			} else if (depth <= 2 && samples.length < 18) {
				samples.push(`  ${path} = ${clip(JSON.stringify(val), 100)}`);
			}
			return;
		}
		if (Array.isArray(val)) {
			if (depth <= 2 && samples.length < 18) samples.push(`  ${path}: Array(${val.length})`);
			// Run O(N) Shannon Surprisal + Welford outlier scan on object arrays instead of blind strided skipping
			if (val.length >= 4 && val[0] && typeof val[0] === "object" && !Array.isArray(val[0]) && outliers.length < 20) {
				const scanned = scanJsonObjectArray(val, path, entities, 20 - outliers.length);
				if (scanned.typical && samples.length < 18) samples.push(scanned.typical);
				for (const o of scanned.outliers) outliers.push(o);
				if (scanned.outliers.length > 0 || val.length >= 32) return;
			}
			const step = val.length > 40 ? Math.max(1, Math.floor(val.length / 40)) : 1;
			for (let i = 0; i < val.length && visited < MAX_VISIT; i += step) {
				walk(val[i], `${path}[${i}]`, depth + 1);
			}
			if (val.length > 1 && (val.length - 1) % step !== 0) {
				walk(val[val.length - 1], `${path}[${val.length - 1}]`, depth + 1);
			}
			return;
		}
		const rec = val as Record<string, unknown>;
		const ks = Object.keys(rec);
		if (depth === 1 && ks.length > 8 && samples.length < 18) {
			samples.push(`  ${path}: Object(${ks.length} keys: ${ks.slice(0, 8).join(", ")}${ks.length > 8 ? ", ..." : ""})`);
		}
		for (const k of ks) {
			if (visited >= MAX_VISIT) break;
			walk(rec[k], path ? `${path}.${k}` : k, depth + 1);
		}
	};

	walk(parsed, "$", 0);
	if (outliers.length > 0 && push("Outlier/high-surprisal JSON records (complete):")) {
		for (const o of outliers) if (!push(o)) break;
	}
	if (matched.length > 0 && push("Matched/alert JSON fields:")) {
		for (const m of matched) if (!push(m)) break;
	}
	if (samples.length > 0 && push("Schema samples:")) {
		for (const s of samples) if (!push(s)) break;
	}
	return out;
}

/** Normalize a log/structured line into a Drain-style structural template for O(N) template surprisal detection. */
function lineTemplate(trimmed: string): string {
	return trimmed
		.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<T>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<U>")
		.replace(/\b(?:0x)?[0-9a-f]{6,}\b/gi, "<H>")
		.replace(/\b\d+(?:\.\d+)?\b/g, "<N>");
}

/** Expand a high-signal line index to its enclosing structural record (braced block or bounded indentation window). */
function expandEnclosingRecord(lines: readonly string[], idx: number, picked: Set<number>): void {
	const MAX_UP = 4;
	const MAX_DOWN = 5;
	// Try bounded enclosing { ... } block first (e.g. pretty-printed JSON / config blocks)
	let openAt = -1;
	for (let i = idx; i >= Math.max(0, idx - MAX_UP); i--) {
		const t = lines[i].trim();
		if (i < idx && (t === "" || t.startsWith("}") || t.startsWith("]"))) break;
		if (t === "{" || t.endsWith("{")) { openAt = i; break; }
	}
	if (openAt >= 0) {
		let closeAt = Math.min(lines.length - 1, idx + MAX_DOWN);
		for (let i = idx; i <= Math.min(lines.length - 1, openAt + 12); i++) {
			const t = lines[i].trim();
			if (t === "}" || t === "}," || t.startsWith("}")) { closeAt = i; break; }
		}
		for (let i = openAt; i <= closeAt; i++) picked.add(i);
		return;
	}
	// Fallback: ±1 line for single-line log records, or up to -2/+2 within contiguous non-blank block
	const cur = lines[idx]?.trim() ?? "";
	const isKvLike = /^"[^"]+"\s*:|^[A-Za-z0-9_.-]+\s*:\s/.test(cur);
	const up = isKvLike ? 3 : 1;
	const down = isKvLike ? 4 : 1;
	for (let i = idx - 1; i >= Math.max(0, idx - up); i--) {
		if (!lines[i].trim()) break;
		picked.add(i);
	}
	picked.add(idx);
	for (let i = idx + 1; i <= Math.min(lines.length - 1, idx + down); i++) {
		if (!lines[i].trim()) break;
		picked.add(i);
	}
}

/** Build a coverage-preserving structured lens for an oversized tool result. Pure, O(N), <= maxChars. */
export function makeLazyLens(
	text: string,
	tool: string,
	args: string,
	handle: string,
	taskEntities: ReadonlySet<string>,
	maxChars = LENS_MAX_CHARS,
): string {
	const lines = text.split("\n");
	const header = `${LENS_MARK} · ${tool}${args ? ` ${clip(args, 72)}` : ""} · ${text.length} chars, ${lines.length} lines · handle ${handle}]`;
	const footer = `Full exact output preserved byte-for-byte (not truncated on disk). Use ${RECALL_TOOL}("${handle}", grep="...") or ${RECALL_TOOL}("${handle}", range="1-200") for exact lines.`;
	const bodyBudget = Math.max(400, maxChars - header.length - footer.length - 8);

	// 1. Try JSON structured lens first if valid JSON (includes full Shannon-surprisal outlier records)
	const jLines = jsonLensLines(text, taskEntities, Math.floor(bodyBudget * 0.72));

	// 2. O(N) Drain-style Log-Template Surprisal pass (activates ONLY on repetitive/log-like outputs, never prose/code)
	let nonEmpty = 0;
	const tmplFreq = new Map<string, number>();
	const lineTmpl = new Array<string>(lines.length);
	if (!jLines) {
		for (let i = 0; i < lines.length; i++) {
			const trimmed = lines[i].trim();
			if (!trimmed) continue;
			nonEmpty++;
			const tpl = lineTemplate(trimmed);
			lineTmpl[i] = tpl;
			tmplFreq.set(tpl, (tmplFreq.get(tpl) ?? 0) + 1);
		}
	}
	const repetitionRatio = nonEmpty > 0 ? 1 - tmplFreq.size / nonEmpty : 0;
	const useTemplateSurprisal = !jLines && nonEmpty >= 24 && repetitionRatio >= 0.50;
	const rareMaxFreq = Math.max(3, Math.floor(nonEmpty * 0.03));

	// 3. Score lines for errors, Y_task entity hits, and Drain template surprisal
	const scored: Array<{ idx: number; score: number }> = [];
	const errIdxs: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const isErr = ERR_RE.test(trimmed);
		if (isErr && errIdxs.length < 24) errIdxs.push(i);
		let score = isErr ? 10 : 0;
		if (useTemplateSurprisal) {
			const freq = tmplFreq.get(lineTmpl[i]) ?? 1;
			if (freq <= rareMaxFreq) {
				const surprisal = -Math.log2(freq / nonEmpty);
				if (surprisal >= 4.0) score += Math.min(18, Math.round(surprisal * 1.6));
			}
		}
		if (taskEntities.size > 0) {
			const low = trimmed.toLowerCase();
			let hits = 0;
			for (const e of taskEntities) {
				if (low.includes(e)) {
					hits++;
					if (hits >= 4) break;
				}
			}
			score += hits * 4;
		}
		if (score > 0) scored.push({ idx: i, score });
	}
	scored.sort((a, b) => b.score - a.score || a.idx - b.idx);

	const picked = new Set<number>();
	// Boundary orientation: first 5 and last 4 lines
	for (let i = 0; i < Math.min(5, lines.length); i++) picked.add(i);
	for (let i = Math.max(0, lines.length - 4); i < lines.length; i++) picked.add(i);
	for (const idx of errIdxs.slice(0, 12)) expandEnclosingRecord(lines, idx, picked);
	for (const s of scored.slice(0, 18)) expandEnclosingRecord(lines, s.idx, picked);
	// Uniform section anchors only when text wasn't already covered by full JSON outlier records
	if (!jLines && lines.length > 60) {
		const step = Math.floor(lines.length / 8);
		for (let i = step; i < lines.length - 4; i += step) picked.add(i);
	}

	const body: string[] = [];
	let used = 0;
	const pushBody = (s: string): boolean => {
		const c = clip(s, 380);
		if (used + c.length + 1 > bodyBudget) return false;
		body.push(c);
		used += c.length + 1;
		return true;
	};

	if (jLines && jLines.length > 0) {
		for (const jl of jLines) if (!pushBody(jl)) break;
	}

	const sortedIdx = [...picked].sort((a, b) => a - b);
	if (sortedIdx.length > 0 && pushBody("Key lines (1-indexed):")) {
		let prev = -2;
		for (const idx of sortedIdx) {
			if (prev >= 0 && idx > prev + 1) {
				if (!pushBody(`  ... (${idx - prev - 1} lines omitted; L${prev + 2}-L${idx})`)) break;
			}
			if (!pushBody(`L${idx + 1}: ${lines[idx]}`)) break;
			prev = idx;
		}
	}

	return `${header}\n${body.join("\n")}\n${footer}`;
}

export interface LazyLensOpts {
	branch: readonly Any[];
	tiers?: readonly PriceTier[] | null;
	room?: number | null;
	scale?: Scale | null;
	/** Cache of entryId -> exact lensed text already sent in this session (hysteresis + byte-identical prefix cache stability). */
	stickyCache?: Map<string, string>;
}

export interface LazyLensResult {
	messages: Any[];
	lensed: number;
	savedTok: number;
}

/**
 * View-layer cliff & room-preemption guard: if current request approaches a model price cliff or Pi's compaction room,
 * apply Coverage-Preserving Surprisal Lazy Lens to oversized unfolded tool results until safely below target,
 * reserving enough headroom below `room` so the next large tool output cannot trip synchronous native autoCompact.
 * Never mutates input messages or session JSONL; zip_recall(handle) remains 100% byte-lossless.
 */
export function applyLazyLens(messages: readonly Any[], opts: LazyLensOpts): LazyLensResult | null {
	const cliffAt = opts.tiers && opts.tiers.length > 0 ? opts.tiers[0].above : null;
	const roomAt = typeof opts.room === "number" && opts.room > 0 ? opts.room : null;
	if (!(cliffAt && cliffAt > 0) && !(roomAt && roomAt > 0)) return null;

	const rawEst = messages.reduce((sum, m) => (m?.role === "system" ? sum : sum + wireTokensOf(m)), 0);
	let scale: Pick<Scale, "O" | "c"> | null | undefined = opts.scale;
	if (!scale && opts.branch.length > 0) {
		// Derive real tokenizer ratio across the active branch (resetting runningEst at every compaction so post-compaction
		// calibration stays exact instead of being diluted by pre-compaction messages).
		let bestC = 1.0;
		let found = 0;
		let runningEst = 0;
		const prefixEst: number[] = new Array(opts.branch.length);
		for (let i = 0; i < opts.branch.length; i++) {
			const e = opts.branch[i];
			if (e?.type === "compaction") {
				runningEst = tok4(String(e.summary ?? ""));
				prefixEst[i] = runningEst;
				continue;
			}
			prefixEst[i] = runningEst;
			if (e?.type === "message" && e.message && e.message.role !== "system") runningEst += wireTokensOf(e.message);
		}
		for (let i = opts.branch.length - 1; i >= 0; i--) {
			const e = opts.branch[i];
			const u = e?.type === "message" && e.message?.role === "assistant" ? e.message.usage : null;
			if (!u) continue;
			const tot = (Number(u.input) || 0) + (Number(u.cacheRead) || 0) + (Number(u.cacheWrite) || 0);
			const prevEst = prefixEst[i];
			if (tot > 8_000 && prevEst > 4_000) {
				const c = Math.max(1.0, Math.min(2.5, tot / prevEst));
				if (c > bestC) bestC = c;
				found++;
			}
		}
		if (found > 0) scale = { O: 0, c: bestC };
	}

	const cFactor = scale?.c ?? 1.0;
	const guards: number[] = [];
	const targets: number[] = [];
	if (cliffAt && cliffAt > 0) {
		guards.push(Math.floor(cliffAt * CLIFF_GUARD_RATIO));
		targets.push(Math.floor(cliffAt * CLIFF_TARGET_RATIO));
	}
	if (roomAt && roomAt > 0) {
		// Headroom-Aware Room-Preemption Shield: reserve space for one upcoming large tool output so
		// lastAssistantUsage + nextToolResult/4 stays clear of Pi Core's synchronous turn_end autoCompact.
		let maxToolTok = 0;
		for (const m of messages) {
			if (m?.role !== "toolResult") continue;
			const t = wireTokensOf(m);
			if (t > maxToolTok) maxToolTok = t;
		}
		const burstReal = Math.min(Math.floor(roomAt * 0.30), Math.max(12_000, Math.round(maxToolTok * Math.max(1.2, cFactor))));
		const roomGuard = Math.min(Math.floor(roomAt * ROOM_GUARD_MAX_RATIO), Math.max(Math.floor(roomAt * ROOM_GUARD_MIN_RATIO), roomAt - Math.round(burstReal * 1.15)));
		const roomTarget = Math.min(Math.floor(roomAt * ROOM_TARGET_MAX_RATIO), Math.max(Math.floor(roomAt * ROOM_TARGET_MIN_RATIO), roomGuard - Math.round(burstReal * 0.85)));
		guards.push(roomGuard);
		targets.push(roomTarget);
	}
	const guardTok = Math.min(...guards);
	const targetTok = Math.min(...targets);

	const sticky = opts.stickyCache;
	let curTok = scale ? sizeOf(scale, rawEst) : rawEst;
	if (curTok < guardTok && (!sticky || sticky.size === 0)) return null;

	// Build toolCallId -> { entryId, tool, args } map from session branch so handleFor(entryId) matches zip_recall exactly
	const callMeta = new Map<string, { tool: string; args: string }>();
	const resultEntry = new Map<string, string>();
	for (const e of opts.branch) {
		if (e?.type !== "message" || !e.message) continue;
		const m = e.message;
		if (m.role === "assistant" && Array.isArray(m.content)) {
			for (const b of m.content) {
				if (b?.type === "toolCall" && typeof b.id === "string") {
					const a = b.arguments;
					const argStr = typeof a === "string" ? a : a?.path ?? a?.command ?? a?.pattern ?? "";
					callMeta.set(b.id, { tool: String(b.name ?? "tool"), args: String(argStr) });
				}
			}
		} else if (m.role === "toolResult" && typeof m.toolCallId === "string" && typeof e.id === "string") {
			resultEntry.set(m.toolCallId, e.id);
		}
	}

	// Collect oversized unfolded toolResult candidates (skip zip_recall results so explicit recalls stay intact)
	const cands: Array<{ idx: number; chars: number; text: string; entryId: string; tool: string; args: string }> = [];
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (m?.role !== "toolResult" || typeof m.toolCallId !== "string") continue;
		// A text lens replaces the whole content array. Never strip images
		// (or other non-text parts) along with a long caption.
		if (Array.isArray(m.content) && m.content.some((p: Any) => p?.type !== "text")) continue;
		const tool = String(m.toolName ?? callMeta.get(m.toolCallId)?.tool ?? "tool");
		if (tool === RECALL_TOOL) continue;
		const entryId = resultEntry.get(m.toolCallId);
		if (!entryId) continue; // only lens outputs with a verified session entryId so zip_recall is guaranteed 100% lossless
		const txt = textOf(m.content);
		if (txt.length < LENS_MIN_CHARS) continue;
		if (txt.startsWith(PH_MARK) || txt.startsWith(LENS_MARK)) continue;
		cands.push({ idx: i, chars: txt.length, text: txt, entryId, tool, args: callMeta.get(m.toolCallId)?.args ?? "" });
	}
	if (cands.length === 0) return null;

	// Lens oldest oversized outputs first (keeping newest tool results intact in focus) until curTok drops below targetTok.
	// Pass 1: re-apply cached lensed text for sticky entries (byte-identical for prefix-cache stability, no oscillation).
	cands.sort((a, b) => a.idx - b.idx);
	const out = messages.slice();
	let lensed = 0;
	let savedTok = 0;
	const applied = new Set<string>();

	if (sticky && sticky.size > 0) {
		for (const c of cands) {
			const cached = sticky.get(c.entryId);
			if (!cached) continue;
			const oldMsg = out[c.idx];
			out[c.idx] = { ...oldMsg, content: [{ type: "text", text: cached }] };
			const deltaEst = Math.max(0, tok4(c.text) - tok4(cached));
			const deltaReal = scale ? Math.round(deltaEst * scale.c) : deltaEst;
			curTok = Math.max(0, curTok - deltaReal);
			savedTok += deltaReal;
			lensed++;
			applied.add(c.entryId);
		}
	}

	if (curTok >= guardTok) {
		const taskEntities = extractTaskEntities(messages);
		for (const c of cands) {
			if (curTok < targetTok) break;
			if (applied.has(c.entryId)) continue;
			const handle = handleFor(c.entryId);
			const lensText = makeLazyLens(c.text, c.tool, c.args, handle, taskEntities);
			if (lensText.length >= c.chars * 0.7) continue;
			const oldMsg = out[c.idx];
			out[c.idx] = { ...oldMsg, content: [{ type: "text", text: lensText }] };
			const deltaEst = Math.max(0, tok4(c.text) - tok4(lensText));
			const deltaReal = scale ? Math.round(deltaEst * scale.c) : deltaEst;
			curTok = Math.max(0, curTok - deltaReal);
			savedTok += deltaReal;
			lensed++;
			sticky?.set(c.entryId, lensText);
		}
	}

	if (lensed === 0) return null;
	return { messages: out, lensed, savedTok };
}

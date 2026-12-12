// Coverage-Preserving Zero-Waste Lazy Lens (v0.9.0 Track A).
// View-layer Turn-0 information bottleneck: activates ONLY when estimated context approaches a model price cliff
// (e.g. 200K 2x tier) or window room limit, compressing oversized (>= 24K chars) low-entropy tool outputs into a
// high-coverage structured lens while preserving 100% byte-lossless recall via zip_recall(handle, grep/range).

import { handleFor, PH_MARK, RECALL_TOOL } from "./placeholder.ts";
import { sizeOf, wireTokensOf, type PriceTier, type Scale } from "./plan.ts";
import { type Any, clip, textOf, tok4 } from "./util.ts";

export const LENS_MARK = "[lazy lens by pi-zip";
export const LENS_MIN_CHARS = 20_000;
export const LENS_MAX_CHARS = 4_800;
const CLIFF_GUARD_RATIO = 0.80;
const CLIFF_TARGET_RATIO = 0.65;
const ROOM_GUARD_RATIO = 0.90;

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

/** Extract high-signal JSON structural overview + entity-matched paths without losing schema awareness. */
function jsonLensLines(text: string, entities: ReadonlySet<string>, budget: number): string[] | null {
	const t = text.trimStart();
	if (!t.startsWith("{") && !t.startsWith("[")) return null;
	let parsed: unknown;
	try { parsed = JSON.parse(text); } catch { return null; }

	const out: string[] = [];
	let used = 0;
	const push = (line: string): boolean => {
		const s = clip(line, 240);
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

	// Collect entity-matched or error-flagged paths + top-level summary samples (bounded traversal)
	const matched: string[] = [];
	const samples: string[] = [];
	let visited = 0;
	const MAX_VISIT = 4000;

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
				matched.push(`  ${path} = ${clip(JSON.stringify(val), 140)}`);
			} else if (depth <= 2 && samples.length < 18) {
				samples.push(`  ${path} = ${clip(JSON.stringify(val), 100)}`);
			}
			return;
		}
		if (Array.isArray(val)) {
			if (depth <= 2 && samples.length < 18) {
				samples.push(`  ${path}: Array(${val.length})`);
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
	if (matched.length > 0 && push("Matched/alert JSON fields:")) {
		for (const m of matched) if (!push(m)) break;
	}
	if (samples.length > 0 && push("Schema samples:")) {
		for (const s of samples) if (!push(s)) break;
	}
	return out;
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

	// 1. Try JSON structured lens first if valid JSON
	const jLines = jsonLensLines(text, taskEntities, Math.floor(bodyBudget * 0.65));

	// 2. Score lines for errors and Y_task entity hits
	const scored: Array<{ idx: number; score: number }> = [];
	const errIdxs: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i];
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const isErr = ERR_RE.test(trimmed);
		if (isErr && errIdxs.length < 24) errIdxs.push(i);
		let score = isErr ? 10 : 0;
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
	// Always include first 5 and last 4 non-empty lines for boundary orientation
	for (let i = 0; i < Math.min(5, lines.length); i++) picked.add(i);
	for (let i = Math.max(0, lines.length - 4); i < lines.length; i++) picked.add(i);
	for (const idx of errIdxs.slice(0, 12)) picked.add(idx);
	for (const s of scored.slice(0, 18)) {
		picked.add(s.idx);
		if (s.idx > 0) picked.add(s.idx - 1);
		if (s.idx + 1 < lines.length) picked.add(s.idx + 1);
	}
	// Uniform section anchors if file is long
	if (lines.length > 60) {
		const step = Math.floor(lines.length / 8);
		for (let i = step; i < lines.length - 4; i += step) picked.add(i);
	}

	const body: string[] = [];
	let used = 0;
	const pushBody = (s: string): boolean => {
		const c = clip(s, 240);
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
 * View-layer cliff guard: if current request approaches a model price cliff or context room limit,
 * apply Coverage-Preserving Lazy Lens to oversized (>= 24K chars) unfolded tool results until safely below guard.
 * Never mutates input messages or session JSONL; zip_recall(handle) remains 100% byte-lossless.
 */
export function applyLazyLens(messages: readonly Any[], opts: LazyLensOpts): LazyLensResult | null {
	const cliffAt = opts.tiers && opts.tiers.length > 0 ? opts.tiers[0].above : null;
	const roomAt = typeof opts.room === "number" && opts.room > 0 ? opts.room : null;
	const guards: number[] = [];
	const targets: number[] = [];
	if (cliffAt && cliffAt > 0) {
		guards.push(Math.floor(cliffAt * CLIFF_GUARD_RATIO));
		targets.push(Math.floor(cliffAt * CLIFF_TARGET_RATIO));
	}
	if (roomAt && roomAt > 0) {
		guards.push(Math.floor(roomAt * ROOM_GUARD_RATIO));
		targets.push(Math.floor(roomAt * (ROOM_GUARD_RATIO - 0.12)));
	}
	if (guards.length === 0) return null;
	const guardTok = Math.min(...guards);
	const targetTok = Math.min(...targets);

	const rawEst = messages.reduce((sum, m) => (m?.role === "system" ? sum : sum + wireTokensOf(m)), 0);
	let scale = opts.scale;
	if (!scale && opts.branch.length > 0) {
		// Derive real tokenizer ratio across the whole branch (max ratio over all assistant turns so consecutive
		// lensed turns can never push the true unlensed tokenizer inflation factor out of a sliding window).
		let bestC = 1.0;
		let found = 0;
		let runningEst = 0;
		const prefixEst: number[] = new Array(opts.branch.length);
		for (let i = 0; i < opts.branch.length; i++) {
			prefixEst[i] = runningEst;
			const e = opts.branch[i];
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
		if (found > 0) scale = { O: 0, c: bestC, measured: true };
	}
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

	// Lens oldest oversized outputs first (keeping newest tool results intact in focus) until curTok drops below guardTok.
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

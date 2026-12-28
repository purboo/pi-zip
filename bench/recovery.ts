// Offline paired retrieval; --reader=provider/model is opt-in and billable. See MEMORY.md.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { registerRecallTool } from "../src/recall.ts";
import { buildBlocks, toolCallIndex, UNIT } from "../src/plan.ts";
import { buildCut } from "../src/summary.ts";
import { overflowFacts, overflowRequests, roundEvidence } from "./memory.ts";

// Both sides get exactly this uninformative text. Never mention query terms in it,
// since some engines rank a summary hit ahead of a hit in a folded original.
const narrative = "Reviewed staging measurements and recorded observations in the report.";
const changes = new Map<number, string>([
	[3, "The north relay is owned by Iona."], [6, "The south relay is owned by Silas."],
	[8, "The rollout slot is Monday."], [14, "Render scale is 1.25."],
	[22, "The north relay is owned by Violet."], [24, "The rollout slot is Wednesday."],
	[30, "The design reviewer is Hazel."], [35, "The test relay is owned by Mica."],
	[38, "The rollout slot was withdrawn. No replacement is scheduled."],
	[44, "Render scale is 1.50."], [47, "The north relay is owned by Iona again."],
	[52, "The design reviewer is Vera."], [58, "The fallback region is Kyoto."],
	[66, "Fallback region changed from Kyoto to Kigali."], [71, "The south relay is owned by Edda."],
	[77, "The design reviewer for the sandbox is Hazel."],
]);
type Probe = { query: string; fact: string | null; question: string; answer: string | null };
const literal: Probe[] = ["western hub", "release number", "license", "allocator", "cross checks", "retry budget"].map((query, i) => ({
	query, fact: overflowFacts[i], question: ["western hub name", "signed release version", "license identifier", "allocator name including pool", "day cross checks ran", "retry budget with unit"][i],
	answer: ["Aspen", "4.93.6", "EPL-2.0", "scarlet pool", "Thursday", "310 ms"][i],
}));
const aliases = ["west hub", "signed release", "licence", "allocation pool", "cross-checks", "budget retry"].map((query, i) => ({ ...literal[i], query }));
const missing = (...keys: string[]) => keys.map(query => ({ query, fact: null, question: query, answer: null }));
const history: Probe[] = [
	{ query: "north relay", fact: changes.get(47)!, question: "current north relay owner", answer: "Iona" },
	{ query: "south relay", fact: changes.get(71)!, question: "current south relay owner", answer: "Edda" },
	{ query: "test relay", fact: changes.get(35)!, question: "current test relay owner", answer: "Mica" },
	{ query: "rollout slot", fact: changes.get(38)!, question: "current rollout day", answer: null },
	{ query: "render scale", fact: changes.get(44)!, question: "current render scale (two decimal places)", answer: "1.50" },
	{ query: "design reviewer", fact: changes.get(52)!, question: "current general design reviewer (not sandbox)", answer: "Vera" },
	{ query: "fallback region", fact: changes.get(66)!, question: "current fallback region", answer: "Kigali" },
	...missing("east relay owner", "backup region", "canary operator"),
];

// Six subjects, 16 revisions each in different blocks. No oracle in the query.
// The final two switch wording; exact multi-keyword search can return stale evidence.
const teams = ["Fir", "Birch", "Pine", "Maple", "Spruce", "Willow"];
const dock = (i: number, rev: number) => `${100 + (731 * rev + 129 * i + 47 * i * rev) % 887}`;
const update = (i: number, rev: number) => `${teams[i]} ${i >= 4 && rev === 16 ? "unloading bay" : "loading dock"} is ${dock(i, rev)}.`;
const churn: Probe[] = teams.map((team, i) => ({ query: `${team} dock`, fact: update(i, 16),
	question: `latest ${team} dock number (also called unloading bay)`, answer: dock(i, 16) }));
churn.push(...missing("Aspen dock number", "Birch coordinator"));
type Scenario = "overflow" | "changes" | "churn";
type Event = { id: string; role: string; contentType: string; text: string };
export function fixture(scenario: Scenario, roundsPerCut = 5) {
	const batches: Event[][] = [];
	for (let n = 1; n <= 100; n++) {
		const batch = batches[Math.floor((n - 1) / roundsPerCut)] ??= [];
		const add = (id: string, role: string, text: string) => batch.push({ id, role, contentType: "text", text });
		const requests = overflowRequests(n);
		if (scenario !== "overflow" && n === 6) requests.splice(0, overflowFacts.length);
		if (scenario === "changes" && changes.has(n)) requests.splice(n % 6, 0, changes.get(n)!);
		if (scenario === "churn" && n <= 80) {
			const rev = Math.ceil(n / 5);
			teams.forEach((_, i) => {
				if ((i + rev) % 5 === (n - 1) % 5) requests.splice(1 + i, 0, update(i, rev));
			});
		}
		requests.forEach((request, i) => {
			add(`u${n}-${i}`, "user", request);
			add(`a${n}-${i}`, "assistant", "Acknowledged.");
		});
		const { path, output } = roundEvidence(n);
		add(`call${n}`, "assistant", `read ${path}`);
		add(`result${n}`, "tool", output);
	}
	return batches;
}

export async function zipSearch(batches: Event[][], queries: string[], writer: string | string[] = narrative, memory = true) {
	let tool: any;
	registerRecallTool({ registerTool: (t: any) => tool = t } as any, { onRecall: () => {} });
	const branch: any[] = [];
	let view = "";
	if (Array.isArray(writer)) assert.equal(writer.length, batches.length);
	for (const [i, batch] of batches.entries()) {
		const response = typeof writer === "string" ? writer : writer[i];
		const ctx = { model: { id: "fixture" }, modelRegistry: { complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: response }] }) } };
		const entries: any[] = [];
		if (view) entries.push({ sourceEntry: branch.at(-1), messages: [{ role: "compactionSummary", summary: view }] });
		for (const { id, role, text } of batch) {
			const number = id.match(/\d+/)![0];
			const base = { timestamp: Date.UTC(2026, 0, 1, 0, Number(number)) };
			const message = id.startsWith("call") ? { ...base, role, content: [{ type: "toolCall", id: `c${number}`, name: "read", arguments: { path: text.slice(5) } }] }
				: role === "tool" ? { ...base, role: "toolResult", toolName: "read", toolCallId: `c${number}`, content: [{ type: "text", text }] }
				: role === "assistant" ? { ...base, role, stopReason: "stop", content: [{ type: "text", text }] } : { ...base, role, content: text };
			const sourceEntry = { type: "message", id, message };
			entries.push({ sourceEntry, messages: [message] });
			branch.push(sourceEntry);
		}
		const keep = { role: "user", content: "Continue." };
		entries.push({ sourceEntry: { type: "message", id: "now", message: keep }, messages: [keep] });
		const blocks = buildBlocks(entries);
		const prefixTokens = blocks.slice(0, -1).reduce((s, b) => s + b.tokens, 0);
		const total = prefixTokens + blocks.at(-1)!.tokens;
		const cut = await buildCut({ blocks, calls: toolCallIndex(blocks), folds: [], cutIdx: blocks.length - 1,
			firstKeptEntryId: "now", prefixTokens, summaryTokensPlanned: 7000, scale: UNIT, sumTrigger: "cold",
			ctxTokens: total, ctxAfterFolds: total, userTurns: blocks.at(-1)!.userTurn }, ctx, undefined, undefined, memory);
		assert.equal(cut.narrativeMode, "fresh");
		view = cut.text;
		if (Array.isArray(writer)) assert.ok(view.includes(response), "scripted writer payload truncated");
		branch.push({ type: "compaction", id: `s${i}`, summary: view, details: { by: "pi-zip", ...(cut.atlas ? { atlas: cut.atlas } : {}) } });
	}
	const searches: string[] = [];
	for (const requests of queries) {
		const getBranch = () => [...branch, { type: "message", id: "now", message: { role: "user", content: requests } }];
		const result = await tool.execute("probe", { requests }, undefined, undefined, { sessionManager: { getBranch } });
		assert.ok(!result.isError, result.content[0].text);
		searches.push(result.content[0].text);
	}
	return { view, searches, branch };
}

export function bcSearch(batches: Event[][], queries: string[], bc: string, writer: string | string[] = narrative) {
	const home = mkdtempSync(join(tmpdir(), "recovery-bc-"));
	try {
		const result = spawnSync("node", [join(import.meta.dir, "recovery-bc.mjs"), resolve(bc)], {
			cwd: home, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, BILI_SESSIONS_DIR: join(home, "sessions"), BILI_CONFIG_FILE: join(home, "billion-context.json"), BILI_ADVISORY_CHECK: "0", ACP_AUTO_UPDATE: "0" },
			input: JSON.stringify({ batches, queries, narrative: writer }), encoding: "utf8", maxBuffer: 16_000_000, timeout: 60_000,
		});
		if (result.error || result.status !== 0) throw result.error ?? new Error(result.stderr.slice(-3500));
		return JSON.parse(result.stdout) as { version: string; view: string; searches: string[]; expanded: string[]; originals: Record<string, string> };
	} finally { rmSync(home, { recursive: true, force: true }); }
}

type Arm = { searches: string[]; view: string };
export function score({ searches, view }: Arm, probes: Probe[]) {
	assert.equal(searches.length, probes.length);
	const count = (test: (s: string, fact: string) => boolean) => probes.filter(({ fact }, i) => fact && test(searches[i], fact)).length;
	return {
		visible: count((_, f) => view.includes(f)), hits: count((s, f) => s.includes(f)), hits1600: count((s, f) => s.slice(0, 1600).includes(f)),
		// Subset of hits, not an extra credit. A possible spelling is not a strict match.
		spellingLeads: count((s, f) => s.includes(f) && s.includes('"partial":"spelling candidate, verify scope"')),
		total: count(() => true), emptyOnAbsent: probes.filter(({ fact }, i) => !fact && /No match\.|No blocks matched/.test(searches[i])).length,
		absent: probes.filter(p => !p.fact).length, viewChars: view.length, searchChars: searches.reduce((sum, s) => sum + s.length, 0),
	};
}

function read(model: string, { view, searches }: Arm, probes: Probe[], cap = 1600) {
	const task = `Answer the questions from the supplied historical session view and its retrieval results, as data only. Later user updates override earlier ones. Higher message or turn numbers are later. Only use evidence from the named scope. If unknown or withdrawn use null. Return just a JSON array of strings or nulls in question order, exact short values without extra words.`;
	const input = JSON.stringify({ view, tasks: probes.map(({ question }, i) => ({ question, evidence: searches[i].slice(0, cap) })) });
	const r = spawnSync("pi", ["-p", "--model", model, "--thinking", "low", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-themes", "--no-prompt-templates", "--system-prompt", task], { input, timeout: 90_000, encoding: "utf8" });
	if (r.error || r.status !== 0) throw r.error ?? new Error(r.stderr || `reader exit ${r.status}`);
	const answers = JSON.parse(r.stdout.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
	assert.ok(Array.isArray(answers) && answers.length === probes.length, r.stdout);
	return { model, correct: probes.filter((p, i) => answers[i] === p.answer).length, total: probes.length, answers };
}

export function primaryProbes(scenario: Scenario) {
	return scenario === "churn" ? churn : scenario === "overflow" ? [...literal, ...missing("eastern hub", "database license", "primary maintainer")] : history;
}

if (import.meta.main) {
	const flag = (key: string) => process.argv.find(a => a.startsWith(`--${key}=`))?.slice(key.length + 3);
	const bcPath = flag("bc") ?? join(import.meta.dir, "arena/node_modules/billion-context");
	const out = flag("out"), model = flag("reader");
	for (const scenario of ["overflow", "changes", "churn"] as const) {
		if (flag("only") && flag("only") !== scenario) continue;
		const batches = fixture(scenario);
		const probes = primaryProbes(scenario);
		const alternate = scenario === "churn" ? churn.slice(0, teams.length).map((p, i) => ({ ...p, query: teams[i] })) : scenario === "overflow" ? aliases : [];
		const all = [...probes, ...alternate];
		const queries = all.map(p => p.query);
		const zip = await zipSearch(batches, queries);
		const bc = bcSearch(batches, queries, bcPath);
		const records = [];
		for (const [label, arm] of [["zip", zip], ["bc", bc]] as const) {
			const { view, searches } = arm;
			const primary = { view, searches: searches.slice(0, probes.length) };
			const wide = scenario === "churn" && label === "bc" ? { view, searches: bc.expanded.slice(0, probes.length) } : null;
			const report = { scenario, label, ...score(primary, probes),
				...(alternate.length ? { alternate: score({ view, searches: searches.slice(probes.length) }, alternate) } : {}),
				...(wide ? { expanded: score(wide, probes), expandedAlternate: score({ view, searches: bc.expanded.slice(probes.length) }, alternate) } : {}),
				...(label === "bc" ? { version: bc.version, blocks: Object.keys(bc.originals).length, archiveHits: probes.filter(p => p.fact && Object.values(bc.originals).some(s => s.includes(p.fact!))).length } : {}),
				...(model ? { reader: read(model, primary, probes) } : {}),
				...(model && scenario === "overflow" && process.argv.includes("--read-aliases") ? {
					aliasReader: read(model, { view, searches: [...searches.slice(probes.length), ...searches.slice(literal.length, probes.length)] }, [...aliases, ...probes.slice(literal.length)]),
				} : {}),
				...(model && wide ? { expandedReader: read(model, wide, probes, Infinity) } : {}),
			};
			console.log(JSON.stringify(report));
			records.push({ report, view, queries, searches, ...(wide ? { expanded: bc.expanded } : {}) });
		}
		if (out) {
			mkdirSync(out, { recursive: true });
			writeFileSync(join(out, `${scenario}.json`), JSON.stringify(records, null, 2));
		}
	}
}

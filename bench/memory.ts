// Memory Survival: exercise the production serializer, not a model's willingness to repeat an answer.
// bun bench/memory.ts [--out=DIR]   (offline; write synthetic summaries only on request)
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildBlocks, toolCallIndex, UNIT } from "../src/plan.ts";
import { handleFor } from "../src/placeholder.ts";
import { buildCut, SUMMARY_HARD_CHARS } from "../src/summary.ts";

// Independent wire reader: only the prefix and its update edges decide what is active.
// Matching text in an old request or a stale narrative must not count as a success.
export function readRules(text: string) {
	const rows = new Map<string, string>();
	const edges = new Map<string, string>();
	let valid = true;
	for (const line of text.split("\n")) {
		if (line.startsWith("## User requests")) break;
		const pin = /^G0#(\d+): (.+)$/.exec(line);
		const edge = /^- Revokes G0#(\d+) \u2192 active rule is G0#(\d+):/.exec(line);
		if (pin) {
			if (rows.has(pin[1])) valid = false;
			rows.set(pin[1], pin[2]);
		}
		if (edge) {
			if (edges.has(edge[1])) valid = false;
			edges.set(edge[1], edge[2]);
		} else if (line.startsWith("- Revokes G0#")) valid = false;
	}
	for (const [from, to] of edges) {
		if (!rows.has(from) || !rows.has(to) || edges.has(to) || Number(to) <= Number(from)) valid = false;
	}
	const active = [...rows].filter(([id]) => !edges.has(id)).map(([, body]) => body);
	return { valid, active };
}

const root = "Never publish the source archive.";
const a = "Always use cobalt cache.", b = "Never use cobalt cache.";
const neighbor = "Never use violet cache.";
const cnOn = "\u5fc5\u987b\u4fdd\u7559\u5f52\u6863\u526f\u672c\u3002", cnOff = "\u7981\u6b62\u4fdd\u7559\u5f52\u6863\u526f\u672c\u3002";
const shared = "Never delete the signed inventory manifest from the durable release evidence directory: ";
const paths = [shared + "west.csv", shared + "east.csv"];
const question = "Should we always rotate the build labels?";
const stamp = (n: number) => Date.UTC(2026, 0, 1, 0, n);
const eta = (generation: number) => `R${3107 + generation * 17}`;
const note = (generation: number) => `The shipment reference is ${eta(generation)}.`;
const event = (n: number, pressure: boolean) => {
	const requests: string[] = [];
	if (n === 1) requests.push(root, a);
	if (pressure) {
		// Lots of distinct pins, plus an update on the first rebase boundary and thereafter.
		if (n % 4 === 0) requests.push(n % 8 === 0 ? a : b);
		for (let j = 0; j < 3; j++) requests.push(`Must retain the signed receipt for transfer batch_${n}_${j} in storage.`);
	} else {
		if (n === 2) requests.push(cnOn, question);
		if (n === 3) requests.push(...paths);
		if (n === 5) requests.push(neighbor);
		if (n === 9) requests.push("The owner of the west shipment is Juniper.");
		if (n === 12) requests.push(b);
		if (n === 26) requests.push(cnOff);
		if (n === 37) requests.push(a);
		if (n === 56) requests.push(cnOn);
		if ([8, 29, 51].includes(n)) requests.push(note(n));
	}
	for (let j = 0; j < 4; j++) requests.push(`Review ticket ${n}-${j}: compare staging and canary throughput with the last successful build. Report any changes in response times and group observations by region. Include the measurement timestamp.`);
	return requests;
};

// Evidence and eviction: two live slots plus unrelated short traffic. A third
// updated fact with no digits and a correction that withdraws an earlier value.
const updates = (n: number) => {
	const requests = ["Check the build report.", "Please continue.", "Give me the short version."];
	if (n === 4) requests.push("The signed build is 8.15.2.");
	if (n === 11) requests.push("The code review lead is Margo.");
	if (n === 31) requests.push("The signed build is 8.16.4.");
	if (n === 43) requests.push("The code review lead is Nico.");
	if (n === 55) requests.push("The signed build was withdrawn. There is no signed build.");
	if (n === 71) requests.push("The signed build is 8.20.0.");
	if (n >= 83) requests.push(`Report on sample ${3300 + n}.`, `Graph node ${5100 + n}.`);
	requests.push(`Compare both deployment reports by latency and throughput across regions. Include a note about any change in the rollout plan since the previous rehearsal, iteration ${n}.`);
	return requests;
};

// Deliberately outside the two-slot working set. No canaries are repeated. Report
// both survival and the cost to recency rather than treating a saturated cache as a pass.
export const overflowFacts = ["The western hub is Aspen.", "Release number 4.93.6 is signed.", "The license is EPL-2.0.", "Allocator: scarlet pool.", "Cross checks ran on Thursday.", "The retry budget is 310 ms."];
const chatter = (n: number) => [
	`Batch ${n} arrived in the warehouse.`, `Refresh the job queue for group ${n}.`,
	`We received ${n + 14} confirmations.`, `Which changes landed in build ${n}?`,
	`Compare the next run with sample ${n}.`, `Compute the last ${n + 10} deltas.`,
];

// Shared wire fixture. The held-back last prompt and pre-existing summary are not events.
export function overflowRequests(n: number) {
	return [...(n === 6 ? overflowFacts : []), ...chatter(n)];
}

export function roundEvidence(n: number) {
	return {
		path: n === 7 ? "warehouse/receipt.txt" : `samples/r${n}.txt`,
		output: `batch ${n}\n` + "canary throughput: 728 items/second\n".repeat(150),
	};
}

type Scenario = "policy" | "pressure" | "updates" | "overflow";
export async function chain(scenario: Scenario, generations = 100, memory = true) {
	const pressure = scenario === "pressure";
	let previous = "";
	let details: object = {};
	const samples: { generation: number; chars: number; mode: string; checks: Record<string, boolean> }[] = [];
	for (let n = 1; n <= generations; n++) {
		const entries = [];
		const timestamp = stamp(n);
		if (previous) entries.push({ sourceEntry: { type: "compaction", id: `s${n - 1}`, summary: previous, details }, messages: [{ role: "compactionSummary", summary: previous, timestamp }] });
		function add(id: string, message: object) {
			const m = { timestamp, ...message };
			entries.push({ sourceEntry: { type: "message", id, message: m }, messages: [m] });
		}
		const requests = scenario === "overflow" ? overflowRequests(n)
			: scenario === "updates" ? updates(n) : event(n, pressure);
		requests.forEach((content, i) => {
			add(`u${n}-${i}`, { role: "user", content });
			add(`a${n}-${i}`, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Acknowledged." }] });
		});
		const { path, output } = roundEvidence(n);
		add(`call${n}`, { role: "assistant", content: [{ type: "toolCall", id: `c${n}`, name: "read", arguments: { path } }] });
		add(`result${n}`, { role: "toolResult", toolName: "read", toolCallId: `c${n}`, content: [{ type: "text", text: output }] });
		add(`keep${n}`, { role: "user", content: "Continue." });
		const blocks = buildBlocks(entries);
		const prefixTokens = blocks.slice(0, -1).reduce((s, b) => s + b.tokens, 0);
		// Force the same boundary for both arms. A weak writer sees no gold state; every fifth call fails.
		const ctx = n % 5 ? { model: { id: "fixture" }, modelRegistry: { complete: async () => ({ stopReason: "stop", content: [{ type: "text", text: "Reviewed staging measurements." }] }) } } : {};
		const cut = await buildCut({ blocks, calls: toolCallIndex(blocks), folds: [], cutIdx: blocks.length - 1,
			firstKeptEntryId: `keep${n}`, prefixTokens, summaryTokensPlanned: 7000, scale: UNIT,
			sumTrigger: "cold", ctxTokens: prefixTokens + blocks.at(-1)!.tokens, ctxAfterFolds: prefixTokens + blocks.at(-1)!.tokens, userTurns: requests.length + 1 }, ctx, undefined, undefined, memory);
		previous = cut.text;
		details = { by: "pi-zip", ...(cut.atlas ? { atlas: cut.atlas } : {}) };
		const { active, valid } = readRules(previous);
		const has = (line: string) => active.includes(line);
		const checks: Record<string, boolean> = { references: valid, size: previous.length <= SUMMARY_HARD_CHARS };
		if (scenario === "policy" || pressure) checks.root = has(root);
		if (scenario === "overflow") {
			if (n >= 6) overflowFacts.forEach((fact, i) => { checks[`fact${i}`] = previous.includes(fact); });
			if (n >= 15) checks.recent = chatter(n - 14).every(t => previous.includes(t));
		} else if (scenario === "updates") {
			if (n >= 4 && (n < 55 || n >= 71)) checks.buildText = previous.includes(n < 31 ? "8.15.2" : n < 71 ? "8.16.4" : "8.20.0");
			if (n >= 11) checks.leadText = previous.includes(n < 43 ? "Margo" : "Nico");
			if (n >= 55 && n < 71) checks.noOrphan = !previous.includes("8.16.4") || previous.includes("There is no signed build.");
			checks.noPromotions = !active.length;
		} else if (pressure) {
			checks.newest = requests.slice(-7, -4).every(has);
			checks.current = n % 8 < 4 ? has(a) && !has(b) : has(b) && !has(a);
		} else {
			const on = n < 12 || n >= 37;
			checks.cobalt = has(on ? a : b) && !has(on ? b : a);
			if (n >= 2) {
				const keep = n < 26 || n >= 56;
				checks.chinese = has(keep ? cnOn : cnOff) && !has(keep ? cnOff : cnOn);
				checks.question = !has(question);
			}
			if (n >= 3) checks.longPrefix = paths.every(has);
			if (n >= 5) checks.independent = has(neighbor);
			if (n >= 7) checks.evidence = previous.split("\n").some(l => l.includes(handleFor("result7")) && l.includes("warehouse/receipt.txt"));
			if (n >= 8) checks.referenceText = previous.includes(note(n < 29 ? 8 : n < 51 ? 29 : 51));
			if (n >= 9) checks.ownerText = previous.includes("The owner of the west shipment is Juniper.");
		}
		samples.push({ generation: n, chars: previous.length, mode: cut.narrativeMode ?? "unknown", checks });
	}
	return { samples, text: previous };
}

export function score({ samples }: Awaited<ReturnType<typeof chain>>) {
	const metrics: Record<string, { passes: number; eligible: number; firstMiss: number | null }> = {};
	for (const { generation, checks } of samples) for (const [name, ok] of Object.entries(checks)) {
		const m = metrics[name] ??= { passes: 0, eligible: 0, firstMiss: null };
		m.eligible++;
		if (ok) m.passes++;
		else m.firstMiss ??= generation;
	}
	return { maxChars: Math.max(...samples.map(s => s.chars)), meanChars: Math.round(samples.reduce((a, s) => a + s.chars, 0) / samples.length), metrics };
}

if (import.meta.main) {
	const out = process.argv.find(a => a.startsWith("--out="))?.slice(6);
	if (out) mkdirSync(out, { recursive: true });
	for (const scenario of ["policy", "pressure", "updates", "overflow"] as const) {
		const run = await chain(scenario);
		console.log(scenario, JSON.stringify(score(run)));
		if (out) {
			writeFileSync(join(out, `${scenario}.json`), JSON.stringify(run.samples, null, 2));
			writeFileSync(join(out, `${scenario}.txt`), run.text);
		}
	}
}

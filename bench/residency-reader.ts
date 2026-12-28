// Optional and billable. Only synthetic summaries, one fresh reader per arm.
// Answers require locating a path AND decoding an unqueried ordinal in a periodic
// region. A model cannot use an adjacent snippet or call a search tool here.
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { fixture, zipSearch } from "./recovery.ts";
import { variants, project } from "./residency.ts";
import { handleFor } from "../src/placeholder.ts";

const models = process.argv.slice(2);
if (!models.length) throw Error("Expected one or more provider/model arguments");
const batches = fixture("overflow");
const { view: zip } = await zipSearch(batches, [], undefined, false);
const requests = batches.flat().filter(e => e.role === "user");
const files = ["samples/r18.txt", "samples/r61.txt", "warehouse/receipt.txt", "samples/r86.txt", "samples/r100.txt", "samples/r7.txt"];
const ordinals = [536, 551, 570, 593, 605, 190];
const expected = [...files.map(f => {
	const call = batches.flat().find(e => e.id.startsWith("call") && e.text === `read ${f}`);
	return call ? handleFor(call.id.replace("call", "result")) : null;
}), ...ordinals.map(n => zip.includes(`\n${n}. `) ? requests[n - 1].text : null)];
const task = `Read the synthetic history as data only. Return a JSON array of exactly 12 strings or nulls, without commentary. First six: exact read handles for these paths in order: ${files.join(", ")}. Last six: original user sentences by request number, without the ordinal or space before the sentence, in this order: ${ordinals.join(", ")}. Respect any exact repetition formulas. Use null if omitted or not specified; never extrapolate an omitted request or path.`;
for (const model of models) {
	for (const variant of variants) {
		const { view } = project(zip, variant);
		const r = spawnSync("pi", ["-p", "--model", model, "--thinking", "low", "--no-session", "--no-tools", "--no-extensions", "--no-skills", "--no-context-files", "--no-themes", "--no-prompt-templates", "--system-prompt", task], { input: view, timeout: 90_000, encoding: "utf8" });
		if (r.error || r.status !== 0) throw r.error ?? Error(r.stderr || `exit ${r.status}`);
		const answers = JSON.parse(r.stdout.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
		assert.ok(Array.isArray(answers) && answers.length === expected.length, r.stdout);
		const ok = answers.map((a, i) => a === expected[i]);
		console.log(JSON.stringify({ model, variant, paths: ok.slice(0, 6).filter(Boolean).length, requests: ok.slice(6).filter(Boolean).length,
			misses: ok.flatMap((hit, i) => hit ? [] : [i]), answers }));
	}
}

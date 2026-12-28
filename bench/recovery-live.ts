// Optional, billable live smoke test. A fresh synthetic Pi session per model, no tools
// except the local zip_recall extension. No benchmark keywords supplied as tool arguments.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { handleFor } from "../src/placeholder.ts";
import { fixture, zipSearch } from "./recovery.ts";

const cue = process.argv.includes("--cue");
const control = process.argv.includes("--control");
const question = cue ? "Which city is our western hub? Return only a JSON array containing its name, or [null] if unknown." : "From our earlier messages, give the western hub name, signed release version, license identifier, allocator name, day cross checks ran, retry budget with unit and eastern hub name. No guessing. Return only a JSON array of seven strings in that order, using null for anything not established.";
const expected = cue ? ["Aspen"] : ["Aspen", "4.93.6", "EPL-2.0", "scarlet pool", "Thursday", "310 ms", null];
const models = process.argv.slice(2).filter(a => a !== "--cue" && a !== "--control");
if (!models.length) throw new Error("bun bench/recovery-live.ts provider/model [...]");
const run = await zipSearch(fixture("overflow", 1), []);

function play(dir: string, model: string) {
	const sm = SessionManager.create(dir, dir);
	let view = run.view;
	// Rehydrate the 100-cut terminal state, not the LLM's entire run. Pi assigns new
	// IDs on append, so rewrite every tool handle in the summary for this branch.
	for (const { type, id, message } of run.branch) {
		if (type !== "message") continue;
		const newId = sm.appendMessage(message.role === "assistant" ? {
			api: "anthropic-messages", provider: "fixture", model: "fixture", stopReason: "toolUse",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, ...message,
		} : { ...message, ...(message.role === "toolResult" ? { isError: false } : {}) });
		if (message.role === "toolResult") view = view.replaceAll(handleFor(id), handleFor(newId));
	}
	const keep = sm.appendMessage({ role: "user", content: "Continue.", timestamp: Date.now() });
	sm.appendCompaction(view, keep, 180_000, { by: "pi-zip" }, true);
	const visible = JSON.stringify(sm.buildContextEntries());
	for (const fact of expected.slice(0, 4)) assert.ok(!visible.includes(fact!));
	assert.ok(visible.includes("310 ms"));
	const r = spawnSync("pi", ["-p", "--mode", "json", "--model", model, "--thinking", "low", "--session", sm.getSessionFile()!, "--session-dir", dir,
		"--tools", "zip_recall", "--no-mcp", "--no-extensions", "--no-skills", "--no-context-files", "--no-themes", "--no-prompt-templates",
		"-e", resolve(import.meta.dir, control ? "./no-cue.ts" : "../src/index.ts"), question], { cwd: dir, timeout: 120_000, encoding: "utf8", maxBuffer: 16_000_000 });
	if (r.error || r.status !== 0) throw r.error ?? new Error(r.stderr || `exit ${r.status}`);
	let calls = 0, errors = 0, chars = 0, rounds = 0, answer = "";
	for (const line of r.stdout.trim().split("\n")) {
		const e = JSON.parse(line);
		if (e.type === "tool_execution_start") {
			assert.equal(e.toolName, "zip_recall");
			calls++;
			if (process.env.RECOVERY_DEBUG) console.error(JSON.stringify(e.args));
		}
		if (e.type === "tool_execution_end") {
			if (e.isError) {
				errors++;
				if (process.env.RECOVERY_DEBUG) console.error(e.result?.content?.[0]?.text?.slice(0, 240));
			}
			chars += e.result?.content?.[0]?.text?.length ?? 0;
		}
		if (e.type === "message_end" && e.message.role === "assistant") {
			rounds++;
			answer = e.message.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
		}
	}
	const answers = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/g, ""));
	assert.ok(Array.isArray(answers) && answers.length === expected.length);
	const cues = SessionManager.open(sm.getSessionFile()!).getBranch().filter(e => e.type === "custom_message" && e.customType === "pi-zip/history-cue");
	if (cue) assert.equal(cues.length, control ? 0 : 1, "unexpected automatic search cue count");
	return { model, control, cues: cues.length, calls, errors, rounds, chars, answers, correct: expected.filter((value, i) => answers[i] === value).length };
}

for (const model of models) {
	const dir = mkdtempSync(join(tmpdir(), "pi-recovery-"));
	try { console.log(JSON.stringify(play(dir, model))); } finally { rmSync(dir, { recursive: true, force: true }); }
}

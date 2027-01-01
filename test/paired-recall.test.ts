import { describe, expect, test } from "bun:test";
import { handleFor, PH_MARK } from "../src/placeholder.ts";
import { branchOutputs, recalledHandlesFromBranch, registerRecallTool, resolveHandlesInBranch } from "../src/recall.ts";
import { type Any } from "../src/util.ts";

const message = (id: string, role: string, content: Any, extra: Any = {}) => ({ type: "message", id, message: { role, content, ...extra } });
const call = (id: string, name: string, args: Any) => message("a-" + id, "assistant", [{ type: "toolCall", id, name, arguments: args }], { stopReason: "toolUse" });
const result = (id: string, cid: string, text: string) => message(id, "toolResult", [{ type: "text", text }], { toolCallId: cid });
const h = handleFor("r");
const mixed = { dialogue: "Orchid", handle: h, grep: "depth" };
function fixture() {
	const branch: Any[] = [message("u", "user", "Orchid status?"), message("a", "assistant", "Online.", { stopReason: "stop" }),
		call("c", "read", { path: "queue" }), result("r", "c", "secret\ndepth=27"),
		{ type: "context_edit", targetId: "r", replacement: { content: PH_MARK + " ...]" } },
		call("other", "bash", {}), result("other", "other", "depth=unrelated"), message("now", "user", "Latest?")];
	let tool: Any;
	const logs: Any[] = [];
	registerRecallTool({ registerTool: (t: Any) => tool = t } as Any, { onRecall: (...args) => logs.push(args) });
	const exec = (args: Any) => tool.execute("id", args, undefined, undefined, { sessionManager: {
		getBranch: () => branch, getHeader: () => { throw Error("unexpected parent lookup"); },
	} });
	return { exec, branch, logs, tool };
}

describe("two independent first pages", () => {
	test("one output and Q&A, with separate speaker labels, literal evidence, counts and a single recall credit", async () => {
		const { exec, branch, logs, tool } = fixture();
		const out = await exec(mixed);
		expect(out.isError).toBe(false);
		const text = out.content[0].text;
		expect(text).toContain("page each separately");
		expect(text).toContain('"user":"Orchid status?","assistant":"Online."');
		expect(text).toContain(`[handle ${h} · read queue`);
		expect(text).toContain("2: depth=27");
		expect(text).not.toMatch(/secret|unrelated/);
		expect(out.details).toMatchObject({ handles: [h], resolved: 1, missing: 0, dialogue: { candidates: 1 }, sections: [{ handle: h, shownLines: 1, how: "grep" }] });
		expect(logs).toHaveLength(1);
		expect(logs[0]).toEqual([[h], expect.any(Number), ["r"], out.details.dialogue]);
		expect(JSON.stringify(logs)).not.toMatch(/Orchid|Online|depth|queue/);
		const theme = { fg: (_: string, text: string) => text };
		expect(tool.renderCall(mixed, theme, {}).render(80).join(" ")).toContain("dialogue +");
		expect(tool.renderResult(out, {}, theme).render(80)).toEqual(["dialogue candidates: 1", "1 of 2 lines"]);
		branch.push(call("zip", "zip_recall", mixed));
		expect(recalledHandlesFromBranch(branch).size).toBe(0);
		branch.push(message("z", "toolResult", out.content, { toolName: "zip_recall", toolCallId: "zip", details: out.details, isError: false }));
		expect([...recalledHandlesFromBranch(branch)]).toEqual([h]);
	});

	test("each first page equals a standalone page, including zero matches, narrow limits and Unicode boundaries", async () => {
		const { branch, exec } = fixture();
		branch[3].message.content = "depth \ud83d\ude80\n".repeat(350);
		for (const limit of [1, 10, 1000, 50000]) {
			const args = { ...mixed, limit, offset: 0 };
			const out = await exec(args);
			const qa = await exec({ dialogue: mixed.dialogue, limit: Math.min(limit, 1600) });
			const output = await resolveStandalone(branch, { handle: h, grep: mixed.grep, limit: Math.min(limit, 1600) });
			expect(out.content[0].text).toEndWith(qa.content[0].text + "\n\n" + output.content[0].text);
		}
		const none = await exec({ dialogue: "missing", handles: [h], grep: "absent" });
		expect(none.content[0].text).toContain("No candidate.");
		expect(none.content[0].text).toContain("0 matching line(s)");
		expect(none.isError).toBe(false);
	});

	test("no target: serve only a bounded Q&A page, explicitly mark the skipped grep, never read output bodies", async () => {
		const { exec, branch, logs, tool } = fixture();
		for (const e of branch) if (e.message?.role === "toolResult") Object.defineProperty(e.message, "content", { get() { throw Error("ambient scan"); } });
		for (const filter of ["", "private-tool"]) for (const limit of [10, 50000]) {
			const args = { dialogue: "Orchid", handle: "", handles: [], grep: "private-pattern", tool: filter, range: "", offset: 0, limit };
			const qa = await exec({ dialogue: args.dialogue, tool: filter, limit: Math.min(limit, 1600) });
			const out = await exec(args);
			expect(out.isError).toBe(false);
			expect(out.content[0].text).toStartWith("[Q&A only; grep not run.");
			expect(out.content[0].text).toEndWith("\n" + qa.content[0].text);
			expect(out.details).toEqual({ ...qa.details, dialogue: { ...qa.details.dialogue, skippedGrep: true } });
			expect(logs.at(-1)).toEqual([[], out.content[0].text.length, [], out.details.dialogue]);
			expect(JSON.stringify([out, logs])).not.toMatch(/private-tool|private-pattern|secret|unrelated/);
			expect(tool.renderResult(out, {}, { fg: (_: string, t: string) => t }).render(60)[0]).toContain("grep not run");
		}
		const miss = await exec({ dialogue: "absent", grep: "depth" });
		expect(miss.details).toMatchObject({ handles: [], resolved: 0, dialogue: { skippedGrep: true, candidates: 0 } });
		expect(miss.content[0].text).toContain("No candidate.");
		for (const extra of [{ offset: -1 }, { offset: 1 }, { grep: "a".repeat(257) }, { range: "1" }, { notes: "x" }, { requests: "x" }, { image: 1 }]) {
			expect((await exec({ dialogue: "Orchid", grep: "depth", ...extra })).isError).toBe(true);
		}
		expect(logs).toHaveLength(9);
	});

	test("a matching tool name is redundant, not a way to select an ambiguous, edited or missing output", async () => {
		const { exec, branch, logs } = fixture();
		const filtered = { ...mixed, tool: " read " };
		expect(await exec(filtered)).toEqual(await exec(mixed));
		expect((await exec({ ...filtered, tool: "bash" })).isError).toBe(true);
		branch.push(result("r", "other", "another depth"));
		expect((await exec(filtered)).isError).toBe(true);
		branch.pop();
		branch.push({ type: "context_edit", targetId: "r", replacement: { content: "redacted" } });
		expect((await exec(filtered)).isError).toBe(true);
		expect(logs).toHaveLength(2);
	});

	test("no broad grep, raw output, foreign edit, uncertain target, extra channel, parent fallback or ambiguous paging", async () => {
		const { exec, branch, logs } = fixture();
		for (const other of [{ handle: "", range: "1-2" }, { handle: "0000000000" }, { handles: [handleFor("other")] }, { grep: " " }, { grep: "a".repeat(257) },
			{ notes: "notes" }, { requests: "earlier" }, { range: "1-2" }, { tool: "bash" }, { offset: 1 }]) {
			const out = await exec({ ...mixed, ...other });
			expect(out.isError).toBe(true);
			expect(out.content[0].text).toContain("Conflicting searches");
			expect(out.content[0].text).not.toMatch(/Orchid|depth|secret/);
		}
		branch.push({ type: "context_edit", targetId: "r", replacement: { content: "redacted" } });
		expect((await exec(mixed)).isError).toBe(true);
		branch.pop();
		branch.push(result("r", "other", "depth=ambiguous"));
		expect((await exec(mixed)).isError).toBe(true);
		expect(logs).toEqual([]);
	});
});

async function resolveStandalone(branch: Any[], args: Any) {
	let tool: Any;
	registerRecallTool({ registerTool: (t: Any) => tool = t } as Any, { onRecall() {} });
	return tool.execute("id", args, undefined, undefined, { sessionManager: { getBranch: () => branch } });
}

test("targeted recall skips unrelated bodies and labels but never caches content, call metadata or branch membership", () => {
	const { branch } = fixture();
	const all = branchOutputs(branch);
	const other = branch[6];
	Object.defineProperty(other.message, "content", { get: () => { throw Error("read unrelated content"); } });
	Object.defineProperty(branch[5].message.content[0], "arguments", { get: () => { throw Error("read unrelated label"); } });
	expect(branchOutputs(branch, new Set([h]))).toEqual([all[0]]);
	const r = branch[3];
	r.message.content = "depth=28";
	branch[2].message.content[0].arguments.path = "updated";
	expect(resolveHandlesInBranch(branch, [h]).items[0]).toMatchObject({ text: "depth=28", label: "read updated" });
	expect(resolveHandlesInBranch(branch.slice(4), [h]).items[0].text).toBeNull();
	r.id = "changed";
	expect(resolveHandlesInBranch(branch, [h]).items[0].text).toBeNull();
	expect(resolveHandlesInBranch(branch, [handleFor("changed")]).items[0].text).toBe("depth=28");
});

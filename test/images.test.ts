import { describe, expect, test } from "bun:test";
import { imageView, IMAGE_VIEW_BYTES, recallImage } from "../src/images.ts";
import { applyLazyLens } from "../src/lens.ts";
import { handleFor } from "../src/placeholder.ts";
import { registerRecallTool, recalledHandlesFromBranch } from "../src/recall.ts";
import { Zip } from "../src/run.ts";
import { A, R, U, fakeCtx, fakePi, flat, startZip, type Any } from "./helpers.ts";

const image = (bytes: number, key = "A") => ({ type: "image", mimeType: "image/png", data: key.repeat(bytes) });
const text = (text: string) => ({ type: "text", text });
const result = (id: string, content: Any[]) => {
	const e: Any = R(id, `call-${id}`, 0);
	e.messages[0].content = content;
	return e;
};
const bytes = (x: Any) => Buffer.byteLength(JSON.stringify(x));
const origin = (entries: Any[]) => entries.map(e => e.sourceEntry);
function sample() {
	const sizes = [4323992, 839388, 1188336, 4248208];
	const plots = sizes.map((n, i) => result(`r${i}`, [text(`plot ${i}`), image(n, "ABCD"[i])]));
	const entries = [U("u", "Inspect"), A("a", plots.map(p => p.messages[0].toolCallId), true), ...plots, A("end"), U("u2", "Next")];
	return { entries, branch: origin(entries), messages: flat(entries) };
}
function rig(branch: Any[]) {
	let tool: Any;
	const calls: Any[] = [];
	registerRecallTool({ registerTool: (t: Any) => tool = t } as Any, { onRecall: (...args) => calls.push(args) });
	const exec = (args: Any, input = ["text", "image"]) => tool.execute("tc", args, null, null, {
		model: { input }, sessionManager: { getBranch: () => branch, getHeader: () => { if (args.image) throw Error("no ancestors"); return {}; } },
	});
	return { tool, calls, exec };
}

describe("multimodal HTTP budget is not the context window", () => {
	test("four retained images: one marker, same text, order and pairing, no mutation or base64 in markers", async () => {
		const { messages, branch } = sample();
		messages.unshift({ role: "system", content: "guard", toolsAdded: [{ name: "capture" }] });
		const original = messages[3];
		const view = imageView(messages, () => branch)!;
		expect(view.deferred).toBe(1);
		expect(view.before).toBeGreaterThan(10 * 1024 ** 2);
		expect(view.after).toBeLessThan(IMAGE_VIEW_BYTES);
		expect(bytes(view.messages)).toBe(view.after);
		for (const [i, m] of messages.entries()) if (i !== 3) expect(view.messages[i] === m).toBe(true);
		const m = view.messages[3];
		expect(m.content[0] === original.content[0]).toBe(true);
		expect(m.toolCallId).toBe(original.toolCallId);
		expect(original.content[1].type).toBe("image");
		expect(m.content[1].text.length).toBeLessThan(200);
		const args = JSON.parse(m.content[1].text.match(/zip_recall\((\{.*?\})\)/)[1]);
		expect(args).toEqual({ handle: handleFor("r0"), image: 1 });
		expect(imageView(view.messages, () => branch)).toBeNull();
		expect(imageView(messages, () => branch)?.messages[3].content).toEqual(m.content);
		const { exec } = rig(branch);
		const recalled = await exec(args);
		expect(recalled.content[1].data === original.content[1].data).toBe(true);
		const r = result("new", recalled.content);
		r.messages[0].toolName = "zip_recall";
		const next = imageView([...messages, r.messages[0]], () => [...branch, r.sourceEntry])!;
		expect(next.after).toBeLessThan(IMAGE_VIEW_BYTES);
		expect(next.messages.at(-1) === r.messages[0]).toBe(true);
		expect(next.deferred).toBe(2); // the two smaller plots still fit
	});

	test("counts UTF-8, system text and user images but edits only individual tool image parts", () => {
		const entry = result("one", [image(4200000), text("caption"), image(1800000, "B"), text("footer")]);
		const user = { role: "user", content: [image(1000000), text("\u6587".repeat(350000))] };
		const system = { role: "system", content: "x".repeat(50000) };
		const view = imageView([system, entry.messages[0], user], () => origin([entry]))!;
		expect(view.messages[0] === system).toBe(true);
		expect(view.messages[2] === user).toBe(true);
		expect(view.messages[1].content[0].text).toContain('"image":1');
		for (const i of [1, 2, 3]) expect(view.messages[1].content[i] === entry.messages[0].content[i]).toBe(true);
		expect(imageView([{ role: "user", content: [image(8500000)] }], () => [])).toBeNull();
		expect(imageView([entry.messages[0], { role: "user", content: [image(8500000)] }], () => origin([entry]))).toBeNull();
	});

	test("a small transcript never reads history; a mixed caption cannot be silently stripped by the text lens", () => {
		const p = result("p", [text("same line\n".repeat(3000)), image(512)]);
		p.messages[0].details = { data: "x".repeat(8500000) };
		expect(imageView(p.messages, () => { throw Error("read branch"); })).toBeNull();
		expect(applyLazyLens(p.messages, { room: 2000, branch: origin([p]) })).toBeNull();
	});

	test("no ambiguous, omitted, edited, mismatched or foreign image is substituted", () => {
		const p = result("p", [image(8100000)]), b = p.sourceEntry;
		for (const branch of [[], [b, b], [b, { ...b, id: "dup" }], [b, result("p", [text("collision")]).sourceEntry],
			[b, { type: "context_edit", targetId: b.id, replacement: null }], [b, { type: "context_edit", targetId: b.id, replacement: { content: [text("edited")] } }]]) {
			expect(imageView(p.messages, () => branch)).toBeNull();
		}
		expect(imageView([...p.messages, ...p.messages], () => [b])).toBeNull();
		expect(imageView([{ ...b.message, content: [image(8100000, "B")] }], () => [b])).toBeNull();
		expect(imageView([{ ...b.message, toolName: "other" }], () => [b])).toBeNull();
	});

	test("one notice and one anonymous peak record per run; disabled, text-only and hidden tool paths are no-ops", async () => {
		for (const mode of ["on", "off", "file", "reread", "text", "quiet", "hidden"]) {
			const { messages, branch, entries } = sample();
			const { ctx, notes } = fakeCtx(entries, { branch });
			const { pi, appended } = fakePi({ getActiveTools: () => mode === "hidden" ? ["read"] : ["zip_recall"] });
			const zip = new Zip(pi);
			zip.sessionStart(ctx);
			zip.off = mode === "off";
			zip.quiet = mode === "quiet";
			if (mode === "file" || mode === "reread") zip.recallMode = mode;
			if (mode === "text") ctx.model.input = ["text"];
			await startZip(zip, ctx);
			const enabled = mode === "on" || mode === "quiet";
			for (let i = 0; i < 2; i++) {
				const out = await zip.context({ messages }, ctx);
				expect(!!out).toBe(enabled);
				if (out) expect(bytes(out.messages)).toBeLessThan(IMAGE_VIEW_BYTES);
			}
			zip.agentEnd();
			const records = appended.filter(e => e.customType === "pi-zip/image-budget");
			expect(records.length).toBe(enabled ? 1 : 0);
			if (enabled) expect(records[0].data).toEqual({ deferred: 1, before: expect.any(Number), after: expect.any(Number) });
			expect(notes.filter(n => n.includes("byte limit")).length).toBe(mode === "on" ? 1 : 0);
			zip.shutdown();
		}
	});
});

describe("explicit image recall", () => {
	const handle = handleFor("r");
	test("1-based among images; independent of text recall, current branch only, no image bytes in metadata", async () => {
		const b = result("r", [text("caption"), image(256), text("footer"), image(1024, "B")]).sourceEntry;
		const branch = [b, { type: "compaction", summary: "old" }];
		const { exec, calls, tool } = rig(branch);
		const arg = { handle, image: 2 };
		const reply = await exec(arg);
		expect(reply.content[1]).toEqual(image(1024, "B"));
		expect(reply.content[1] === b.message.content[3]).toBe(false);
		expect(reply.details).toMatchObject({ image: 2, preview: false, handles: [handle] });
		expect(JSON.stringify([calls, reply.details])).not.toContain("BBBB");
		expect(calls.length).toBe(1);
		expect(tool.renderCall(arg, { fg: (_: string, s: string) => s }, {}).render(80)[0]).toContain("image 2");
		const plain = await exec({ handle, image: 0 });
		expect(plain.content).toHaveLength(1);
		expect(plain.content[0].text).toContain("caption\nfooter");
		branch.pop(); branch.pop();
		expect((await exec(arg)).isError).toBe(true);
	});

	test("a single oversized image returns an explicitly tagged preview, never a self-deferring copy", async () => {
		// Valid 1x1 PNG plus padding, exercising Pi's own resize path offline.
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
		const data = Buffer.concat([png, Buffer.alloc(6 * 1024 ** 2)]).toString("base64");
		const p = result("r", [{ ...image(0), data }]);
		const branch = origin([p]);
		expect(imageView(p.messages, () => branch)?.messages[0].content[0].text).toContain("preview");
		const { exec } = rig(branch);
		const r = await exec({ handle, image: 1 });
		expect(r.isError).toBe(false);
		expect(r.details.preview).toBe(true);
		expect(r.content[0].text).toContain("resized preview");
		expect(r.content[1].data.length).toBeLessThan(1024);
		expect(branch[0].message.content[0].data === data).toBe(true);
		await expect(recallImage(branch, handle, 1, [{ role: "user", content: [image(8100000)] }])).rejects.toThrow("No room");
	});

	test("no lookup credit on missing, mixed, invalid, ambiguous, edited or unsupported requests", async () => {
		const b = result("r", [image(256)]).sourceEntry;
		const args = { handle, image: 1 };
		const call = { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "zip_recall", arguments: args }] } };
		const branch = [b, call];
		const { exec, calls } = rig(branch);
		for (const invalid of [{ handle: "unknown" }, { image: -1 }, { image: 1.5 }, { image: 2 }, { grep: "x" }, { handles: [handle] },
			{ range: "1" }, { offset: 1 }, { tool: "read" }, { limit: 100 }, { requests: "x" }, { notes: "x" }, { dialogue: "x" }]) {
			expect((await exec({ ...args, ...invalid })).isError).toBe(true);
		}
		expect((await exec(args, ["text"])).isError).toBe(true);
		for (const extra of [b, { type: "context_edit", targetId: b.id, replacement: null }]) {
			branch.push(extra);
			expect((await exec(args)).isError).toBe(true);
			branch.pop();
		}
		expect(calls).toEqual([]);
		expect(recalledHandlesFromBranch(branch).size).toBe(0);
		branch.push({ type: "message", message: { role: "toolResult", toolName: "zip_recall", ...await exec(args) } });
		expect([...recalledHandlesFromBranch(branch)]).toEqual([handle]);
	});
});

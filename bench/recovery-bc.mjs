// Optional Node adapter pinned to billion-context@0.1.219. Use only via recovery.ts:
// it supplies synthetic messages, a private HOME and a separate sessions/temp dir.
// Exercise the actual proxy tool handler, not core.search (summary-only in this version).
import { readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const root = process.argv[2];
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
assert.equal(version, "0.1.219", "adapter is pinned to 0.1.219");
const load = id => import(pathToFileURL(join(root, "dist", "chunks", `bili-${id}.js`)).href);
const kernel = await load("GMQIBOHH"), api = await load("74GWUQYD"), sessions = await load("Z22UTLRN");
const config = kernel.loadOptions().kernelConfig;
const { batches, queries, narrative } = JSON.parse(readFileSync(0, "utf8"));
const core = kernel.createCore(), session = sessions.createSession("recovery");
const messages = batches.flat();
const ctx = { config, session, core, messages, log: () => {} };
const call = (tool, args) => api.executeAnthropicProxyTool(tool, args, ctx);
// Keep a neutral, unscored tail so BC's default protected recent zone stays intact.
const tail = Array.from({ length: 8 }, (_, i) => ({ id: `tail${i}`, role: i % 2 ? "assistant" : "user", contentType: "text", text: "... ".repeat(1000) }));
let end = 0, visible;
if (Array.isArray(narrative)) assert.equal(narrative.length, batches.length);
for (const [i, batch] of batches.entries()) {
	end += batch.length;
	ctx.messages = [...messages.slice(0, end), ...tail];
	const turn = core.processTurn({ config, state: session.state, messages: ctx.messages });
	session.state = turn.state;
	const refs = session.state.messageRefs.byRaw;
	const summary = Array.isArray(narrative) ? narrative[i] : narrative;
	const args = { topic: "Measurements", content: [{ startRef: refs[batch[0].id], endRef: refs[batch.at(-1).id], summary }] };
	const receipt = call("compress", args);
	assert.equal(receipt.blocksCreated, 1, receipt.text);
}
visible = core.processTurn({ config, state: session.state, messages: ctx.messages });
session.state = visible.state;
assert.equal(session.blockContents.size, batches.length);
assert.equal(session.state.blocks.filter(b => b.active).length, batches.length);
const covered = new Set(session.state.blocks.flatMap(b => b.effectiveMessageIds));
assert.equal(covered.size, messages.length);
assert.ok(messages.every(m => covered.has(m.id)));
// BC retains its first user message as an anchor. Include it in the scored view.
assert.equal(visible.messages.filter(kernel.isRenderedSummaryMessage).length, batches.length);
assert.ok(visible.messages.every(m => !covered.has(m.id) || m.id === messages[0].id), "unexpected live history");
const view = visible.messages.filter(m => !m.id.startsWith("tail")).map(m => m.text).join("\n");
function search(query, limit) {
	const result = call("search_context", limit ? { query, limit } : { query });
	assert.equal(result.outcome, "success", result.text);
	return result.text;
}
const searches = queries.map(q => search(q));
const expanded = queries.map(q => search(q, batches.length));
// Materialize blocks only to audit recoverability. Not shown to the one-search reader.
const originals = {};
for (const { blockId } of session.state.blocks) {
	const result = call("decompress", { blockId, full: true });
	assert.equal(result.outcome, "success", result.text);
	const file = /written to: (.+)\n/.exec(result.text)?.[1];
	if (file) {
		assert.ok(realpathSync(file).startsWith(realpathSync(process.env.TMPDIR) + sep));
		originals[blockId] = readFileSync(file, "utf8");
	} else originals[blockId] = result.text;
}
process.stdout.write(JSON.stringify({ version, view, searches, expanded, originals }));

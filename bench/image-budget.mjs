// Offline: exercise actual Pi projection, extension loader, tool dispatch and
// model-visible bytes. No credentials, session files, image I/O or network.
// PI_OFFLINE=1 node bench/image-budget.mjs [path/to/src/index.ts]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';

const dir = mkdtempSync(join(tmpdir(), 'pi-zip-images-'));
process.env.PI_ZIP_CACHE_STATS = join(dir, 'stats.json');
process.env.XDG_CACHE_HOME = dir;
const entry = resolve(process.argv[2] ?? 'src/index.ts');
let session;
try {
	const faux = fauxProvider();
	const modelRuntime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
	const opts = { cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }) };
	const resourceLoader = new DefaultResourceLoader({
		...opts, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalExtensionPaths: [entry], extensionFactories: [pi => pi.registerProvider(faux.provider)],
	});
	await resourceLoader.reload();
	const sm = SessionManager.inMemory(dir);
	const sizes = [4323992, 839388, 1188336, 4248208];
	const calls = sizes.map((_, i) => fauxToolCall('capture', { frame: i }));
	sm.appendMessage({ role: 'user', content: 'Capture four plots.', timestamp: Date.now() });
	sm.appendMessage(fauxAssistantMessage(calls, { stopReason: 'toolUse' }));
	const images = sizes.map((n, i) => ({ type: 'image', mimeType: 'image/png', data: 'ABCD'[i].repeat(n) }));
	for (const [i, c] of calls.entries()) sm.appendMessage({ role: 'toolResult', toolName: 'capture', toolCallId: c.id, isError: false,
		content: [{ type: 'text', text: `plot ${i}` }, images[i]], timestamp: Date.now() });
	sm.appendMessage(fauxAssistantMessage('Finished.'));
	({ session } = await createAgentSession({ ...opts, modelRuntime, model: faux.getModel(), resourceLoader, sessionManager: sm, tools: ['zip_recall'] }));
	const errors = [], bytes = [];
	await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { notify() {} } });
	const inspect = ctx => {
		const n = Buffer.byteLength(JSON.stringify(ctx.messages));
		bytes.push(n);
		assert(n < 8 * 1024 ** 2);
		return ctx.messages.filter(m => m.role === 'toolResult');
	};
	faux.setResponses([ctx => {
		const results = inspect(ctx);
		assert.equal(results.length, 4);
		assert.equal(results[0].content[0].text, 'plot 0');
		const marker = results[0].content[1].text;
		assert.equal(results[3].content[1].data === images[3].data, true);
		const args = JSON.parse(marker.match(/zip_recall\((\{.*?\})\)/)[1]);
		return fauxAssistantMessage([fauxToolCall('zip_recall', args)], { stopReason: 'toolUse' });
	}, ctx => {
		const last = inspect(ctx).at(-1);
		assert.equal(last.toolName, 'zip_recall');
		assert.equal(last.content[1]?.data === images[0].data, true);
		return fauxAssistantMessage('Found it.');
	}]);
	await session.prompt('Inspect the first plot again.');
	assert.deepEqual(errors, []);
	const final = session.messages.filter(m => m.role === 'assistant').at(-1);
	assert.equal(final.stopReason, 'stop', final.errorMessage?.slice(0, 200));
	assert.equal(bytes.length, 2);
	assert.equal(sm.getEntries().filter(e => e.customType === 'pi-zip/image-budget').length, 1);
	assert.equal(sm.getEntries().filter(e => e.type === 'context_edit').length, 0);
	assert.equal(sm.getBranch().filter(e => e.message?.toolName === 'capture' && e.message.content[1].type === 'image').length, 4);
	console.log(JSON.stringify({ pi: VERSION, imageBytes: sizes.reduce((a,b) => a+b), requestBytes: bytes, restored: true, persistedImageEdits: 0 }));
} finally {
	session?.dispose();
	rmSync(dir, { recursive: true, force: true });
}

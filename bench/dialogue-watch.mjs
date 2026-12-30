// Offline smoke against Pi's actual loader, streaming JSON parser, agent loop,
// extension runner and cancellation path. No API requests or user session data.
// PI_OFFLINE=1 node bench/dialogue-watch.mjs [path/to/src/index.ts]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, VERSION } from '@earendil-works/pi-coding-agent';
import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux';

const dir = mkdtempSync(join(tmpdir(), 'pi-zip-stream-'));
const entry = resolve(process.argv[2] ?? 'src/index.ts');
let session;
try {
	const faux = fauxProvider({ tokensPerSecond: 16000, tokenSize: { min: 16, max: 16 } });
	const modelRuntime = await ModelRuntime.create({ authPath: join(dir, 'auth.json'), modelsPath: null, refreshOnCreate: false });
	const opts = { cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }) };
	const resourceLoader = new DefaultResourceLoader({
		...opts, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalExtensionPaths: [entry], extensionFactories: [pi => pi.registerProvider(faux.provider)],
	});
	await resourceLoader.reload();
	const sm = SessionManager.inMemory(dir);
	({ session } = await createAgentSession({ ...opts, modelRuntime, model: faux.getModel(), resourceLoader, sessionManager: sm, tools: ['zip_recall'] }));
	const errors = [], events = [], warnings = [];
	await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: { notify: (msg, level) => { if (level === 'warning') warnings.push(msg); }, onTerminalInput: () => () => {} } });
	assert.ok(session.getActiveToolNames().includes('zip_recall'));
	const lengths = [];
	session.subscribe(e => {
		if (e.type === 'message_update') {
			const d = e.assistantMessageEvent;
			if (d.type === 'toolcall_delta') lengths.push(e.message.content[d.contentIndex].arguments.dialogue?.length ?? 0);
		} else if (e.type === 'tool_execution_start') events.push(e.toolName);
	});
	const call = dialogue => fauxAssistantMessage([fauxToolCall('zip_recall', { dialogue })], { stopReason: 'toolUse' });
	const query = 'Cantor ' + 'capacity|'.repeat(1700);
	faux.setResponses([call(query), fauxAssistantMessage('unexpected continuation')]);
	await session.prompt('Look up the old result.');
	const records = sm.getEntries().filter(e => e.customType === 'pi-zip/dialogue-stop');
	const last = session.messages.filter(m => m.role === 'assistant').at(-1);
	console.log(JSON.stringify({ pi: VERSION, stop: last?.stopReason, records: records.map(r => r.data), deltas: lengths.length, lastUnits: lengths.at(-1), warnings: warnings.length, events: events.length, errors }));
	assert.equal(last?.stopReason, 'aborted');
	assert.equal(records.length, 1);
	assert.equal(records[0].data.aborted, true);
	assert.ok(records[0].data.units >= 1152 && records[0].data.units < 1800);
	assert.equal(warnings.filter(w => w.includes('repeating')).length, 1);
	assert.deepEqual(events, []);
	assert.equal(faux.state.callCount, 1);
	faux.setResponses([call('Cantor queue'), fauxAssistantMessage('done')]);
	await session.prompt('Continue.');
	assert.deepEqual(events, ['zip_recall']);
	assert.equal(faux.state.callCount, 3);
	assert.equal(session.messages.at(-1).stopReason, 'stop');
	assert.deepEqual(errors, []);
	console.log('Aborted a growing query before execution; next ordinary recall and final answer OK.');
} finally {
	session?.dispose();
	rmSync(dir, { recursive: true, force: true });
}

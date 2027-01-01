// Offline smoke against Pi's actual loader, streaming JSON parser, agent loop,
// extension runner and cancellation path. No API requests or user session data.
// PI_OFFLINE=1 node bench/dialogue-watch.mjs [path/to/src/index.ts]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
	({ session } = await createAgentSession({ ...opts, modelRuntime, model: faux.getModel(), resourceLoader, sessionManager: sm, tools: ['zip_recall', 'read'] }));
	const errors = [], events = [], notices = [], listeners = new Set();
	await session.bindExtensions({ mode: 'tui', onError: e => errors.push(e.error), uiContext: {
		notify: (msg, level) => notices.push({ msg, level }),
		onTerminalInput: fn => { listeners.add(fn); return () => listeners.delete(fn); },
	} });
	assert.ok(session.getActiveToolNames().includes('zip_recall'));
	let interrupt = false, veto = false;
	const lengths = [], baseline = listeners.size;
	session.subscribe(e => {
		if (e.type === 'message_update') {
			const d = e.assistantMessageEvent;
			if (d.type === 'toolcall_delta') {
				lengths.push(e.message.content[d.contentIndex].arguments.dialogue?.length ?? 0);
				if (interrupt) { interrupt = false; void session.abort(); }
				if (veto && listeners.size > baseline) {
					veto = false;
					for (const fn of listeners) fn('\x1b');
				}
			}
		} else if (e.type === 'tool_execution_start') events.push(e.toolName);
	});
	const call = dialogue => fauxAssistantMessage([fauxToolCall('zip_recall', { dialogue })], { stopReason: 'toolUse' });
	const query = 'Cantor ' + 'capacity|'.repeat(1700);
	const stops = () => sm.getEntries().filter(e => e.customType === 'pi-zip/dialogue-stop');
	const resumes = () => sm.getEntries().filter(e => e.customType === 'pi-zip/dialogue-resume');
	const end = () => session.messages.filter(m => m.role === 'assistant').at(-1)?.stopReason;
	const unexpected = fauxAssistantMessage('unexpected continuation');
	faux.setResponses([call(query), call('Cantor queue'), fauxAssistantMessage('done')]);
	await session.prompt('Look up the old result.');
	console.log(JSON.stringify({ pi: VERSION, end: end(), stops: stops().map(r => r.data), resumes: resumes().length, events, errors }));
	assert.equal(end(), 'stop');
	assert.equal(stops().length, 1);
	assert.equal(stops()[0].data.aborted, true);
	assert.ok(stops()[0].data.units >= 1152 && stops()[0].data.units < 1800);
	assert.ok(lengths.at(-1) < 256);
	assert.equal(resumes().length, 1);
	assert.equal(resumes()[0].type, 'custom_message');
	assert.equal(resumes()[0].details.stop, stops()[0].id);
	assert.equal(session.messages.filter(m => m.role === 'user').length, 1);
	assert.equal(notices.filter(n => n.msg.includes('Resuming once')).length, 1);
	assert.equal(listeners.size, baseline);
	assert.deepEqual(events, ['zip_recall']);
	assert.equal(faux.state.callCount, 3);

	// A different prompt gets one chance, even if the recovery starts a
	// new agent run and executes an ordinary tool before looping again.
	faux.setResponses([call(query), call('Clary'), call(query), unexpected]);
	await session.prompt('Another lookup.');
	assert.equal(end(), 'aborted');
	assert.equal(stops().length, 3);
	assert.equal(resumes().length, 2);
	assert.equal(notices.filter(n => n.level === 'warning' && n.msg.includes('No automatic retry')).length, 1);
	assert.equal(faux.state.callCount, 6);

	// Simulate a manual abort, then Esc while acknowledging a watch abort.
	for (const during of [false, true]) {
		interrupt = !during;
		veto = during;
		faux.setResponses([call(query), unexpected]);
		await session.prompt('Interrupted lookup.');
		assert.equal(end(), 'aborted');
		assert.equal(veto, false);
		assert.equal(stops().length, during ? 4 : 3);
		assert.equal(resumes().length, 2);
		assert.equal(listeners.size, baseline);
	}
	assert.deepEqual(events, ['zip_recall', 'zip_recall']);
	assert.equal(faux.state.callCount, 8);
	// A later incident after real work on the same prompt gets another chance.
	// The only reads are of this temporary fixture; no user files or shell.
	writeFileSync(join(dir, 'fixture.txt'), 'row\n'.repeat(10));
	const steps = Array.from({ length: 8 }, (_, i) => fauxAssistantMessage([
		fauxToolCall('read', { path: 'fixture.txt', offset: i + 1, limit: 1 }),
	], { stopReason: 'toolUse' }));
	faux.setResponses([call(query), ...steps, call(query), fauxAssistantMessage('done')]);
	await session.prompt('Make progress between two lookups.');
	assert.equal(end(), 'stop');
	assert.deepEqual(events.slice(2), Array(8).fill('read'));
	assert.equal(stops().length, 6);
	assert.equal(resumes().length, 4);
	assert.equal(resumes().at(-1).details.stop, stops().at(-1).id);
	assert.equal(session.messages.filter(m => m.role === 'user').length, 5);
	assert.equal(listeners.size, baseline);
	assert.deepEqual(errors, []);
	console.log('PASS: bounded recovery renewed after progress; repeated failures, manual abort and Esc stayed stopped.');
} finally {
	session?.dispose();
	rmSync(dir, { recursive: true, force: true });
}

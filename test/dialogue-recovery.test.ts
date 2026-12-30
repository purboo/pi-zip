import { describe, expect, test } from 'bun:test';
import { DialogueRecovery, DialogueWatch } from '../src/dialogue-watch.ts';
import type { Any } from '../src/util.ts';

const STOP = 'pi-zip/dialogue-stop', RESUME = 'pi-zip/dialogue-resume';
const stopped = { units: 1300, aborted: true };
function rig() {
	const r = new DialogueRecovery();
	const branch: Any[] = [];
	let id = 0;
	const append = (e: Any) => branch.push({ parentId: branch.at(-1)?.id ?? null, id: String(++id), ...e });
	const user = () => append({ type: 'message', message: { role: 'user', content: 'Original-private-prompt' } });
	user();
	const sent: Any[] = [], notices: Any[] = [], listeners = new Set<(data: string) => unknown>();
	const ctx: Any = {
		mode: 'tui', isIdle: () => true, hasPendingMessages: () => false,
		ui: {
			notify: (...args: Any[]) => notices.push(args),
			onTerminalInput(fn: (data: string) => unknown) { listeners.add(fn); return () => listeners.delete(fn); },
		},
		sessionManager: {
			getSessionId: () => 's1', getBranch: () => branch, getLeafId: () => branch.at(-1)?.id, getLeafEntry: () => branch.at(-1),
		},
	};
	const pi: Any = {
		appendEntry: (customType: string, data: Any) => append({ type: 'custom', customType, data }),
		sendMessage: (msg: Any, opts: Any) => { sent.push({ msg, opts }); append({ type: 'custom_message', ...msg }); },
		sendUserMessage: () => { throw Error('never impersonate the user'); },
	};
	const arm = () => r.arm(ctx, 'c1');
	const response = () => append({ type: 'message', message: { role: 'assistant', stopReason: 'aborted', content: [
		{ type: 'toolCall', name: 'zip_recall', id: 'c1', arguments: { dialogue: 'Private-search-phrase'.repeat(80) } },
	] } });
	const end = () => r.end(pi, ctx, stopped);
	const settle = (aborted = true, active = true) => r.settled(pi, ctx, aborted, active);
	const loop = () => { arm(); response(); end(); settle(); };
	return { r, ctx, pi, listeners, notices, sent, branch, append, user, arm, response, end, settle, loop };
}
type Rig = ReturnType<typeof rig>;

describe('one automatic dialogue continuation', () => {
	test('a host ignoring the watch followed by an unrelated abort cannot arm a retry', () => {
		for (const acknowledge of [true, false]) {
			const w = new DialogueWatch(), c = new AbortController();
			const ctx: Any = { mode: 'tui', signal: c.signal, isIdle: () => false, hasPendingMessages: () => false, abort: () => { if (acknowledge) c.abort(); } };
			const delta = (n: number) => {
				const message: Any = { role: 'assistant', stopReason: 'pending', content: [{ type: 'toolCall', name: 'zip_recall', id: 'c1', arguments: { dialogue: 'abc'.repeat(n) } }] };
				return w.update({ type: 'message_update', message, assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, partial: message, delta: 'abc' } }, ctx);
			};
			expect(delta(400)).toBeUndefined();
			const call = delta(480);
			c.abort();
			expect(call).toBe(acknowledge ? 'c1' : undefined);
			expect(w.finish(true)).toEqual({ units: 1440, aborted: true });
		}
	});
	test('only the settled hook sends a fixed extension message with no raw query or user prompt', () => {
		const x = rig();
		x.arm(); x.response();
		x.append({ type: 'compaction' }); x.append({ type: 'context_edit' });
		x.pi.appendEntry('pi-zip/version', {});
		x.end();
		const marker = x.branch.at(-1);
		expect(marker).toMatchObject({ type: 'custom', customType: STOP, data: stopped });
		expect(x.sent).toHaveLength(0);
		x.settle(); x.settle();
		expect(x.sent).toHaveLength(1);
		expect(x.sent[0]).toMatchObject({ msg: { customType: RESUME, display: false, details: { stop: marker.id } }, opts: { triggerTurn: true } });
		expect(x.sent[0].msg.content).toContain('one short phrase');
		expect(JSON.stringify([x.sent, x.notices])).not.toMatch(/Private-search-phrase|Original-private-prompt/);
		expect(x.listeners.size).toBe(0);
	});
	test('tool steps, another extension, compaction and reload do not buy another retry; a new user message does', () => {
		const x = rig(); x.loop();
		x.append({ type: 'message', message: { role: 'toolResult' } });
		x.append({ type: 'custom_message', customType: 'elsewhere' }); x.append({ type: 'compaction' });
		x.loop();
		expect(x.sent).toHaveLength(1);
		expect(x.notices.at(-1)[1]).toBe('warning');
		const fresh = new DialogueRecovery();
		fresh.settled(x.pi, x.ctx, true, true); // no replay of a saved marker
		fresh.arm(x.ctx, 'c1'); x.response(); fresh.end(x.pi, x.ctx, stopped); fresh.settled(x.pi, x.ctx, true, true);
		expect(x.sent).toHaveLength(1);
		x.user(); x.loop();
		expect(x.sent).toHaveLength(2);
	});
	for (const [name, change] of Object.entries({
		'new session': (x: Rig) => { x.ctx.sessionManager.getSessionId = () => 's2'; },
		'changed branch': (x: Rig) => { x.branch.pop(); },
		'new user input': (x: Rig) => x.user(),
		'queue': (x: Rig) => { x.ctx.hasPendingMessages = () => true; },
		'busy session': (x: Rig) => { x.ctx.isIdle = () => false; },
		'no queue API': (x: Rig) => { x.ctx.hasPendingMessages = undefined; },
		'non-interactive host': (x: Rig) => { x.ctx.mode = 'rpc'; },
		'failed send': (x: Rig) => { x.pi.sendMessage = () => { throw Error('not available'); }; },
		'unrelated tool': (x: Rig) => { x.branch[1].message.content[0].name = 'edit'; },
		'different call': (x: Rig) => { x.branch[1].message.content[0].id = 'other'; },
		'multiple tools': (x: Rig) => { x.branch[1].message.content.push({ type: 'toolCall', name: 'write' }); },
		'completed response': (x: Rig) => { x.branch[1].message.stopReason = 'toolUse'; },
		'no originating user': (x: Rig) => { x.branch[0].message.role = 'custom'; },
		'cancelled': (x: Rig) => x.r.cancel(),
		'Esc': (x: Rig) => { for (const fn of x.listeners) expect(fn('\x1b')).toBeUndefined(); },
		'pi-zip paused': (x: Rig) => x.settle(true, false),
		'normal settle': (x: Rig) => x.settle(false),
	})) test(`do not resume: ${name}`, () => {
		const x = rig(); x.arm(); x.response(); x.end(); change(x); x.settle();
		expect(x.sent).toHaveLength(0);
		expect(x.listeners.size).toBe(0);
	});
	test('intervening turns, failed marker writes and missing acknowledgements fail closed', () => {
		for (const which of ['moved', 'toolResult', 'write', 'ignored', 'manual', 'typing', 'failed']) {
			const x = rig();
			if (which !== 'manual') x.arm();
			if (which === 'moved') x.user();
			x.response();
			if (which === 'toolResult') x.append({ type: 'message', message: { role: 'toolResult' } });
			if (which === 'write') x.pi.appendEntry = () => { throw Error('disk'); };
			if (which === 'ignored') x.pi.appendEntry = () => {};
			if (which === 'typing') for (const fn of x.listeners) fn('hello');
			x.r.end(x.pi, x.ctx, { units: 1800, aborted: which !== 'failed' }); x.settle();
			expect(x.sent).toHaveLength(0);
			expect(x.listeners.size).toBe(0);
		}
	});
});

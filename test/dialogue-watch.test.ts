import { describe, expect, test } from 'bun:test';
import { DialogueWatch } from '../src/dialogue-watch.ts';
import { registerRecallTool } from '../src/recall.ts';
import type { Any } from '../src/util.ts';

function rig() {
	const watch = new DialogueWatch();
	const controller = new AbortController();
	let stops = 0;
	const ctx: Any = { mode: 'tui', signal: controller.signal, abort: () => { stops++; }, isIdle: () => false, hasPendingMessages: () => false };
	const delta = (dialogue: string, options: Any = {}) => {
		const c = { type: 'toolCall', id: 'a', name: 'zip_recall', arguments: { dialogue }, ...options.call };
		const m = { role: 'assistant', stopReason: 'pending', content: [c, ...(options.other ?? [])], ...options.message };
		const update: Any = { type: 'toolcall_delta', contentIndex: 0, delta: 'abc', partial: m, ...options.update };
		watch.update({ type: 'message_update', message: m as Any, assistantMessageEvent: update }, ctx);
		return stops;
	};
	return { watch, ctx, delta };
}
const repeat = (length: number) => 'capacity|'.repeat(Math.ceil(length / 9)).slice(0, length);
const distinct = Array.from({ length: 500 }, (_, n) => `batch-${n}`).join(' ');

describe('runaway dialogue argument generation', () => {
	test('requires two high-repetition samples on one growing call; no token counts, timeouts or retries', () => {
		const { watch, delta } = rig();
		for (const n of [255, 256, 1023, 1024, 1024, 1151]) expect(delta(repeat(n))).toBe(0);
		expect(delta(repeat(1152))).toBe(1);
		expect(delta(repeat(8000))).toBe(1);
		watch.newMessage();
		expect(delta(repeat(1200))).toBe(1);
		expect(delta(repeat(1600))).toBe(1);
		expect(watch.finish(true)).toEqual({ units: 1152, aborted: true });
		expect(watch.finish(false)).toBeUndefined();
		expect(delta(repeat(1500))).toBe(1);
		expect(delta(repeat(2000))).toBe(2);
		expect(watch.finish(false)).toEqual({ units: 2000, aborted: false });
	});
	test('a giant single snapshot, redelivery, or long non-repetitive text does not stop the turn', () => {
		const { watch, delta } = rig();
		const huge = repeat(201290);
		expect(delta(huge)).toBe(0);
		expect(delta(huge)).toBe(0);
		expect(delta(huge, { update: { type: 'toolcall_end' } })).toBe(0);
		watch.newMessage();
		for (let n = 0; n < distinct.length; n += 64) expect(delta(distinct.slice(0, n))).toBe(0);
		expect(watch.finish(true)).toBeUndefined();
	});
	test('no carry across a message, call, shrink or quiet sample', () => {
		const { watch, delta } = rig();
		expect(delta(repeat(1024))).toBe(0);
		watch.newMessage();
		expect(delta(repeat(1200))).toBe(0);
		expect(delta(repeat(1450), { call: { id: 'b' } })).toBe(0);
		expect(delta(repeat(1620))).toBe(0);
		expect(delta(repeat(400))).toBe(0);
		expect(delta(repeat(1900))).toBe(0);
		expect(delta(repeat(1900) + distinct)).toBe(0);
		expect(delta(repeat(1900) + distinct + repeat(1200))).toBe(0);
		expect(delta(repeat(1900) + distinct + repeat(1400))).toBe(1);
	});
	test('catches an endless phrase without separators, even after unrelated text', () => {
		const { delta } = rig();
		const prefix = distinct + '|topic|';
		const loop = '\u6570\u636e\u4e0a\u9650 '.repeat(3200);
		let n = 0;
		for (; n < loop.length; n += 8) if (delta(prefix + loop.slice(0, n))) break;
		expect(n).toBeLessThan(1536);
	});
	test('only a pending solitary zip_recall dialogue delta is eligible', () => {
		for (const opts of [
			{ update: { type: 'text_delta' } }, { update: { type: 'thinking_delta' } }, { update: { type: 'toolcall_end' } },
			{ update: { contentIndex: 2 } }, { update: { delta: '' } }, { update: { partial: { stopReason: 'stop' } } },
			{ message: { role: 'user' } }, { message: { stopReason: 'toolUse' } }, { call: { name: 'write' } },
			{ call: { name: 'bash' } }, { call: { id: '' } }, { call: { type: 'text' } }, { call: { arguments: { grep: repeat(1800) } } },
			{ other: [{ type: 'toolCall', name: 'edit' }] }, { other: [{ type: 'toolCall', name: 'zip_recall' }] },
		]) {
			const { delta } = rig();
			expect(delta(repeat(1300), opts)).toBe(0);
			expect(delta(repeat(2000), opts)).toBe(0);
		}
	});
	test('no abort on unattended, queued, idle, already cancelled or unsupported hosts', () => {
		for (const patch of [
			{ mode: 'rpc' }, { mode: 'print' }, { mode: 'json' }, { mode: undefined }, { isIdle: () => true },
			{ signal: undefined }, { signal: AbortSignal.abort() }, { isIdle: undefined }, { hasPendingMessages: undefined },
			{ hasPendingMessages: () => true }, { abort: undefined },
		]) {
			const { watch, ctx, delta } = rig();
			Object.assign(ctx, patch);
			delta(repeat(1024));
			expect(delta(repeat(1600))).toBe(0);
			expect(watch.finish(true)).toBeUndefined();
		}
	});
	test('the row distinguishes composition, queue and execution; full queries never flood the terminal', () => {
		let tool: Any;
		registerRecallTool({ registerTool: (t: Any) => { tool = t; } } as Any, { onRecall() {} });
		const show = (args: Any, state: Any, width = 100) => tool.renderCall(args, { fg: (_k: string, s: string) => s }, state).render(width)[0];
		const args = { dialogue: 'Clary'.repeat(3140) };
		const pending = { isPartial: true, argsComplete: false, executionStarted: false };
		expect(show(args, pending)).toContain('model composing dialogue (15700 chars)');
		expect(show(args, pending)).not.toContain('Clary');
		expect(show(args, { ...pending, argsComplete: true })).toContain('dialogue queued');
		expect(show(args, { ...pending, executionStarted: true })).toContain('dialogue searching');
		expect(show(args, { isPartial: false }, 30000).length).toBeLessThan(300);
		expect(show({ dialogue: 'Clary' }, { isPartial: false })).toContain('Clary');
		expect(show({ handle: 'abc' }, pending)).not.toContain('composing');
		for (const width of [1, 4, 8, 14, 28, 50]) expect(show(args, pending, width).length).toBeLessThanOrEqual(width);
	});
});

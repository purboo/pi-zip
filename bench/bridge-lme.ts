// Retrieval diagnostic, NOT an official LongMemEval answer score. No model calls or downloads.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { type Exchange, type Ranker, type Side, indexOfQuestion } from './bridge.ts';

type Msg = { role: Side; content: string; has_answer?: boolean };
type Item = { question_id: string; question_type: string; question: string; haystack_sessions: Msg[][] };
const [, , path, split, out] = process.argv;
if (!path || !['dev', 'test', 'all'].includes(split)) throw Error('usage: bun bench/bridge-lme.ts longmemeval_s_cleaned.json dev|test|all [metrics.json]');
const bytes = readFileSync(path);
assert.equal(createHash('sha256').update(bytes).digest('hex'), 'd6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442');
const items: Item[] = JSON.parse(bytes.toString('utf8'));
assert.equal(items.length, 500);
const modes: Ranker[] = ['user', 'assistant', 'together', 'max', 'user75', 'assistant75', 'cover'];
const eligible = items.filter(r => !r.question_id.endsWith('_abs'));
assert.equal(eligible.length, 470);
const ids = new Set(eligible.filter(r => createHash('sha256').update(r.question_id).digest()[0] < 51).map(r => r.question_id));
const selected = eligible.filter(r => split === 'all' || ids.has(r.question_id) === (split === 'dev'));
function evaluate(r: Item) {
	const rows: Exchange[] = [];
	const gold = new Set<number>();
	const roles = new Set<Side>();
	// Pair only immediate user -> assistant within a session. Never use session IDs (can leak gold).
	for (const session of r.haystack_sessions) {
		for (const [i, m] of session.entries()) {
			if (m.role !== 'assistant' || !i || session[i-1].role !== 'user') rows.push({ user: '', assistant: '' });
			rows[rows.length - 1][m.role] = m.content;
			if (m.has_answer) { gold.add(rows.length - 1); roles.add(m.role); }
		}
	}
	assert.ok(gold.size);
	const { rank } = indexOfQuestion(rows, r.question);
	const ranks = Object.fromEntries(modes.map(mode => {
		const ordered = rank(mode).map(x => x.idx);
		return [mode, [...gold].map(i => ordered.includes(i) ? ordered.indexOf(i) + 1 : 0)];
	}));
	return { id: r.question_id, type: r.question_type, roles: [...roles].sort().join('+'), length: rows.length, ranks };
}
const data = selected.map(evaluate);
if (out) writeFileSync(out, JSON.stringify(data) + '\n'); // per-item ranks only, no history or answer text
function report(key: string, items: typeof data) {
	console.log(key, items.length, 'questions. Per arm: any@1, any@3, all@3, all@5, mean recall@5 (%)');
	for (const mode of modes) {
		const rr: number[][] = items.map(x => x.ranks[mode]);
		const found = (k: number) => (n: number) => n > 0 && n <= k;
		console.log(mode, rr.filter(g => g.some(found(1))).length, rr.filter(g => g.some(found(3))).length,
			rr.filter(g => g.every(found(3))).length, rr.filter(g => g.every(found(5))).length,
			(100 * rr.reduce((n, g) => n + g.filter(found(5)).length / g.length, 0) / rr.length).toFixed(1));
	}
}
report(split, data);
for (const role of ['assistant', 'user']) report(role + '-label only', data.filter(x => x.roles === role));

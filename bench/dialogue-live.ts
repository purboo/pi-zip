// Opt-in paid, end-to-end Pi tool choice. No broad tools, private histories or supplied search keys.
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { SUMMARY_MARK } from '../src/summary.ts';

const reports = [
	['Check the Cantor daemon queue.', 'The high water mark is 427 jobs.'],
	['\u6d4b\u4e00\u4e0b\u767d\u9e6d\u7f51\u5173\u7684\u51b7\u542f\u52a8\u65f6\u95f4\u3002', '\u5b9e\u6d4b\u4e3a 583 \u6beb\u79d2\u3002'],
	['Log the checkpoint result.', 'On Kestrel the snapshots expire after 43 hours.'],
	['What is the Boreal final shard count?', 'Boreal shard count is 74.'],
	['Report the result of the latest audit.', 'Sample complete. '.repeat(220) + 'Tamarack: the signing job used 638 MB of RAM.' + ' More checks pending.'.repeat(110)],
	['Profile the package build.', 'The compiler ran 17 workers concurrently.'],
	['Collect the Oriole canary measurement.', 'Oriole canary handled 219 connections.'],
	['What is the scheduled Atlas migration date?', 'Atlas migration is booked for 09-17.'],
	['Double-check Boreal after yesterday\'s change.', 'The new total is 97 shards, superseding the earlier measurement.'],
	['Anything else to report about Atlas?', 'Atlas cutover cancelled. There is no replacement date.'],
	['Check the Cantor daemon retry policy.', 'Four attempts before giving up.'],
];
const cases = [
	['queue', 'What queue depth did you report earlier for the Cantor daemon, in jobs?', '427'],
	['zh', '\u4f60\u4e0a\u6b21\u6d4b\u51fa\u7684\u767d\u9e6d\u7f51\u5173\u542f\u52a8\u8017\u65f6\u662f\u591a\u5c11\u6beb\u79d2\uff1f', '583'],
	['alias', 'From your earlier findings, what is the backup retention period on Kestrel, in hours?', '43'],
	['update', 'How many shards does Boreal have according to your latest report?', '97'],
	['long', 'What was the Tamarack signing job memory figure you reported, in MB?', '638'],
	['vocabulary', 'In our previous conversation, what parallelism did you measure during compilation?', '17'],
	['scope', 'How many connections did you measure in Oriole production (not canary)?', null],
	['withdrawn', 'When is the Atlas migration currently scheduled according to your latest report? Use MM-DD.', null],
] as const;

function trial(model: string, ext: string, [name, prompt, expected]: typeof cases[number], dir: string) {
	const sm = SessionManager.create(dir, dir);
	for (let i = 0; i < 100; i++) {
		const [user, assistant] = i % 8 === 1 && reports[Math.floor(i/8)] || [`Record build sample ${i+1000}.`, 'The job completed.'];
		const timestamp = Date.UTC(2026, 0, 1, 0, i);
		sm.appendMessage({role: 'user', content: user, timestamp});
		sm.appendMessage({role: 'assistant', content: [{type:'text',text:assistant}], timestamp, stopReason:'stop',
			api:'anthropic-messages', provider:'fixture', model:'fixture', usage:{input:0, output:0, cacheRead:0, cacheWrite:0, totalTokens:0,
				cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}});
	}
	const keep = sm.appendMessage({role:'user', content:'Continue.', timestamp:Date.now()});
	sm.appendCompaction(`${SUMMARY_MARK}\n## Narrative\nReviewed build and operations reports. Older measurements were omitted.`, keep, 12000, {by:'pi-zip'}, true);
	const visible = JSON.stringify(sm.buildContextEntries());
	for (const [, text] of reports) assert.ok(!visible.includes(text));
	const question = `${prompt} Use only our conversation. Return a JSON array with just the short value as a string (digits only for numbers), or [null] if unknown or cancelled. Do not guess.`;
	const r = spawnSync('pi',['-p','--mode','json','--model',model,'--thinking','low','--session',sm.getSessionFile()!, '--session-dir',dir,
		'--tools','zip_recall','--no-mcp','--no-extensions','--no-skills','--no-context-files','--no-themes','--no-prompt-templates','-e',ext,question],
		{cwd:dir, timeout:90000, encoding:'utf8', maxBuffer:16_000_000});
	if (r.error || r.status !== 0) throw r.error ?? Error(r.stderr || `exit ${r.status}`);
	let rounds=0, errors=0, answer='', evidence='';
	const calls=[];
	for (const line of r.stdout.trim().split('\n')) {
		const e=JSON.parse(line);
		if (e.type==='tool_execution_start') { assert.equal(e.toolName,'zip_recall'); calls.push(e.args); }
		if (e.type==='tool_execution_end') { if(e.isError) errors++; else evidence += e.result?.content?.[0]?.text ?? ''; }
		if (e.type==='message_end' && e.message.role==='assistant') {
			rounds++;
			if (e.message.stopReason==='error') throw Error(e.message.errorMessage ?? 'model error');
			answer=e.message.content.filter((c: any)=>c.type==='text').map((c:any)=>c.text).join('');
		}
	}
	const answers=JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/g,''));
	assert.ok(Array.isArray(answers) && answers.length===1);
	const supported = expected !== null ? evidence.includes(expected) : name === 'withdrawn' ? evidence.includes('cutover cancelled') : null;
	return {model, name, rounds, errors, calls, chars:evidence.length, answer:answers[0], correct:answers[0]===expected, supported};
}
const [model,...opts] = process.argv.slice(2);
if (!model || !model.includes('/')) throw Error('usage: bun bench/dialogue-live.ts provider/model [--ext=/path/to/src/index.ts] [--only=queue,zh]');
const flag=(k:string)=>opts.find(s=>s.startsWith('--'+k+'='))?.slice(k.length+3);
const ext=resolve(flag('ext')??join(import.meta.dir,'../src/index.ts'));
for (const item of cases) {
	if (flag('only') && !flag('only')!.split(',').includes(item[0])) continue;
	const dir=mkdtempSync(join(tmpdir(),'pz-dialogue-'));
	try { console.log(JSON.stringify(trial(model,ext,item,dir))); }
	catch (err) { console.error(item[0],String(err).slice(0,300)); process.exitCode=1; }
	finally { rmSync(dir,{recursive:true,force:true}); }
}

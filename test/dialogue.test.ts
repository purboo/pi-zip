import { describe, expect, test } from 'bun:test';
import { dialogueCandidates } from '../src/dialogue.ts';
import { registerRecallTool, searchDialogue, searchNotes, searchRequests } from '../src/recall.ts';
import { recallCallLine } from '../src/ui.ts';

const user = (id: string, content: string) => ({ type: 'message', id, message: { role: 'user', content } });
const reply = (id: string, content: unknown, stopReason = 'stop') => ({ type: 'message', id, message: { role: 'assistant', content, stopReason } });
const now = user('current', 'What was the result?');
const pair = (id: string, q: string, a: string) => [user('u'+id,q),reply('a'+id,a)];
const hits = (branch: unknown[], query: string) => dialogueCandidates([...branch, now],query);

describe('branch dialogue', () => {
	test('recovers terse replies by prompt, labels speakers, keeps literal channels independent', () => {
		const branch = [...pair('1','Check Fir queue depth.', 'Maximum: 973.'), ...pair('2', 'Check Fir subscribers.', '17 online.')];
		const {body, stats} = hits(branch, 'Fir|queue limit|capacity');
		expect(body.split('\n').map(s => JSON.parse(s))).toEqual([
			{turn:2,user:'Check Fir subscribers.',assistant:'17 online.'},
			{turn:1,user:'Check Fir queue depth.',assistant:'Maximum: 973.'},
		]);
		expect(stats).toEqual({scanned:2,limited:false,keys:3,candidates:2});
		expect(searchNotes(branch,'Fir').matched).toBe(0);
		expect(searchRequests([...branch,now],'973').matched).toBe(0);
		expect(hits(branch,'Firth|depths').body).toBe('');
	});
	test('challenges an old exact answer with the newest subject, even if renamed', () => {
		const history = Array.from({length:16}, (_,i)=>pair(''+i,'Check the latest.',`Redwood slots: ${i}`)).flat();
		history.push(...pair('x','Update on Redwood?', 'No spaces remain.'));
		const { body, stats } = hits(history,'Redwood|slots');
		expect(stats.candidates).toBe(3);
		expect(body.split('\n')[0]).toContain('No spaces remain.');
		expect(body).toContain('slots: 15');
		expect(body).not.toContain('slots: 0');
	});
	test('one earlier question can challenge an exact reply for the wrong field', () => {
		const older = pair('q','What was Lumen battery life?', '53 hours.');
		const later = Array.from({length:9}, (_,i)=>pair(String(i),'Another result?', `Lumen height ${i} cm.`)).flat();
		expect(hits([...older,...later], 'Lumen|battery').body).toContain('53 hours');
	});
	test('Han bigrams; mixed case; bounded excerpts keep text at the match without splitting Unicode', () => {
		const {body} = hits(pair('cn','\u767d\u9e6d\u7f51\u5173\u542f\u52a8', '583 ms'), '\u767d\u9e6d\u8017\u65f6');
		expect(body).toContain('583 ms');
		const pad = '\u0130\ud83d\ude80'.repeat(1000);
		const row = JSON.parse(hits(pair('a',pad+' UniqueTarget '+pad, pad+' uniquetarget 847 '+pad), 'UNIQUETARGET').body);
		expect(row.user.excerpt).toContain('UniqueTarget');
		expect(row.assistant.excerpt).toContain('uniquetarget 847');
		expect(row.assistant.excerpt.length).toBeLessThanOrEqual(288);
		for (const s of [row.user.excerpt, row.assistant.excerpt]) expect(s).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/);
	});
	test('never includes edited pairs, current turn, hidden blocks, tool contents or unrelated sessions', () => {
		const branch = [
			...pair('1','private edit','Orchid edited user'), {type:'context_edit',targetId:'u1'},
			...pair('2','Orchid','private edited reply'), {type:'context_edit',targetId:'a2'},
			user('u3','Orchid deployment?'), reply('cmd',[{type:'toolCall',arguments:{text:'private args'}}], 'toolUse'),
			{type:'message',id:'result',message:{role:'toolResult',content:'private output'}},
			reply('a3',[{type:'thinking',thinking:'private reasoning'},{type:'text',text:'Done.'}]),
			{type:'compaction',summary:'private synthetic'},
			user('latest','Orchid private current'), reply('latest-a','private tail'),
		];
		const out=searchDialogue(branch,'Orchid|private');
		expect(out.text).toContain('Done.');
		expect(out.text).toContain('"turn":3');
		expect(out.text).not.toContain('private');
		expect(out.matched).toBe(1);
	});
	test('never binds across a failed, ambiguous or missing turn boundary', () => {
		for (const bad of [reply('a','failed','error'),reply('a','partial','aborted'),reply('a','extra'),{type:'compaction'}, {type:'branch_summary'}]) {
			expect(hits([user('u','Orchid?'),bad,reply('z','wrong')],'Orchid').body).toBe('');
		}
		expect(hits([user('1','Orchid?'),user('2','unrelated'),reply('z','wrong')],'Orchid').body).toBe('');
		expect(hits([reply('1','Orchid')],'Orchid').body).toBe('');
	});
	test('bounds query, record count and scanned text; incomplete search is visible', () => {
		for (const q of ['','x| ', '***', 'x'.repeat(257), Array(9).fill('x').join('|'), Array.from({length:50},(_,i)=>String(i)).join(' ')]) {
			expect(()=>hits([],q)).toThrow();
		}
		const branch = Array.from({length:4097},(_,i)=>pair(String(i),'Status',String(i))).flat();
		expect(hits(branch,'Status').stats).toEqual({scanned:4096,limited:true,keys:1,candidates:3});
		const capped=searchDialogue([...pair('1','Orchid', 'x'.repeat(1_500_001)), ...pair('2','Orchid','recent'),now], 'Orchid');
		expect(capped.text).toContain('search limited');
		expect(capped.text).toContain('recent');
	});
	test('tool dispatch: one mode at a time, page the same evidence, no handle credit or raw text in stats', async()=>{
		const branch=[...pair('1','Clary charge?','524 credits'),now];
		let tool:any; const calls: unknown[][]=[];
		registerRecallTool({registerTool:(t:any)=>tool=t} as any,{onRecall:(...args)=>calls.push(args)});
		const exec=(args:Record<string,unknown>)=>tool.execute('id',args,undefined,undefined,{sessionManager:{getBranch:()=>branch}});
		for(const extra of [{notes:'x'},{requests:'x'},{grep:'x'},{tool:'read'},{handle:'x'},{handles:['x']},{range:'1'}]) {
			expect((await exec({dialogue:'Clary',...extra})).isError).toBe(true);
		}
		expect(calls.length).toBe(0);
		const out=await exec({dialogue:'Clary|charge',notes:'',requests:'',grep:'',handles:[],limit:14});
		expect(out.isError).toBe(false);
		expect(out.details.handles).toEqual([]);
		expect(out.content[0].text).toContain('offset=14');
		expect((await exec({dialogue:'Clary|charge',offset:14})).content[0].text).toContain('524 credits');
		expect(calls[0]).toEqual([[],out.content[0].text.length,[],{scanned:1,limited:false,keys:2,candidates:1}]);
		expect(recallCallLine({dialogue:'Clary'},80,{fg:(_k,s)=>s})[0]).toContain('dialogue');
	});
});

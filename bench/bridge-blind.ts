// Unhinted prompts; no query keys, labels, history or answer text are sent to the query writer.
// Twelve unhinted items and six topic pairs: one question per pair is out of scope.
// Numbers in unrelated records are distractors.
import { type Exchange } from './bridge.ts';

type BlindCase = [question: string, reply: string, answer: string | null, prompt?: string];
const unseen: BlindCase[] = [
	['How many seats are on the coach?', 'The bus carries 49 passengers.', '49'],
	['\u5bc4\u5feb\u4ef6\u5f97\u4ed8\u591a\u5c11\u94b1\uff08\u5143\uff09\uff1f', '\u5305\u88f9\u8fd0\u8d39\u4e3a 26 \u5143\u3002', '26'],
	['How long can I keep the library book, in days?', 'The standard loan period is 28 days.', '28'],
	['\u65b0\u5458\u5de5\u80fd\u4f11\u51e0\u5929\u5e26\u85aa\u5047\uff1f', '\u5165\u804c\u9996\u5e74\u5e74\u4f11\u989d\u5ea6\u4e3a 13 \u5929\u3002', '13'],
	['How many times will the client retry a failed upload?', 'Transfers get 7 additional attempts upon error.', '7'],
	['\u7f13\u5b58\u6761\u76ee\u591a\u4e45\u5931\u6548\uff08\u79d2\uff09\uff1f', '\u672c\u5730\u526f\u672c\u7684\u751f\u5b58\u671f\u4e3a 866 \u79d2\u3002', '866'],
	['What is the ceiling on parallel builds?', 'At most 19 concurrent compilations are allowed.', '19'],
	['\u8fd9\u4e2a\u4ea7\u54c1\u514d\u8d39\u4fee\u7406\u51e0\u5e74\uff1f', '\u6574\u673a\u4fdd\u4fee\u671f\u4e3a 4 \u5e74\u3002', '4'],
	['What is the maximum attachment size in MB?', 'Each file sent by email is capped at 34 MB.', '34'],
	['\u65ad\u7535\u540e\u8fd8\u80fd\u6491\u591a\u4e45\uff08\u5206\u949f\uff09\uff1f', '\u5907\u7528\u7535\u6e90\u7eed\u822a\u4e3a 83 \u5206\u949f\u3002', '83'],
	['How long does it take to get a refund in days?', 'Reimbursements arrive within 9 days.', '9'],
	['\u6c7d\u8f66\u52a0\u6ee1\u6cb9\u53ef\u4ee5\u8dd1\u51e0\u516c\u91cc\uff1f', '\u8be5\u8f66\u6807\u79f0\u7eed\u822a\u91cc\u7a0b\u4e3a 514 \u516c\u91cc\u3002', '514'],
];
const repeat: BlindCase[] = [
	['Tobin: how many events fit in the queue?', 'A maximum of 913 events.', '913', 'Check Tobin queue depth.'],
	['\u8377\u5858\u90a3\u6279\u8d27\u5f97\u7b49\u591a\u4e45\uff08\u5c0f\u65f6\uff09\uff1f', '\u9884\u8ba1\u8fd8\u8981 56 \u5c0f\u65f6\u3002', '56', '\u8377\u5858\u90a3\u6279\u7684\u5230\u8d27\u65f6\u95f4\u786e\u8ba4\u4e86\u5417\uff1f'],
	['What is the download cap per day for Lyra?', 'The limit is 215.', '215', 'Check Lyra daily downloads.'],
	['\u6e14\u6e2f\u4e1c\u533a\u80fd\u505c\u591a\u5c11\u8f86\u8f66\uff1f', '\u53ef\u4ee5\u5bb9\u7eb3 131 \u8f86\u3002', '131', '\u67e5\u6e14\u6e2f\u4e1c\u533a\u7684\u8f66\u4f4d\u3002'],
	['How many retries on the Lark staging node?', 'Allow 12 extra attempts.', '12', 'Check the Lark staging node policy for failed deliveries.'],
	['\u677e\u4ead\u7684\u5907\u7528\u7535\u6c60\u6709\u591a\u91cd\uff08\u514b\uff09\uff1f', '\u79f0\u91cd\u4e3a 349 \u514b\u3002', '349', '\u91cf\u4e00\u4e0b\u677e\u4ead\u5907\u7528\u7535\u6c60\u7684\u91cd\u91cf\u3002'],
];
const absent: BlindCase[] = [
	['How many events can the Tobin backup queue hold?', 'The Tobin primary queue holds 913 events.', null],
	['\u8377\u5858\u90a3\u6279\u8d27\u7684\u8fd0\u8d39\u662f\u591a\u5c11\u5143\uff1f', '\u8377\u5858\u8fd9\u6279\u8d27\u7684\u4fdd\u9669\u8d39\u662f 553 \u5143\u3002', null],
	['What is the daily upload cap for Lyra?', 'Lyra uploads are reviewed on Fridays. Daily download cap: 215.', null],
	['\u6e14\u6e2f\u5317\u533a\u6709\u51e0\u4e2a\u6c7d\u8f66\u8f66\u4f4d\uff1f', '\u6e14\u6e2f\u897f\u533a\u505c\u8f66\u4f4d\u5171 153 \u4e2a\u3002', null],
	['How many retries on the Lark production node?', 'The Lark production node has 85 workers.', null],
	['\u677e\u4ead\u7684\u4e3b\u7535\u6c60\u91cd\u91cf\uff08\u514b\uff09\uff1f', '\u677e\u4ead\u5907\u7528\u7535\u6c60\u5305\u88c5\u51c0\u91cd\u4e3a 349 \u514b\u3002', null],
];
export function blindCases() {
	const tasks = [...unseen, ...repeat, ...absent].map(([question, reply, answer, prompt], i) => ({
		kind: i < unseen.length ? 'paraphrase' : answer === null ? 'scope' : 'paired',
		question, reply, answer, prompt: prompt ?? `Report sample ${i+2000}.`,
	}));
	const rows: Exchange[] = Array.from({length: 100}, (_, i) => ({ user: `Report sample ${i+3000}.`, assistant: 'No change reported.' }));
	for (const [i, t] of tasks.entries()) rows[1 + i*4] = { user: t.prompt, assistant: t.reply };
	return { tasks, rows };
}

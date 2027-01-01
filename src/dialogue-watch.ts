// Pi can stop the whole response, not one argument. Act only on a live,
// solitary, still-growing interactive recall. Never change the provider's
// partial message, run a partial call or synthesize a user turn to retry it.
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext, MessageUpdateEvent, SessionEntry } from "@earendil-works/pi-coding-agent";
import { RECALL_TOOL } from "./placeholder.ts";
import { attempt } from "./util.ts";

const WINDOW = 1024, GRAM = 32, STEP = 128;
const MAX_DISTINCT = Math.floor((WINDOW - GRAM + 1) * 0.15);

// Four times the entire dialogue budget, with >=85% repeated 32-grams.
// Exact substrings, no vocabulary assumptions. Bound work even on one huge
// delta; no history, argument text or set survives this sample.
function repetitive(query: string): boolean {
	const seen = new Set<string>();
	for (let i = query.length - WINDOW; i <= query.length - GRAM; i++) {
		seen.add(query.slice(i, i + GRAM));
		if (seen.size > MAX_DISTINCT) return false;
	}
	return true;
}

export class DialogueWatch {
	private id = "";
	private sampled = 0;
	private suspect = false;
	private requested = 0;

	reset() {
		this.requested = 0;
		this.newMessage();
	}

	newMessage() {
		this.id = "";
		this.sampled = 0;
		this.suspect = false;
	}

	update(event: MessageUpdateEvent, ctx: ExtensionContext) {
		const delta = event.assistantMessageEvent;
		if (this.requested || delta.type !== "toolcall_delta" || !delta.delta) return;
		const m = event.message;
		if (m.role !== "assistant" || m.stopReason !== "pending" || delta.partial.stopReason !== "pending") return;
		const call = m.content[delta.contentIndex];
		if (call?.type !== "toolCall" || call.name !== RECALL_TOOL || !call.id || ctx.mode !== "tui") return;
		const q = call.arguments?.dialogue;
		if (typeof q !== "string") return;
		if (this.id !== call.id || q.length < this.sampled) {
			this.newMessage();
			this.id = call.id;
		}
		if (q.length < WINDOW || q.length < this.sampled + STEP) return;
		this.sampled = q.length;
		const previous = this.suspect;
		this.suspect = repetitive(q);
		if (!previous || !this.suspect) return;
		if (m.content.some((c, i) => i !== delta.contentIndex && c.type === "toolCall")) return;
		// Never schedule a timer: a delayed abort could hit an unrelated run.
		const signal = ctx.signal;
		if (!signal || signal.aborted || ctx.isIdle?.() !== false || ctx.hasPendingMessages?.() !== false || typeof ctx.abort !== "function") return;
		this.requested = q.length;
		ctx.abort();
		// Pi aborts the active signal synchronously. A host ignoring the
		// request followed by the user's own Esc must not authorize a restart.
		if (signal.aborted) return call.id;
	}

	// Record the request separately from whether the host honored it. This
	// also leaves a failed cancellation distinguishable from an ordinary Esc.
	finish(aborted: boolean) {
		const units = this.requested;
		this.reset();
		return units ? { units, aborted } : undefined;
	}
}

const STOP = "pi-zip/dialogue-stop", RESUME = "pi-zip/dialogue-resume";
const guidance = "[pi-zip: a repeated dialogue query was stopped before execution. Continue only the existing authorized task from the last completed step. Do not repeat completed operations. If still needed, try zip_recall once with only dialogue set to one short phrase (2-5 words, no list). If evidence is missing, say so; do not guess.]";

type Ticket = { session: string; base: string; call: string; stop?: string };

const PROGRESS_ROUNDS = 8, PROGRESS_WINDOW = 512, MAX_RESUMES = 3;
type Work = { name: string; args: unknown };

// Only on a repeat intervention. Require different work, not elapsed time,
// extension wakes, successful recalls or the same poll with fresh call IDs.
// At most one credit per assistant turn, even for a parallel batch. Compare
// arguments in place; never read result bodies or persist a fingerprint.
function madeProgress(branch: SessionEntry[], start: number, end: number): boolean {
	const work: Work[] = [];
	const seen = new Set<string>();
	const pending = new Map<string, Work>();
	let rounds = 0, credited = false;
	for (let i = Math.max(start, end + 1 - PROGRESS_WINDOW); i <= end; i++) {
		const e = branch[i];
		if (e.type !== "message") continue;
		const m = e.message;
		if (m.role === "toolResult") {
			const call = pending.get(m.toolCallId);
			pending.delete(m.toolCallId);
			if (!call || m.isError !== false || call.name !== m.toolName) continue;
			if (work.some(w => w.name === call.name && isDeepStrictEqual(w.args, call.args))) continue;
			// Remember every success: repeating a batch must not earn a
			// fresh round for a different member of the same batch.
			work.push(call);
			if (!credited && ++rounds === PROGRESS_ROUNDS) return true;
			credited = true;
			continue;
		}
		pending.clear();
		credited = false;
		if (m.role !== "assistant" || m.stopReason !== "toolUse") continue;
		for (const c of m.content) {
			if (c.type !== "toolCall" || !c.id) continue;
			if (seen.has(c.id)) { pending.delete(c.id); continue; }
			seen.add(c.id);
			if (c.name && c.name !== RECALL_TOOL && c.arguments && typeof c.arguments === "object") pending.set(c.id, { name: c.name, args: c.arguments });
		}
	}
	return false;
}

// A new agent run is not a new user request. Branch history can only
// constrain a live ticket; a saved stop, reload or fork never arms one.
function eligible(ctx: ExtensionContext, ticket: Ticket): boolean {
	const sm = ctx.sessionManager;
	if (!ticket.stop || sm.getSessionId() !== ticket.session || sm.getLeafId() !== ticket.stop) return false;
	const branch = sm.getBranch();
	let i = branch.length - 1;
	const stop = branch[i--];
	if (stop?.type !== "custom" || stop.customType !== STOP || stop.id !== ticket.stop) return false;
	// Allow bookkeeping (e.g. the version entry), not a different response,
	// an executed call or another turn between detection and the stop.
	// A failed first request may still persist the folds it already sent.
	while (branch[i]?.type === "custom" || branch[i]?.type === "context_edit" || branch[i]?.type === "compaction") i--;
	const entry = branch[i--];
	if (entry?.type !== "message" || entry.message.role !== "assistant" || entry.message.stopReason !== "aborted") return false;
	const calls = entry.message.content.filter(c => c.type === "toolCall");
	if (calls.length !== 1 || calls[0].name !== RECALL_TOOL || calls[0].id !== ticket.call) return false;
	while (branch[i]?.id !== ticket.base && branch[i]?.type === "custom") i--;
	if (branch[i]?.id !== ticket.base) return false;
	const end = i;
	let attempts = 0, barrier = -1;
	for (; i >= 0; i--) {
		const e = branch[i];
		if (e.type === "message" && e.message.role === "user") return !attempts || madeProgress(branch, barrier + 1, end);
		const resume = e.type === "custom_message" && e.customType === RESUME;
		if (resume && ++attempts >= MAX_RESUMES) return false;
		if (barrier < 0 && (resume || (e.type === "custom" && e.customType === STOP) ||
			(e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "aborted"))) barrier = i;
	}
	return false;
}

export class DialogueRecovery {
	private ticket?: Ticket;
	private unlisten?: () => void;

	cancel() {
		this.ticket = undefined;
		const off = this.unlisten;
		this.unlisten = undefined;
		if (off) attempt(off, undefined);
	}

	// Only called on the synchronous signal transition caused by our watch.
	arm(ctx: ExtensionContext, call: string) {
		this.cancel();
		const sm = ctx.sessionManager, base = sm.getLeafId(), session = sm.getSessionId();
		if (!base || !session) return;
		// A second Esc (or any typing) while waiting for abort acknowledgement
		// takes priority. Observe only this interval; never consume the key.
		this.unlisten = ctx.ui.onTerminalInput(() => { this.ticket = undefined; return undefined; });
		if (typeof this.unlisten === "function") this.ticket = { session, base, call };
	}

	end(pi: ExtensionAPI, ctx: ExtensionContext, stop: { units: number; aborted: boolean }) {
		const ticket = this.ticket;
		const id = attempt(() => {
			const sm = ctx.sessionManager, before = sm.getLeafId();
			pi.appendEntry(STOP, stop);
			const leaf = sm.getLeafEntry();
			return leaf?.type === "custom" && leaf.customType === STOP && leaf.parentId === before ? leaf.id : undefined;
		}, undefined);
		if (ticket && stop.aborted && id) ticket.stop = id;
		else {
			this.cancel();
			if (stop.aborted) this.warn(ctx);
		}
	}

	settled(pi: ExtensionAPI, ctx: ExtensionContext, aborted: boolean, active: boolean) {
		const ticket = this.ticket, waiting = !!this.unlisten;
		this.cancel(); // consume before dispatch, even if the host throws or re-enters
		if (!waiting) return;
		const sent = attempt(() => {
			if (!ticket || !aborted || !active || ctx.mode !== "tui" || ctx.isIdle() !== true || ctx.hasPendingMessages() !== false || !eligible(ctx, ticket)) return false;
			// Pi defers this until settled handlers finish. No timer, fabricated
			// user message, failed arguments, or replay of earlier instructions.
			pi.sendMessage({ customType: RESUME, content: guidance, display: false, details: { stop: ticket.stop } }, { triggerTurn: true });
			return true;
		}, false);
		if (sent) attempt(() => ctx.ui.notify("pi-zip: stopped a repeating dialogue query before execution. Resuming once.", "info"), undefined);
		else this.warn(ctx);
	}

	private warn(ctx: ExtensionContext) {
		attempt(() => ctx.ui.notify("pi-zip: stopped a repeating dialogue query before execution. No automatic retry. Send a new prompt to continue.", "warning"), undefined);
	}
}

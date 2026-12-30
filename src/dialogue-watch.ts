// Pi can stop the whole response, not one argument. Act only on a live,
// solitary, still-growing interactive recall. Never change the provider's
// partial message, run a partial call or synthesize a user turn to retry it.
import type { ExtensionContext, MessageUpdateEvent } from "@earendil-works/pi-coding-agent";
import { RECALL_TOOL } from "./placeholder.ts";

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
	}

	// Record the request separately from whether the host honored it. This
	// also leaves a failed cancellation distinguishable from an ordinary Esc.
	finish(aborted: boolean) {
		const units = this.requested;
		this.reset();
		return units ? { units, aborted } : undefined;
	}
}

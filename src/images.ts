// A token estimate cannot tell whether inline images fit through the HTTP gateway.
// This is a request view, not a context_edit: original pixels stay on the branch.
import { isDeepStrictEqual } from "node:util";
import { outputHandle, RECALL_TOOL } from "./placeholder.ts";
import type { Any } from "./util.ts";

// Price the encoded data, not the decoded file. Leave room for the provider's
// framing, tool schemas, and JSON-escaped arguments around Pi's transcript.
const MiB = 1024 * 1024;
export const IMAGE_VIEW_BYTES = 8 * MiB - 512 * 1024;
const SINGLE_IMAGE_BYTES = 7 * MiB;
const isImage = (part: Any) => part?.type === "image";
const hasImage = (m: Any) => m?.role === "toolResult" && Array.isArray(m.content) && m.content.some(isImage);
const usable = (part: Any) => isImage(part) && typeof part.data === "string" && part.data.length > 0 &&
	typeof part.mimeType === "string" && /^image\/[a-z0-9.+-]+$/i.test(part.mimeType);

// Only unambiguous originals on THIS branch. Even an omission or an edit
// subsequently reversed disqualifies an image; never follow a parent file.
function originals(branch: Any[]) {
	const byHandle = new Map<string, Any>(), byCall = new Map<string, Any>(), edited = new Set<string>();
	for (const e of branch) {
		if (e?.type === "context_edit") edited.add(e.targetId);
		if (e?.type !== "message" || e.message?.role !== "toolResult" || !e.id) continue;
		const h = outputHandle(e), id = e.message.toolCallId;
		byHandle.set(h, byHandle.has(h) ? null : e);
		if (id) byCall.set(id, byCall.has(id) ? null : e);
	}
	const find = (h: string) => {
		const e = byHandle.get(h);
		return e && !edited.has(e.id) && hasImage(e.message) ? e : null;
	};
	const match = (m: Any) => {
		const e = byCall.get(m.toolCallId);
		if (!e || e.message.toolName !== m.toolName || !isDeepStrictEqual(e.message.content, m.content)) return null;
		const h = outputHandle(e);
		return find(h) === e ? h : null;
	};
	return { find, match };
}

// Avoid allocating another multi-MiB base64 string. Pi's tool details are
// local metadata, NOT sent to the model. Count user images but never edit them.
function estimate(messages: Any[]): number {
	let bytes = messages.length ? 1 : 2; // brackets and one comma per additional message
	for (const m of messages) {
		const { details: _details, ...wire } = m;
		if (Array.isArray(m.content) && m.content.some(isImage)) {
			wire.content = m.content.map((p: Any) => {
				if (!isImage(p) || typeof p.data !== "string") return p;
				bytes += Buffer.byteLength(p.data);
				return { ...p, data: "" };
			});
		}
		bytes += Buffer.byteLength(JSON.stringify(wire)) + 1;
	}
	return bytes;
}

function imagePages(messages: Any[], index: ReturnType<typeof originals>, before: number) {
	const seen = new Set<string>(), duplicate = new Set<string>();
	for (const m of messages) if (m?.role === "toolResult") {
		if (seen.has(m.toolCallId)) duplicate.add(m.toolCallId);
		seen.add(m.toolCallId);
	}
	// Reserve the non-image bytes and every marker first. Admit images from
	// newest to oldest, skipping ones that do not fit, so an explicit recall
	// wins over its old copy but a large image needn't evict every small one.
	const pages: { i: number; j: number; saved: number; marker: Any }[] = [];
	let after = before;
	for (let i = 0; i < messages.length; i++) {
		const m = messages[i];
		if (!hasImage(m) || duplicate.has(m.toolCallId)) continue;
		const handle = index.match(m);
		if (!handle) continue;
		let image = 0;
		for (const [j, p] of m.content.entries()) {
			if (!isImage(p)) continue;
			image++;
			if (!usable(p)) continue;
			const bytes = Buffer.byteLength(p.data) + Buffer.byteLength(JSON.stringify({ ...p, data: "" }));
			const how = p.data.length > SINGLE_IMAGE_BYTES ? "preview" : "image";
			const marker = { type: "text", text: `[Image ${image} deferred by pi-zip (request byte limit). Original in session. For this ${how} alone: ${RECALL_TOOL}(${JSON.stringify({ handle, image })}).]` };
			const saved = bytes - Buffer.byteLength(JSON.stringify(marker));
			if (saved <= 0) continue;
			after -= saved;
			pages.push({ i, j, saved, marker });
		}
	}
	return { pages, floor: after };
}

export function imageView(messages: Any[], branch: () => Any[]) {
	if (!messages.some(hasImage)) return null;
	const before = estimate(messages);
	if (before <= IMAGE_VIEW_BYTES) return null;
	const { pages, floor } = imagePages(messages, originals(branch()), before);
	// Never edit a user upload or unverified output to force the view to fit.
	if (floor > IMAGE_VIEW_BYTES) return null;
	const out = messages.slice();
	let deferred = 0, after = floor;
	for (let k = pages.length - 1; k >= 0; k--) {
		const { i, j, saved, marker } = pages[k];
		if (after + saved <= IMAGE_VIEW_BYTES) {
			after += saved;
			continue;
		}
		if (out[i] === messages[i]) out[i] = { ...out[i], content: out[i].content.slice() };
		out[i].content[j] = marker;
		deferred++;
	}
	return { messages: out, before, after, deferred };
}

export async function recallImage(branch: Any[], handle: string, image: number, projection?: Any[]) {
	const index = originals(branch);
	const entry = index.find(handle);
	const part = entry?.message.content.filter(isImage)[image - 1];
	if (!usable(part)) throw Error("Image not found, ambiguous or edited on this branch.");
	let { data, mimeType } = part;
	// Leave room for protected content, including uploads. A full-size reply
	// that immediately pages itself out would invite an endless retry loop.
	let limit = SINGLE_IMAGE_BYTES;
	if (projection) {
		const { floor } = imagePages(projection, index, estimate(projection));
		limit = Math.min(limit, IMAGE_VIEW_BYTES - floor - 64 * 1024);
	}
	if (limit <= 0) throw Error("No room for an image alongside protected content. Do not retry in this view.");
	const preview = data.length > limit;
	if (preview) {
		// Never decode on the request path. An individual image larger than
		// the budget can only be shown as an explicitly labelled preview.
		const { resizeImage } = await import("@earendil-works/pi-coding-agent");
		const small = await resizeImage(Buffer.from(data, "base64"), mimeType, { maxBytes: Math.min(limit, 3 * MiB) });
		if (!small || small.data.length > limit) throw Error("Image exceeds the request byte limit; preview unavailable. Original retained in session.");
		({ data, mimeType } = small);
	}
	return { entryId: entry.id, preview, part: { type: "image" as const, data, mimeType } };
}

// Benchmark-only ablation: same extension, prompt, model, tool, state and hooks.
// Discard ONLY the search cue returned by the before-agent-start handler.
import piZip from "../src/index.ts";
import type { Any } from "../src/util.ts";

export default function control(api: Any) {
	piZip(new Proxy(api, {
		get(target, prop, receiver) {
			if (prop !== "on") return Reflect.get(target, prop, receiver);
			return (event: string, handler: (...args: Any[]) => Any) => target.on(event, event !== "before_agent_start" ? handler : async (...args: Any[]) => {
				const result = await handler(...args);
				return result?.message?.customType === "pi-zip/history-cue" ? undefined : result;
			});
		},
	}));
}

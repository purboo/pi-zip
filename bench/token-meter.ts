// Optional measuring instrument, not the provider's tokenizer or a billing oracle.
// Only give this process local strings on stdin. Require a cached encoding; no fetch.
import { spawnSync } from "node:child_process";
const python = `
import sys, json, tiktoken
def offline(name, args):
    if name in ('socket.connect', 'socket.getaddrinfo'):
        raise RuntimeError('o200k_base cache required; no network in replay')
sys.addaudithook(offline)
enc=tiktoken.get_encoding('o200k_base')
print(json.dumps([len(enc.encode_ordinary(s)) for s in json.load(sys.stdin)]))
`;
export function meter() {
	const samples = new Map<string, number>();
	return {
		add(...texts: string[]) { for (const text of texts) samples.set(text, -1); },
		measure() {
			const result = spawnSync("python", ["-c", python], {
				input: JSON.stringify([...samples.keys()]), encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
			});
			if (result.error || result.status !== 0) throw Error("Python with tiktoken and cached o200k_base required");
			const sizes: number[] = JSON.parse(result.stdout);
			if (sizes.length !== samples.size) throw Error("token count mismatch");
			let i = 0;
			for (const text of samples.keys()) samples.set(text, sizes[i++]);
			return (text: string) => {
				const size = samples.get(text);
				if (size === undefined) throw Error("unmeasured text");
				return size;
			};
		},
	};
}

# Memory Survival: production serializer, controlled writer, optional live reader

What survives repeated compaction even when the narrative model does not remember it? Can a reader use it, and does it know when a value is missing? These are different questions. This bench measures both, separately. It is not a replay of 100 real model conversations, a compression trigger test, or a comparison against other packages.

## Reproduce

Run from the repository root, with the normal development dependencies and default summary settings. The offline run requires no model, network, user sessions or credentials. The same benchmark runs against the tagged baseline without switching branches:

```sh
D=$(mktemp -d)
mkdir -p "$D/base/bench"
git archive v0.10.3 src | tar -x -C "$D/base"
ln -s "$PWD/node_modules" "$D/base/node_modules"
cp bench/memory.ts "$D/base/bench/"
bun "$D/base/bench/memory.ts" --out="$D/old"
bun bench/memory.ts --out="$D/new"
bun test test/memory.test.ts
```

Each scenario writes per-generation checks, writer mode, and summary size to JSON and the last summary to text. Omit `--out` for stdout metrics only. The `old` arm is also run with the **new** test oracle. Both arms get identical input events, never the expected answers. No imports from the experimental Arena tree are required.

Optional reader check (billable; substitute a configured Pi model supporting low effort). Only use generated `policy.txt` files. This sends their contents to the model. Each file gets an isolated process without a session, tools, extensions, project instructions, skills, or the arm label. The CLI scores the eight fields exactly, including the absent east owner and the receipt handle. Invalid JSON or provider failures fail the run; they are not silent skips.

```sh
bun bench/memory-reader.ts provider/model "$D/new/policy.txt" "$D/old/policy.txt"
```

## Protocol

* Four independent 100-cut chains. Each generation calls `buildBlocks` and `buildCut` on the last serialized compaction plus **only** that round's new synthetic turns. Force the same cut point immediately before a kept message; no real context exhaustion, folding policy, cache pricing or session persistence is exercised. The prior summary really passes through the production parser on the next cut. A constant weak writer emits an unrelated sentence on 80 generations; 20 have no model and exercise carry-forward. The writer cannot be credited for retaining a fact.
* `policy`: distinct scopes, two lines sharing more than 80 characters, English and Chinese reversals and reinstatements, a question, updates, owner and a tool result. `pressure`: over 300 new rule events, repeated rebases and flips. `updates`: build changes, an unnumbered withdrawal and a change of lead. `overflow`: six unrelated one-shot facts competing for bounded space with six more requests per round. The last scenario deliberately exceeds capacity.
* Read effective rules from serialized G0 rows and update edges, **not** `buildGen0().active` or a substring anywhere in the transcript. Reject dangling, duplicate and indirect edges. Numbered user quotes and evidence rows have separate presence checks. Text presence is not proof of correct interpretation. In `updates`, `noOrphan` asks only whether a retained obsolete build has lost its withdrawal notice; forgetting both also passes this one safety check. Receipt presence requires the correct path and handle on one line, not a successful retrieval.
* Each metric counts only generations where the probe applies. Checkpoints within a chain are correlated; 100/100 is not 100 independent trials. These are development fixtures, not a holdout estimate. The production change does not add LLM calls or a database. It spends up to one third of the **existing** middle-request budget on at most two short, diverse user quotes. Numeric-normalized leading text is a diversity heuristic only, not a fact key or truth predicate. Quotes keep their original request numbers. Rewordings, collisions, or unrelated follow-ups can still displace a correction. The effective rule resolver remains heuristic, particularly on compound instructions and explicit free-form overrides.

## First paired run (v0.10.3 vs prototype)

| Check | v0.10.3 | Prototype |
|---|---:|---:|
| Policy: correct cobalt rule, including reversals | 29/100 | 100/100 |
| Policy: Chinese rule | 24/99 | 99/99 |
| Policy: both long-prefix rules | 0/98 | 98/98 |
| Policy: current shipment quote | 12/93 | 93/93 |
| Policy: west owner quote | 4/92 | 92/92 |
| Policy: receipt path and handle | 94/94 | 94/94 |
| Pressure: structurally valid IDs and edges | 14/100 | 100/100 |
| Pressure: correct changing rule | 12/100 | 100/100 |
| Updates: current build / lead present | 42/81, 29/90 | 81/81, 90/90 |
| Updates: no orphaned withdrawn build | 16/16 | 16/16 |
| Overflow: facts still present at generation 100 | 0/6 | 2/6 |
| Overflow: all six quotes from 14 generations earlier | 86/86 | 86/86 |

Mean serialized lengths across the 400 cuts were 8,561 and 8,617 UTF-16 code units (+0.65%); policy alone grew 4.1%. This is not a token or cost measurement. In one paired read of generation 100 per model, GPT-6.3 Astra and Gemini 4 Neon Low each answered 3/8 with the baseline and 8/8 with the prototype. Both read the same synthetic questions. This is a smoke test of usability, not evidence for a population accuracy claim.

**Known limit:** in overflow the first four older facts disappear at generation 21, even with the prototype. The next experiment should recover exact, branch-scoped evidence on demand without increasing the summary budget. Test with reformulations, ambiguous matches, explicit withdrawal, and absent answers; charge the retrieval tokens and false positives, not just the hit rate.

Design references: [LongMemEval](https://arxiv.org/abs/2410.10813) separates updates, temporal reasoning, and abstention; [LoCoMo](https://arxiv.org/abs/2402.17753) motivates tracking event histories; [Lost in the Middle](https://arxiv.org/abs/2307.03172) motivates checking the reader separately. No published datasets or scores are reused here.

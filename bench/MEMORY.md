# Memory Survival: production serializer, controlled writer, optional live reader

Follow-up: [Residency, retrieval cost and assistant-only evidence](RESIDENCY.md) measures the size / lookup trade-off separately from survival.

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

## Paired recovery experiment (after the survival prototype)

This is a separate experiment from the 100-cut table above. It measures a fixed retrieval policy over archived **user statements**, not the general quality of either extension, tool-output recall, real compression scheduling, or total cost. No external code runs in the default tests. To include the actual [billion-context](https://www.npmjs.com/package/billion-context/v/0.1.219) kernel and proxy handlers, install the pinned version in a scratch directory. The adapter depends on internal module names and checks the version; it must be reviewed for a new release. Tested with Node 26 and Bun 1.4.2.

```sh
D=$(mktemp -d)
npm install --prefix "$D" --ignore-scripts --no-audit --no-fund billion-context@0.1.219
BC="$D/node_modules/billion-context"
bun bench/recovery.ts --bc="$BC" --out="$D/report"
bun test test/recovery.test.ts
# Optional and billable: sends synthetic data to a configured model via Pi.
bun bench/recovery.ts --bc="$BC" --reader=provider/model --out="$D/reader"
bun bench/recovery-live.ts provider/model
```

`--only=overflow`, `--only=changes` or `--only=churn` restricts the paired run. Each scenario writes raw views, queries, tool returns and scores to JSON with `--out`. The two arms get the same user statements, acknowledgements and read traffic for 100 rounds, **20 forced cuts** of five rounds each, and identical neutral narrative text. The five-round blocks exceed BC's minimum range size. Pi uses native tool-call/result structures, BC uses core messages with textual read labels and tool text. Each has an unscored held-back tail to allow compaction. Pi's `buildCut` merges the previous view; BC's `processTurn` plus `executeAnthropicProxyTool` creates 20 active blocks. The adapter checks actual coverage, includes the retained first-user anchor in the BC view, and verifies independent recovery via `decompress(full:true)` for every block. It runs with a temporary home, sessions directory and temp directory. No BC backend, subagents, network proxy or scheduling loop is used. A capable writer could itself retain more facts in either arm.

For each probe give one fixed query to the registered `zip_recall` tool or BC's `search_context` using its normal limit (5). The retrieval score requires the **whole expected quotation** in that probe's own result. `partial` candidates are evidence, not automatically active decisions. For each arm a fresh reader sees the whole final view and all that scenario's primary questions and search results together, capped at 1,600 code units per result. The reader receives neither labels nor expected answers. It can use adjacent evidence from another question; its score is separate from individual snippet hits. No further tool calls are allowed. The additional wide BC pass on churn uses limit 20 and the full returns **without** the cap. Expanded scores do not include the default pass. The six rephrased queries and churn's alternate subject-only queries are offline retrieval checks, not additional reader questions.

| Scenario | Full quote in own default result: zip / BC | Reader answers: zip / BC | View + returned chars: zip / BC |
|---|---:|---:|---:|
| Six overflow facts + three unknowns | 6/6 / 6/6 | 9/9 / 9/9 | 9,756 + 1,444 / 2,474 + 3,932 |
| Changes, withdrawal, scope and three unknowns | 7/7 / 7/7 | 10/10 / 10/10 | 9,768 + 2,180 / 2,474 + 11,940 |
| 16 revisions of six subjects, two renamed fields, two unknowns | 6/6 / 0/6 | 8/8 / 2/8 | 9,784 + 5,840 / 2,474 + 12,349 |
| Churn, BC wide only | - / 5/6 | - / 8/8 | - / 2,474 + 37,236 |

GPT-6.3 Astra and Gemini 4 Neon Low independently gave the same scores on these development fixtures. BC recovered **every** target from its full archive. Default search surfaced older versions on churn; it did not lose those records. A wider search let the reader recover all answers, including one from neighboring evidence. On the six rephrased overflow queries BC led **4/6 vs 3/6**. BC's initial view was smaller in all three scenarios. The numbers count UTF-16 code units of the view and tool returns, not system prompts, JSON framing, prices, tokens, tool choice or latency. In particular, cheaper retrieval alone does not imply a cheaper conversation.

`recovery-live.ts` separately runs the local pi-zip code in actual Pi sessions with the terminal state rehydrated from a **100-cut** synthetic chain. It rewrites handles for the new entry IDs, checks that four answers are absent, and permits only `zip_recall`. The model chooses its own lookups. In a smoke test, both models got six values and one unknown right. Astra made two tool calls (one run had a tool error and recovered; another had no errors), Neon made three. These are individual observations, not a BC comparison. Repeated model runs, naturally triggered cuts, mixed-language sessions and a held-out set are still needed.

## Follow-up: cues, spelling and compact read runs

The paired figures above are the pre-cue prototype (`f40148c`); rerunning on current code should give different view sizes and alternate search scores. Use the same BC installation as above.

```sh
bun bench/cues.ts
bun bench/recovery.ts --bc="$BC" --out="$D/new-pair"
# Optional, billable. The control suppresses just the returned cue, not the tool or history.
bun bench/recovery-live.ts --cue --control provider/model
bun bench/recovery-live.ts --cue provider/model
bun bench/recovery.ts --bc="$BC" --only=overflow --read-aliases --reader=provider/model
```

* **Cues:** `bench/cues.ts` evaluates 20 independent questions on two synthetic histories, resetting to the same boundary for each question. A useful cue must actually retrieve the target evidence. Of nine questions needing hidden history, eight had useful cues. The single-word license question did not trigger. None of eleven negative controls triggered. The longest suggestion was 123 characters. This is not a measure of natural cue frequency; in a real session, one visible suggestion suppresses further cues until it leaves the kept tail.
* **Autonomous smoke test:** `--cue` asks only which city the western hub is in. On the 100-cut state, Astra used 4 calls (one tool error) in the control and 1 with the cue. Neon used 5 and 4 respectively. Both models answered correctly in both runs. Single observations on one question do not establish savings or accuracy uplift. The control uses `bench/no-cue.ts`, never a production flag.
* **Reworded queries:** of six known overflow aliases, pi-zip retrieved the target quotation for 3/6 before, 6/6 now (three literal and three explicitly tentative spelling candidates); BC 0.1.219 returned 4/6 in each query's own snippet. With `--read-aliases`, each model got 9/9 on both arms including the three unknowns: some answers are also present in other snippets or the view. These are development probes, not unseen synonyms. This does not establish superiority on real tasks.
* **Dense read runs:** the three views in table order fell from 9,756 / 9,768 / 9,784 to 8,831 / 8,843 / 8,859 code units. The 118 decoded handle rows (including repeated mentions) and parsed file operations per view compared equal. All three fixtures use the same repeated read pattern, so this is one compression example, not three independent estimates. Sparse reads and edits stay in their original format. BC still had the smaller view (2,474). These sizes exclude live suggestions, tool descriptions and retrieval results.

Design references: [LongMemEval](https://arxiv.org/abs/2410.10813) separates updates, temporal reasoning, and abstention; [LoCoMo](https://arxiv.org/abs/2402.17753) motivates tracking event histories; [Lost in the Middle](https://arxiv.org/abs/2307.03172) motivates checking the reader separately. No published datasets or scores are reused here.

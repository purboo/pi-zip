# Residency experiment: what buys the next useful lookup?

Research only, against `9bc3b3b`. Nothing here changes the Pi extension. The base fixture, version-pinned BC adapter and limitations are in [MEMORY.md](MEMORY.md). The comparison is against **billion-context 0.1.219**, not an assertion about the latest version.

## Reproduce

Use Bun and Python (`python` with `tiktoken`, tested with 0.14.0). The tokenizer is optional for the extension and the tests. Populate its `o200k_base` cache **before** replay; the meter runs a local subprocess over stdin with socket connections disabled. The paired run needs the pinned scratch installation described in MEMORY.md. Without `--bc` only the synthetic pi-zip projections run.

```sh
bun test test/residency.test.ts test/memory.test.ts test/recovery.test.ts
D=$(mktemp -d)
bun bench/residency-pair.ts --bc="$BC" --out="$D"
# Optional and billable, sends generated data ONLY; one isolated Pi call per arm and model.
bun bench/residency-reader.ts provider/model
# Optional local replay. Explicit directory, read-only, aggregate stdout, no model calls.
bun bench/residency-local.ts --sessions="$HOME/.pi/agent/sessions" --since=2026-12-13 --split=2026-12-20
```

`--out` writes only synthetic policy snapshots suitable for `memory-reader.ts`. The local runner does not follow symlinks or look up ancestor session files. Only run it on trusted local session directories. The scripts measure plain text, **not** provider billing, cache economics, tool schemas, message envelopes, extra messages, hidden reasoning, or latency. No production model tokenizer is assumed.

## First separate the jobs

The small BC view is not the same index encoded more efficiently. With the same 100 rounds, 20 forced cuts and a 70-character uninformative writer, BC retained a first-user anchor plus 20 blocks. The 2,474 characters encode to 386 reference tokens. The 8,831-character pi-zip view uses 3,177: 1,041 user requests, 772 files, 646 older index, 568 folded table, 150 everything else. Even printing just the 100 distinct raw handles one per line costs 759. That is an illustration of representation cost, not a lower bound on alternate encodings.

The `sensitivity` run holds messages constant, varies 5 / 10 / 20 forced active blocks and pads the same neutral writer response on each side. With 20 blocks and 70 / 300 / 900 / 1,800 characters per response, BC measured 386 / 1,045 / 2,725 / 5,285 tokens; full zip measured 3,177 / 3,210 / 3,294 / 3,422. Zip replaces the prior narrative, BC keeps each active block. Padding does **not** establish equivalent useful information, nor predict how many blocks a real scheduler would keep. See the distinct-facts check below.

## Candidate terminal views

`project()` is applied **after** the full production chain. Its output is not suitable as the next cut's input. All variants retain the main narrative, constraints, ledger, errors and command sections. A page is an accounting counterfactual, not a tool. Thin views do not destroy the underlying stored inputs, but missing hints or dates may still make them much harder to find.

* `full`: unmodified summary.
* `dense`: compact the entity, old index and folded table into one grouped locator per tool and argument label. Keep files, commands and other tools intact. Do not repeat already listed handles. Dates, order and hints can be lost.
* `hot`: as above but only four supplemental links, starting with recent folded rows.
* `landmarks`: also rebuild the file directory, retaining only two links per digit-normalized read path family plus irregular paths and non-reads. A deliberately aggressive control, **not** a safe file or policy format.
* `atlas`: retain all parsed handles as in `dense`, but keep disambiguating rows for repeated labels with timestamps/hints and preserve folded rows citing another handle. Like `landmarks`, factor **only exactly periodic** numbered user rows into an ordered template and integer ranges. The independent decoder must reproduce the entire user section on synthetic fixtures. This does not prove a reader interprets formulas correctly, or that removing other hints is lossless.

| Overflow arm | Characters | Resident tokens | Direct output links | Path / request answers (each reader) |
|---|---:|---:|---:|---:|
| full | 8,831 | 3,177 | 100 | 6/6, 6/6 |
| dense | 7,328 | 2,562 | 100 | 6/6, 6/6 |
| hot | 6,143 | 2,037 | 64 | 4/6, 6/6 |
| landmarks | 2,298 | 612 | 3 | 3/6, 6/6 |
| atlas | 4,845 | 1,927 | 100 | 6/6, 6/6 |

One blind pass per arm each with GPT-6.3 Astra and Gemini 4 Neon Low. Five known paths plus an absent path, five sentences by ordinal plus an omitted one. No tools or neighbor snippets. These are development checks of the zip locator interface; BC exposes blocks, not these handles, so it is not scored against them. The very repetitive fixture makes the template win unusually large. One small view can pass all user-only probes while losing almost every file locator.

### One resident copy plus actual returned text

The below sums one final view plus the separately tokenized full returns from the fixed primary searches of MEMORY.md. It is neither a multi-turn bill nor autonomous tool behavior. All zip projections share the same unmodified real `zip_recall` results. Score the target quotation in its own result, not final answer accuracy. Search queries include unknowns. Each BC block was separately recoverable in full.

| Search bundle | Full zip | Atlas | BC default | Own-result hits zip / BC |
|---|---:|---:|---:|---:|
| Overflow, 9 queries | 3,177 + 328 | 1,927 + 328 | 386 + 1,038 | 6/6, 6/6 |
| Changes, 10 queries | 3,176 + 513 | 1,926 + 513 | 386 + 3,300 | 7/7, 7/7 |
| Churn, 8 queries | 3,185 + 1,738 | 1,935 + 1,738 | 386 + 3,417 | 6/6, 0/6 |

BC wide on churn: 386 + 10,409, 5/6. In the earlier reader experiment neighboring snippets helped BC wide answer every question. Do not call a smaller footprint a win for a lower evidence score.

## Local trace check

112 distinct tool-enabled pi-zip compactions observed on one machine from 2026-12-13 through the replay on 2026-12-28. Deduplicate copied cuts by entry ID and timestamp and repeated calls by tool call ID. Follow parent IDs in each file until another compaction; union forked descendants of the same cut. Per call count each requested handle once. Of 443 requested references in 271 direct calls, 243 were already in the parsed directory and 249 appeared somewhere in summary text. The rest may be later results or otherwise unrelated; **do not** infer failure. There were also 156 grep calls without handles. The replay never assumes how their query selection might change.

| Variant | Resident, one copy per cut | Parsed directory hits | Anywhere in text | Extra page tokens | Cuts paying a page |
|---|---:|---:|---:|---:|---:|
| full | 1,004,358 | 243 | 249 | 0 | 0 |
| dense | 846,433 | 243 | 247 | 6,011 | 2 |
| hot | 703,561 | 211 | 214 | 49,168 | 16 |
| landmarks | 846,498 | 242 | 246 | 12,295 | 3 |
| atlas | 860,237 | 243 | 249 | 0 | 0 |

Charge all removed sections once per epoch if a previously present direct reference disappears from the directory or the emitted text. This is pessimistic on page size but optimistic about knowing to ask and getting it in one call. A link still printed does not imply that the model will recognize when to use it. Atlas kept all 16,804 parsed handle occurrences (unique within each cut) while saving 14.35% resident tokens, about 1,287 per cut. On the later 40 cuts: 360,586 to 309,514, 86/86 text references. **Not a holdout:** two cited handles in snippets were lost by the first pass, and motivated the cross-reference exception. This sample spans older builds, not exclusively the current serializer. Neither historical linkage nor one-copy savings measure real task success or lower bills.

## 0.11 implementation check (separate from the projections above)

```sh
bun test test/layers.test.ts
bun bench/layers.ts
bun bench/residency-local.ts --production --sessions="$HOME/.pi/agent/sessions" --since=2026-12-13
# Optional, billable; synthetic prompt only, three forced cuts, no file context/tools.
bun bench/layers.ts --writer=provider/model
```

The runtime emitter is deliberately more conservative than `project()` above. It never encodes request text into formulas. It preserves failures, test results, turn-only rows, sliced reads, look-alike disambiguators and the two latest table hints. A bounded, checksummed patch in the compaction details restores the full directory for the next cut. `layers.ts` checks all 20 expanded summaries byte-for-byte against the full chain. In overflow the terminal view went from 3,177 to 2,682 reference tokens. The original `residency-pair` and `residency-reader` experiments explicitly disable the new renderer before projecting; the ordinary `recovery` and `memory` benches now use it and propagate the metadata.

On the same local 112-cut sample, `--production` inferred section boundaries from the stored summaries, skipping ambiguous or already abridged cases. 111 changed, none grew in reference tokens. 1,004,358 to 902,979 tokens (-10.1%), all 16,804 directory links and 249/249 previously visible direct references still present. This is a retrospective one-copy comparison, not a claim about spending or task performance.

The runtime Journal does **not** accumulate arbitrary old deltas. The writer must explicitly select unchanged fact bullets. `layers.ts` drives the actual merger with a cooperative scripted writer and checks retrieval via exact `notes` phrases in original assistant replies. At 80 statements in 20 cuts, 80/80 remained literal, 80/80 could be searched separately. Scripted output 1,590 tokens vs 13,560 for full rewriting, excluding writer input (including new instructions and row labels), pricing and tool calls. At 240, 152 were literal in the final summary, 88 were evicted and 240/240 could be located individually by their **known** station labels. This does not test autonomous lookup choice.

Three-cut smoke tests with real writers (15 statements) used Journal references on both GPT-6.3 Astra and Gemini 4 Neon Low. Strict verbatim presence varied: Astra 0/15 and 15/15 on separate runs, Neon 15/15. No semantic credit is inferred for non-verbatim answers. All 15 original replies' target statements were searchable in each run. These observations do not establish reliable semantic retention or a measured production output reduction.

## Distinct assistant-only facts: a separate weakness

Put one, four or twelve new synthetic calibration statements in an assistant message in each of 20 blocks, absent from user and tool messages. Give both writers exactly those statements as the new delta. BC keeps all blocks, whereas zip's existing fresh narrative replaces its predecessor. An ideal rolling writer explicitly recopies all earlier facts every time. `journal()` instead queues actual emitted deltas in order, evicting whole oldest blocks under 10,000 narrative / 28,000 total characters before Atlas projection. It is a terminal simulation, not a new Pi write path. Only scripted writer outputs are charged, **not** prompts or actual API consumption.

| 80 facts | Visible | Resident | Total scripted writer output |
|---|---:|---:|---:|
| BC, separate blocks | 80/80 | 1,386 | 1,200 |
| Full zip, delta only | 4/80 | 3,227 | 1,200 |
| Full zip, ideal rolling | 80/80 | 4,367 | 12,600 |
| Atlas, ideal rolling | 80/80 | 3,117 | 12,600 |
| Atlas + bounded journal | 80/80 | 3,189 | 1,200 |

At 240 facts BC still shows 240, the journal 156, delta-only zip 12. The rolling oracle is not attempted beyond its budget. These numbers **are not production memory rates**: no real writer is used and normal zip explicitly asks the model to carry forward important information. This isolates the cost of repeated transcription and the point where a FIFO history fails. A journal of stale assistant claims must not become an authoritative ledger. Before shipping, test contradictory updates, carry/fallback, untrusted text, ambiguity of similar tool results, branch switches, repeated actual cuts, and naturally chosen searches on held-out tasks. A plausible next step is to preserve the canonical summary for merging, project a smaller view separately, and evaluate bounded, sourced assistant notes with selective consolidation instead of recopying everything.

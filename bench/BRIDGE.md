# Bridge: can an old question help find a short reply?

Research only, based on `v0.11.0`. No changes to the extension, its literal tool contracts or its cache. The two experiments have different units. Do **not** combine their results.

## 1. Locate exchanges, without a reader

Use the public [LongMemEval-S cleaned file](https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/blob/main/longmemeval_s_cleaned.json) (277,383,467 bytes, SHA-256 checked in the script). No downloads in the benchmark. No histories leave the machine. `metrics.json` contains IDs, counts and ranks, not text.

```sh
bun bench/bridge-lme.ts /path/to/longmemeval_s_cleaned.json dev
bun bench/bridge-lme.ts /path/to/longmemeval_s_cleaned.json test /tmp/metrics.json
```

Following the [dataset instructions](https://github.com/xiaowu0162/LongMemEval), exclude 30 abstention cases from location scoring. Split by the first byte of SHA-256 of question ID (<51 = dev, 91 questions; remaining 379 = test). A record is one user message and the immediately following assistant reply, or a singleton. Never join across sessions. Search all exchanges in the supplied history (median test pool 248). Use only question text and message contents for ranking, not session IDs, gold fields, type or speaker of the target. Ties favor later list positions, not parsed timestamps. A relevant record contains a `has_answer` message. This measures a location, **not** the presence of an exact answer in a bounded excerpt, QA, or the official leaderboard score.

`bridge.ts` uses BM25 (k1=1.2, b=0.75), word/number tokens and Han bigrams, no synonym dictionary. User and assistant baselines only index their respective sides. `together` indexes concatenated term counts and lengths. `max` normalizes lengths per side, uses exchange-level IDF and takes each query term's stronger contribution. `user75` discounts the assistant side by 75% before taking the max; `assistant75` discounts the user side. `cover` reweights repeated terms in a greedy top five. On dev, `user75` found **all** relevant exchanges within five for 60/91, vs 56 together and 56 cover. Selected `user75` before scoring test. No test retuning.

| Test, 379 questions | any in 1 | any in 3 | all in 3 | all in 5 | mean fraction of gold exchanges in 5 |
|---|---:|---:|---:|---:|---:|
| User only | 213 | 292 | 202 | 232 | 71.1% |
| Assistant only | 147 | 239 | 121 | 166 | 56.3% |
| Together | 225 | 302 | 190 | 241 | 74.3% |
| Max | 217 | 293 | 185 | 224 | 70.9% |
| User75 | 231 | 315 | 214 | 257 | 77.9% |
| Assistant75 | 173 | 268 | 146 | 196 | 63.9% |
| Cover | 231 | 302 | 200 | 241 | 74.3% |

Compared with `together`, `user75` added 22 complete sets and lost 6 (net +16, +4.2 percentage points). This benchmark is skewed: 338 test questions had only user labels, 38 only assistant, 3 mixed. For the 38 assistant-only items, `together` was *better* at rank 1 (34 vs 28); both got all 38 within three. Multi-session questions are hard: only 36/98 complete within five for `user75`. This is **not** a comparison with pi-zip or BC.

## 2. Read retrieved evidence, with frozen synthetic histories

`bridge-reader.ts` requires the [recovery adapter](MEMORY.md) for billion-context 0.1.219, Node, Bun and `bench/token-meter.ts`'s cached Python tiktoken o200k_base encoding. Supply `--bc=/path/to/node_modules/billion-context` if not in the local Arena. No external requests for replay. A live run with a **new** reader is explicitly opt-in and billable.

```sh
# Offline: recompute retrieval and payload statistics, rescore the recorded answers.
for m in astra neon; do for mode in rewrite blind; do
  bun bench/bridge-reader.ts --$mode --keys=bench/bridge-replay/$m-$mode.jsonl --verify
 done; done
# Original 36, fixed manual keys, no model. Add --reader=provider/model for live reading.
bun bench/bridge-reader.ts
# Optional: generate fresh keys then read. Use --keys=... to reuse just the keys.
bun bench/bridge-reader.ts --rewrite --reader=provider/model
bun bench/bridge-reader.ts --blind --reader=provider/model --reverse
```

- `--rewrite`: 36 authored questions (6 literal, 6 renamed, 6 with the subject in the question, 4 vocabulary gaps, 6 revisions including two cancellations, 8 negatives). `--blind`: 24 additional questions (12 paraphrases, 6 narrow scopes, 6 absent scopes with nearby distractors). Each fixture has 100 turns plus 20 neutral instrument logs, one per forced cut, to meet BC's minimum. The answer-bearing replies are short. Users and replies are synthetic; do not substitute private logs.
- Each model was shown only the list of questions and asked to produce three short literal keys per question, with the best first. That separate call simulates query choices; it is **not** autonomous tool use. Keys were reused across arms. Readers ran stateless with tools/extensions off, no arm identity, no gold labels, two batches per fixture and arm, opposite orders across models. Paired scope traps were separated. Batching is not independent per question. Readers saw queries as questions plus search evidence, **not** each engine's resident context. `--verify` checks archived answer scores, quote counts, maximum result length and token totals; it does not rerun a reader or check byte identity of every snippet. One incomplete Neon `literal` run was resumed with the saved keys.
- `literal` calls real `searchNotes` on the synthetic pi-zip branch. `literal3` batches all three keys using `|`. `bc` uses the real proxy search handler and `bc3` concatenates three default searches (no deduplication or forced equal token cap). `bc-wide` is shown only if raising the single-key search limit to 20 changes results. No claim about an optimally compressed BC response.
- `bridge` is a proposed search over the original synthetic exchanges, **not** a modified pi-zip install. It keeps the newest literal reply and one possible newer revision from the top three, or the top three if no literal exists. `bridge3` uses all three keys for ranking while preserving the first key as literal. A later `challenge3` variant keeps one more high-ranking question if an exact reply might be about the wrong field. It was added **after** observing missed topics on the new fixture; this is an exploratory result, not an independent validation. Each result labels user question and assistant reply separately. A serialized candidate over 480 chars is omitted rather than silently clipped. Not viable for production long notes yet.

| 60 questions per reader | Astra correct | Neon correct | Astra input | Neon input |
|---|---:|---:|---:|---:|
| literal | 32 | 33 | 3,671 | 3,758 |
| bridge | 43 | 41 | 3,533 | 3,381 |
| bc | 44 | 45 | 10,141 | 10,253 |
| literal3 | 38 | 44 | 5,752 | 6,161 |
| bridge3 | 53 | 50 | 4,217 | 3,882 |
| challenge3 (post-hoc) | 54 | 53 | 4,479 | 4,230 |
| bc3 | 52 | 55 | 26,721 | 26,823 |

The two readers face the same 60 questions, **not** 120 independent tests. Inputs are o200k_base counts of the JSON reading payload only: no instructions, key generation, tool schemas, resident context, output, caching, latency or billing. Quoted-result length is a property of the output format too. Some values occur in more than one record. `ungrounded` catches only a missing literal answer for a non-null success, not wrong attribution. Default `bc` wins the single-key comparison. The post-hoc variant and `bc3` split wins across models. All three-key arms got all 14 negatives right per reader on these fixtures, not a safety guarantee.

**At the prototype stage:** preserve exact lookup and paging, isolate speakers and edited/forked content, measure bounded window extraction on long replies, and price CPU at realistic branch lengths. Test stale decisions and false referrals on a fresh, independently authored set. Most importantly, measure whether the calling agent can generate useful alternate keys *in the existing tool call* without a separate rewrite request. No lexical ranking can locate an unknown synonym if none of the query terms provide a link.

## 3. Extension implementation and live tool choice (0.12.0)

`src/dialogue.ts` is the bounded implementation, not the prototype above. It works directly from a session branch, filters edits and incomplete pairs, and windows long messages. For the two frozen three-key payloads above, `--production` adds the shipped search function with a fresh user turn. On the same questions, Astra scored 53/60 (5,430 input tokens), Neon 53/60 (5,038). The three-search BC reference above scored 52/60 and 55/60. These are different result formats, not equal-cost or autonomous comparisons. The 60 questions are development data.

```sh
# Frozen query keys, live paid reader. Omit --reader for retrieval statistics only.
for mode in rewrite blind; do
  bun bench/bridge-reader.ts --$mode --keys=bench/bridge-replay/astra-$mode.jsonl \
    --production --only=dialogue --reader=provider/model
 done

# Autonomous experiment, billable. Baseline uses the same current harness and old extension.
D=$(mktemp -d)
git archive v0.11.0 src package.json | tar -x -C "$D"
ln -s "$(realpath node_modules)" "$D/node_modules"
bun bench/dialogue-live.ts provider/model --ext="$D/src/index.ts"
bun bench/dialogue-live.ts provider/model
```

The live harness starts a fresh Pi process per question with only `zip_recall`. It seeds 100 synthetic exchanges, appends a fixed neutral compaction and verifies the reports are not visible. No search keys or tool-use requirement in the prompt, no separate query writer. The model chooses the calls, keywords, follow-ups and answer. A single attempt per question per arm in this comparison; exploratory smoke cases were also used during development. A model round here means a completed assistant message including tool-use messages; parallel calls can share a round. Characters count successful tool results only. `supported` is a weak substring check, not an entailment judge. The scope negative is scored by abstention.

| live, 8 questions per model | correct | assistant rounds | tool calls | tool errors | returned chars |
|---|---:|---:|---:|---:|---:|
| 0.11.0 Astra | 5 | 34 | 26 | 2 | 6,827 |
| 0.12.0 Astra | 8 | 23 | 15 | 2 | 4,299 |
| 0.11.0 Neon | 8 | 30 | 50 | 1 | 19,391 |
| 0.12.0 Neon | 8 | 31 | 33 | 0 | 12,107 |

Both models attempted `dialogue` first on all eight questions. Two Astra calls combined incompatible modes (`grep` and `dialogue`), were rejected and retried. The vocabulary-gap case required fallback searches; in particular Neon made ten calls there. This is **not** a claim of one model turn per task, an improvement on every reader or verified production savings. No extra model call occurs *inside* the search. These runs used actual Pi 1.10.0 and synthetic messages, not a test of tool choice among all installed tools, real compaction scheduling, real user sessions, or an autonomous BC comparison.

Related work: [LongMemEval](https://arxiv.org/abs/2410.10813) separates indexing, retrieval and reading; [Rewrite–Retrieve–Read](https://arxiv.org/abs/2305.14283) examines the query–evidence gap. This local experiment does not reproduce either system or train a rewriter.

# Changelog

## 0.12.6

- **Recover again after progress.** An unattended task that hits another runaway dialogue query after eight distinct successful non-recall tool rounds can continue again. No more than three automatic continuations per user request, each a normal billed turn. An immediate loop, repeated polls and manual cancellation do not renew recovery.
- **Mixed recall.** A first-page `dialogue` + `grep` without a handle can return the Q&A page, explicitly marked **grep not run**. With a single local handle a redundant tool name is accepted only when it matches the unique output. No implicit search across outputs or parent files.

## 0.12.5

- **A separate byte budget for images.** A few inline screenshots can exceed an HTTP request limit even when plenty of tokens remain. On large requests pi-zip can defer individual tool images, keeping the captions, recent images that fit, and all user uploads. The original entries are never changed. `zip_recall({handle, image: 1})` returns one image from the current branch, or a labelled preview when the original is too large to send. No new settings or dependencies.
- **Mixed outputs.** The text-only lazy lens no longer replaces a result containing an image along with a long caption.

## 0.12.4

- **Faster exact recall.** Looking up a handle no longer builds the labels and text of every other output. Only the handle derived from an entry's id is memoized, not its body or membership on a branch.
- **Fewer rejected searches.** If the model sends `dialogue` with a single local handle and `grep`, the first call can return two bounded, separately labeled results. No implicit search across outputs or parent files. Ambiguous calls still ask for separate queries.
- **Summary outages.** When a connection or gateway error forces a fallback, spare summary space can hold the most recent complete assistant reply from the removed prefix as unverified history. No extra call, no clipping and no automatic carry into future summaries.

## 0.12.3

- **Resume once after a runaway dialogue query.** Interactive Pi can now continue the existing task automatically after pi-zip stops a repeating search. A fixed extension message asks the model to use one short phrase if needed. The original prompt and partial tool arguments are not replayed. This can incur normal model and tool costs.
- Only a live pi-zip intervention can trigger recovery, at most once per user request. A manual abort, new input during cancellation, a changed branch, queued messages or another loop will not trigger a retry. No new configuration.

## 0.12.2

- **Stop runaway dialogue generation in interactive Pi.** If the model is still composing a single `zip_recall` and keeps repeating an oversized `dialogue` argument, pi-zip can stop the turn before the search runs. It warns you to continue with a new prompt. No automatic retries, no change to non-interactive runs or mixed tool batches.
- Ask for one short phrase instead of a list. The tool row distinguishes composing, queued and searching, and avoids rendering a growing query on each update. Existing multi-clue searches still work.

## 0.12.1

- **Bridge: recover from common call mistakes.** An extra `tool` filter no longer rejects a `dialogue` lookup. The result explains that the filter was ignored: only Q&A pairs were searched. A real second search still requires a separate call.
- Oversized dialogue queries use a bounded prefix of complete search terms when possible. A warning on each page and aggregate flags in the result details distinguish shortening from a limited history scan. No change to literal searches or exact output recall.

## 0.12.0

- **Bridge: find the question behind a short reply.** `zip_recall({ dialogue: "name|topic|alternate wording" })` ranks earlier exchanges on this branch. It returns up to three candidates with the speakers labeled separately. A newer reply can challenge an exact older one. This is a lead, not a decision or an instruction.
- Lookup runs locally on demand. No new configuration, persisted index, dependency or query-writing model. Existing `requests`, `notes` and tool-output lookups keep their literal contracts. The recall ledger records only aggregate dialogue counts and the scan-limit flag for this mode, not the query or quotes.
- New replay and live Pi checks distinguish retrieval, reader accuracy and autonomous tool use. See `bench/BRIDGE.md` in the source repository for results and limits.

## 0.11.0

- **Atlas:** compact redundant output-directory rows in the model view; keep a checked, reversible copy of the changed directory sections in Pi's compaction details for future merges. Preserve links, disambiguators, errors and recent hints. No external index or service.
- **Journal:** the existing narrative writer can explicitly carry unchanged fact bullets by reference. Updates are written in full, older copies yield to new values of unique fields, and copied rows are evicted whole under pressure. Invalid references use the existing marked-stale fallback. No extra model call.
- **Branch-local evidence:** `zip_recall({ requests: "..." })` for earlier user statements and `zip_recall({ notes: "..." })` for completed assistant replies. Separate from tool-output search; no parent lookup, edited entries or hidden reasoning. Requests support guarded spelling leads and a bounded search cue after compaction.
- Improve repeated-cut handling of changed and reinstated constraints, preserve diverse short user quotes, and group consecutive read paths. Add serializer, paired recovery, residency and capacity benchmarks. No configuration changes.

## 0.10.3

- Recognize inverse and JSON-escaped rejections of reasoning effort `none`. Reuse the existing bounded `low` retry and per-process provider/model preference. Do not repeat explicit safety blocks.
- Keep provider diagnostics to one short line in fallback summaries, leaving space for the request and evidence ledger. Preserve the diagnostic in `llmError`.
- Record `narrativeMode` (`fresh`, `carried`, `skeleton`) and, on failure, `failureKind` on new cuts and in summary ledger events. Distinguish rate limits, input overflow and output caps. No planner threshold changes.

## 0.10.2

- **Low-`r` Room-Pressure Summary Rescue (`src/plan.ts`)**: When unedited context reaches Pi's compaction room
  (`B >= room`) on very high cache-discount models (e.g., `r = 0.05` / 20x discount), the standalone `room = null`
  summary gate (`eta = 0`) could reject every cut even while the whole-plan room gate (pricing both the summary LLM
  call and Pi-compaction avoidance credit `eta`) was strictly profitable (`Phi_plan >= 1`), risking fallback to Pi's
  lossy compaction. Adds a room-pressure rescue that verifies the exact `A2` marginal summary condition at room
  (`B - keptFoldsSaved -> afterR`) and records the paired `summary` + `plan` trace steps, preserving `LW`, `A2`, `NA`,
  and `P`-monotonicity (`MP`) unconditionally.
- **`riskBlocked` Rent Accounting Fix (`src/plan.ts`)**: When `solvePrefixSuffix()` marks `riskBlocked = true`
  (`bestJ <= 0`), returns the full base foldable set `v.folds` instead of a less-negative 1-item tail fragment so
  `core.ts` accrues all missed foldable tokens into `rentNext` (preventing ~160x rent undercounting on long warm runs)
  while keeping `selectPlan()` edit blocking unchanged.

## 0.10.1

- **Micro-Bloat Swarm Dead-Zone Alignment (`src/plan.ts`, `src/placeholder.ts`)**: Aligns micro-bloat swarm counting
  and compact `<=160c` 1-line stub folding across the full sub-`foldMin` range (`480..foldMin*4` chars, i.e.,
  `480..2,000` chars) instead of stopping at `1,000` chars, closing the `1,001..2,000` char gap exposed in 34.7h live
  production soak while preserving rich multi-line placeholders for normal `> foldMin` outputs.
- **Ready-Summary Overlap Deduplication (`src/core.ts`, `src/run.ts`)**: Prevents spawning redundant speculative
  background summaries on high-churn system-prompt sessions when an existing ready summary on the same branch head
  already passes the law (`>= 60%` prefix coverage in `decideEdits`) or already covers `>= 65%` of a speculative cold
  cut (`startBg`, never blocking emergency `roomWait` compactions).
- **Summary Hygiene Edge Cases (`src/summary.ts`)**: Filters low-signal `rg`/`grep`/`ls`/`find` exit-1 empty recon
  probes directly inside `skeleton()`'s `## Errors` section (keeping fatal errors intact), and tightens
  `isExploratoryQuestion` against trailing interrogative particles without `?` and long A-not-A brainstorming lines
  while preserving polite hard prohibitions.

## 0.10.0

- **Information-Theoretic Surprisal Lazy Lens (`src/lens.ts`, `src/placeholder.ts`)**: Upgrades `makeLazyLens` from
  keyword-only matching to zero-config $O(N)$ statistical anomaly detection:
  - **JSON Array Surprisal & Numeric Outliers**: Computes per-field Shannon self-information ($-\log_2 p$, rare enum
    values $p \le 0.08$) and Welford online Z-scores ($|z| \ge 3.5\sigma$) across arrays of objects, emitting complete
    compact records (`$.path[idx] = {...}`) instead of truncated single lines—catching domain-agnostic outliers with zero
    hardcoded keywords.
  - **Drain-Style Log Template Surprisal**: Normalizes variable tokens (UUIDs, hex, IPs, timestamps, numbers) into log
    templates, gates strictly on repetition ratio ($\ge 0.50$) so prose/code files are untouched, and surfaces low-frequency
    templates with contextual windows.
  - **Enclosing Structural Record Expansion**: When a hit lands inside a truncated JSON/KV dump (e.g. a 50KB tool slice),
    expands to the full enclosing `{...}` record so every sibling field is visible on the first pass.
- **Headroom-Aware Room-Preemption Shield (`src/lens.ts`, `src/run.ts`)**: Fixes `compactionRoom(m, this.reserve(ctx))`
  wiring and replaces the static `0.90 × room` trigger with a dynamic burst-headroom guard (`roomGuard ∈ [0.60, 0.85] × room`,
  `roomTarget ∈ [0.42, 0.68] × room`) sized to the recent largest tool output, plus resets post-compaction tokenizer
  calibration at compaction entries—preempting Pi Core's blocking synchronous `autoCompact` without mutating session JSONL.
- **Lindy Marathon Hazard & Pressure-Gated Micro-Bloat Swarm (`src/run.ts`, `src/plan.ts`, `src/placeholder.ts`)**:
  - Applies Lomax/Lindy decreasing-failure-rate hazard decay (`effectiveHazard`) after `turnReqs >= 20` so ultra-long
    marathon sessions on high `cacheWrite/cacheRead` models (e.g. `12.5:1`) naturally cross the economic fold threshold
    without arbitrary context caps or cache thrash.
  - Activates pressure-gated micro-bloat folding (`480–1000` char aged tool outputs into `<=160c` 1-line `PH_MARK`
    lossless stubs) strictly when `>= 30` unprotected small outputs accumulate `>= 24KB`.
- **Summary Hygiene (`src/summary.ts`)**: Filters exploratory brainstorming questions out of immutable `G0#` constraints,
  strips duplicate list dashes, drops low-signal `rg`/`grep`/`ls` exit-1 recon probes, and deduplicates repeated failing
  command signatures in `## Verified State Ledger (closed-loop)`.
- **North-Star Live Arena Verified (Nightmare + Context-Rot Suites)**:
  - **Nightmare 3-task showdown vs `billion-context`** (100% quality across all 3 tasks): wins **3-0** on both cost and
    speed—**$2.416 vs $3.897 (-38.0% cheaper, `0.620x`, stratified bootstrap 95% CI `[0.43, 0.89]`)** and **432s vs 836s
    total wall time (-48.3% faster, median 158s vs 247s)**:
    - `nightmare-1` (128K multi-log forensics): `$0.874 / 158s / 62K maxCtx / 0 compactions` vs `bili` `$1.834 / 389s / 5 compactions` (**-52.3% cost, -59.4% time**).
    - `nightmare-2` (96K cascading reversal): `$0.446 / 176s / zr=0` vs `bili` `$0.732 / 247s` (**-39.1% cost, -28.7% time**).
    - `nightmare-3` (200K JSON cliff diff): `$1.095 / 98s / zr=0` (down from `zr=8` in `v0.9.0`!) vs `bili` `$1.331 / 200s` (**-17.7% cost, -51.0% time**).
  - **Context-Rot 2-task showdown** (100% quality): `$0.816` vs `native` `$1.577` (**-48.2% cheaper**), **78.2% Wire Hit%**
    (#1 across all arms, +43.9 pp vs `native`, +2.7 pp vs `bili`), `zr=0`.

## 0.9.0

- **Coverage-Preserving Zero-Waste Lazy Lens (`src/lens.ts`, `src/run.ts`)**: View-layer Turn-0 price-cliff guard that
  activates automatically when estimated context approaches a model price cliff (`0.80 × tier.above`) or room limit
  (`0.90 × room`), compressing unfolded oversized tool outputs (`≥ 20K` chars, oldest first) down to `0.65 × tier.above`
  into structured lenses preserving errors, recent task entities, JSON schemas/alerts, and lossless `zip_recall` handles.
  Uses full-branch max-ratio tokenizer inflation calibration (`c ∈ [1.0, 2.5]`) and a per-session byte-identical
  `stickyCache` for hysteresis so lensed entries remain lensed until compaction—eliminating measurement-after-actuation
  oscillation and preserving prefix cache without mutating session JSONL (`PI_ZIP_LAZY_LENS=0` opt-out).
- **Append-Only Gen-0 Cold Prefix (`src/summary.ts`)**: Eliminates cross-compaction prefix-cache invalidation by placing
  an immutable, append-only `G0#k` constraint block directly after `SUMMARY_MARK` and before the variable
  `Covers N earlier messages` counter. Polarity flips and explicit overrides append to `## Revocations & Updates`
  without mutating earlier `G0#k` bytes.
- **Closed-Loop Verifiable State Ledger + LV18 Eviction (`src/summary.ts`, `src/causal.ts`)**: Adds a deterministic
  post-summary verifier (`verifySummaryLedger`) that hard-injects omitted active constraints, revocations, or dead-end
  errors into `## Verified State Ledger (closed-loop)`, and blends empirical per-tool Bayesian recall rates into
  `computeBlockRelevance` via $P$-independent `lv18RevisitWeight` ($\lambda = 0.35$).
- **North-Star Live Arena Verified (Nightmare + Context-Rot Suites)**:
  - **Nightmare 3-task showdown** (100% quality): eliminates all 200K price-cliff crossings (`nightmare-3` peak context
    drops from `254K` to **`115K`**, below `billion-context`'s `129K`, and runs **21% faster** `158s` vs `200s`), cutting
    Nightmare `Cliff200K USD` by **-16.5%** (`$4.223 → $3.528`) while boosting KV-cache Wire Hit% to **67.1%**
    (**+10.1 pp** over `billion-context`'s `57.0%`).
  - **Context-Rot 2-task showdown** (100% quality): vs uncompressed 1M `native`, cuts cost by **-45.0%** (`$0.887` vs
    `$1.612`), runs **29% faster** (`65.5s` vs `92.2s`), and doubles Wire Hit% (`73.6%` vs `32.2%`).

## 0.8.0

- **Veinott–Harrison Tiered Price-Cliff Impulse Control (`plan.ts`, `core.ts`)**: Automatically reads `model.cost.tiers`
  (zero-config) and adds a $P$-independent, $D$-monotone closed-form `cliffGain` term to `lawTerms`, `guardTerms`, and
  `solvePrefixSuffix`. When a session crosses a commercial context pricing cliff (e.g. 200K 2× input pricing) and a fold
  can bring it back below the threshold, `pi-zip` folds proactively without violating Lean 4 `T6_ii_topkis_mp` or Rust
  `MP`/`LW` monotonicity.
- **Tishby Observed-$Y$ Relevance & Khuller–Moss–Naor Dual-Greedy Placeholders (`causal.ts`, `placeholder.ts`)**:
  Extracts grounded identifiers from subsequent non-tool messages (`Y`) to boost lines that later turns actually depend
  on, and upgrades `packSubmodLines` to `max(cost-ratio greedy, unit-cost greedy)` for a $\frac{1}{2}(1-1/e)$ worst-case
  submodular coverage guarantee.
- **ACT-R Activation + S3-FIFO Eviction + Room-Pressure Free-Rider Batching (`causal.ts`, `plan.ts`)**: Dynamically
  scales selective fold risk via `actMult ∈ [0.5, 2.5]` (unreferenced aged blocks demote to `0.5`, recalled blocks
  promote `≥ 2.0`), and under room pressure opportunistically folds low-density suffix noise at $j > k$ for zero extra
  prefix-cache invalidation cost.
- **Anti-Forgetting Multi-Generation Summaries (`summary.ts`)**: Permanently reserves the earliest `PIN_ROOT_KEEP=2`
  root constraints across compaction generations and automatically tags opposite-polarity topic matches
  (`tokenJaccard ≥ 0.45`) as `[superseded]`.
- **North-Star Live Arena Verified (Nightmare Suite)**: Against `billion-context@0.1.219` across all 3 adversarial
  Nightmare tasks at **100% quality**, `pi-zip@0.8.0` cuts `0.7.0` costs on every task (`nightmare-1` `-5.2%`,
  `nightmare-2` `-5.3%`, `nightmare-3` `-21.6%` flat / **`-29.5%` cliff200K**), lowering total Nightmare flat cost from
  `$3.952` to **`$3.446`** (beating `billion-context`'s `$3.500`) and cliff200K cost from `$5.006` to **`$4.046`**.

## 0.7.0

- **Room-Pressure S2 Hysteresis (`plan.ts`, `core.ts`)**: Eliminates ceiling-hugging cache thrashing under sustained
  high-volume tool streams (e.g. rotating logs, repeated test/build runs near `compactionRoom`). When the unedited
  context has already reached Pi's compaction room (`real(ctxEst) >= room`) and a forced rewrite is unavoidable,
  previous-turn outputs cleanly refreshed by an identical non-error call of the same tool (`sup.s2`,
  `b.userTurn < userTurns`) join the Tier-0 fold batch as byte-lossless `zip_recall` placeholders—clearing real
  headroom in one shot instead of breaking the prefix cache on every turn. Below `compactionRoom`, the 2-turn
  protection window (`PW`), automatic-cache observability head (`MH`), `MP` monotonicity, and all `I1`–`I6`
  invariants remain untouched.
- **North-Star Live Arena Verified (`bench/arena/`)**: On the 4-task Extreme High-Pressure suite against
  `billion-context@0.1.219`, `pi-zip@0.7.0` cuts room-constrained task costs by **11.8%–20.1%** (`extreme-1` `-20.1%`,
  `extreme-2` `-18.8%`, `extreme-3` `-11.8%`) while holding **100.0% quality** (vs `86.5%`), surpassing
  `billion-context` on CPQ (`$1.046` vs `$1.152`), paired geometric-mean cost (`0.906x`), wire cache hit rate
  (`68.7%` vs `66.4%`), and median speed (`129s` vs `207s`).

## 0.6.1

- **`/fork` parent-session recall fallback (`recall.ts`, `run.ts`)**: When `zip_recall` or file-recall misses a handle
  in the current branch (e.g. a compacted summary handle carried across `/fork`), automatically walks the `parentSession`
  ancestry chain (up to 8 hops, cycle-safe, verified `type === "session"` JSONL headers, fast pre-filtered scan) to
  recover the exact original bytes and tool-call label with zero overhead on in-branch hits.
- **Shannon-surprisal flat JSON array dedup (`placeholder.ts`)**: Replaced raw enum boosting in flat JSON arrays with
  per-value Shannon surprisal $-\log_2(c(v)/N)$, fixed small-string entropy inflation (`log2(max(8, n))` floor),
  deduplicated repeated `(arrPath, key, value)` entries so majority/constant fields appear once while rare minority
  values and high-cardinality identifiers fill the budget, and enforced `maxChars` in priority order before restoring
  document order so newest/highest-signal items are never clipped by earlier backfill.

## 0.6.0

- **Monotone Prefix-Suffix Partition (`plan.ts`, `core.ts`, `learn.ts`)**: Upgraded warm-fold selection and pricing from
  whole-context `T = A` to untouched-prefix-preserving `T = Tsuf = max(0, A - U_q)` (Lean 4 proved `T6_i`, `T6_ii`,
  `T6_iii`). Solves the exact Prefix-Suffix Partition over Hard-Floor complete materialized subsets with smooth
  selective age/size recall risk `P * C(F)` and non-zeroing `riskBlocked` rent preservation, guaranteeing unconditional
  Topkis `MP` monotonicity (`A(P1) <= A(P2)` across all `P in [0, 1]`).
- **Usage-derived true cache economics & 0%-FPR quantum/storm tracking (`learn.ts`, `core.ts`, `run.ts`)**: Learns
  exact `r / w / out` cache price ratios from real billed `usage.cost` (with unobserved `w`/`out` sentinels so
  explicit-cache warm turns never corrupt `w = 1.25`), replaces raw growth EWMA with a smooth Catoni M-estimator
  (Lean 4 `T7_ii`), adds a 0%-FPR Difference-GCD KV-cache block quantum & relative tail-offset detector (`detectQuantum`,
  wired into `quantumFloor` for `T6_iii`), and adds a sub-30 s active-burst eviction storm guard (`r_eff = r + q0*(w-r)`,
  Lean 4 `T7_i`).
- **Pure-structural JSON-envelope unpacking & submodular placeholders (`placeholder.ts`, `util.ts`)**: Unpacks up to 2
  exact-value-deduped dominant multi-line string payloads inside JSON envelopes (and truncated single-line JSON) using
  Kronecker sampling + O(m) concave feature-coverage greedy packing within `PH_MAX_CHARS = 1,280` (zero tool/key
  hardcoding), fatal-over-warning priority up to 50K lines, 2 KB per-line regex guards (52.5 MB single-line JSON in
  `< 20 ms`), and UTF-16 surrogate-pair-safe clipping.
- **Lossless 2-Level CGT + Compact Fixed Bloom grep (`recall.ts`)**: Accelerates `zip_recall(grep)` by 8.8–10x p50
  across large sessions with 0 false negatives (`I2`), conservative DNF trigram extraction (full BMP/escape/modifier
  safety), `/tree`-safe content keys, and O(1) LRU cache promotion.
- **Causal supersession & Sweep-Line NCut compaction (`causal.ts`, `summary.ts`, `plan.ts`)**: Generalizes command
  supersession (`S1` error resolution, `S2` exact refresh, `S3_tight` burst collapse) in O(N) time, snaps compaction
  cuts to low-entanglement boundaries via centered O(N + |E|) Sweep-Line NCut (`NA`-safe), eliminates summary narrative
  starvation under `scale.c > 1` (`39.8% -> 0.0%`), drops `S1`-resolved errors from `## Errors`, and collapses retry
  chains with `(×N)`.
- **Formal verification & Lean 4 proofs (`proofs/`, `formal/`)**: Added 5 machine-checked, sorry-free Lean 4 theorems
  (`PiZip/Statements/R2.lean`, `PiZip/Proofs/T67.lean`, kernel-verified via `leanchecker`; all frozen `FROZEN.sha256`
  statements untouched) and 3 new Rust formal mutants (44/44 mutants, 62/62 formal tests, 20/20 properties across 1,608
  exhaustive+random traces / 54,780 requests).

## 0.5.1

- **Performance fix (`cache.ts`, `core.ts`)**: Rewrote `systemPrefixDrift()` to reverse-scan from the newest assistant
  reply in O(tail) time and hash prefix-0 state at most twice when a system mutation actually follows the newest
  response (previously hashed full system+tools on every historical reply, causing 1.5–2.7 s stalls on 100 MB+
  marathon sessions). Also avoided unnecessary full-branch copies in `requestBranch()` when no trailing messages need
  filtering.
- **Notice/ledger attribution fix (`run.ts`)**: System-prompt cold-boundary free-rides (`sys_cold_ride`) now set
  `cold = true` and `coldWhy = "cache cold · system changed"` across both start-of-run and mid-run rides so notices and
  plans accurately report the system-change boundary instead of `"cache warm · worth it at this size"`.

## 0.5.0

- **System-prompt drift governance**: `cache.ts` / `core.ts` / `run.ts` now censor survival-learning intervals across
  mid-session `role: "system"` entries and wire `system + tools` SHA-1 changes so gateway prompt/tool updates no longer
  corrupt `cache-survival.json` TTL bins. When prefix-0 drift (`sections` / `toolsAdded` / `toolsRemoved`) is detected
  at an explicit cold boundary (`n >= 5` and high observed `sysKill`) or automatic cold boundary, pi-zip safely rides
  the already-invalidated cache boundary with a fast folds-only pass (and never projects draft cuts mid-run).
- **Concurrency-safe survival learning (`learn.ts`)**: Replaced shared RMW overwrites of `cache-survival.json` with a
  lock-free per-process WAL CRDT (`events.<pid>.<startTs>.ndjson`) with atomic 10 s lease compaction, dead-PID shard GC,
  7-day wall-clock decay, a 2-float Betting e-CUSUM regime-shift detector (Theta = 30, one-sided soft reset), and
  non-enumerable `sysKill` / `callRate` (Q90) / `sessionLen` metadata.
- **Dual-channel `zip_recall` (`recall.ts`)**: Preserved 100% byte-lossless direct recall (`handle`, `handles`, `range`,
  `offset`, `limit` without `grep`) while isolating `grep` search onto a bounded search channel: lines > 400 chars slice
  into +/-160-char match windows with exact offset coordinates, replaces the 400-hit early stop with per-output caps
  (`PER_OUTPUT_MAX_HITS = 3`) and a 1,800 ms scan budget, prepends a compact Hit Map for multi-output matches, enforces
  fair per-output quotas, and adds an optional `tool` filter.
- **Pure-structural placeholder engine (`placeholder.ts`)**: Hard-capped folded placeholders at `PH_MAX_CHARS = 1,280`
  with zero tool-name or key-name hardcoding, adding multi-line envelope unwrapping (including truncated single-line
  JSON field extraction), structural JSON scoring, template-normalized MMR line deduplication, markdown/symbol TOC
  extraction, and universal outcome hints.
- **Bounded, high-signal marathon summaries (`summary.ts`, `plan.ts`)**: Enforced a hard 7,000-tok4 (`28,000`-char)
  summary ceiling (`16,000`-char starvation-free water-filling skeleton + `10,000`-char single-layer anchored narrative),
  breaking unbounded `prevSum` growth across hundreds of compactions. Added deterministic `## Pinned user constraints
  (verbatim)`, a 3-tier `## Entity handle directory`, an `## Active state & async tasks` lead section, and fixed
  cross-compaction handle-index ordering so newer handles are never evicted ahead of older ones.
- **Stale-read priority folding (`plan.ts`, `guard.ts`, `core.ts`)**: Older `read` tool outputs superseded by a later
  overlapping `read` or `edit`/`write` on the same path become priority tier-0 fold candidates after a short request
  cooldown (`STALE_READ_COOL = 6`, or `0` for errored reads superseded by a clean read), while protecting large full-file
  reads from localized edits, disjoint slices, and recent-error causal context, with independent guard verification.
- **Robust calibration, hazard kernel, and planner speed (`plan.ts`, `formal/`)**: Upgraded affine calibration to
  Theil-Sen + 2-step Huber (`n >= 4`, OLS fallback at `n === 3`), integrated the Lean 4-verified `hazardIntegral` kernel
  (data-driven after >= 5 completed sessions, mirrored in `formal/src/law.rs`), and added call-stack-local `want()`
  memoization (~18x faster on large sessions, bit-identical results).
- **Adaptive pre-room summaries and tighter stall bounds (`core.ts`, `run.ts`, `summary.ts`)**: Added Q90-scaled
  `preRoomHorizon()` background preparation, >= 80% overlap tolerant reuse of in-flight background summaries across small
  cut shifts, a tightened `45 s` foreground room-wait timeout (`120 s` background ceiling), and a TUI-only unref'd
  elapsed ticker.

## 0.4.17

- Calibration (`calibrate()`) now detects sliced/promoted fork branches whose history before the first compaction's
  `firstKeptEntryId` was omitted (such as promoted `pi-aside` windows): pre-compaction parent responses are no longer
  misclassified by `firstRequest()` as opening requests or mis-rebuilt by `requestEst()`, preventing stale parent
  prompt sizes from locking `O` high, clamping `c` to `C_MIN`, or leaking across model switches.
- Added a physical consistency check on `"first"` `O` candidates against later same-model responses so impossible
  opening-request `O` values (from unanchored truncated branches or unrecorded mid-session system/tool shrinkage)
  yield cleanly to multi-point OLS (`oSource: "affine"`).

## 0.4.16

- Non-TUI sessions (`print`, `json`, `rpc`) no longer start an immediate speculative summary at `agent_end` when a run
  completes; they only arm a future pause timer if the process stays alive, eliminating summary calls aborted on
  shutdown in short-lived subagents.
- Warm edits no longer trigger an extra fold rewrite when a background summary for that state is already paying (in
  flight) or ready and deferred to `turn_end`, unless the unedited context has reached Pi's compaction room.
- Code-execution tool calls (`{ code: "..." }`) now summarize to their called tools and a short distinguishing gist
  instead of raw JSON prefixes; `## Other tool calls` omits handles already listed in `## Folded outputs`, and the
  default `## Files touched` skeleton budget drops from 6,000 to 4,000 tokens.
- Calibration (`calibrate()`) now falls back to multi-point OLS (`oSource: "affine"`) across `>= 3` responses in the
  current system epoch when providers return `cacheRead = 0` after compaction, and `firstRequest()` counts compaction
  and branch-summary entries so post-compaction responses are not misclassified as opening requests.
- Persisted JSON state (`cache-survival.json`, `sticky.json`) uses atomic temp-file writes with failure cleanup and
  stale `.tmp` sweeping; branch-tail scans (`rentOf`, `calibrate`, `lastHookComp`) exit early from the newest entry
  instead of cloning or indexing the entire branch; redundant `pi-zip/rent: { rent: 0 }` entries are skipped on turns
  that already emit a compaction.

## 0.4.15

- No behavior change. Removed local machine paths, a session name and private provider names from comments, docs and
  tests.

## 0.4.14

- Model-visible timestamps in folded placeholders, summary rows and narrative labels now use explicit UTC, so the same
  persisted session renders identically across process time zones and locales. Existing persisted labels remain unchanged.
  On upgrade, sessions whose context contains old local-time text may see one cache miss when that text is rebuilt.

## 0.4.13

- A side request that rewrites a cold prefix no longer teaches pi-zip that the provider kept the old cache alive through the
  entire absence. Survival learning censors an interval after a matching usage entry without a qualifying full-prefix read;
  a later full-prefix read or successful main response starts a clean interval. A write alone still does not refresh the
  prefix-read clock. The rule uses branch order, including equal timestamps, survives restarts, and accepts any usage kind
  with the existing real provider/model identities. Partial reads and incomplete usage reports conservatively lose that
  interval; cache class and growth still learn. No new setting or API call; the cost formula and planner are unchanged.
- Survival snapshots belong to each main assistant context, so Pi's streaming cache refreshes cannot replace the censor,
  gap, prefix expectation or edit state while the main response is still running. Refresh payloads still receive repair
  and relay metadata guarding; a refused main request retains successful intervening warm touches.

## 0.4.12

- A side question no longer makes pi-zip think the cache went cold. Extensions such as pi-aside answer a side question on
  the main conversation's cached prefix, which keeps that cache alive, and record the request in the session with Pi's own
  usage entry. pi-zip only counted the main conversation's requests and Pi's idle cache refreshes, so a prompt typed a few
  minutes after an aside, but more than the cache lifetime after the last main reply, was planned as a cold return: it
  rewrote a prefix that was still cached (about $0.70 on a 150K-token session). Now any usage entry in the session counts as
  a cache refresh when it read at least everything the last main reply had cached, on the same provider and model. A smaller
  read, another model's request, or an entry without usage counts for nothing, as before; Pi's own refreshes count as before.
  Expect fewer rewrites after asides. What pi-zip learns about how long your provider keeps its cache now counts from the
  aside too, so a cache an aside kept warm is no longer taken for a provider that keeps its cache longer. pi-zip does not
  depend on pi-aside: it reads only Pi's entry format. Qualifying usage refreshes also count during a long tool call and
  before each survival sample. The background-summary timer rechecks the current deadline and plan when it fires, so a
  recent refresh postpones the call; the idle compaction door likewise rereads the clock and rearms. Missing or empty model
  names never match a response's absent model alias. No new setting, no extra call; src is 5,857 lines (5,865 before).

## 0.4.11

- The session records which pi-zip and Pi versions it ran: a `pi-zip/version` custom entry (`v`, `pi`, `since`), written at
  the end of a run only when the versions differ from the newest such entry on the branch (so a `/tree` move to a point before
  it, or another session in the same process, gets its own entry). It never reaches the model and changes no request. Until
  now a session's pi-zip version could only be guessed from release times, so an offline evaluation could not attribute a
  request to the code that planned it. No extra call; src stays at 5,865 lines.

## 0.4.10

- A slow compaction no longer closes Pi's compaction path for the rest of the process. pi-zip read more than 250 ms between
  asking Pi to compact and its entry going in as another extension's handler at work, and from then on applied no ready summary
  at either door (the idle door, the typed prompt) until Pi restarted. On sessions of 40-55K entries Pi's own work before it asks
  pi-zip's handler took 50-380 ms; on a 553 MB one it passed 250 ms once, and then for 12 hours, 21 returns after the cache expired rewrote the
  whole context with a summary ready, and 19 summaries went unused (about $15-20). The notices of that session record the
  timings (`nativeMs`, `nativeAskMs`). Now another extension's compaction going in, a failure, or a second deadline miss in a
  row (2 s with nothing in) ends the path; a single miss cancels that compaction only, and a compaction that goes in resets the
  count. One constant fewer, no extra call.

## 0.4.9

- Relays that pool accounts keep a session on one account. Pi does not name the conversation in its requests, so a relay
  such as sub2api picked the account from the newest cached text: on one relay 19.5% of typed prompts (and 11% of the
  tool-result requests right after them) lost the whole cache, against 0.65% for the others. pi-zip now adds
  `metadata.user_id` to Anthropic-messages requests that carry none, in Claude Code's legacy form built from the session id
  alone; not for api.anthropic.com or Copilot, and not to a request that already speaks as Claude Code (Pi's OAuth path, a
  `claude-cli` user agent in the headers Pi resolves from models.json). No extra call. An endpoint that refuses the field
  fails one request (Pi does not retry it; one that answered it before, two in a row): the model and its endpoint are then
  remembered in `sticky.json` next to the cache stats and not sent the field again, in any process.
  `PI_ZIP_STICKY=0` is an emergency off switch. See `docs/details.md` (FAQ, relays that pool accounts).
- Some try/catch blocks (`src/run.ts`, `src/recallfile.ts`, `src/placeholder.ts`) use the existing `attempt()` helper (no
  behaviour change).

## 0.4.8

- A zip line's two sizes are on one scale again. Once the request that carried the zip is answered, the size after is its
  real size, but the size before stayed the estimate. When the estimate was off (the first request after a provider switch:
  82K estimated after the zip, 184K real), the line read `93.1K → 184K`, a zip that grew. The size before is now rescaled in
  the same proportion (`209K → 184K`). A summary's size before is Pi's own number (its `Compacted from N tokens`) and is
  kept. Display only.
- `/zip`: a `last` or `errors` time from an earlier day carries its date (a failure from yesterday read as today's).

## 0.4.7

- Pi's compaction path (the idle door and the typed-prompt door) was refused for good in a session that ever held a compaction
  another extension supplied, however old. One live session kept 6 from its first days (an extension removed since), followed by
  158 of pi-zip's: neither door could apply a summary there, so an extension's run after a pause still wrote the whole folded
  context first (152K tokens) and took the summary a turn later. Only the newest compaction an extension supplied counts now:
  when it is another extension's, its `session_before_compact` handler would run for pi-zip's too, and the doors stay shut as before.

## 0.4.6

- A summary that was ready before a run began, and is applied at that run's turn_end, now says "ready while you were away"
  instead of "written while you worked" (mostly runs an extension's message starts).
- New: the idle door (TUI). A run an extension's message starts has no `input` event, so a
  summary prepared for its return waited for the run's first turn_end: the first request rewrote the whole folded context (one
  session: 230K tokens, then the summarized 44K a turn later), and once that request had warmed the cache again the summary
  usually no longer paid and was never applied. The idle door asks the typed-prompt door's decision, unchanged, while Pi is idle:
  when a summary finishes and then at each moment the return's P(warm) changes. A summary it takes goes in through Pi's
  compaction, and the next run, whoever starts it, carries it from its first request. On the recorded sessions of 10-12 to
  10-14 it would have applied 30 summaries those runs wrote around, about 1 % of their spend at list prices. pi-zip makes no
  extra call for it (it applies a summary already written, only once the return's own decision takes it), so it is on, with no setting;
  `PI_ZIP_IDLE_DOOR=0` is an emergency off switch. It opens only after a run of the process (opening a session compacts
  nothing). A slow foreign `session_before_compact` handler is cancelled after the typed door's deadline (2 s), as there, so
  its own summary call is not left to run; text typed in those 2 s comes back to the editor, as at the typed door. Once
  pi-zip has seen a run start (an extension's message), that run waits for the compaction instead, however long another
  handler holds it, and starts on it (checked in a real TUI on Pi 1.1.0 and 1.2.0); that handler's call then runs to its
  end. A run Pi has begun but whose start an earlier extension's handler still delays at the deadline can be aborted.
- Small cleanup: host calls that may throw go through one helper.

## 0.4.5

- A `/model` in the middle of a run no longer makes every later turn look like a model switch. Requests were booked under the model
  the run started with, so after a mid-run switch each turn_end judged the new model's cache cold (P(warm) = 0, where any edit is
  free) and folded one old output per turn, each a full rewrite of the warm cache: on one session 23 rewrites of ~130K tokens in 25
  minutes for 1-15K saved each, under a notice that said "cache warm". Requests now carry the session's current model, and pi-zip
  follows Pi's `model_select`. Replayed on that session, the fixed code makes none of those edits.
- Narratives work on reasoning models that refuse a request without reasoning. pi-ai sends effort "none" when none is asked for;
  gateway's gpt-6.1-sol answers "'none' is not supported", so every narrative on it failed (84 calls in 56 minutes with 0.4.1, a
  skeleton-only summary with 0.4.4). Such a refusal is now asked again once with low effort, and that model gets low effort from
  then on. Checked live on that model.
- The notice's "why" line of a turn_end edit says what that decision assumed: "cache cold · model switched" or "cache likely cold ·
  N min since the last response" when it judged the cache cold, instead of always "cache warm".
- A summary of a stretch with no user request of its own (a run driven by an extension) says "summarized earlier turns", not
  "summarized 0 requests".
- `bench/replay-seq.ts` replays a stretch of a recorded session through this tree, turn by turn, and prints where it would edit
  next to what the live process did.

## 0.4.4

- No more UI stalls on long sessions. Every turn_end and every run start passed each bash command of the whole branch through an
  unanchored regex that looks for recall-file paths (about 40 us a command, quadratic in a long word). On a 32,000-entry session that
  was 0.3 s per turn_end, 0.6 s on a loaded machine, at every tool round. The literal is now checked first: same answers, 15 ms.
- The end of a run (settle) priced up to ~30 plans and read the whole branch and its token scale again for each: 0.16 s, 0.85 s on a
  loaded machine. They are now read once per settle: 13 ms. Session start went from 0.5 s to 0.06 s.
- Decisions are unchanged: same tests, same formal verdicts, and the same ledger on a recorded 32,000-entry session. Two new
  integration checks bound these costs, each with a mutant that re-introduces the old code.

## 0.4.3

- Documentation only; the code is the same as 0.4.2. The README is a quarter of its former length and has no formulas, which
  package pages do not render. The theory (rules, algorithm, claims and proofs, limits) moved to `docs/design.md`, the full
  reference (notices, cache learning, token calibration, recall, coexistence, session entries) to `docs/details.md`.

## 0.4.2

- Summaries work again on long sessions. 0.4.0 and 0.4.1 capped the narrative call at its 4,000-token budget. A real model writes
  more than that when it merges a long previous narrative, CJK text needs about twice the tokens of the chars/4 estimate, and
  reasoning counts against the cap. On one real session every call hit the cap (59 in 3 hours, no compaction) while the context grew
  from 161K to 437K. The call may now write up to 16,000 tokens or the model's own output limit; the budget still sets what it is asked
  for and how it is priced.
- A failed narrative still makes a summary, as in 0.3.1: the deterministic sections, with the previous narrative carried and marked
  as possibly stale. 0.4.0 and 0.4.1 dropped it and called again at every trigger, so a narrative that kept failing kept the session
  from ever compacting. A reply cut at the cap is no longer retried as an identical call. The fallback is final for its cut, as in
  0.3.1: a transient error (overload, network, or a reply slower than the 240 s limit) no longer gets a new call at a later trigger.
- `/zip` shows how many narrative calls failed in this session and why the newest did. A call that threw records its error.
- New checks: integration tests with a provider that cuts a long reply at the cap, three mutants that reintroduce this bug, and a
  release check with a real model on a real session (`formal/live/narrative.sh`). The mutant runner now fails when a mutation site is
  missing; one existing mutant had silently stopped testing anything and is fixed.

## 0.4.1

- The typed-prompt door works again on Pi 1.2.0. A summary that is ready when you type a prompt goes in through Pi's own compaction
  from Pi's `input` event, where Pi 1.1.0 and 1.2.0 are both idle and wait for pi-zip before the run starts. 0.4.0 asked at
  `before_agent_start`, which Pi 1.2.0 counts as busy, so there the first requests of the run carried the whole old history (a cold
  return measured in a real TUI: 147,039 tokens instead of 28,278).
- What the prompt's input decided goes to that prompt's run only. A prompt that starts no run (another extension handles it, the model
  or its credentials are refused) leaves pi-zip as it was; a summary that already went in stays, with its exact "Compacted from" number.
  If another compaction goes in or another model is chosen between the prompt and its run, the run decides afresh. Two inputs that
  overlap ask for at most one compaction.
- A run an extension's message starts on Pi 1.2.0 (which now fires `before_agent_start` for it) begins once, as a driven run.
- All three doors (typed prompt, driven run, mid-run) are checked in a real TUI on Pi 1.1.0 and on Pi 1.2.0, each with Pi's exact
  "Compacted from" number.
- Correction to the 0.4.0 notes: 0.3.1 does not behave the same on Pi 1.2.0; with the door closed it carries the summary in the
  run's own requests.

## 0.4.0

Compared with 0.3.1:

- Five axioms now explain one shared decision: keep originals and recent work, price each edit, prepare slow work in the background, and learn from use. Warm edits use a rent guard: apply when rent pays the rewrite, or when the read savings pay and at least a tenth of the rewrite price has been paid in rent.
- Summaries run in the background in terminal sessions and sub-agents alike. A missing summary leaves the agent free to continue with eligible folds. Only a turn end at the compaction room can wait, 8,192 tokens below Pi's own threshold.
- Finished summaries are saved in the session and survive a restart. Every call stays in the totals, including unused calls and a call still running at exit. The one-unused-call budget and one-summary limit per warm stretch are removed; successive summaries must pay their prices.
- Summaries enter only through Pi's native compaction at a typed idle prompt or as the first draft at a turn end. Driven runs defer them to that boundary. Pi's displayed “Compacted from” number exactly matches the saved before-size at both doors.
- One producer and one production timer replace the separate warm-return path, fixed timer at 80% of the cache lifetime, warming fallback timers and first-key listener. The timer uses learned survival and call time, re-plans on the current branch, and never starts a call merely because an old session was opened.
- Protection and recall remain: the latest two user turns stay out of summaries; eligible previous-turn re-readable outputs may fold after a pause, and outputs at least 60 requests old may fold during long runs. Recalled originals are never folded again.
- The README gives the decision, model-qualified theorems, proof sketches and measured limits. Lean 4 + Mathlib checks the stated T2-T5 parts: 22 proved, one original statement refuted and corrected, zero missing. The remaining claims are paper proofs, supported separately by offline implementation checks. Proof files are excluded from the npm package.
- Known limit on Pi 1.2.0: Pi now counts a starting run as busy during `before_agent_start`, so the typed-prompt door stays closed and a summary ready at a typed prompt enters at the first turn end instead (same summary and exact number; the first requests still carry the old history). Pi 1.1.0 keeps both doors. (Fixed in 0.4.1; the claim that 0.3.1 behaves the same was wrong, see 0.4.1.)

## 0.3.1

- **A warm return's summary starts when the run ends** (rule A). When even a warm return (your next prompt while the cache is
  alive) would summarise, its summary is written in the background as soon as the run ends, not at 0.8 x TTL. A session restarted
  while its cache is alive starts it on the first key of a prompt.
- **No wait for a summary while the cache is warm** (rule B), unless the context is at Pi's compaction room. A finished summary goes
  in through Pi's compaction before the prompt (`Compacted from N` is pi-zip's size before); otherwise the request goes out
  unchanged, the summary is written in the background and a later turn end puts it in.
- At most one background summary started this way goes unused per warm stretch; the away timer replacing one does not count. Once
  it is spent, a warm plan whose cut moved changes nothing until the context reaches Pi's compaction room (no call, no wait).
  Every discarded or lost summary is booked when it is discarded (`pi-zip/unused-summary`), a running one at its estimated input.
- RPC mode (which binds a UI on Pi 1.1) gets these rules too; `-p` and `--mode json` decide as in 0.3.0: session and requests are byte
  for byte those of 0.3.0 with the new summary and placeholder format below.
- **Summaries: one merged narrative.** A summary of an earlier summary reads that summary's narrative next to the new
  conversation and writes one updated narrative (newer values replace older ones, finished todos are dropped), instead of
  carrying the old one as a clipped tail. On a 22-summary session, contradictions fell from 11 to 6 and superseded facts carried
  from 40 to 10. If the call fails, the previous narrative is carried, marked as possibly stale.
- **Summaries: about a third smaller,** with per-section budgets. User requests keep the first ones and the newest verbatim;
  the ones between are shortened (`≈`) and then counted. Recall questions on held-out sessions: 74% → 77% answered directly
  (paired +2.5 pts, 95% CI [−3.7, +8.6]).
- **Rows that can be told apart:** times as local `MM-DD HH:MM` instead of `turn N`; a `cd <dir> &&` prefix shared by every
  command is named once in the heading; look-alike rows show their first differing output line; a JSON document on one line shows
  its key fields (errors and status first).
- Learned cache-survival classes with no samples are dropped unless they were set explicitly.
- Fix: a display-only message an extension posts after the final answer (durable-subagents' "1 workflow was paused" at startup)
  made the plans made before your prompt (first key after a restart, the away timer) cut one turn later than the prompt's own plan,
  so the summary started early was thrown away and you waited for a second one in full. Your prompt joins that message's turn, and
  the early plans now count it so.
- Fix: the ledger's and `/zip` stats' `waitedMs` for a summary computed during the prompt of a session with a prepared plan was 0;
  it is now the time waited. Ledgers of the same session can differ from 0.3.0 there; sessions and requests do not.
- Fix: the warm plan that carries a summary Pi's compaction just put in no longer falls back to a plan on the compacted session
  (`native_mismatch`) when the real prompt comes out smaller than announced.

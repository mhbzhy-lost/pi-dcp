# Changelog

## [1.1.1] - 2026-12-22

### Fixed

- **L1 suffix score**: track downstream selected entry tokens separately from the current candidate so `between` never goes negative when adjacent candidates are scored.
- **L2 Raw Logs extraction**: anchor the L1 placeholder spill regex to full `[dcp: ...]` placeholders and restrict fallback extraction to entries recorded in `state.prunedEntryIds`, preventing arbitrary tool output substrings from spoofing `### Raw Logs`.
- **Percent nudge counter**: keep `byPercent` turn counting anchored only to prior folds/nudges so mid-session user prompts do not reset percentage-based reminders.

## [1.1.0] - 2026-12-21

### Added

- **L2 deterministic fold footers**: the fold result now carries `### Touched Files` (paths touched by successful `write` / `edit` calls and by `apply_patch` `Add File` / `Update File` / `Delete File` / `Move to` directives outside `@@` hunks, at most 12 + `(+N more)`) and `### Raw Logs` (deduplicated spill paths, at most 5), so folded tool output stays traceable without re-reading.
- **Long-iteration soft nudge**: `compress.nudgeAfterTurns` (default `18`) injects a hidden `display: false` reminder once that many assistant turns have passed since the last fold / user prompt / nudge and at least `2 × minFoldTokens` foldable tokens have piled up — even when the provider reports no context percent.
- **Out-of-window error masking**: `pruneOldErrors` (default `true`) turns large `isError` results that slid out of the tail window into placeholders keeping the tool summary, first and last diagnostic line (160 chars each, deduplicated) and a `Full output:` spill path; errors inside the tail window stay verbatim.
- **`output-guard` spill reuse**: `details.outputGuard.spillPath` is preferred over `details.fullOutputPath` for `bash`, and any non-`read` tool already carrying a spill path references it instead of being re-spilled.
- **`recomputePenaltyRatio`** (default `0.25`, range `[0, 2]`): warm-cache suffix selection now scores `saved − ratio × recomputed tokens`, so an early stale `read` no longer drags a large stable prefix out of the KV cache.

### Changed

- **Causal cold-cache detection**: the cache is cold only when the latest visible assistant message is older than `cacheTtlMs`. A just-finished `cacheWrite` (`cacheRead === 0 && cacheWrite > 0`) is warm, and a missing `timestamp` or a clock rollback degrades safely to warm with `elapsedMs: null`.
- **L1 piggyback anchors at the fold start** (`foldedEntryIds[0]`) instead of the fold end: only entries after the fold are pruned for free, and the upstream prefix is joined only when its own savings reach `minBatchSaveTokens` with a positive net score.
- **Retention ratio counts the full render**: `summaryTokens` is `ceil((summary + rendered fold result) / 4)`, so footers are included in the `< maxRetentionRatio` guard.
- LOC budget raised to `800` total non-empty lines with the new `src/facts.ts` module (pure extraction and suffix-selection algorithms); the single-file cap stays at `180`.

## [1.0.1] - 2026-11-27

### Fixed

- **L2 monotone fold protection**: stop treating failed `compress` calls as protected fold turns, and protect all sibling tool results of any protected fold turn atomically so a failed `compress` co-issued with another tool call can no longer poison all subsequent folds in the session.
- **L2 empty-window diagnostic**: return `No compressible entries available in this phase.` (instead of `Need at least 2 compressible entries to fold.`) when only non-message bookkeeping entries (`context_edit` / `pi-dcp:state`) lie after `lastFoldEndEntryId`.

## [1.0.0] - 2026-11-26

### Added

- Initial Pi 1.6.1-native tail-local context pruning and monotone folding extension built on `context_edit` session entries and `turn_end` boundary drafts.
- **L1 deterministic cache-aware pruning**: evicts stale superseded `read` outputs and masks oversized non-error tool outputs (reusing Pi's native `details.fullOutputPath` when present) while protecting the recent tail window, errors, images, and protected tools.
- **L2 monotone tail folding (`compress`)**: registers model-only `compress` tool with dual user-prompt anchoring (`U1`/`U2`), pure `replacement: null` folding, atomic tool transactions, minimum fold size, and anti-bloat guardrails.
- Branch-native state persistence via `custom` (`pi-dcp:state`) session entries and optional global/project `dcp.json` configuration.

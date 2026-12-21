# `@mhbzhy-lost/pi-dcp`

Minimal, Pi 1.6.1-native tail-local context pruning and monotone folding extension built on Pi's `context_edit` session entries and `turn_end` boundary drafts.

## Design

- **Zero sidecar / zero `context` hook / zero slash commands / zero O(n²) alignment**: all edits are branch-native `context_edit` entries, and state persists as `custom` (`pi-dcp:state`) entries in the session tree. Pi's native compaction, `/tree` branching, and threshold checks stay in sync automatically. Everything below runs unattended under `DEFAULT_CONFIG` (interactive Pi and headless `pi-worker` alike); the only model-facing surface is the `compress` tool.
- **Module A (L1 — Deterministic Cache-Aware Pruning)**:
  - Protects the recent tail window (`tailProtectTurns: 6`, `tailProtectTokens: 20000`), errors inside that window, `protectedTools` (`["subagent", "compress"]`), and image-bearing tool results.
  - Evicts stale earlier `read` outputs superseded by a later successful `edit`, `write`, or covering `read` (respecting Pi's 2000-line unbounded `read` cap).
  - Masks oversized non-error tool outputs (`>= 2000` tokens): `bash` reuses `details.outputGuard.spillPath` (then Pi's native `details.fullOutputPath`) when present and otherwise spills the full output once to a temp file; any other non-`read` tool that already carries a spill path references it too. A truncated remnant whose upstream spill failed (`outputGuard.truncated` without `spillPath`) is never re-spilled or labelled `Full output:`.
  - Masks large `isError` results that slid out of the tail window (`pruneOldErrors: true`), keeping the tool summary plus the first/last diagnostic line and a `Full output:` spill path; in-window errors stay verbatim.
  - Cache-aware selection: the cache is cold only when the latest assistant message is older than `cacheTtlMs` (a long-running tool crossed the TTL); a just-written cache, a missing `timestamp`, or a clock rollback all count as warm. Cold flushes everything (`>= coldCacheMinSaveTokens`); warm picks the suffix start that maximises `saved − recomputePenaltyRatio × recomputed tokens` once savings reach `minBatchSaveTokens` (`20000`), and when L2 folds in the same turn only entries after the fold start are pruned for free unless the upstream segment alone clears the batch floor with a positive net score.
- **Module B (L2 — Monotone Tail Folding via `compress`)**:
  - Registers `compress` (`exposure: "model-only"`, parameters `{ topic, summary, keepRecentTurns? }`).
  - Pins both the initial user prompt (`U1`) and the active latest user prompt (`U2`) verbatim.
  - Emits pure `replacement: null` edits for folded entries while letting the `compress` tool call carry the structured summary once — zero summary duplication and strict role alternation across Anthropic, Gemini, and OpenAI.
  - Enforces atomic tool transactions, monotone fold boundaries (never re-folding prior folds), minimum fold size (`3000` tokens), and anti-bloat ratio (`< 0.7`). `summaryTokens` counts the fully rendered fold result, so footers can never bypass the ratio.
  - Renders deterministic `### Preserved User Prompts`, `### Touched Files` (successful `write` / `edit` paths plus `apply_patch` `Add File` / `Update File` / `Delete File` / `Move to` sources and targets, at most 12) and `### Raw Logs` (spill paths, at most 5) footers inside the fold result.
  - Uses incremental `systemPromptOptions.sections["dcp"]` (never replaces `systemPrompt`) and tail `custom_message` soft nudges (`display: false`): by context percent (`nudgePercent` / `nudgeMinTurns`) or after `nudgeAfterTurns` (`18`) turns since the last fold / user prompt / nudge once `>= 2 × minFoldTokens` foldable tokens have piled up.

## Configuration (Optional)

Defaults work out of the box. Optional overrides in `${PI_CODING_AGENT_DIR:-~/.pi/agent}/dcp.json` and `<cwd>/.pi/dcp.json` (project overrides global; invalid JSON or keys warn and fall back to defaults without disabling the extension).

- Note: `<cwd>/.pi/dcp.json` is resolved against `process.cwd()` at extension load time.
- Note: setting `protectedTools` replaces the default list (`["subagent", "compress"]`), so include `"compress"` and `"subagent"` if you want to keep them protected.
- Note: `devDependencies` pin `@earendil-works/pi-*@1.6.0` (latest public npm release) for deterministic local tests; `peerDependencies` use `"*"` so runtime always uses the host Pi (`>= 1.6.0` / `1.6.1`).
- Keys added in `1.1.0`: `recomputePenaltyRatio` (`0.25`, range `[0, 2]`), `pruneOldErrors` (`true`), `compress.nudgeAfterTurns` (`18`, range `[4, 200]`).

## Development

```bash
npm install
npm run typecheck
npm test
npm run check:loc
```

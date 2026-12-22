import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import type { ToolCallInfo } from "./state.ts";

type Dict = Record<string, unknown>;
const dict = (v: unknown): Dict => (v && typeof v === "object" && !Array.isArray(v) ? (v as Dict) : {});
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/** Prefer output-guard's spill file, then Pi's native bash `details.fullOutputPath`. */
export function extractSpillPath(details: unknown): string | undefined {
  const d = dict(details);
  const guard = dict(d.outputGuard);
  if (nonEmpty(guard.spillPath)) return guard.spillPath;
  return nonEmpty(d.fullOutputPath) ? d.fullOutputPath : undefined;
}

/** output-guard truncated the text but could not spill it: `content` is a lossy remnant that must never be re-spilled as "full". */
export function isTruncatedWithoutSpill(details: unknown): boolean {
  return dict(dict(details).outputGuard).truncated === true && extractSpillPath(details) === undefined;
}

/** First and last non-empty diagnostic lines (trimmed, each capped at `maxLen`); identical when the error is a single line. */
export function extractErrorLines(text: string, maxLen = 160): { first: string; last: string } {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const cap = (l: string) => (l.length > maxLen ? `${l.slice(0, maxLen - 1)}…` : l);
  return { first: cap(lines[0] ?? ""), last: cap(lines[lines.length - 1] ?? "") };
}

const PATCH_FILE_RE = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+)$/;

/**
 * Files touched by Codex-style `*** Begin Patch` directives outside `@@` hunks: directives always start at column 0 while
 * hunk bodies are prefixed with ` `/`+`/`-` and therefore never match. Sources and `Move to` targets both count; deduped.
 */
export function extractPatchFiles(patchText: string): string[] {
  const files: string[] = [];
  for (const raw of patchText.split("\n")) {
    if (!raw.startsWith("***")) continue;
    const file = PATCH_FILE_RE.exec(raw.trimEnd())?.[1]?.trim();
    if (file && !files.includes(file)) files.push(file);
  }
  return files;
}

const WRITE_TOOLS = new Set(["write", "edit"]);
const isApplyPatch = (name: string) => /(?:^|__)apply_patch$/.test(name);
const MAX_TOUCHED_FILES = 12, MAX_SPILL_PATHS = 5, TOUCHED_PATH_CHARS = 120, SPILL_PATH_CHARS = 140;
/** L1 placeholders carry the file L1 spilled for an entry; L2 must keep that pointer once the placeholder is folded away. */
const L1_PLACEHOLDER_SPILL_RE = /^\[dcp: [^\n]+\. Full output: ([^\n]+?) \(use read to inspect\)\]$/;

/** Deterministic fold footers: files touched by successful write/edit/apply_patch calls and raw-log spill paths (details or pruned L1 placeholder) inside the folded span. */
export function extractFoldFacts(sortedIdx: readonly number[], contextEntries: readonly ProjectedSessionEntry[], byCallId: ReadonlyMap<string, ToolCallInfo>, prunedIds?: ReadonlySet<string>): { touchedFiles: string[]; spillPaths: string[] } {
  const files = new Map<string, string>(), spills = new Map<string, string>();
  const add = (list: Map<string, string>, value: string, maxChars: number) => {
    if (value && !list.has(value)) list.set(value, value.length > maxChars ? `${value.slice(0, maxChars - 1)}…` : value);
  };
  for (const i of sortedIdx) {
    const isPruned = !prunedIds || prunedIds.has(contextEntries[i]!.sourceEntry.id);
    for (const msg of contextEntries[i]!.messages) {
      if (msg.role !== "toolResult") continue;
      const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
      const spill = extractSpillPath(msg.details) ?? (isPruned ? L1_PLACEHOLDER_SPILL_RE.exec(text)?.[1] : undefined);
      if (spill) add(spills, spill, SPILL_PATH_CHARS);
      if (msg.isError) continue;
      const call = byCallId.get(msg.toolCallId);
      if (!call) continue;
      const args = call.arguments;
      if (WRITE_TOOLS.has(call.name)) {
        if (typeof args.path === "string") add(files, args.path, TOUCHED_PATH_CHARS);
      } else if (isApplyPatch(call.name)) {
        const patch = [args.patch, args.input].find((v): v is string => typeof v === "string");
        if (patch) for (const f of extractPatchFiles(patch)) add(files, f, TOUCHED_PATH_CHARS);
      }
    }
  }
  const touchedFiles = [...files.values()];
  if (touchedFiles.length > MAX_TOUCHED_FILES) touchedFiles.splice(MAX_TOUCHED_FILES, touchedFiles.length, `(+${touchedFiles.length - MAX_TOUCHED_FILES} more)`);
  return { touchedFiles, spillPaths: [...spills.values()].slice(0, MAX_SPILL_PATHS) };
}

export type L1Selection<T> = { selected: T[]; reason: "none" | "cold-cache" | "min-batch" | "piggyback" };

/**
 * Cache-aware suffix selection. Priority: (1) a cold cache flushes everything; (2) with a same-turn L2 fold only entries
 * after `piggybackAfterIndex` are free, and the upstream prefix is joined only when its own suffix reaches the batch floor
 * with a positive net score; (3) otherwise pick the suffix start maximising savings minus `recomputePenaltyRatio` times
 * the tokens left in place between that start and `cutIndex`.
 */
export function selectL1Candidates<T extends { index: number; saved: number }>(p: {
  candidates: readonly T[]; entryTokens: readonly number[]; cutIndex: number; isCold: boolean; piggybackAfterIndex?: number;
  minBatchSaveTokens: number; coldCacheMinSaveTokens: number; recomputePenaltyRatio: number;
}): L1Selection<T> {
  const total = p.candidates.reduce((s, c) => s + c.saved, 0);
  if (p.isCold && total >= p.coldCacheMinSaveTokens) return { selected: [...p.candidates], reason: "cold-cache" };
  const prefix = [0];
  for (const t of p.entryTokens) prefix.push(prefix[prefix.length - 1]! + t);
  const bestStart = (list: readonly T[], bound: number): number => {
    let best = -1, bestScore = 0, suffix = 0, afterTok = 0;
    for (let k = list.length - 1; k >= 0; k--) {
      suffix += list[k]!.saved;
      const between = Math.max(0, prefix[bound]! - prefix[list[k]!.index + 1]! - afterTok);
      afterTok += p.entryTokens[list[k]!.index]!;
      if (suffix < p.minBatchSaveTokens) continue;
      const score = suffix - p.recomputePenaltyRatio * between;
      if (score > bestScore) { bestScore = score; best = k; }
    }
    return best;
  };
  const fold = p.piggybackAfterIndex;
  if (fold !== undefined) {
    const split = p.candidates.findIndex((c) => c.index > fold);
    const cut = split < 0 ? p.candidates.length : split;
    const upstream = bestStart(p.candidates.slice(0, cut), fold);
    if (upstream >= 0) return { selected: p.candidates.slice(upstream), reason: "min-batch" };
    const downstream = p.candidates.slice(cut);
    return downstream.reduce((s, c) => s + c.saved, 0) > 0 ? { selected: downstream, reason: "piggyback" } : { selected: [], reason: "none" };
  }
  const k = bestStart(p.candidates, p.cutIndex);
  return k >= 0 ? { selected: p.candidates.slice(k), reason: "min-batch" } : { selected: [], reason: "none" };
}

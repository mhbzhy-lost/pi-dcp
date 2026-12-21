import type { PendingCompressPlan } from "./types.ts";

export const COMPRESS_SYSTEM_SECTION = `## Context Folding (compress)

Use the \`compress\` tool once when a coherent exploration or implementation phase is genuinely closed and its raw tool outputs are no longer needed verbatim.
- Your \`summary\` stays in context inside the \`compress\` call itself; earlier messages in the folded span are omitted cleanly.
- Structure \`summary\` with four concise parts: (1) Goal/Intent, (2) Key Findings & Decisions, (3) Exact File Paths & Symbols, (4) Open Items/Constraints.
- Do not call \`compress\` repeatedly for tiny fragments or while raw outputs are still needed for active edits.
- Pass \`keepRecentTurns\` (0-10, default 0) only if you want the most recent N completed turns before this call kept verbatim.`;

function fullPathSuffix(fullOutputPath?: string): string {
  return fullOutputPath ? `. Full output: ${fullOutputPath} (use read to inspect)` : "";
}

export function formatStaleReadPlaceholder(rawPath: string, range: string, lines: number, tokens: number, byTool: string): string {
  return `[dcp: stale read omitted — ${rawPath}${range} (${lines} lines, ~${tokens} tok), superseded by later ${byTool}]`;
}

export function formatBashPlaceholder(cmd: string, lines: number, tokens: number, fullOutputPath?: string): string {
  const shortCmd = cmd.replace(/\s+/g, " ").trim().slice(0, 80);
  return `[dcp: bash output trimmed — \`${shortCmd}\` (${lines} lines, ~${tokens} tok)${fullPathSuffix(fullOutputPath)}]`;
}

/** `read` placeholders never point at a spill file: re-reading the source keeps line numbers exact. */
export function formatToolPlaceholder(toolName: string, detail: string, lines: number, tokens: number, fullOutputPath?: string): string {
  const suffix = toolName === "read" ? ". Re-read file if needed" : fullPathSuffix(fullOutputPath);
  return `[dcp: ${toolName} output trimmed — ${detail} (${lines} lines, ~${tokens} tok)${suffix}]`;
}

export function formatErrorPlaceholder(toolName: string, detail: string, diag: { first: string; last: string }, lines: number, tokens: number, fullOutputPath?: string): string {
  const diagnostic = diag.first === diag.last ? diag.first : `${diag.first} … ${diag.last}`;
  return `[dcp: ${toolName} error masked — ${detail} (${lines} lines, ~${tokens} tok); ${diagnostic}${fullPathSuffix(fullOutputPath)}]`;
}

export function formatNudgeMessage(percent: number): string {
  return `[dcp] Context is at ~${Math.round(percent)}%. If the current exploration or implementation phase is closed, call \`compress\` once to fold it; otherwise continue working.`;
}

/** Long-iteration soft reminder: many turns since the last fold / prompt / nudge and a foldable backlog has piled up. */
export function formatLongIterationNudge(turns: number, foldableTokens: number): string {
  return `[dcp] ${turns} assistant turns since the last fold, user prompt or nudge with ~${foldableTokens} foldable tokens piled up. If the current exploration or implementation phase is closed, call \`compress\` once to fold it; otherwise continue working.`;
}

export function formatFoldResult(plan: PendingCompressPlan): string {
  const scopeNote = plan.keepRecentTurns > 0 ? ` prior to recent ${plan.keepRecentTurns} kept turn(s)` : "";
  const header = `[DCP Fold #${plan.foldNumber}: ${plan.topic}] Folded ${plan.foldedEntryIds.length} entries${scopeNote} (~${plan.compressedTokens} -> ~${plan.summaryTokens} tokens)`;
  const list = (title: string, items: string[]) => (items.length ? `### ${title}\n${items.map((i) => (i.startsWith("(+") ? i : `- ${i}`)).join("\n")}` : "");
  const sections = [plan.preservedUsersText ? `### Preserved User Prompts\n${plan.preservedUsersText}` : "", list("Touched Files", plan.touchedFiles), list("Raw Logs", plan.spillPaths)];
  return [header, ...sections.filter(Boolean)].join("\n\n");
}

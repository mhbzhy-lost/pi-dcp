import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { estimateTokens, type ContextEditEntryDraft, type ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import { extractErrorLines, extractSpillPath, isTruncatedWithoutSpill, selectL1Candidates } from "./facts.ts";
import { formatBashPlaceholder, formatErrorPlaceholder, formatStaleReadPlaceholder, formatToolPlaceholder } from "./prompts.ts";
import { buildToolCallIndex, detectCacheStatus, isVisibleAssistant, type ToolCallInfo } from "./state.ts";
import type { DcpConfig, DcpStateData } from "./types.ts";

export interface L1PruneInput {
  contextEntries: readonly ProjectedSessionEntry[];
  state: DcpStateData;
  config: DcpConfig;
  cwd: string;
  sessionId: string;
  excludeEntryIds?: ReadonlySet<string>;
  piggybackAfterIndex?: number;
  /** Test seam; defaults to `Date.now()`. */
  nowMs?: number;
}

export interface L1PruneOutput {
  edits: ContextEditEntryDraft[];
  newlyPrunedIds: string[];
  netSavedTokens: number;
  reason: "none" | "cold-cache" | "min-batch" | "piggyback";
}

interface Candidate {
  index: number;
  entryId: string;
  msg: ToolResultMessage;
  text: string;
  lines: number;
  tokens: number;
  call?: ToolCallInfo;
  staleBy?: string;
  /** Tokens saved by the no-spill placeholder; drives suffix selection. */
  saved: number;
}

const DEFAULT_READ_CAP = 2000;

function readRange(args?: Record<string, unknown>) {
  if (!args || typeof args.path !== "string" || !args.path.trim()) return null;
  const start = typeof args.offset === "number" && args.offset >= 1 ? Math.floor(args.offset) : 1;
  const limit = typeof args.limit === "number" && args.limit >= 1 ? Math.min(Math.floor(args.limit), DEFAULT_READ_CAP) : DEFAULT_READ_CAP;
  const label = args.offset !== undefined || args.limit !== undefined ? `:${start}-${start + limit - 1}` : "";
  return { rawPath: args.path, start, end: start + limit - 1, label };
}

function computeTailCutIndex(entries: readonly ProjectedSessionEntry[], protectTurns: number, protectTokens: number): number {
  let turnCut = entries.length, tokCut = entries.length, seenTurns = 0, seenTok = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const msgs = entries[i]!.messages;
    if (protectTurns > 0 && turnCut === entries.length && msgs.some(isVisibleAssistant) && ++seenTurns >= protectTurns) turnCut = i;
    if (protectTokens > 0 && tokCut === entries.length) {
      for (const m of msgs) seenTok += estimateTokens(m);
      if (seenTok >= protectTokens) tokCut = i;
    }
    if (turnCut < entries.length && tokCut < entries.length) break;
  }
  return Math.min(turnCut, tokCut);
}

function findSupersedingTool(
  entryIdx: number, normPath: string, start: number, end: number,
  entries: readonly ProjectedSessionEntry[], byCallId: Map<string, ToolCallInfo>, cwd: string,
): string | undefined {
  for (let j = entryIdx + 1; j < entries.length; j++) {
    for (const msg of entries[j]!.messages) {
      if (msg.role !== "toolResult" || msg.isError) continue;
      const call = byCallId.get(msg.toolCallId);
      if (!call) continue;
      if ((call.name === "edit" || call.name === "write") && typeof call.arguments.path === "string" && path.resolve(cwd, call.arguments.path) === normPath) {
        return call.name;
      }
      if (call.name === "read") {
        const later = readRange(call.arguments);
        if (!later || path.resolve(cwd, later.rawPath) !== normPath) continue;
        const tr = (msg.details as { truncation?: { truncated?: boolean; outputLines?: number } } | undefined)?.truncation;
        const effectiveEnd = tr?.truncated && typeof tr.outputLines === "number" ? later.start + tr.outputLines - 1 : later.end;
        if (later.start <= start && effectiveEnd >= end) return "read";
      }
    }
  }
  return undefined;
}

function spillText(text: string, config: DcpConfig, sessionId: string, entryId: string): string | undefined {
  if (!config.spillBashOutput) return undefined;
  const dir = path.join(config.spillDir ?? path.join(os.tmpdir(), "pi-dcp-spill"), sessionId.replace(/[^a-zA-Z0-9._-]/g, "_") || "session");
  const filePath = path.join(dir, `${entryId}.log`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, text, { encoding: "utf8", mode: 0o600 });
    return filePath;
  } catch { return undefined; }
}

function buildPlaceholder(c: Candidate, config: DcpConfig, sessionId: string, doSpill: boolean): string {
  if (c.staleBy && c.call?.name === "read") {
    const r = readRange(c.call.arguments);
    return formatStaleReadPlaceholder(r?.rawPath ?? "file", r?.label ?? "", c.lines, c.tokens, c.staleBy);
  }
  const cmd = typeof c.call?.arguments.command === "string" ? c.call.arguments.command : "bash";
  const toolDetail = (c.call ? JSON.stringify(c.call.arguments).slice(0, 60) : "") || "output";
  // Existing spill files are referenced, never re-written. Only bash output and error output may be spilled here, and a
  // truncated remnant without a spill file (upstream write failure) must never be disguised as `Full output:`.
  const existing = extractSpillPath(c.msg.details);
  const spillable = c.msg.isError || c.msg.toolName === "bash";
  const full = existing ?? (doSpill && spillable && config.spillBashOutput && !isTruncatedWithoutSpill(c.msg.details) ? spillText(c.text, config, sessionId, c.entryId) : undefined);
  if (c.msg.isError) return formatErrorPlaceholder(c.msg.toolName, c.msg.toolName === "bash" ? `\`${cmd}\`` : toolDetail, extractErrorLines(c.text), c.lines, c.tokens, full);
  if (c.msg.toolName === "bash") return formatBashPlaceholder(cmd, c.lines, c.tokens, full);
  if (c.msg.toolName === "read") {
    const r = readRange(c.call?.arguments);
    return formatToolPlaceholder("read", `${r?.rawPath ?? "file"}${r?.label ?? ""}`, c.lines, c.tokens);
  }
  return formatToolPlaceholder(c.msg.toolName, toolDetail, c.lines, c.tokens, full);
}

export function planL1Prune(input: L1PruneInput): L1PruneOutput {
  const { contextEntries, state, config, cwd, sessionId, excludeEntryIds, piggybackAfterIndex, nowMs } = input;
  const empty: L1PruneOutput = { edits: [], newlyPrunedIds: [], netSavedTokens: 0, reason: "none" };
  const cutIndex = computeTailCutIndex(contextEntries, config.tailProtectTurns, config.tailProtectTokens);
  if (cutIndex <= 0) return empty;
  const { byCallId } = buildToolCallIndex(contextEntries);
  const protectedSet = new Set(config.protectedTools);
  const prunedSet = new Set(state.prunedEntryIds);
  const candidates: Candidate[] = [];

  for (let i = 0; i < cutIndex; i++) {
    const pe = contextEntries[i]!;
    const entryId = pe.sourceEntry.id;
    if (pe.messages.length !== 1 || prunedSet.has(entryId) || excludeEntryIds?.has(entryId)) continue;
    const msg = pe.messages[0]!;
    if (msg.role !== "toolResult" || protectedSet.has(msg.toolName) || msg.content.some((b) => b.type === "image") || (msg.isError && !config.pruneOldErrors)) continue;
    const isError = msg.isError === true;
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const tokens = estimateTokens(msg);
    const call = byCallId.get(msg.toolCallId);
    // Old errors outside the tail window are oversized candidates; only successful reads can go stale.
    const r = !isError && msg.toolName === "read" && tokens >= config.minStaleReadTokens ? readRange(call?.arguments) : null;
    const staleBy = r ? findSupersedingTool(i, path.resolve(cwd, r.rawPath), r.start, r.end, contextEntries, byCallId, cwd) : undefined;
    if (!staleBy && tokens < config.oversizedToolTokens) continue;
    candidates.push({ index: i, entryId, msg, text, lines: text ? text.split("\n").length : 0, tokens, call, staleBy, saved: 0 });
  }
  if (!candidates.length) return empty;

  for (const c of candidates) c.saved = Math.max(0, c.tokens - Math.ceil(buildPlaceholder(c, config, sessionId, false).length / 4));
  const { isCold } = detectCacheStatus(contextEntries, config.cacheTtlMs, nowMs);
  const entryTokens = contextEntries.map((pe) => pe.messages.reduce((s, m) => s + estimateTokens(m), 0));
  const { selected, reason } = selectL1Candidates({
    candidates, entryTokens, cutIndex, isCold, piggybackAfterIndex,
    minBatchSaveTokens: config.minBatchSaveTokens, coldCacheMinSaveTokens: config.coldCacheMinSaveTokens, recomputePenaltyRatio: config.recomputePenaltyRatio,
  });
  if (!selected.length) return empty;
  if (!selected.length) return empty;

  const edits: ContextEditEntryDraft[] = [];
  const newlyPrunedIds: string[] = [];
  let netSavedTokens = 0;
  for (const c of selected) {
    const placeholder = buildPlaceholder(c, config, sessionId, true);
    const saved = Math.max(0, c.tokens - Math.ceil(placeholder.length / 4));
    if (saved <= 0) continue;
    edits.push({ type: "context_edit", targetId: c.entryId, replacement: { content: placeholder } });
    newlyPrunedIds.push(c.entryId);
    netSavedTokens += saved;
  }
  return edits.length ? { edits, newlyPrunedIds, netSavedTokens, reason } : empty;
}

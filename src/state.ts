import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ContextEditEntryDraft, ProjectedSessionEntry, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createEmptyState, STATE_CUSTOM_TYPE, type DcpStateData } from "./types.ts";

export interface ToolCallInfo {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
  assistantEntryId: string;
  assistantIndex: number;
}

export interface CacheStatus {
  isCold: boolean;
  prevCacheRead: number | null;
  elapsedMs: number | null;
}

export function isVisibleAssistant(msg: unknown): msg is AssistantMessage {
  const a = msg as AssistantMessage | undefined;
  return Boolean(a && a.role === "assistant" && a.stopReason !== "error" && a.stopReason !== "aborted");
}

export function isVisibleUser(pe: ProjectedSessionEntry): boolean {
  return pe.messages.length > 0 && pe.sourceEntry.type === "message" && pe.sourceEntry.message.role === "user";
}

export function isEditableEntry(entry: SessionEntry): boolean {
  if (entry.type === "custom_message") return true;
  if (entry.type !== "message") return false;
  const r = entry.message.role;
  return r === "user" || r === "assistant" || r === "toolResult";
}

export function reconstructState(branchEntries: readonly SessionEntry[]): DcpStateData {
  let start = 0;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i]!.type === "compaction") { start = i + 1; break; }
  }
  const active = branchEntries.slice(start);
  const activeIds = new Set(active.map((e) => e.id));
  for (let i = active.length - 1; i >= 0; i--) {
    const entry = active[i]!;
    if (entry.type !== "custom" || entry.customType !== STATE_CUSTOM_TYPE) continue;
    const raw = entry.data as Partial<DcpStateData> | undefined;
    if (!raw || raw.version !== 1) continue;
    const keep = (ids: unknown): string[] =>
      Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === "string" && activeIds.has(id)))] : [];
    const pick = (id: unknown): string | null => (typeof id === "string" && activeIds.has(id) ? id : null);
    return {
      version: 1,
      lastFoldEndEntryId: pick(raw.lastFoldEndEntryId),
      foldTurnEntryIds: keep(raw.foldTurnEntryIds),
      prunedEntryIds: keep(raw.prunedEntryIds),
      foldCount: typeof raw.foldCount === "number" && Number.isInteger(raw.foldCount) && raw.foldCount >= 0 ? raw.foldCount : 0,
      lastNudgeEntryId: pick(raw.lastNudgeEntryId),
    };
  }
  return createEmptyState();
}

export function buildToolCallIndex(contextEntries: readonly ProjectedSessionEntry[]) {
  const byCallId = new Map<string, ToolCallInfo>();
  const resultEntryIdsByCallId = new Map<string, string[]>();
  for (let i = 0; i < contextEntries.length; i++) {
    const pe = contextEntries[i]!;
    for (const msg of pe.messages) {
      if (isVisibleAssistant(msg)) {
        for (const b of msg.content) {
          if (b.type === "toolCall") {
            byCallId.set(b.id, { callId: b.id, name: b.name, arguments: (b.arguments ?? {}) as Record<string, unknown>, assistantEntryId: pe.sourceEntry.id, assistantIndex: i });
          }
        }
      } else if (msg.role === "toolResult") {
        const list = resultEntryIdsByCallId.get(msg.toolCallId) ?? [];
        list.push(pe.sourceEntry.id);
        resultEntryIdsByCallId.set(msg.toolCallId, list);
      }
    }
  }
  return { byCallId, resultEntryIdsByCallId };
}

/**
 * Cold only when the latest visible assistant message is older than `cacheTtlMs` (e.g. a long-running tool crossed the
 * TTL). A just-finished `cacheWrite` is warm; a missing `timestamp` or a clock rollback degrades safely to warm.
 */
export function detectCacheStatus(contextEntries: readonly ProjectedSessionEntry[], cacheTtlMs: number, nowMs = Date.now()): CacheStatus {
  let latest: AssistantMessage | undefined;
  for (let i = contextEntries.length - 1; i >= 0 && !latest; i--) latest = contextEntries[i]!.messages.find(isVisibleAssistant);
  const prevCacheRead = latest && typeof latest.usage?.cacheRead === "number" ? latest.usage.cacheRead : null;
  const ts = latest?.timestamp;
  if (typeof ts !== "number" || ts <= 0 || nowMs < ts) return { isCold: false, prevCacheRead, elapsedMs: null };
  const elapsedMs = nowMs - ts;
  return { isCold: elapsedMs > cacheTtlMs, prevCacheRead, elapsedMs };
}

export function sanitizeContextEditDrafts(drafts: readonly ContextEditEntryDraft[], contextEntries: readonly ProjectedSessionEntry[]): ContextEditEntryDraft[] {
  const valid = new Set(contextEntries.filter((pe) => pe.messages.length > 0 && isEditableEntry(pe.sourceEntry)).map((pe) => pe.sourceEntry.id));
  const byTarget = new Map<string, ContextEditEntryDraft>();
  for (const d of drafts) {
    if (!valid.has(d.targetId)) continue;
    const r = d.replacement;
    if (r !== null && (typeof r !== "object" || !("content" in r) || (typeof r.content !== "string" && !Array.isArray(r.content)))) continue;
    if (byTarget.get(d.targetId)?.replacement === null) continue;
    byTarget.set(d.targetId, d);
  }
  return [...byTarget.values()];
}

/** Most recent index among the given entry ids and (optionally) the latest visible user message, or -1. */
export function resolveAnchorIndex(contextEntries: readonly ProjectedSessionEntry[], sinceEntryIds: readonly (string | null)[], includeLastUser = false): number {
  let start = includeLastUser ? findLastIndex(contextEntries, isVisibleUser) : -1;
  for (const id of sinceEntryIds) if (id) start = Math.max(start, contextEntries.findIndex((pe) => pe.sourceEntry.id === id));
  return start;
}

function findLastIndex(entries: readonly ProjectedSessionEntry[], pred: (pe: ProjectedSessionEntry) => boolean): number {
  for (let i = entries.length - 1; i >= 0; i--) if (pred(entries[i]!)) return i;
  return -1;
}

export function countAssistantTurnsSince(contextEntries: readonly ProjectedSessionEntry[], sinceEntryIds: readonly (string | null)[], sinceIndex = -1): number {
  const start = Math.max(sinceIndex, resolveAnchorIndex(contextEntries, sinceEntryIds));
  let turns = 0;
  for (let i = start + 1; i < contextEntries.length; i++) if (contextEntries[i]!.messages.some(isVisibleAssistant)) turns++;
  return turns;
}

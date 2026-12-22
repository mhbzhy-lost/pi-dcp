import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { extractErrorLines, extractSpillPath, isTruncatedWithoutSpill } from "../src/facts.ts";
import { createEmptyState, DEFAULT_CONFIG, type DcpConfig } from "../src/types.ts";
import { planL1Prune } from "../src/l1-prune.ts";
import { createSession, makeAssistant, makeToolCall, makeToolResult, makeUser, repeatTokens } from "./helpers.ts";

function coldConfig(overrides?: Partial<DcpConfig>): DcpConfig {
  return {
    ...DEFAULT_CONFIG,
    tailProtectTurns: 2,
    tailProtectTokens: 0,
    coldCacheMinSaveTokens: 100,
    minBatchSaveTokens: 20_000,
    ...overrides,
  };
}

/** Far-future clock: every BASE_TS-based session is far beyond cacheTtlMs, i.e. genuinely cold. */
const COLD_NOW = 9_999_999_999_999;
/** Warm sessions end with an assistant stamped WARM_TS and are evaluated 50ms later. */
const WARM_TS = 1_800_000_000_000;
const WARM_NOW = WARM_TS + 50;

test("protects tail window by max of tailProtectTurns and tailProtectTokens", () => {
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("go"));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("c1", "bash", { command: "ls" })], usage: { cacheRead: 0, cacheWrite: 1000 } }));
  const tr1 = sm.appendMessage(makeToolResult({ toolCallId: "c1", toolName: "bash", text: repeatTokens(2500) }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("c2", "bash", { command: "pwd" })], usage: { cacheRead: 0, cacheWrite: 1000 } }));
  const tr2 = sm.appendMessage(makeToolResult({ toolCallId: "c2", toolName: "bash", text: repeatTokens(2500) }));
  sm.appendMessage(makeAssistant({ text: "recent1", usage: { cacheRead: 0, cacheWrite: 1000 } }));
  sm.appendMessage(makeAssistant({ text: "recent2", usage: { cacheRead: 0, cacheWrite: 1000 } }));

  const out = planL1Prune({
    contextEntries: sm.buildSessionProjection().entries,
    state: createEmptyState(),
    config: coldConfig({ tailProtectTurns: 2, tailProtectTokens: 2000, spillBashOutput: false }),
    cwd: "/repo",
    sessionId: "s1",
    nowMs: COLD_NOW,
  });
  // tr2 (~2500 tok) satisfies tailProtectTokens=2000, protecting tr2 while leaving tr1 eligible
  assert.deepEqual(out.newlyPrunedIds, [tr1]);
  assert.ok(!out.newlyPrunedIds.includes(tr2));
});

test("exempts isError toolResults when pruneOldErrors is off, plus protectedTools, image-bearing toolResults, already pruned, and excludeEntryIds", () => {
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("go"));
  sm.appendMessage(makeAssistant({
    toolCalls: [
      makeToolCall("cErr", "bash", { command: "fail" }),
      makeToolCall("cSub", "subagent", { task: "x" }),
      makeToolCall("cImg", "read", { path: "pic.png" }),
      makeToolCall("cPrev", "grep", { pattern: "foo" }),
      makeToolCall("cExcl", "grep", { pattern: "bar" }),
      makeToolCall("cOk", "grep", { pattern: "baz" }),
    ],
    usage: { cacheRead: 0, cacheWrite: 1000 },
  }));
  sm.appendMessage(makeToolResult({ toolCallId: "cErr", toolName: "bash", text: repeatTokens(2500), isError: true }));
  sm.appendMessage(makeToolResult({ toolCallId: "cSub", toolName: "subagent", text: repeatTokens(2500) }));
  sm.appendMessage(makeToolResult({ toolCallId: "cImg", toolName: "read", text: repeatTokens(2500), includeImage: true }));
  const trPrev = sm.appendMessage(makeToolResult({ toolCallId: "cPrev", toolName: "grep", text: repeatTokens(2500) }));
  const trExcl = sm.appendMessage(makeToolResult({ toolCallId: "cExcl", toolName: "grep", text: repeatTokens(2500) }));
  const trOk = sm.appendMessage(makeToolResult({ toolCallId: "cOk", toolName: "grep", text: repeatTokens(2500) }));
  sm.appendMessage(makeAssistant({ text: "t1", usage: { cacheRead: 0, cacheWrite: 1000 } }));
  sm.appendMessage(makeAssistant({ text: "t2", usage: { cacheRead: 0, cacheWrite: 1000 } }));

  const state = createEmptyState();
  state.prunedEntryIds = [trPrev];
  const out = planL1Prune({
    contextEntries: sm.buildSessionProjection().entries,
    state,
    config: coldConfig({ spillBashOutput: false, pruneOldErrors: false }),
    cwd: "/repo",
    sessionId: "s2",
    nowMs: COLD_NOW,
    excludeEntryIds: new Set([trExcl]),
  });
  assert.deepEqual(out.newlyPrunedIds, [trOk]);
});

test("stale read eviction respects Pi 2000-line unbounded read cap and failed edits", () => {
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("inspect"));
  sm.appendMessage(makeAssistant({
    toolCalls: [
      makeToolCall("r1", "read", { path: "src/a.ts", offset: 1, limit: 100 }),
      makeToolCall("rFar", "read", { path: "src/big.ts", offset: 5000, limit: 100 }),
      makeToolCall("rFailEdit", "read", { path: "src/c.ts", offset: 1, limit: 50 }),
    ],
    usage: { cacheRead: 0, cacheWrite: 1000 },
  }));
  const trR1 = sm.appendMessage(makeToolResult({ toolCallId: "r1", toolName: "read", text: repeatTokens(400) }));
  const trRFar = sm.appendMessage(makeToolResult({ toolCallId: "rFar", toolName: "read", text: repeatTokens(400) }));
  const trRFail = sm.appendMessage(makeToolResult({ toolCallId: "rFailEdit", toolName: "read", text: repeatTokens(400) }));

  // Later: successful edit on ./src/a.ts, unbounded read on src/big.ts (only covers 1..2000!), FAILED edit on src/c.ts
  sm.appendMessage(makeAssistant({
    toolCalls: [
      makeToolCall("e1", "edit", { path: "./src/a.ts", edits: [{ oldText: "x", newText: "y" }] }),
      makeToolCall("r2", "read", { path: "src/big.ts" }),
      makeToolCall("eFail", "edit", { path: "src/c.ts", edits: [{ oldText: "x", newText: "y" }] }),
    ],
    usage: { cacheRead: 0, cacheWrite: 1000 },
  }));
  sm.appendMessage(makeToolResult({ toolCallId: "e1", toolName: "edit", text: "ok" }));
  sm.appendMessage(makeToolResult({ toolCallId: "r2", toolName: "read", text: "short head" }));
  sm.appendMessage(makeToolResult({ toolCallId: "eFail", toolName: "edit", text: "not found", isError: true }));
  sm.appendMessage(makeAssistant({ text: "t1", usage: { cacheRead: 0, cacheWrite: 1000 } }));
  sm.appendMessage(makeAssistant({ text: "t2", usage: { cacheRead: 0, cacheWrite: 1000 } }));

  const out = planL1Prune({
    contextEntries: sm.buildSessionProjection().entries,
    state: createEmptyState(),
    config: coldConfig({ minStaleReadTokens: 200 }),
    cwd: "/repo",
    sessionId: "s3",
    nowMs: COLD_NOW,
  });
  assert.deepEqual(out.newlyPrunedIds, [trR1]);
  assert.ok(!out.newlyPrunedIds.includes(trRFar));
  assert.ok(!out.newlyPrunedIds.includes(trRFail));
  assert.match(String(out.edits[0]!.replacement?.content), /stale read omitted.*superseded by later edit/);
});

test("bash masking reuses native details.fullOutputPath, spills when absent, and degrades gracefully on unwritable dir", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-spill-test-"));
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("run"));
  sm.appendMessage(makeAssistant({
    toolCalls: [
      makeToolCall("bNative", "bash", { command: "npm test" }),
      makeToolCall("bSpill", "bash", { command: "git log -p" }),
    ],
    usage: { cacheRead: 0, cacheWrite: 1000 },
  }));
  const trNative = sm.appendMessage(makeToolResult({
    toolCallId: "bNative",
    toolName: "bash",
    text: repeatTokens(2500, "native"),
    details: { fullOutputPath: "/tmp/native-bash.log" },
  }));
  const rawSpillText = repeatTokens(2500, "custom");
  const trSpill = sm.appendMessage(makeToolResult({
    toolCallId: "bSpill",
    toolName: "bash",
    text: rawSpillText,
  }));
  sm.appendMessage(makeAssistant({ text: "t1", usage: { cacheRead: 0, cacheWrite: 1000 } }));
  sm.appendMessage(makeAssistant({ text: "t2", usage: { cacheRead: 0, cacheWrite: 1000 } }));

  const out = planL1Prune({
    contextEntries: sm.buildSessionProjection().entries,
    state: createEmptyState(),
    config: coldConfig({ spillDir }),
    cwd: "/repo",
    sessionId: "sess-a",
    nowMs: COLD_NOW,
  });
  assert.deepEqual(out.newlyPrunedIds, [trNative, trSpill]);
  const nativeContent = String(out.edits.find((e) => e.targetId === trNative)!.replacement!.content);
  assert.match(nativeContent, /Full output: \/tmp\/native-bash\.log/);
  const spillContent = String(out.edits.find((e) => e.targetId === trSpill)!.replacement!.content);
  const expectedPath = path.join(spillDir, "sess-a", `${trSpill}.log`);
  assert.ok(spillContent.includes(expectedPath));
  assert.equal(fs.readFileSync(expectedPath, "utf8"), rawSpillText);

  // Unwritable spillDir (a regular file blocking mkdir)
  const blocker = path.join(spillDir, "blocked");
  fs.writeFileSync(blocker, "x");
  const degraded = planL1Prune({
    contextEntries: sm.buildSessionProjection().entries,
    state: createEmptyState(),
    config: coldConfig({ spillDir: path.join(blocker, "nested") }),
    cwd: "/repo",
    sessionId: "sess-b",
    nowMs: COLD_NOW,
  });
  const degradedContent = String(degraded.edits.find((e) => e.targetId === trSpill)!.replacement!.content);
  assert.match(degradedContent, /bash output trimmed/);
  assert.ok(!degradedContent.includes("Full output:"));
  fs.rmSync(spillDir, { recursive: true, force: true });
});

test("batch gate defers on warm cache below minBatchSaveTokens and piggyback on warm cache respects piggybackAfterIndex", () => {
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("go"));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("c1", "grep", { pattern: "early" })], usage: { cacheRead: 5000, cacheWrite: 0 }, timestamp: 1000 }));
  const trEarly = sm.appendMessage(makeToolResult({ toolCallId: "c1", toolName: "grep", text: repeatTokens(2500) }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("c2", "grep", { pattern: "after" })], usage: { cacheRead: 6000, cacheWrite: 0 }, timestamp: 2000 }));
  const trAfter = sm.appendMessage(makeToolResult({ toolCallId: "c2", toolName: "grep", text: repeatTokens(2500) }));
  sm.appendMessage(makeAssistant({ text: "t1", usage: { cacheRead: 7000, cacheWrite: 0 }, timestamp: 3000 }));
  sm.appendMessage(makeAssistant({ text: "t2", usage: { cacheRead: 8000, cacheWrite: 0 }, timestamp: 4000 }));

  const entries = sm.buildSessionProjection().entries;
  const deferred = planL1Prune({
    contextEntries: entries,
    state: createEmptyState(),
    config: coldConfig({ minBatchSaveTokens: 20_000 }),
    cwd: "/repo",
    sessionId: "s5",
    nowMs: 4500,
  });
  assert.equal(deferred.reason, "none");
  assert.equal(deferred.edits.length, 0);

  const minBatch = planL1Prune({
    contextEntries: entries,
    state: createEmptyState(),
    config: coldConfig({ minBatchSaveTokens: 4_000 }),
    cwd: "/repo",
    sessionId: "s5",
    nowMs: 4500,
  });
  assert.equal(minBatch.reason, "min-batch");
  assert.deepEqual(minBatch.newlyPrunedIds, [trEarly, trAfter]);

  const trEarlyIdx = entries.findIndex((pe) => pe.sourceEntry.id === trEarly);
  const piggy = planL1Prune({
    contextEntries: entries,
    state: createEmptyState(),
    config: coldConfig({ minBatchSaveTokens: 20_000 }),
    cwd: "/repo",
    sessionId: "s5",
    piggybackAfterIndex: trEarlyIdx,
    nowMs: 4500,
  });
  assert.equal(piggy.reason, "piggyback");
  assert.deepEqual(piggy.newlyPrunedIds, [trAfter]);
});

test("hot cache suffix selection skips an early stale read and prunes only the 3 large greps so the stable prefix stays cached", () => {
  const sm = createSession("/repo");
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("r1", "read", { path: "src/a.ts" })], usage: { cacheRead: 5000, cacheWrite: 0 } }));
  const trRead = sm.appendMessage(makeToolResult({ toolCallId: "r1", toolName: "read", text: repeatTokens(400) }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("e1", "edit", { path: "src/a.ts", edits: [{ oldText: "x", newText: "y" }] })], usage: { cacheRead: 5000, cacheWrite: 0 } }));
  sm.appendMessage(makeToolResult({ toolCallId: "e1", toolName: "edit", text: "ok" }));
  for (let i = 0; i < 8; i++) {
    sm.appendMessage(makeAssistant({ text: repeatTokens(2500, "chat"), usage: { cacheRead: 5000, cacheWrite: 0 } }));
    sm.appendMessage(makeUser(repeatTokens(2500, "user")));
  }
  const grepIds: string[] = [];
  for (const g of ["g1", "g2", "g3"]) {
    sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall(g, "grep", { pattern: g })], usage: { cacheRead: 5000, cacheWrite: 0 } }));
    grepIds.push(sm.appendMessage(makeToolResult({ toolCallId: g, toolName: "grep", text: repeatTokens(7500) })));
  }
  sm.appendMessage(makeAssistant({ text: "t1", usage: { cacheRead: 5000, cacheWrite: 0 } }));
  sm.appendMessage(makeAssistant({ text: "t2", usage: { cacheRead: 5000, cacheWrite: 0 }, timestamp: WARM_TS }));
  assert.equal(sm.buildSessionProjection().entries[1]!.sourceEntry.id, trRead);

  // Suffix savings: read+3 greps ~= 22.9k, 3 greps ~= 22.5k (both >= 20k). Starting at the stale read would
  // invalidate the 40k stable conversation in between (penalty 0.25 * 40k), so the optimizer starts at g1.
  const out = planL1Prune({ contextEntries: sm.buildSessionProjection().entries, state: createEmptyState(), config: coldConfig(), cwd: "/repo", sessionId: "s6", nowMs: WARM_NOW });
  assert.equal(out.reason, "min-batch");
  assert.deepEqual(out.newlyPrunedIds, grepIds);
});

test("piggyback on a same-turn fold never crosses foldStartIdx for upstream savings below minBatchSaveTokens", () => {
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("go"));
  for (let i = 0; i < 3; i++) sm.appendMessage(makeAssistant({ text: `fill${i}` }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("up", "grep", { pattern: "up" })] }));
  const trUp = sm.appendMessage(makeToolResult({ toolCallId: "up", toolName: "grep", text: repeatTokens(15_000) }));
  for (let i = 0; i < 4; i++) sm.appendMessage(makeAssistant({ text: `mid${i}` }));
  const foldStart = sm.appendMessage(makeAssistant({ text: "folded phase start" }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("down", "grep", { pattern: "down" })] }));
  const trDown = sm.appendMessage(makeToolResult({ toolCallId: "down", toolName: "grep", text: repeatTokens(10_000) }));
  sm.appendMessage(makeAssistant({ text: "t1" }));
  sm.appendMessage(makeAssistant({ text: "t2", timestamp: WARM_TS }));
  const entries = sm.buildSessionProjection().entries;
  assert.equal(entries.findIndex((pe) => pe.sourceEntry.id === trUp), 5);
  assert.equal(entries.findIndex((pe) => pe.sourceEntry.id === foldStart), 10);
  assert.equal(entries.findIndex((pe) => pe.sourceEntry.id === trDown), 12);

  // 15k upstream + 10k downstream = 25k >= 20k, but upstream alone is below the batch floor: only index 12 is free.
  const out = planL1Prune({ contextEntries: entries, state: createEmptyState(), config: coldConfig(), cwd: "/repo", sessionId: "s7", nowMs: WARM_NOW, excludeEntryIds: new Set([foldStart]), piggybackAfterIndex: 10 });
  assert.equal(out.reason, "piggyback");
  assert.deepEqual(out.newlyPrunedIds, [trDown]);
});

test("reuses outputGuard.spillPath for bash and non-read tools without re-spilling, and never disguises a truncated remnant as Full output", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-spill-guard-"));
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("run"));
  sm.appendMessage(makeAssistant({ toolCalls: [
    makeToolCall("b1", "bash", { command: "npm test" }),
    makeToolCall("q1", "mcp__demo__query", { q: "x" }),
    makeToolCall("b2", "bash", { command: "pytest" }),
    makeToolCall("b3", "bash", { command: "make build" }),
  ] }));
  const guard = { truncated: true, originalChars: 90_000, originalLines: 900, keptChars: 15_000 };
  const trB1 = sm.appendMessage(makeToolResult({ toolCallId: "b1", toolName: "bash", text: repeatTokens(2500), details: { outputGuard: { ...guard, spillPath: "/tmp/og-raw.txt" } } }));
  const trQ1 = sm.appendMessage(makeToolResult({ toolCallId: "q1", toolName: "mcp__demo__query", text: repeatTokens(2500), details: { outputGuard: { ...guard, spillPath: "/tmp/og-mcp.txt" } } }));
  const trB2 = sm.appendMessage(makeToolResult({ toolCallId: "b2", toolName: "bash", text: repeatTokens(2500), details: { outputGuard: guard } }));
  const trB3 = sm.appendMessage(makeToolResult({ toolCallId: "b3", toolName: "bash", text: repeatTokens(2500), isError: true, details: { outputGuard: guard } }));
  sm.appendMessage(makeAssistant({ text: "t1" }));
  sm.appendMessage(makeAssistant({ text: "t2" }));

  const out = planL1Prune({ contextEntries: sm.buildSessionProjection().entries, state: createEmptyState(), config: coldConfig({ spillDir }), cwd: "/repo", sessionId: "s8", nowMs: COLD_NOW });
  assert.deepEqual(out.newlyPrunedIds, [trB1, trQ1, trB2, trB3]);
  const text = (id: string) => String(out.edits.find((e) => e.targetId === id)!.replacement!.content);
  assert.match(text(trB1), /bash output trimmed — `npm test`.*Full output: \/tmp\/og-raw\.txt \(use read to inspect\)/);
  assert.match(text(trQ1), /mcp__demo__query output trimmed.*Full output: \/tmp\/og-mcp\.txt \(use read to inspect\)/);
  assert.match(text(trB2), /bash output trimmed/);
  assert.doesNotMatch(text(trB2), /Full output:/);
  assert.match(text(trB3), /bash error masked — `make build`/);
  assert.doesNotMatch(text(trB3), /Full output:/);
  // Existing spill paths are referenced, never re-written; truncated remnants without a path are never spilled.
  assert.deepEqual(fs.readdirSync(spillDir), []);
  fs.rmSync(spillDir, { recursive: true, force: true });
});

test("out-of-window large isError results keep first/last diagnostic lines and spill once; in-window errors and pruneOldErrors:false stay verbatim", () => {
  const spillDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-dcp-spill-err-"));
  const errText = "\n\n   Error: expected 1 to be 2   \n" + repeatTokens(2500, "stack") + "\n\n   1 failing   \n";
  const sm = createSession("/repo");
  sm.appendMessage(makeUser("go"));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("e1", "bash", { command: "npm test" })] }));
  const trOldErr = sm.appendMessage(makeToolResult({ toolCallId: "e1", toolName: "bash", text: errText, isError: true }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("c2", "bash", { command: "ls" })] }));
  sm.appendMessage(makeToolResult({ toolCallId: "c2", toolName: "bash", text: "a b c" }));
  sm.appendMessage(makeAssistant({ text: "t1" }));
  sm.appendMessage(makeAssistant({ toolCalls: [makeToolCall("e2", "bash", { command: "npm run check" })] }));
  const trNewErr = sm.appendMessage(makeToolResult({ toolCallId: "e2", toolName: "bash", text: repeatTokens(2500, "Error"), isError: true }));
  // tailProtectTurns=2 protects the last two assistant turns (the e2 turn and t1), so only trOldErr is outside the window.
  const entries = sm.buildSessionProjection().entries;
  const run = (overrides?: Partial<DcpConfig>) =>
    planL1Prune({ contextEntries: entries, state: createEmptyState(), config: coldConfig({ spillDir, ...overrides }), cwd: "/repo", sessionId: "s9", nowMs: COLD_NOW });

  const out = run();
  assert.deepEqual(out.newlyPrunedIds, [trOldErr]);
  assert.ok(!out.newlyPrunedIds.includes(trNewErr));
  const placeholder = String(out.edits[0]!.replacement!.content);
  assert.match(placeholder, /\[dcp: bash error masked — `npm test` \(\d+ lines, ~\d+ tok\); Error: expected 1 to be 2 … 1 failing\. Full output: .*s9\/.*\.log \(use read to inspect\)\]/);
  assert.doesNotMatch(placeholder, /stack 1:/);
  const spilledPath = path.join(spillDir, "s9", `${trOldErr}.log`);
  assert.deepEqual(fs.readdirSync(path.join(spillDir, "s9")), [`${trOldErr}.log`]);
  assert.equal(fs.readFileSync(spilledPath, "utf8"), errText);

  const off = run({ pruneOldErrors: false });
  assert.equal(off.reason, "none");
  assert.equal(off.edits.length, 0);
  fs.rmSync(spillDir, { recursive: true, force: true });
});

test("extractErrorLines keeps trimmed first/last non-empty lines, dedupes identical ones and caps each at 160 chars; spill helpers are honest", () => {
  assert.deepEqual(extractErrorLines("\n  \n  boom  \n\n"), { first: "boom", last: "boom" });
  assert.deepEqual(extractErrorLines("first\nmid\nlast"), { first: "first", last: "last" });
  const long = "x".repeat(300);
  assert.deepEqual(extractErrorLines(`${long}\nok\n${long}`), { first: `${"x".repeat(159)}…`, last: `${"x".repeat(159)}…` });
  assert.deepEqual(extractErrorLines(""), { first: "", last: "" });

  assert.equal(extractSpillPath({ outputGuard: { truncated: true, spillPath: "  " }, fullOutputPath: "/native.log" }), "/native.log");
  assert.equal(extractSpillPath({ outputGuard: { truncated: true, spillPath: "/og.log" }, fullOutputPath: "/native.log" }), "/og.log");
  assert.equal(extractSpillPath({ fullOutputPath: 42 }), undefined);
  assert.equal(extractSpillPath("garbage"), undefined);
  assert.equal(isTruncatedWithoutSpill({ outputGuard: { truncated: true } }), true);
  assert.equal(isTruncatedWithoutSpill({ outputGuard: { truncated: true, spillPath: "/og.log" } }), false);
  assert.equal(isTruncatedWithoutSpill({ outputGuard: { truncated: true }, fullOutputPath: "/native.log" }), false);
  assert.equal(isTruncatedWithoutSpill({ outputGuard: { truncated: false } }), false);
  assert.equal(isTruncatedWithoutSpill(undefined), false);
});

test("selectL1Candidates does not double-subtract current candidate saved tokens (adjacent candidates stay >= 0)", async () => {
  const { selectL1Candidates } = await import("../src/facts.ts");
  const res = selectL1Candidates({
    candidates: [{ index: 0, saved: 100 }, { index: 1, saved: 10_000 }],
    entryTokens: [100, 10_000],
    cutIndex: 2,
    isCold: false,
    minBatchSaveTokens: 10_000,
    coldCacheMinSaveTokens: 100,
    recomputePenaltyRatio: 0.25,
  });
  assert.equal(res.reason, "min-batch");
  assert.deepEqual(res.selected.map((c) => c.index), [0, 1]);
});

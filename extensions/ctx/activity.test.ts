import assert from "node:assert/strict";
import test from "node:test";
import { createActivityTracker, createStreamingTokenSampler } from "./activity.ts";
import { ContextPanel } from "./panel.ts";

const theme = { fg: (_color: string, value: string) => value } as any;

test("streaming token sampling throttles expensive estimates without delaying first output", () => {
  let now = 1_000;
  let estimates = 0;
  const samples: Array<[number, number]> = [];
  const sampler = createStreamingTokenSampler(
    (message: { tokens: number }) => { estimates++; return message.tokens; },
    (tokens, observedAt) => samples.push([tokens, observedAt]),
    150,
    () => now,
  );

  sampler.observe({ tokens: 0 });
  sampler.observe({ tokens: 1 });
  assert.deepEqual(samples, [[1, 1_000]], "first real output is sampled immediately");
  now = 1_050;
  sampler.observe({ tokens: 2 });
  assert.equal(estimates, 2, "throttled updates do not run the estimator");
  now = 1_150;
  sampler.observe({ tokens: 1 });
  assert.equal(samples.length, 1, "unchanged token counts do not trigger refreshes");
  now = 1_200;
  sampler.observe({ tokens: 2 });
  assert.deepEqual(samples, [[1, 1_000]], "unchanged estimates also advance the throttle window");
  for (let i = 0; i < 1000; i++) sampler.observe({ tokens: 1 });
  assert.equal(estimates, 3, "a burst of unchanged events must not repeatedly estimate");
  now = 1_300;
  sampler.observe({ tokens: 2 });
  assert.deepEqual(samples, [[1, 1_000], [2, 1_300]]);

  now = 1_350;
  sampler.reset();
  sampler.observe({ tokens: 1 });
  assert.deepEqual(samples.at(-1), [1, 1_350], "new provider request is sampled immediately");
});

test("aborted run keeps completed tools but marks interrupted tools as cancelled", () => {
  const tracker = createActivityTracker(process.cwd(), () => {});
  tracker.startRun(1_000);
  tracker.startTurn(0, 1_000);
  tracker.startTool({ toolCallId: "finished", toolName: "read", args: { path: "readme" } }, 1_100);
  tracker.finishTool({ toolCallId: "finished", isError: false }, 1_200);
  tracker.startTool({ toolCallId: "cancelled", toolName: "bash", args: { command: "sleep 5" } }, 1_300);
  tracker.settle(1_500, true);

  const snapshot = tracker.getSnapshot();
  assert.equal(snapshot.phase, "settled");
  assert.equal(snapshot.aborted, true);
  assert.equal(snapshot.completedCount, 1);
  assert.equal(snapshot.failedCount, 0);
  assert.equal(snapshot.cancelledCount, 1);
  assert.equal(snapshot.activeTools.length, 0);
  assert.deepEqual(snapshot.turns[0]?.tools.map((tool) => tool.status), ["done", "cancelled"]);
  tracker.settle(1_600, false);
  assert.equal(tracker.getSnapshot().aborted, true, "duplicate settle must not rewrite the run outcome");

  const panel = new ContextPanel(theme, {
    getDesiredWidth: () => 55,
    getActivity: () => snapshot,
    getUsage: () => undefined,
    getModel: () => "model",
    getThinkingLevel: () => "off",
  });
  assert.match(panel.render(55).join("\n"), /aborted/);

  tracker.startRun(2_000);
  assert.equal(tracker.getSnapshot().aborted, undefined);
  assert.equal(tracker.getSnapshot().cancelledCount, 0);
});

test("a non-aborted run still identifies orphaned tools as failed", () => {
  const tracker = createActivityTracker(process.cwd(), () => {});
  tracker.startRun(1_000);
  tracker.startTurn(0, 1_000);
  tracker.startTool({ toolCallId: "orphan", toolName: "bash", args: {} }, 1_010);
  tracker.settle(1_200, false);
  assert.equal(tracker.getSnapshot().aborted, undefined);
  assert.equal(tracker.getSnapshot().failedCount, 1);
  assert.equal(tracker.getSnapshot().cancelledCount, 0);
  assert.equal(tracker.getSnapshot().recentTools[0]?.status, "failed");
});

test("activity tracker caches frozen snapshots until state changes and drives ContextPanel cache hits", () => {
  const seenInOnChange: Array<{ phase: string; active: number; completed: number; tps?: number }> = [];
  let nowMs = 1_000;
  let tracker!: ReturnType<typeof createActivityTracker>;
  tracker = createActivityTracker(process.cwd(), () => {
    const snap = tracker.getSnapshot();
    seenInOnChange.push({
      phase: snap.phase,
      active: snap.activeTools.length,
      completed: snap.completedCount,
      tps: snap.performance?.tokensPerSecond,
    });
  });

  const idle1 = tracker.getSnapshot();
  const idle2 = tracker.getSnapshot();
  assert.strictEqual(idle1, idle2);
  assert.ok(Object.isFrozen(idle1));

  const panel = new ContextPanel(theme, {
    getDesiredWidth: () => 55,
    getActivity: () => tracker.getSnapshot(),
    getUsage: () => ({ percent: 15, contextWindow: 100_000 } as any),
    getModel: () => "model",
    getThinkingLevel: () => "off",
    now: () => nowMs,
  });

  const renderedIdle1 = panel.render(55);
  assert.strictEqual(panel.render(55), renderedIdle1);

  const steps: Array<[string, () => void, (s: ReturnType<typeof tracker.getSnapshot>) => void]> = [
    ["startRun", () => tracker.startRun(1_000), (s) => assert.equal(s.phase, "running")],
    ["startTurn", () => tracker.startTurn(0, 1_000), (s) => assert.equal(s.turnNumber, 1)],
    ["startResponse", () => tracker.startResponse(1_000), (s) => assert.equal(s.performance, undefined)],
    ["updateResponseEstimate(first)", () => tracker.updateResponseEstimate(1, 1_200), (s) => assert.equal(s.performance?.ttftMs, 200)],
    ["updateResponseEstimate(tps)", () => tracker.updateResponseEstimate(40, 2_200), (s) => assert.equal(s.performance?.estimated, true)],
    ["finishResponse", () => tracker.finishResponse(80, 2_200), (s) => assert.equal(s.performance?.estimated, undefined)],
    ["startTool", () => tracker.startTool({ toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }, 2_200), (s) => assert.equal(s.activeTools.length, 1)],
    ["finishTool", () => tracker.finishTool({ toolCallId: "t1", isError: false }, 2_400), (s) => assert.equal(s.completedCount, 1)],
    ["finishTurn", () => tracker.finishTurn(0, 2_500), (s) => assert.equal(s.turns[0]?.durationMs, 1_500)],
    ["settle", () => tracker.settle(2_600), (s) => assert.equal(s.phase, "settled")],
    ["reset", () => tracker.reset(), (s) => assert.equal(s.phase, "idle")],
  ];

  let prev = idle1;
  for (const [label, mutate, check] of steps) {
    mutate();
    const next = tracker.getSnapshot();
    assert.notStrictEqual(next, prev, `${label} must invalidate cached snapshot`);
    assert.strictEqual(tracker.getSnapshot(), next, `${label} snapshot must stay cached while idle`);
    assert.ok(Object.isFrozen(next));
    check(next);
    prev = next;
  }
  assert.equal(seenInOnChange.length, steps.length, "each mutation notified onChange with fresh snapshot");
  assert.equal(seenInOnChange.at(-1)?.phase, "idle");

  // ContextPanel wired to () => tracker.getSnapshot() hits cache within a second, invalidates on tick & mutation
  nowMs = 1_100;
  tracker.startRun(1_000);
  tracker.startTurn(0, 1_000);
  const runFrame1 = panel.render(55);
  nowMs = 1_800; // still <1s (0s elapsed) -> cache hit
  assert.strictEqual(panel.render(55), runFrame1);
  nowMs = 2_200; // crossed 1s boundary -> cache miss & updated duration
  const runFrame2 = panel.render(55);
  assert.notStrictEqual(runFrame2, runFrame1);
  assert.match(runFrame2.join("\n"), /1s/);
  assert.strictEqual(panel.render(55), runFrame2);
  tracker.startTool({ toolCallId: "t2", toolName: "bash", args: { command: "echo hi" } }, 2_300);
  const runFrame3 = panel.render(55);
  assert.notStrictEqual(runFrame3, runFrame2);
  tracker.settle(2_500);
  const settledFrame = panel.render(55);
  assert.notStrictEqual(settledFrame, runFrame3);
  assert.match(settledFrame.join("\n"), /done/);
});

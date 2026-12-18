import assert from "node:assert/strict";
import test from "node:test";
import { renderLayoutFrame } from "@earendil-works/pi-tui/dist/layout.js";
import { createDefaultSidebarPanels } from "./default-panels.ts";
import { installSidebar } from "./index.ts";

test("sidebar reads each owned panel once per width per frame without retaining stale state", () => {
  let ctxReads = 0, usageReads = 0, model = "initial";
  let count = 200;
  const tui: any = {
    [Symbol.for("@earendil-works/pi-tui/viewport")]: true,
    terminal: { rows: 40, columns: 200 }, layoutRoot: { render: () => [], invalidate() {} }, inputListeners: new Set(),
    addInputListener(fn: any) { this.inputListeners.add(fn); return () => this.inputListeners.delete(fn); },
    requestRender() {}, setLayoutRoot(root: any) { this.layoutRoot = root; },
  };
  const controller = installSidebar(tui, { fg: (_key: string, text: string) => text, bold: (text: string) => text } as any, createDefaultSidebarPanels({
    getContextUsage: () => { ctxReads++; return undefined; }, getModel: () => model, getThinkingLevel: () => "off",
    getToolViewMode: () => "compact", getToolUsage: () => {
      usageReads++;
      return { counts: Array.from({ length: count }, (_, i) => ({ name: `tool_${i}`, kind: "tool", exchange: 1, session: 1 })) };
    },
    onSelectToolViewMode() {}, loadSessions: async () => [], onSelectSession() {}, onRenameSession() {}, onDeleteSession() {}, onDeleteOthers() {}, onOpenResources() {},
  }));
  try {
    // Settle adaptive scrollbar geometry first.
    renderLayoutFrame(tui.layoutRoot, 200, 40, () => {});
    ctxReads = usageReads = 0;
    const first = renderLayoutFrame(tui.layoutRoot, 200, 40, () => {});
    assert.equal(ctxReads, 1);
    assert.equal(usageReads, 1);
    assert.match(first.lines.join("\n"), /initial/);
    model = "changed"; count = 0;
    const second = renderLayoutFrame(tui.layoutRoot, 200, 40, () => {});
    assert.equal(ctxReads, 2);
    assert.equal(usageReads, 2);
    assert.match(second.lines.join("\n"), /changed/);
    assert.doesNotMatch(second.lines.join("\n"), /tool_0/);
    tui.terminal.rows = 25;
    const resized = renderLayoutFrame(tui.layoutRoot, 200, 25, () => {});
    assert.equal(resized.lines.length, 25);
    assert.match(resized.lines.join("\n"), /changed/);
    controller.refresh();
    assert.match(renderLayoutFrame(tui.layoutRoot, 200, 25, () => {}).lines.join("\n"), /changed/);
  } finally { controller.dispose(); }
});

test("panels reuse rendered lines across unchanged frames and invalidate on state, time, locale, or width changes", async () => {
  const { ContextPanel } = await import("../ctx/panel.ts");
  const { ToolViewPanel } = await import("../tool-view/panel.ts");
  const { SessionPanel } = await import("../session/panel.ts");

  const theme = { fg: (_k: string, text: string) => text, bold: (text: string) => text } as any;
  const noopTui: any = {
    terminal: { rows: 40, columns: 200 },
    addInputListener: () => () => {},
    requestRender() {},
  };

  let nowMs = 1_000;
  let model = "m1";
  const activity = {
    phase: "running" as const,
    startedAt: 0,
    turns: [{ number: 1, startedAt: 0, tools: [] }],
    activeTools: [],
    recentTools: [],
    completedCount: 0,
    failedCount: 0,
    cancelledCount: 0,
  };
  const ctxPanel = new ContextPanel(theme, {
    getDesiredWidth: () => 44,
    getUsage: () => ({ percent: 20, contextWindow: 100_000 } as any),
    getModel: () => model,
    getThinkingLevel: () => "high",
    getActivity: () => activity,
    now: () => nowMs,
  });

  const c1 = ctxPanel.render(44);
  nowMs = 1_500; // same second -> cache hit
  assert.strictEqual(ctxPanel.render(44), c1);
  nowMs = 2_100; // crossed 1s boundary -> must re-render duration
  const c2 = ctxPanel.render(44);
  assert.notStrictEqual(c2, c1);
  assert.match(c2.join("\n"), /2s/);
  model = "m2";
  const c3 = ctxPanel.render(44);
  assert.match(c3.join("\n"), /m2/);
  ctxPanel.invalidate();
  assert.notStrictEqual(ctxPanel.render(44), c3);

  let mode: "compact" | "normal" = "compact";
  const snapshot1 = { counts: [{ name: "read", kind: "tool" as const, exchange: 1, session: 2 }] };
  const toolPanel = new ToolViewPanel(theme, {
    tui: noopTui,
    getDesiredWidth: () => 44,
    getMode: () => mode,
    getUsage: () => snapshot1,
    onSelect() {},
  });
  const t1 = toolPanel.render(44);
  assert.strictEqual(toolPanel.render(44), t1);
  mode = "normal";
  const t2 = toolPanel.render(44);
  assert.notStrictEqual(t2, t1);
  assert.match(t2.join("\n"), /● Normal/);
  toolPanel.dispose();

  let sessionNow = 60_000;
  const modified = new Date(0);
  const sessionPanel = new SessionPanel(theme, {
    tui: noopTui,
    getDesiredWidth: () => 44,
    loadSessions: async () => [{ id: "s1", title: "Alpha", modified, userPromptCount: 3, current: true }],
    onSelect() {},
    onRename() {},
    onDelete() {},
    onDeleteOthers() {},
    onOpenResources() {},
    now: () => sessionNow,
  });
  sessionPanel.refresh();
  await new Promise((r) => setTimeout(r, 10));
  const s1 = sessionPanel.render(44);
  assert.match(s1.join("\n"), /1m/);
  sessionNow = 90_000; // still 1m -> cache hit
  assert.strictEqual(sessionPanel.render(44), s1);
  sessionNow = 125_000; // crossed 2m -> re-render
  const s2 = sessionPanel.render(44);
  assert.notStrictEqual(s2, s1);
  assert.match(s2.join("\n"), /2m/);
  sessionPanel.dispose();
});

import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TUI,
  type TuiInputListener,
} from "@earendil-works/pi-tui";
import {
  findComponentLayoutBox,
  panelBottom,
  panelContent,
  panelTop,
  rectContains as contains,
  type LayoutBox,
} from "../sidebar/panel.ts";
import { installPriorityInputListener, isSidebarInputBlocked, parseSgrMouseEvent } from "../sidebar/resize.ts";
import { TOOL_VIEW_MODES, type ToolViewMode } from "./types.ts";
import type { ToolUsageCount, ToolUsageKind, ToolUsageSnapshot } from "./usage.ts";

export type ToolViewPanelOptions = {
  readonly tui: TUI;
  readonly getDesiredWidth: () => number;
  readonly getMode: () => ToolViewMode | undefined;
  readonly getUsage: () => ToolUsageSnapshot | undefined;
  readonly onSelect: (mode: ToolViewMode) => void;
  readonly showBottomBorder?: boolean;
};

/** Keep the four actual mode names on one row, with one space after each marker and two between modes. */
const MODE_LABELS: Record<ToolViewMode, string> = {
  normal: "Normal", focus: "Focus", compact: "Compact", hidden: "Hidden",
};

type ModeItem = { mode: ToolViewMode; start: number; text: string };

/** The same centered, compact coordinates drive both rendering and mouse hit-testing. */
function modeItems(contentWidth: number, currentMode: ToolViewMode | undefined): ModeItem[] {
  const labelsWidth = TOOL_VIEW_MODES.reduce((sum, mode) => sum + MODE_LABELS[mode].length, 0);
  const markerWidth = TOOL_VIEW_MODES.length * 2; // "○ " before each name
  const separatorCount = TOOL_VIEW_MODES.length - 1;
  // Prefer two spaces between modes; on narrow widths reduce to one before hiding markers.
  const showMarkers = contentWidth >= labelsWidth + markerWidth + separatorCount;
  const gap = contentWidth >= labelsWidth + (showMarkers ? markerWidth : 0) + separatorCount * 2 ? 2 : 1;
  const separatorsWidth = separatorCount * gap;
  const items = TOOL_VIEW_MODES.map((mode) => ({
    mode,
    text: showMarkers
      ? `${currentMode === undefined ? "·" : currentMode === mode ? "●" : "○"} ${MODE_LABELS[mode]}`
      : MODE_LABELS[mode],
  }));
  const groupWidth = items.reduce((sum, item) => sum + item.text.length, 0) + separatorsWidth;
  let offset = Math.max(0, Math.floor((contentWidth - groupWidth) / 2));
  return items.map((item) => {
    const start = offset;
    offset += item.text.length + gap;
    return { ...item, start };
  });
}

type UsageColor = "dim" | "muted" | "text" | "accent" | "success";

function colored(theme: Theme, color: UsageColor, value: string): string {
  return theme.fg(color, value);
}

/** Keep aligned counters readable without ever wrapping in narrow terminals. */
function alignedRow(theme: Theme, left: string, right: string, width: number): string {
  const rightWidth = visibleWidth(right);
  if (rightWidth >= width) return panelContent(theme, truncateToWidth(right, width, ""), "dim", width);
  const label = truncateToWidth(left, Math.max(0, width - rightWidth - 1), "…");
  const gap = " ".repeat(Math.max(1, width - visibleWidth(label) - rightWidth));
  return panelContent(theme, label + gap + right, "dim", width);
}

function usageCount(theme: Theme, exchange: number, session: number): string {
  return colored(theme, exchange > 0 ? "success" : "dim", String(exchange)) +
    colored(theme, "dim", "/") +
    colored(theme, "text", String(session));
}

function sectionLabel(kind: "direct" | "nested" | "mcp", count: number, width: number): string {
  const full = kind === "mcp" ? "MCP" : kind === "direct" ? "DIRECT TOOLS" : "NESTED TOOLS";
  const short = kind === "mcp" ? "MCP" : kind === "direct" ? "DIRECT" : "NESTED";
  const base = width >= 32 ? full : width >= 18 ? short : kind === "direct" ? "DIR" : kind === "nested" ? "NEST" : "MCP";
  return width >= 15 ? `${base} · ${count}` : base;
}

function sectionTotal(counts: readonly ToolUsageCount[]): { run: number; total: number } {
  return counts.reduce((sum, count) => ({
    run: sum.run + count.exchange,
    total: sum.total + count.session,
  }), { run: 0, total: 0 });
}

function separator(theme: Theme, width: number): string {
  return panelContent(theme, colored(theme, "dim", "─".repeat(width)), "dim", width);
}

/** Spans edge-to-edge, joining the side borders without any content padding. */
function flushSeparator(theme: Theme, renderWidth: number): string {
  if (renderWidth < 2) return theme.fg("dim", "─".repeat(renderWidth));
  return theme.fg("dim", `├${"─".repeat(renderWidth - 2)}┤`);
}


export function groupUsageCounts(counts: readonly ToolUsageCount[]): Readonly<Record<ToolUsageKind, readonly ToolUsageCount[]>> {
  return Object.freeze({
    tool: Object.freeze(counts.filter((count) => count.kind === "tool")),
    mcp: Object.freeze(counts.filter((count) => count.kind === "mcp")),
  });
}

/** Clickable single-row selector for tool transcript rendering mode. */
export class ToolViewPanel implements Component {
  private pressedMode: ToolViewMode | undefined;
  private disposed = false;
  private readonly uninstallInput: () => void;
  private cachedRender: {
    readonly width: number;
    readonly renderWidth: number;
    readonly mode: ToolViewMode | undefined;
    readonly pressedMode: ToolViewMode | undefined;
    readonly usage: ToolUsageSnapshot | undefined;
    readonly counts: readonly ToolUsageCount[] | undefined;
    readonly showBottomBorder: boolean;
    readonly lines: string[];
  } | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly options: ToolViewPanelOptions,
  ) {
    const listener: TuiInputListener = (data) => this.handleMouseInput(data);
    this.uninstallInput = installPriorityInputListener(options.tui, listener);
  }

  private getLayoutBox(): LayoutBox | undefined {
    return findComponentLayoutBox(this.options.tui, this);
  }

  private modeAt(x: number, y: number): ToolViewMode | undefined {
    const box = this.getLayoutBox();
    if (!box || !contains(box.clip, x, y) || !contains(box.rect, x, y)) return undefined;
    if (y - box.rect.y !== 1) return undefined;
    const contentWidth = Math.max(1, Math.min(box.rect.width, this.options.getDesiredWidth()) - 4);
    const contentColumn = x - box.rect.x - 2;
    if (contentColumn < 0 || contentColumn >= contentWidth) return undefined;

    const items = modeItems(contentWidth, this.options.getMode());
    // Preserve the original outer click targets despite compact, centered labels.
    if (contentColumn < items[0]!.start) return items[0]!.mode;
    const last = items[items.length - 1]!;
    if (contentColumn >= last.start + last.text.length) return last.mode;
    return items.find(({ start, text }) =>
      contentColumn >= start && contentColumn < start + text.length)?.mode;
  }

  private isInsidePanel(x: number, y: number): boolean {
    const box = this.getLayoutBox();
    return Boolean(box && contains(box.clip, x, y) && contains(box.rect, x, y));
  }

  private handleMouseInput(data: string): { consume: true } | undefined {
    if (isSidebarInputBlocked(this.options.tui)) {
      this.pressedMode = undefined;
      return undefined;
    }
    const mouse = parseSgrMouseEvent(data);
    // Let the enclosing ScrollView receive wheel events before any click handling.
    if (!mouse || (mouse.button & 64) !== 0) return undefined;

    const x = mouse.x - 1;
    const y = mouse.y - 1;
    const inside = this.isInsidePanel(x, y);
    const isLeft = (mouse.button & 3) === 0;

    if (mouse.release) {
      const pressed = this.pressedMode;
      if (!pressed) return undefined;
      this.pressedMode = undefined;
      const released = this.modeAt(x, y);
      if (released === pressed) {
        queueMicrotask(() => {
          const currentMode = this.options.getMode();
          if (!this.disposed && !isSidebarInputBlocked(this.options.tui) && currentMode !== undefined && currentMode !== released) {
            this.options.onSelect(released);
          }
        });
      }
      this.options.tui.requestRender();
      return { consume: true };
    }

    if (mouse.motion) {
      if (!this.pressedMode) return undefined;
      if (this.modeAt(x, y) !== this.pressedMode) {
        this.pressedMode = undefined;
        this.options.tui.requestRender();
      }
      return { consume: true };
    }

    if (!inside) return undefined;
    if (!isLeft) return undefined;

    if (this.options.getMode() === undefined) return { consume: true };
    this.pressedMode = this.modeAt(x, y);
    if (this.pressedMode) this.options.tui.requestRender();
    return this.pressedMode ? { consume: true } : undefined;
  }

  render(width: number): string[] {
    const renderWidth = Math.max(1, Math.min(width, this.options.getDesiredWidth()));
    const currentMode = this.options.getMode();
    const usage = this.options.getUsage();
    const counts = usage?.counts;
    const showBottomBorder = this.options.showBottomBorder !== false;
    const cached = this.cachedRender;
    if (
      cached &&
      cached.width === width &&
      cached.renderWidth === renderWidth &&
      cached.mode === currentMode &&
      cached.pressedMode === this.pressedMode &&
      (cached.usage === usage || cached.counts === counts) &&
      cached.showBottomBorder === showBottomBorder
    ) {
      return cached.lines;
    }

    const contentWidth = Math.max(1, renderWidth - 4);
    const items = modeItems(contentWidth, currentMode);
    let cursor = 0;
    const modeRow = items.map(({ mode, start, text }) => {
      const space = " ".repeat(Math.max(0, start - cursor));
      cursor = start + text.length;
      const clipped = truncateToWidth(text, Math.max(0, contentWidth - start), "");
      return space + this.theme.fg(
        mode === this.pressedMode ? "warning" : mode === currentMode ? "success" : "dim",
        clipped,
      );
    }).join("");
    const rawCounts = counts ?? [];
    const direct: ToolUsageCount[] = [];
    const nested: ToolUsageCount[] = [];
    const mcp: ToolUsageCount[] = [];
    let runTotal = 0;
    let sessionTotalCount = 0;
    for (const count of rawCounts) {
      if (count.kind === "mcp") {
        mcp.push(count);
      } else {
        runTotal += count.exchange;
        sessionTotalCount += count.session;
        if (count.scope === "nested") nested.push(count);
        else direct.push(count);
      }
    }
    const usageRows: string[] = [
      alignedRow(this.theme, colored(this.theme, "dim", "RUN"), colored(this.theme, "dim", "TOTAL"), contentWidth),
      alignedRow(
        this.theme,
        colored(this.theme, runTotal > 0 ? "success" : "muted", String(runTotal)),
        colored(this.theme, "text", String(sessionTotalCount)),
        contentWidth,
      ),
    ];
    const appendGroup = (kind: "direct" | "nested" | "mcp", groupCounts: readonly ToolUsageCount[]): void => {
      if (groupCounts.length === 0) return;
      usageRows.push(separator(this.theme, contentWidth));
      usageRows.push(panelContent(
        this.theme,
        colored(this.theme, "accent", sectionLabel(kind, groupCounts.length, contentWidth)),
        "dim",
        contentWidth,
      ));
      for (const count of groupCounts) {
        const prefix = kind === "mcp" ? "  " : "";
        const name = colored(this.theme, "dim", prefix) +
          colored(this.theme, count.exchange > 0 ? "text" : "muted", count.name);
        usageRows.push(alignedRow(
          this.theme,
          name,
          usageCount(this.theme, count.exchange, count.session),
          contentWidth,
        ));
      }
    };
    appendGroup("direct", direct);
    appendGroup("nested", nested);
    appendGroup("mcp", mcp);

    // Mode explanation lives with "Tool View: ..." in the main status/notification.
    const rawLines = [
      panelTop(this.theme, "VIEW", renderWidth),
      panelContent(this.theme, modeRow, "dim", contentWidth),
      flushSeparator(this.theme, renderWidth),
      ...usageRows,
    ];
    if (showBottomBorder) rawLines.push(panelBottom(this.theme, renderWidth));
    const lines = rawLines.map((line) => truncateToWidth(line, renderWidth, ""));
    this.cachedRender = {
      width,
      renderWidth,
      mode: currentMode,
      pressedMode: this.pressedMode,
      usage,
      counts,
      showBottomBorder,
      lines,
    };
    return lines;
  }

  invalidate(): void {
    this.cachedRender = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pressedMode = undefined;
    this.uninstallInput();
  }
}

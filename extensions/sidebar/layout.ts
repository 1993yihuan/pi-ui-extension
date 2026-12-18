import type { Theme } from "@earendil-works/pi-coding-agent";
import { ScrollView, type Component } from "@earendil-works/pi-tui";

const LAYOUT_NODE = Symbol.for("@earendil-works/pi-tui/layout-node");
const RESET_STYLE = "\x1b[0m";

class ViewportPadding implements Component {
  private lastContentHeight = -1;
  private lastWidth = -1;
  private lastViewportHeight = -1;
  private lastResult: string[] = [];

  constructor(
    private readonly component: Component,
    private readonly getViewportHeight: () => number,
  ) {}

  render(width: number): ReturnType<Component["render"]> {
    const contentHeight = this.component.render(width).length;
    const viewportHeight = Math.max(0, Math.floor(this.getViewportHeight()));
    if (
      contentHeight === this.lastContentHeight &&
      width === this.lastWidth &&
      viewportHeight === this.lastViewportHeight
    ) {
      return this.lastResult;
    }
    const paddingHeight = Math.max(0, viewportHeight - contentHeight);
    const blankLine = paddingHeight > 0 ? `${RESET_STYLE}${" ".repeat(Math.max(1, width))}` : "";
    const result = paddingHeight > 0 ? Array.from({ length: paddingHeight }, () => blankLine) : [];
    this.lastContentHeight = contentHeight;
    this.lastWidth = width;
    this.lastViewportHeight = viewportHeight;
    this.lastResult = result;
    return result;
  }

  invalidate(): void {
    this.lastContentHeight = -1;
  }
}

class ViewportHeightContent implements Component {
  private readonly padding: ViewportPadding;
  private lastLines: ReturnType<Component["render"]> | undefined;
  private lastWidth = -1;
  private lastViewportHeight = -1;
  private lastResult: ReturnType<Component["render"]> = [];

  constructor(
    private readonly component: Component,
    private readonly getViewportHeight: () => number,
  ) {
    this.padding = new ViewportPadding(component, getViewportHeight);
  }

  render(width: number): ReturnType<Component["render"]> {
    const lines = this.component.render(width);
    const viewportHeight = Math.max(0, Math.floor(this.getViewportHeight()));
    if (lines.length >= viewportHeight) return lines;
    if (lines === this.lastLines && width === this.lastWidth && viewportHeight === this.lastViewportHeight) {
      return this.lastResult;
    }

    const blankLine = `${RESET_STYLE}${" ".repeat(Math.max(1, width))}`;
    const result = [
      ...lines,
      ...Array.from({ length: viewportHeight - lines.length }, () => blankLine),
    ];
    this.lastLines = lines;
    this.lastWidth = width;
    this.lastViewportHeight = viewportHeight;
    this.lastResult = result;
    return result;
  }

  invalidate(): void {
    this.lastLines = undefined;
    this.padding.invalidate();
    this.component.invalidate();
  }

  [LAYOUT_NODE]() {
    return {
      type: "vstack",
      entries: [
        { component: this.component },
        { component: this.padding },
      ],
      gap: 0,
      align: "stretch",
    };
  }
}

export function createSidebarScrollView(
  component: Component,
  theme: Theme,
  getViewportHeight: () => number = () => 0,
): ScrollView {
  return new ScrollView(new ViewportHeightContent(component, getViewportHeight), {
    follow: "none",
    overscroll: "contain",
    scrollbar: "auto",
    scrollbarTrackStyle: (text: string) => theme.fg("accent", text),
    scrollbarThumbStyle: (text: string) => theme.fg("accent", text),
  });
}

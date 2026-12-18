import type { Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";

export type PanelColor = "success" | "error" | "warning" | "dim" | "accent";

export type LayoutRect = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
};

export type LayoutBox = {
  readonly component: Component;
  readonly rect: LayoutRect;
  readonly clip: LayoutRect;
  readonly children: readonly LayoutBox[];
};

export type LayoutTui = TUI & { readonly currentLayout?: { readonly root: LayoutBox } };

export function rectContains(rect: LayoutRect, x: number, y: number): boolean {
  return x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
}

export function findLayoutBox(box: LayoutBox, component: Component): LayoutBox | undefined {
  if (box.component === component) return box;
  for (const child of box.children) {
    const match = findLayoutBox(child, component);
    if (match) return match;
  }
  return undefined;
}

export function findComponentLayoutBox(tui: TUI, component: Component): LayoutBox | undefined {
  const root = (tui as LayoutTui).currentLayout?.root;
  return root ? findLayoutBox(root, component) : undefined;
}

export function panelTop(theme: Theme, title: string, renderWidth: number): string {
  const innerWidth = Math.max(1, renderWidth - 2);
  const titleText = ` ${title} `;
  const borderWidth = Math.max(0, innerWidth - visibleWidth(titleText));
  const left = Math.floor(borderWidth / 2);
  const right = borderWidth - left;
  return theme.fg("accent", `╭${"─".repeat(left)}${titleText}${"─".repeat(right)}╮`);
}

export function panelBottom(theme: Theme, renderWidth: number): string {
  return theme.fg("accent", `╰${"─".repeat(Math.max(1, renderWidth - 2))}╯`);
}

export function panelContent(
  theme: Theme,
  content: string,
  color: PanelColor,
  contentWidth: number,
): string {
  const text = truncateToWidth(content, contentWidth, "");
  const padding = " ".repeat(Math.max(0, contentWidth - visibleWidth(text)));
  return theme.fg("dim", "│ ") +
    theme.fg(color, text) +
    theme.fg("dim", `${padding} │`);
}

export function panelRow(
  theme: Theme,
  label: string,
  value: string,
  color: PanelColor,
  contentWidth: number,
): string {
  const labelWidth = Math.max(1, Math.min(11, Math.floor(contentWidth * 0.58)));
  const valueWidth = Math.max(1, contentWidth - labelWidth - 1);
  const labelText = truncateToWidth(label, labelWidth, "").padEnd(labelWidth, " ");
  const valueText = truncateToWidth(value, valueWidth, "");
  const usedWidth = visibleWidth(labelText) + 1 + visibleWidth(valueText);
  const padding = " ".repeat(Math.max(0, contentWidth - usedWidth));
  return theme.fg("dim", "│ ") +
    theme.fg("dim", `${labelText} `) +
    theme.fg(color, valueText) +
    theme.fg("dim", `${padding} │`);
}

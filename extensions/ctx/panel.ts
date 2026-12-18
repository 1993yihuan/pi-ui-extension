import type { ContextUsage, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { panelBottom, panelContent, panelTop, type PanelColor } from "../sidebar/panel.ts";
import { selectLanguage, t, type UiLanguage } from "../i18n.ts";

import type { ContextEstimate } from "./data.ts";
import {
  formatDuration,
  formatTps,
  formatTtft,
  type RunActivitySnapshot,
} from "./activity.ts";

export type ContextPanelOptions = {
  readonly getEstimate?: () => ContextEstimate;
  readonly getDelta?: () => number | undefined;
  readonly getActivity?: () => RunActivitySnapshot | undefined;
  readonly now?: () => number;
  readonly getCacheHitRate?: () => number | undefined;
  readonly getUsage: () => ContextUsage | undefined;
  readonly getModel: () => string;
  readonly getThinkingLevel: () => string;
  readonly getDesiredWidth: () => number;
};

const gradientCache = new Map<string, string>();

function gradientText(text: string): string {
  if (text.length === 0) return "";
  const cached = gradientCache.get(text);
  if (cached !== undefined) return cached;
  const start = [80, 200, 255];
  const end = [255, 80, 180];
  const last = Math.max(1, text.length - 1);
  const rendered = [...text].map((character, index) => {
    const ratio = index / last;
    const red = Math.round(start[0] + (end[0] - start[0]) * ratio);
    const green = Math.round(start[1] + (end[1] - start[1]) * ratio);
    const blue = Math.round(start[2] + (end[2] - start[2]) * ratio);
    return `\x1b[38;2;${red};${green};${blue}m${character}`;
  }).join("") + "\x1b[39m";
  if (gradientCache.size >= 64) gradientCache.clear();
  gradientCache.set(text, rendered);
  return rendered;
}

function formatContextWindow(contextWindow: number | undefined): string {
  if (!contextWindow) return "?";

  const scale = contextWindow >= 1_000_000 ? 1_000_000 : contextWindow >= 1_000 ? 1_000 : 1;
  const suffix = scale === 1_000_000 ? "M" : scale === 1_000 ? "K" : "";
  const value = contextWindow / scale;
  const amount = value.toFixed(value >= 10 ? 0 : 1).replace(/\.0$/, "");
  return `${amount}${suffix}`;
}

/** Activity rows moved into CTX: status/duration, AVERAGE TPS, latest TTFT. */
function activityRows(
  theme: Theme,
  activity: RunActivitySnapshot | undefined,
  at: number,
  contentWidth: number,
): string[] {
  if (!activity) return [];
  const duration = activity.phase === "settled"
    ? formatDuration(activity.durationMs ?? 0)
    : formatDuration(Math.max(0, at - (activity.startedAt ?? at)));
  const status = activity.phase === "idle"
    ? t("ctx.ready")
    : `${t(activity.turns.length === 1 ? "ctx.turn" : "ctx.turns", { count: activity.turns.length })} · ${activity.phase === "running" ? duration : `${t(activity.aborted ? "ctx.aborted" : "ctx.done")} ${duration}`}`;
  const plain = (value: string): string => value.replace(/\[[^\]]+\]/g, "");
  const average = `AVG TTFT ${plain(formatTtft(activity.averagePerformance?.ttftMs))} · AVG TPS ${plain(formatTps(activity.averagePerformance?.tokensPerSecond))}`;
  const compact = `${t("ctx.turnsCompact", { count: activity.turns.length })} ${activity.phase === "settled" ? `${t(activity.aborted ? "ctx.aborted" : "ctx.done")} ` : ""}${duration}`;
  const header = [`${status} · ${average}`, status, compact, average]
    .find((candidate) => visibleWidth(candidate) <= contentWidth) ?? compact;
  const statusColor: PanelColor = activity.phase === "running"
    ? "warning"
    : activity.aborted ? "warning" : activity.failedCount > 0 ? "error" : "success";
  const performances = activity.turns.map((turn) => turn.durationMs === undefined ? activity.performance : turn.performance);
  let ttft: number | undefined;
  for (let index = performances.length - 1; index >= 0; index--) {
    const value = performances[index]?.ttftMs;
    if (value !== undefined && Number.isFinite(value)) { ttft = value; break; }
  }
  const pending = activity.phase === "running" && activity.turns.length > 0 && ttft === undefined;
  return [
    panelContent(theme, "─".repeat(contentWidth), "dim", contentWidth),
    panelContent(theme, header, statusColor, contentWidth),
    // Latest observed TTFT, not the run average: AVG TTFT stays in the header.
    panelContent(theme, `TTFT ${formatTtft(ttft)}${pending ? ` · ${t("ctx.pending")}` : ""}`, "accent", contentWidth),
  ];
}

export class ContextPanel implements Component {
  private cachedRender: {
    readonly width: number;
    readonly renderWidth: number;
    readonly language: UiLanguage;
    readonly usagePercent: number | null | undefined;
    readonly usageWindow: number | undefined;
    readonly delta: number | undefined;
    readonly cacheHitRate: number | undefined;
    readonly model: string;
    readonly thinkingLevel: string;
    readonly estimate: ContextEstimate | undefined;
    readonly activity: RunActivitySnapshot | undefined;
    readonly runningSecond: number;
    readonly lines: string[];
  } | undefined;

  constructor(
    private readonly theme: Theme,
    private readonly options: ContextPanelOptions,
  ) {}

  render(width: number): string[] {
    const renderWidth = Math.max(1, Math.min(width, this.options.getDesiredWidth()));
    const language = selectLanguage();
    const usage = this.options.getUsage();
    const usagePercent = usage?.percent;
    const usageWindow = usage?.contextWindow;
    const rawDelta = this.options.getDelta?.();
    const delta = typeof rawDelta === "number" && Number.isFinite(rawDelta) && rawDelta !== 0 ? rawDelta : undefined;
    const cacheHitRate = this.options.getCacheHitRate?.();
    const rawModel = this.options.getModel();
    const rawThinkingLevel = this.options.getThinkingLevel();
    const estimate = this.options.getEstimate?.();
    const activity = this.options.getActivity?.();
    const at = activity?.phase === "running" ? (this.options.now ?? Date.now)() : 0;
    const runningSecond = activity?.phase === "running"
      ? Math.floor(Math.max(0, at - (activity.startedAt ?? at)) / 1_000)
      : -1;

    const cached = this.cachedRender;
    if (
      cached &&
      cached.width === width &&
      cached.renderWidth === renderWidth &&
      cached.language === language &&
      Object.is(cached.usagePercent, usagePercent) &&
      Object.is(cached.usageWindow, usageWindow) &&
      Object.is(cached.delta, delta) &&
      Object.is(cached.cacheHitRate, cacheHitRate) &&
      cached.model === rawModel &&
      cached.thinkingLevel === rawThinkingLevel &&
      cached.estimate === estimate &&
      cached.activity === activity &&
      cached.runningSecond === runningSecond
    ) {
      return cached.lines;
    }

    const contentWidth = Math.max(1, renderWidth - 4);
    const normalizedPercent = usagePercent === null || usagePercent === undefined
      ? undefined
      : Math.max(0, Math.min(100, usagePercent));
    const color: PanelColor = normalizedPercent === undefined
      ? "dim"
      : normalizedPercent >= 85
        ? "error"
        : normalizedPercent >= 60
          ? "warning"
          : "success";
    const filledWidth = normalizedPercent === undefined
      ? 0
      : Math.round(contentWidth * normalizedPercent / 100);
    const contextWindow = formatContextWindow(usageWindow);
    const baseSummary = `${normalizedPercent === undefined ? "?" : `${Math.round(normalizedPercent)}%`}/${contextWindow}`;
    const deltaSuffix = delta === undefined ? "" : ` ${delta > 0 ? "+" : "−"}${formatContextWindow(Math.abs(delta))}`;
    const deltaColor: PanelColor = delta !== undefined && delta < 0 ? "warning" : "accent";
    const summary = `${baseSummary}${deltaSuffix}`;
    const cacheSummary = cacheHitRate === undefined
      ? `${t("ctx.cache")}:?`
      : `${t("ctx.cache")}:${Math.round(Math.max(0, Math.min(100, cacheHitRate)))}%`;
    const summaryText = `${this.theme.fg(color, baseSummary)}${deltaSuffix ? this.theme.fg(deltaColor, deltaSuffix) : ""}`;
    const summaryRow = visibleWidth(summary) + visibleWidth(cacheSummary) + 1 <= contentWidth
      ? `${summaryText}${" ".repeat(contentWidth - visibleWidth(summary) - visibleWidth(cacheSummary))}${this.theme.fg(color, cacheSummary)}`
      : summaryText;
    const deltaWidth = delta === undefined || delta <= 0 || filledWidth === 0 ||
      typeof usageWindow !== "number" || !Number.isFinite(usageWindow) || usageWindow <= 0
      ? 0
      : Math.min(filledWidth, Math.max(1, Math.round(contentWidth * delta / usageWindow)));
    const model = rawModel || t("ctx.noModel");
    const thinkingLevel = rawThinkingLevel || "off";
    const thinking = thinkingLevel === "off" ? t("ctx.thinkingOff") : thinkingLevel;
    const modelLabel = `${this.theme.fg("accent", model)}${this.theme.fg("dim", "｜")}${gradientText(thinking)}`;

    const rows: string[] = [];
    const row = (text: string): void => { rows.push(panelContent(this.theme, text, "dim", contentWidth)); };
    const amount = (tokens: number | undefined, percentValue: number | undefined): string =>
      tokens === undefined ? t("ctx.unknown") : `~${tokens === 0 ? "0" : formatContextWindow(tokens)} ${percentValue === undefined ? "?" : percentValue.toFixed(1)}%`;
    const alignedRow = (label: string, value: string, labelColor: PanelColor = "dim", valueColor: PanelColor = "dim"): void => {
      const gap = contentWidth - visibleWidth(label) - visibleWidth(value) - 1;
      if (gap >= 1) {
        row(`${this.theme.fg(labelColor, label)}${" ".repeat(gap)}${this.theme.fg(valueColor, value)}`);
      } else {
        row(this.theme.fg(labelColor, truncateToWidth(label, contentWidth, "…")));
        row(this.theme.fg(valueColor, value));
      }
    };
    const estimateRow = (label: string, tokens: number | undefined, percentValue: number | undefined): void => {
      alignedRow(`${label}:`, amount(tokens, percentValue));
    };
    const imagesWire = estimate?.imagesWire ?? { images: 0, source: "unavailable" as const };
    const imageLabel = `${imagesWire.source === "unavailable" ? "⚠ " : ""}${t("ctx.images")}`;
    const imageValue = imagesWire.source === "unavailable"
      ? t("ctx.notObserved")
      : t(imagesWire.images === 1 ? "ctx.imageCount" : "ctx.imagesCount", { count: imagesWire.images });
    row("─".repeat(contentWidth));
    for (const category of estimate?.categories ?? []) estimateRow(t(`ctx.category.${category.name}`), category.tokens, category.percent);
    if (!estimate) row(t("ctx.noSnapshot"));
    alignedRow(imageLabel, imageValue, imagesWire.source === "unavailable" ? "warning" : "dim", "dim");
    const lines = [
      panelTop(this.theme, "CTX", renderWidth),
      panelContent(this.theme, modelLabel, "accent", contentWidth),
      panelContent(this.theme, summaryRow, color, contentWidth),
      panelContent(
        this.theme,
        `${this.theme.fg(color, "█".repeat(filledWidth - deltaWidth))}${deltaWidth > 0 ? this.theme.fg("accent", "█".repeat(deltaWidth)) : ""}${this.theme.fg(color, "░".repeat(contentWidth - filledWidth))}`,
        color,
        contentWidth,
      ),
      ...rows,
      ...activityRows(this.theme, activity, at, contentWidth),
      panelBottom(this.theme, renderWidth),
    ].map((line) => truncateToWidth(line, renderWidth, ""));

    this.cachedRender = {
      width,
      renderWidth,
      language,
      usagePercent,
      usageWindow,
      delta,
      cacheHitRate,
      model: rawModel,
      thinkingLevel: rawThinkingLevel,
      estimate,
      activity,
      runningSecond,
      lines,
    };
    return lines;
  }

  invalidate(): void {
    this.cachedRender = undefined;
  }

}

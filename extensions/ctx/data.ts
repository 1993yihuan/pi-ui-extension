import { convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readBranchKey, sameBranchKey, type BranchKey } from "./usage.ts";


const wrapperRoles = new Set(["bashExecution", "compactionSummary", "branchSummary"]);

export const CONTEXT_CATEGORIES = ["System", "Tools", "Messages", "Tool Results", "Summary", "Other"] as const;
export type ContextCategory = typeof CONTEXT_CATEGORIES[number];
export type ImagesWireEstimate = {
  readonly images: number;
  readonly source: "message" | "provider payload" | "unavailable";
};
export type ContextEstimate = {
  readonly categories: readonly { name: ContextCategory; tokens: number | undefined; percent: number | undefined }[];
  readonly total: number;
  readonly imagesWire: ImagesWireEstimate;
  readonly source: "context hook" | "active branch" | "unavailable";
};
type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value !== null && typeof value === "object" ? value as RecordValue : {};

function isImageObject(obj: RecordValue, providerPayload: boolean): boolean {
  const kind = obj.type;
  if (kind === "image" || kind === "image_url" || kind === "input_image") return true;
  if (!providerPayload) return false;
  const inlineData = obj.inlineData;
  if (
    inlineData !== null &&
    typeof inlineData === "object" &&
    typeof (inlineData as RecordValue).mimeType === "string" &&
    ((inlineData as RecordValue).mimeType as string).startsWith("image/")
  ) {
    return true;
  }
  const image = obj.image;
  if (
    image !== null &&
    typeof image === "object" &&
    typeof (image as RecordValue).format === "string" &&
    (image as RecordValue).source !== undefined
  ) {
    return true;
  }
  return false;
}

function countImages(value: unknown, source: "message" | "provider payload"): ImagesWireEstimate {
  if (value === undefined || value === null) return { images: 0, source: "unavailable" };
  if (typeof value !== "object") return { images: 0, source };
  const providerPayload = source === "provider payload";
  let images = 0;
  const seen = new WeakSet<object>();
  const visit = (node: object): void => {
    if (seen.has(node) || ArrayBuffer.isView(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        const item = node[i];
        if (item !== null && typeof item === "object") visit(item);
      }
    } else {
      const obj = node as RecordValue;
      if (isImageObject(obj, providerPayload)) {
        images++;
      } else {
        for (const key in obj) {
          if (key === "usage" || !Object.hasOwn(obj, key)) continue;
          const child = obj[key];
          if (child !== null && typeof child === "object") visit(child);
        }
      }
    }
    seen.delete(node);
  };
  visit(value);
  return { images, source };
}

/** Local text heuristic, not a model tokenizer or provider usage measurement. */
export const estimateTextTokens = (value: string): number => Math.ceil(value.length / 4);

function contentLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (!Array.isArray(value)) return 0;
  let total = 0;
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (item === null || typeof item !== "object") continue;
    const block = item as RecordValue;
    if (block.type === "text") {
      if (typeof block.text === "string") total += block.text.length;
    } else if (block.type === "thinking") {
      if (typeof block.thinking === "string") total += block.thinking.length;
    } else if (block.type === "toolCall") {
      if (typeof block.name === "string") total += block.name.length;
      const serialized = JSON.stringify(block.arguments ?? {});
      total += serialized === undefined ? 9 : serialized.length;
    }
    // Images, signatures and provider-specific blocks have unknown cost.
  }
  return total;
}

type ToolDefinition = Pick<ReturnType<ExtensionAPI["getAllTools"]>[number], "name" | "description" | "parameters">;

/** Estimate the active schema fallback when no provider payload has been observed. */
function estimateToolTokens(tools: readonly ToolDefinition[] | undefined): number | undefined {
  if (tools === undefined) return undefined;
  try {
    return tools.reduce((sum, { name, description, parameters }) => {
      if (typeof name !== "string" || typeof description !== "string" || !parameters) {
        throw new Error("Incomplete tool definition");
      }
      return sum + estimateTextTokens(JSON.stringify({ name, description, parameters }));
    }, 0);
  } catch {
    // Unserializable schemas are unknown, never a misleading partial total or zero.
    return undefined;
  }
}

/** Recognize SDK request envelopes before interpreting an absent field as zero. */
function providerFields(payload: unknown): { tools: unknown; content: unknown } | undefined {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const request = record(payload);
  const config = record(request.config);
  const toolConfig = record(request.toolConfig);
  if (Array.isArray(request.contents) || Object.hasOwn(config, "tools")) {
    return { tools: config.tools, content: Array.isArray(request.contents) ? request.contents : undefined };
  }
  if ((typeof request.modelId === "string" && Array.isArray(request.messages)) || Object.hasOwn(toolConfig, "tools")) {
    return { tools: toolConfig.tools, content: Array.isArray(request.messages) ? request.messages : undefined };
  }
  // Anthropic/OpenAI chat use messages; OpenAI Responses uses input.
  const content = Array.isArray(request.messages) ? request.messages
    : Array.isArray(request.input) || typeof request.input === "string" ? request.input : undefined;
  if (content !== undefined || Object.hasOwn(request, "tools")) return { tools: request.tools, content };
  return undefined;
}

/** Unknown envelopes retain the context fallback; known empty tool lists cost zero. */
export function estimateProviderToolsTokens(payload: unknown): number | undefined {
  const fields = providerFields(payload);
  if (!fields) return undefined;
  const tools = fields.tools;
  if (tools === undefined || tools === null || (Array.isArray(tools) && tools.length === 0)) return 0;
  try {
    const serialized = JSON.stringify(tools);
    return serialized === undefined ? undefined : estimateTextTokens(serialized);
  } catch {
    return undefined;
  }
}

function activeToolDefinitions(pi: ExtensionAPI): readonly ToolDefinition[] | undefined {
  try {
    const active = [...new Set(pi.getActiveTools())];
    if (active.length === 0) return [];
    const all = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
    const tools = active.map(name => all.get(name));
    if (tools.some(tool => tool === undefined)) return undefined;
    return tools as ToolDefinition[];
  } catch {
    return undefined;
  }
}

type MessageCategory = Exclude<ContextCategory, "System" | "Tools">;
export type MessageContextEstimate = {
  readonly counts: Readonly<Record<MessageCategory, number>>;
  readonly imagesWire: ImagesWireEstimate;
};

/** Everything the active branch's messages contribute; the expensive half of an estimate. */
export function estimateMessageContext(messages: readonly unknown[]): MessageContextEstimate {
  const counts: Record<MessageCategory, number> = { Messages: 0, "Tool Results": 0, Summary: 0, Other: 0 };
  for (let i = 0; i < messages.length; i++) {
    const value = messages[i];
    if (value === null || typeof value !== "object") continue;
    const message = value as RecordValue;
    const role = message.role;
    if (role === "bashExecution" && message.excludeFromContext) continue;
    const category: MessageCategory = role === "toolResult" ? "Tool Results"
      : role === "compactionSummary" || role === "branchSummary" ? "Summary"
      : role === "user" || role === "assistant" ? "Messages" : "Other";
    // Let the public SDK supply summary/bash wrappers; retain the original role for attribution.
    // Standard LLM/custom/unknown roles pass content directly without intermediate array wrapping.
    let charLength = 0;
    if (typeof role === "string" && wrapperRoles.has(role)) {
      const converted = convertToLlm([value as Parameters<typeof convertToLlm>[0][number]]);
      for (let j = 0; j < converted.length; j++) charLength += contentLength(converted[j]!.content);
    } else {
      charLength = contentLength(message.content);
    }
    counts[category] += Math.ceil(charLength / 4);
  }
  return { counts, imagesWire: countImages(messages, "message") };
}

/** Combine message counts with the always-cheap system prompt and tool schema costs. */
export function composeContextEstimate(
  messages: MessageContextEstimate | undefined,
  systemPrompt: string | undefined,
  source: ContextEstimate["source"],
  tools: readonly ToolDefinition[] | undefined,
  imagesWire: ImagesWireEstimate | undefined,
): ContextEstimate {
  const counts: Record<ContextCategory, number | undefined> = {
    System: systemPrompt === undefined ? undefined : estimateTextTokens(systemPrompt),
    Tools: estimateToolTokens(tools),
    Messages: messages?.counts.Messages,
    "Tool Results": messages?.counts["Tool Results"],
    Summary: messages?.counts.Summary,
    Other: messages?.counts.Other,
  };
  const total = Object.values(counts).reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const percent = (tokens: number | undefined): number | undefined => tokens === undefined || total === 0 ? undefined : tokens / total * 100;
  return {
    total, source,
    imagesWire: imagesWire ?? messages?.imagesWire ?? { images: 0, source: "unavailable" },
    categories: CONTEXT_CATEGORIES.map(name => ({ name, tokens: counts[name], percent: percent(counts[name]) })),
  };
}

export function estimateContext(
  messages: readonly unknown[] | undefined,
  systemPrompt?: string,
  source: ContextEstimate["source"] = "unavailable",
  tools?: readonly ToolDefinition[],
  imagesWire?: ImagesWireEstimate,
): ContextEstimate {
  return composeContextEstimate(
    messages ? estimateMessageContext(messages) : undefined,
    systemPrompt, source, tools, imagesWire,
  );
}

export function installContextEstimates(pi: ExtensionAPI, onChange: () => void): {
  getSnapshot(): ContextEstimate;
  getDelta(): number | undefined;
  resetDelta(): void;
} {
  let snapshot = estimateContext(undefined);
  let contextFallback = snapshot;
  let settledTotal: number | undefined;
  let delta: number | undefined;
  let latestProviderImagesWire: ImagesWireEstimate | undefined;
  let latestProviderToolsTokens: number | undefined;
  let cachedMessages: { readonly key: BranchKey; readonly estimate: MessageContextEstimate } | undefined;
  /**
   * The projection and its message estimate are the expensive part of a refresh.
   * turn_end and the agent_settled that follows it usually see the same branch,
   * so reuse them until the leaf moves. The system prompt and the active tool
   * definitions are re-read every call: they can change with an unchanged leaf.
   */
  const messageEstimate = (ctx: ExtensionContext): MessageContextEstimate => {
    const key = readBranchKey(ctx.sessionManager);
    if (cachedMessages && key && sameBranchKey(cachedMessages.key, key)) return cachedMessages.estimate;
    // Pi's projection applies branch-local context edits and compaction before
    // estimating. System messages are already represented by getSystemPrompt().
    const messages = ctx.sessionManager.buildSessionProjection().messages
      .filter(message => message.role !== "system");
    const estimate = estimateMessageContext(messages);
    cachedMessages = key ? { key, estimate } : undefined;
    return estimate;
  };
  const restore = (ctx: ExtensionContext, keepProviderMeasurement = false): void => {
    if (!keepProviderMeasurement) {
      latestProviderImagesWire = undefined;
      latestProviderToolsTokens = undefined;
    }
    contextFallback = composeContextEstimate(
      messageEstimate(ctx), ctx.getSystemPrompt(), "active branch", activeToolDefinitions(pi), undefined,
    );
    snapshot = latestProviderImagesWire === undefined ? contextFallback
      : { ...contextFallback, imagesWire: latestProviderImagesWire };
    if (keepProviderMeasurement && latestProviderToolsTokens !== undefined) {
      const categories = snapshot.categories.map((category) =>
        category.name === "Tools" ? { ...category, tokens: latestProviderToolsTokens } : category,
      );
      const total = categories.reduce((sum, category) => sum + (category.tokens ?? 0), 0);
      const percent = (tokens: number | undefined): number | undefined =>
        tokens === undefined || total === 0 ? undefined : tokens / total * 100;
      snapshot = {
        ...snapshot,
        total,
        categories: categories.map((category) => ({ ...category, percent: percent(category.tokens) })),
      };
    }
    onChange();
  };
  // A run is one user question, measured against the total left by the previous
  // settled run, so compaction losses surface as a negative delta.
  const measure = (ctx: ExtensionContext, settled: boolean): void => {
    restore(ctx, true);
    delta = settledTotal === undefined ? undefined : snapshot.total - settledTotal;
    if (settled) settledTotal = snapshot.total;
  };
  const resetDelta = (ctx: ExtensionContext): void => {
    restore(ctx);
    settledTotal = snapshot.total;
    delta = undefined;
  };
  pi.on("context", (event, ctx) => {
    latestProviderImagesWire = undefined;
    latestProviderToolsTokens = undefined;
    snapshot = estimateContext(event.messages, ctx.getSystemPrompt(), "context hook", activeToolDefinitions(pi));
    contextFallback = snapshot;
    onChange();
  });
  pi.on("before_provider_request", (event) => {
    const content = providerFields(event.payload)?.content;
    latestProviderImagesWire = content === undefined ? undefined : countImages(content, "provider payload");
    const tools = estimateProviderToolsTokens(event.payload);
    latestProviderToolsTokens = tools;
    const categories = snapshot.categories.map((category) =>
      category.name === "Tools" ? { ...category, tokens: tools ?? contextFallback.categories.find(item => item.name === "Tools")?.tokens } : category,
    );
    const total = categories.reduce((sum, category) => sum + (category.tokens ?? 0), 0);
    const percent = (tokens: number | undefined): number | undefined =>
      tokens === undefined || total === 0 ? undefined : tokens / total * 100;
    snapshot = {
      ...snapshot,
      total,
      categories: categories.map((category) => ({ ...category, percent: percent(category.tokens) })),
      imagesWire: latestProviderImagesWire ?? contextFallback.imagesWire,
    };
    onChange();
  });
  pi.on("session_start", (_event, ctx) => resetDelta(ctx));
  pi.on("session_tree", (_event, ctx) => resetDelta(ctx));
  pi.on("session_compact", (_event, ctx) => resetDelta(ctx));
  pi.on("agent_settled", (_event, ctx) => measure(ctx, true));
  pi.on("turn_end", (_event, ctx) => measure(ctx, false));
  pi.on("session_shutdown", () => {
    latestProviderImagesWire = undefined;
    latestProviderToolsTokens = undefined;
    cachedMessages = undefined;
    snapshot = estimateContext(undefined);
    contextFallback = snapshot;
    settledTotal = undefined;
    delta = undefined;
  });
  return {
    getSnapshot: () => snapshot,
    getDelta: () => delta,
    resetDelta: () => {
      settledTotal = snapshot.total;
      delta = undefined;
    },
  };
}

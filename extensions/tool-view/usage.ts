import type { ToolExecutionEndEvent } from "@earendil-works/pi-coding-agent";

export type ToolUsageKind = "tool" | "mcp";
export type ToolUsageScope = "direct" | "nested";

export type ToolUsageCount = {
  readonly name: string;
  readonly kind: ToolUsageKind;
  /** Omitted for direct tools and MCP aggregates; nested tool calls are explicit. */
  readonly scope?: "nested";
  /** Calls made while answering the current user question. */
  readonly exchange: number;
  readonly session: number;
};

export type ToolUsageSnapshot = {
  readonly counts: readonly ToolUsageCount[];
};

export type ToolUsageTracker = {
  startExchange(): void;
  resetSession(
    entries: readonly unknown[],
    mcpServerNames?: Iterable<string>,
    options?: { readonly preserveExchange?: boolean },
  ): void;
  record(event: ToolExecutionEndEvent): void;
  getSnapshot(): ToolUsageSnapshot;
};

type MutableUsageCount = { readonly name: string; readonly kind: ToolUsageKind; readonly scope?: "nested"; count: number };
type MutableCounts = Map<string, MutableUsageCount>;
type McpScriptCall = {
  readonly operation?: unknown;
  readonly path?: unknown;
  readonly ok?: unknown;
};

type ParsedUsage = {
  readonly topLevelName?: string;
  readonly mcpServers: readonly string[];
};

const MCP_PROXY_TOOLS = new Set(["mcp", "mcpScript"]);
const CONTEXT_MODE_TOOL_NAMES = new Set([
  "ctx_execute",
  "ctx_execute_file",
  "ctx_index",
  "ctx_search",
  "ctx_fetch_and_index",
  "ctx_batch_execute",
  "ctx_stats",
  "ctx_doctor",
  "ctx_upgrade",
  "ctx_purge",
  "ctx_insight",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function countKey(name: string, kind: ToolUsageKind, scope: ToolUsageScope = "direct"): string {
  // MCP groups aggregate both direct and nested invocations by server.
  return `${kind}\0${kind === "mcp" ? "" : scope}\0${name}`;
}

function increment(counts: MutableCounts, name: string, kind: ToolUsageKind, scope: ToolUsageScope = "direct"): void {
  const key = countKey(name, kind, scope);
  const current = counts.get(key);
  if (current) current.count++;
  else counts.set(key, { name, kind, ...(kind === "tool" && scope === "nested" ? { scope: "nested" as const } : {}), count: 1 });
}

function contextModeServer(toolName: string): string | undefined {
  return CONTEXT_MODE_TOOL_NAMES.has(toolName) ? "context-mode" : undefined;
}

function sanitizedServerName(serverName: string): string {
  if (/^[A-Za-z0-9_-]*$/.test(serverName)) return serverName;
  return Array.from(serverName, (character) => /^[A-Za-z0-9_-]$/.test(character)
    ? character
    : `_${character.codePointAt(0)!.toString(16)}_`).join("");
}

type ServerMatcher = {
  readonly server: string;
  readonly nativePrefix: string;
  readonly scriptPrefixes: readonly string[];
};

type ServerIndex = {
  readonly key: string;
  readonly matchers: readonly ServerMatcher[];
};

const EMPTY_SERVER_INDEX: ServerIndex = { key: "", matchers: [] };

function buildServerIndex(knownServers: readonly string[]): ServerIndex {
  if (knownServers.length === 0) return EMPTY_SERVER_INDEX;
  const matchers: ServerMatcher[] = new Array(knownServers.length);
  for (let i = 0; i < knownServers.length; i++) {
    const server = knownServers[i]!;
    const sanitized = sanitizedServerName(server);
    const shortBase = server.replace(/-?mcp$/i, "");
    const short = sanitizedServerName(shortBase || "mcp");
    const p1 = `${sanitized}_`;
    const p2 = `${short}_`;
    const p3 = `mcp__${sanitized}_`;
    const scriptPrefixes = p2 === p1 ? [p1, p3] : [p1, p2, p3];
    matchers[i] = {
      server,
      nativePrefix: `mcp__${server.replace(/[^A-Za-z0-9_]/g, "_")}__`,
      scriptPrefixes,
    };
  }
  return { key: knownServers.join("\0"), matchers };
}

function resolveScriptServer(path: string, index: ServerIndex): string | undefined {
  let bestLen = 0;
  let bestServer: string | undefined;
  let ambiguous = false;
  for (let i = 0; i < index.matchers.length; i++) {
    const matcher = index.matchers[i]!;
    const prefixes = matcher.scriptPrefixes;
    for (let j = 0; j < prefixes.length; j++) {
      const prefix = prefixes[j]!;
      if (prefix.length < bestLen) continue;
      if (!path.startsWith(prefix)) continue;
      if (prefix.length > bestLen) {
        bestLen = prefix.length;
        bestServer = matcher.server;
        ambiguous = false;
      } else if (matcher.server !== bestServer) {
        ambiguous = true;
      }
    }
  }
  return ambiguous ? undefined : bestServer;
}

/** Pi native MCP tools use mcp__<sanitized-server>__<tool>. Never guess on collisions. */
function nativeMcpServer(toolName: string, index: ServerIndex): string | undefined {
  if (!toolName.startsWith("mcp__")) return undefined;
  let match: string | undefined;
  for (let i = 0; i < index.matchers.length; i++) {
    const matcher = index.matchers[i]!;
    if (!toolName.startsWith(matcher.nativePrefix)) continue;
    if (match !== undefined) return undefined;
    match = matcher.server;
  }
  return match;
}

function scriptServers(detailsRaw: unknown, index: ServerIndex): string[] {
  const details = asRecord(detailsRaw);
  if (details?.mode !== "script" || !Array.isArray(details.calls)) return [];

  const servers: string[] = [];
  for (const call of details.calls as McpScriptCall[]) {
    if (call.operation !== "call") continue;
    const path = nonEmptyString(call.path);
    if (!path) continue;
    const knownServer = resolveScriptServer(path, index);
    if (knownServer) {
      servers.push(knownServer);
      continue;
    }
    // Without an authoritative server list the flattened MCP path cannot be
    // reversed safely (server names and tool names can both contain `_`).
    // Keep the top-level mcpScript count and wait for a later status-driven
    // session rebuild rather than permanently attributing it to a wrong name.
  }
  return servers;
}

function parseUsage(toolName: string, details: unknown, index: ServerIndex): ParsedUsage {
  const topLevelName = toolName.trim() || "tool";
  const contextServer = contextModeServer(topLevelName);
  if (contextServer) return { topLevelName, mcpServers: [contextServer] };

  const nativeServer = nativeMcpServer(topLevelName, index);
  if (nativeServer) return { topLevelName, mcpServers: [nativeServer] };

  if (topLevelName === "mcpScript") {
    return { topLevelName, mcpServers: scriptServers(details, index) };
  }

  const mcpServer = MCP_PROXY_TOOLS.has(topLevelName)
    ? nonEmptyString(asRecord(details)?.server)
    : undefined;
  return { topLevelName, mcpServers: mcpServer ? [mcpServer] : [] };
}

function snapshotCounts(exchangeCounts: MutableCounts, sessionCounts: MutableCounts): ToolUsageSnapshot {
  const groupOrder = (count: Pick<ToolUsageCount, "kind" | "scope">): number =>
    count.kind === "mcp" ? 2 : count.scope === "nested" ? 1 : 0;
  // A finished event may precede its parent result being persisted. Always
  // include live-only rows even when session counts were just rebuilt.
  const rows: ToolUsageCount[] = [];
  for (const [key, entry] of sessionCounts) {
    rows.push(Object.freeze({
      name: entry.name,
      kind: entry.kind,
      ...(entry.scope ? { scope: entry.scope } : {}),
      exchange: exchangeCounts.get(key)?.count ?? 0,
      session: entry.count,
    }));
  }
  for (const [key, entry] of exchangeCounts) {
    if (sessionCounts.has(key)) continue;
    rows.push(Object.freeze({
      name: entry.name,
      kind: entry.kind,
      ...(entry.scope ? { scope: entry.scope } : {}),
      exchange: entry.count,
      session: 0,
    }));
  }
  rows.sort((left, right) =>
    groupOrder(left) - groupOrder(right) ||
    right.exchange - left.exchange ||
    right.session - left.session ||
    left.name.localeCompare(right.name));
  return Object.freeze({ counts: Object.freeze(rows) });
}

type RecordedExecution = {
  readonly toolName: string;
  readonly details: unknown;
  readonly id?: string;
  readonly scope: ToolUsageScope;
};

/** Rehydrate only bounded, persisted call metadata; never read arguments or output. */
function pushNestedExecutions(raw: unknown, out: RecordedExecution[]): void {
  const calls = asRecord(raw)?.calls;
  if (!Array.isArray(calls)) return;
  for (const rawCall of calls) {
    const call = asRecord(rawCall);
    const toolName = nonEmptyString(call?.name);
    if (!toolName) continue;
    const id = nonEmptyString(call?.id);
    out.push({ toolName, details: undefined, scope: "nested", ...(id ? { id } : {}) });
  }
}

export function createToolUsageTracker(
  initialToolNames: Iterable<string> = [],
  getMcpServerNames: () => Iterable<string> = () => [],
): ToolUsageTracker {
  let exchangeCounts: MutableCounts = new Map();
  let sessionCounts: MutableCounts = new Map();
  let exchangeExecutions: RecordedExecution[] = [];
  let recordedIds = new Set<string>();
  let cachedSnapshot: ToolUsageSnapshot | undefined;
  let cachedIndex: ServerIndex = EMPTY_SERVER_INDEX;
  for (const name of initialToolNames) increment(sessionCounts, name, "tool");

  const getServerIndex = (servers: Iterable<string>): ServerIndex => {
    const list = Array.isArray(servers) ? servers as readonly string[] : [...servers];
    if (list.length === 0) return EMPTY_SERVER_INDEX;
    const key = list.join("\0");
    if (cachedIndex.key !== key) cachedIndex = buildServerIndex(list);
    return cachedIndex;
  };
  const recordExecution = (counts: MutableCounts, execution: RecordedExecution, index: ServerIndex): void => {
    const usage = parseUsage(execution.toolName, execution.details, index);
    if (usage.topLevelName) increment(counts, usage.topLevelName, "tool", execution.scope);
    for (const server of usage.mcpServers) increment(counts, server, "mcp");
  };
  const unique = (executions: readonly RecordedExecution[]): RecordedExecution[] => {
    const seen = new Set<string>();
    return executions.filter((execution) => {
      if (!execution.id) return true;
      if (seen.has(execution.id)) return false;
      seen.add(execution.id);
      return true;
    });
  };

  return {
    startExchange(): void {
      if (exchangeCounts.size > 0 || exchangeExecutions.length > 0) cachedSnapshot = undefined;
      exchangeCounts = new Map();
      exchangeExecutions = [];
    },
    resetSession(entries, mcpServerNames = getMcpServerNames(), options = {}): void {
      const index = getServerIndex(mcpServerNames);
      const branchIds = new Set<string>();
      sessionCounts = new Map();
      for (let i = 0; i < entries.length; i++) {
        const entry = asRecord(entries[i]);
        if (entry?.type !== "message") continue;
        const message = asRecord(entry.message);
        if (message?.role !== "toolResult") continue;
        const toolName = nonEmptyString(message.toolName);
        if (!toolName) continue;
        const id = nonEmptyString(message.toolCallId);
        if (!id || !branchIds.has(id)) {
          if (id) branchIds.add(id);
          const details = toolName === "mcpScript" || MCP_PROXY_TOOLS.has(toolName) ? message.details : undefined;
          recordExecution(sessionCounts, { toolName, details, scope: "direct", ...(id ? { id } : {}) }, index);
        }
        const rawNested = message.nestedCalls;
        if (rawNested !== undefined) {
          const calls = asRecord(rawNested)?.calls;
          if (Array.isArray(calls)) {
            for (let j = 0; j < calls.length; j++) {
              const call = asRecord(calls[j]);
              const nestedName = nonEmptyString(call?.name);
              if (!nestedName) continue;
              const nestedId = nonEmptyString(call?.id);
              if (nestedId) {
                if (branchIds.has(nestedId)) continue;
                branchIds.add(nestedId);
              }
              recordExecution(sessionCounts, { toolName: nestedName, details: undefined, scope: "nested", ...(nestedId ? { id: nestedId } : {}) }, index);
            }
          }
        }
      }
      if (options.preserveExchange === true) {
        exchangeCounts = new Map();
        for (const execution of unique(exchangeExecutions)) {
          recordExecution(exchangeCounts, execution, index);
          if (!execution.id || !branchIds.has(execution.id)) recordExecution(sessionCounts, execution, index);
          if (execution.id) branchIds.add(execution.id);
        }
      } else {
        exchangeCounts = new Map();
        exchangeExecutions = [];
      }
      recordedIds = branchIds;
      cachedSnapshot = undefined;
    },
    record(event): void {
      const index = getServerIndex(getMcpServerNames());
      const toolId = nonEmptyString(event.toolCallId);
      const executions: RecordedExecution[] = [{
        toolName: event.toolName,
        details: event.toolName === "mcpScript" || MCP_PROXY_TOOLS.has(event.toolName)
          ? asRecord(event.result)?.details
          : undefined,
        scope: nonEmptyString(event.parentToolCallId) ? "nested" : "direct",
        ...(toolId ? { id: toolId } : {}),
      }];
      // Some integrations attach nestedCalls directly to the end result.
      // The normal Pi event path emits each nested call separately; IDs
      // prevent re-counting the same call when its parent also reports it.
      if (!event.parentToolCallId) pushNestedExecutions(asRecord(event.result)?.nestedCalls, executions);
      let changed = false;
      for (const execution of executions) {
        if (execution.id && recordedIds.has(execution.id)) continue;
        if (execution.id) recordedIds.add(execution.id);
        exchangeExecutions.push(execution);
        recordExecution(exchangeCounts, execution, index);
        recordExecution(sessionCounts, execution, index);
        changed = true;
      }
      if (changed) cachedSnapshot = undefined;
    },
    getSnapshot(): ToolUsageSnapshot {
      return (cachedSnapshot ??= snapshotCounts(exchangeCounts, sessionCounts));
    },
  };
}

type UsageName = { readonly name: string; readonly kind: ToolUsageKind };

/** Reconstruct both direct results and persisted Pi nestedCalls from the active branch. */
function usageCountsFromBranch(entries: readonly unknown[], mcpServerNames: Iterable<string> = []): UsageName[] {
  const counts: UsageName[] = [];
  const index = buildServerIndex([...mcpServerNames]);
  const seen = new Set<string>();
  const executions: RecordedExecution[] = [];
  for (const value of entries) {
    const entry = asRecord(value);
    if (entry?.type !== "message") continue;
    const message = asRecord(entry.message);
    if (message?.role !== "toolResult") continue;
    const toolName = nonEmptyString(message.toolName);
    if (!toolName) continue;
    const id = nonEmptyString(message.toolCallId);
    executions.push({
      toolName,
      scope: "direct",
      details: message.details,
      ...(id ? { id } : {}),
    });
    pushNestedExecutions(message.nestedCalls, executions);
  }
  for (const execution of executions) {
    if (execution.id && seen.has(execution.id)) continue;
    if (execution.id) seen.add(execution.id);
    const usage = parseUsage(execution.toolName, execution.details, index);
    if (usage.topLevelName) counts.push({ name: usage.topLevelName, kind: "tool" });
    for (const name of usage.mcpServers) counts.push({ name, kind: "mcp" });
  }
  return counts;
}

export function toolNamesFromBranch(entries: readonly unknown[], mcpServerNames: Iterable<string> = []): string[] {
  return usageCountsFromBranch(entries, mcpServerNames).map((count) => count.name);
}

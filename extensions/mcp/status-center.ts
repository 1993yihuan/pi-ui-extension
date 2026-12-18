import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { selectLanguage, t, type MessageKey, type UiLanguage } from "../i18n.ts";
import { validNativeMcpServer } from "./config-validation.ts";

export type McpConnectionState =
  | "unknown" | "connecting" | "connected" | "disconnected" | "needs-auth" | "failed";
export type McpStatusSource = "global" | "project" | "project override" | "extension" | "adapter";
export type McpServerStatus = {
  readonly name: string;
  readonly source: McpStatusSource;
  readonly enabled: boolean;
  readonly loaded: boolean;
  /** Only an explicit runtime observation can establish connection state. */
  readonly connection: McpConnectionState;
};
export type McpStatusSnapshot = {
  readonly servers: readonly McpServerStatus[];
  readonly warnings: readonly string[];
};

type ConfigServer = { name: string; source: McpStatusSource; enabled: boolean };
type ParsedConfig = { servers: Map<string, Record<string, unknown>> };
type RuntimeServer = { name: string; enabled: boolean; state: McpConnectionState };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

/** Pi MCP names are deliberately constrained; never render arbitrary terminal input from events. */
function serverName(value: unknown): string | undefined {
  return typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value) ? value : undefined;
}

function isEnabled(config: Record<string, unknown>): boolean {
  // Pi uses enabled:false. Disabled:true is accepted for older adapter configs.
  return config.enabled !== false && config.disabled !== true;
}

type ConfigCacheEntry = {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly language: UiLanguage;
  readonly parsed: ParsedConfig;
  readonly warnings: readonly string[];
};

const MAX_CONFIG_CACHE_ENTRIES = 32;
const configCache = new Map<string, ConfigCacheEntry>();

function readConfig(path: string, warnings: string[], scope: "global" | "project"): ParsedConfig {
  const language = selectLanguage();
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch (error) {
    configCache.delete(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(mcpWarning("mcp.warn.read", scope));
    return { servers: new Map() };
  }
  const cached = configCache.get(path);
  if (
    cached &&
    cached.language === language &&
    cached.dev === st.dev &&
    cached.ino === st.ino &&
    cached.size === st.size &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs
  ) {
    for (const warning of cached.warnings) warnings.push(warning);
    return cached.parsed;
  }

  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    configCache.delete(path);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnings.push(mcpWarning("mcp.warn.read", scope));
    return { servers: new Map() };
  }
  const localWarnings: string[] = [];
  let parsed: ParsedConfig;
  try {
    const config = record(JSON.parse(raw.startsWith("\uFEFF") ? raw.slice(1) : raw));
    if (!config) throw new Error("invalid configuration shape");
    const servers = config.mcpServers === undefined ? {} : record(config.mcpServers);
    if (!servers) throw new Error("invalid server map");
    if (config.autoEnableCodemode !== undefined && typeof config.autoEnableCodemode !== "boolean") {
      localWarnings.push(mcpWarning("mcp.warn.setting", scope));
    }
    const entries = new Map<string, Record<string, unknown>>();
    for (const [name, value] of Object.entries(servers)) {
      const server = record(value);
      if (!serverName(name) || !server) {
        localWarnings.push(mcpWarning("mcp.warn.entry", scope));
        continue;
      }
      entries.set(name, server);
    }
    parsed = { servers: entries };
  } catch {
    // Never include JSON contents, URLs, command lines, headers or parser excerpts.
    localWarnings.push(mcpWarning("mcp.warn.invalid", scope));
    parsed = { servers: new Map() };
  }
  for (const warning of localWarnings) warnings.push(warning);
  if (configCache.size >= MAX_CONFIG_CACHE_ENTRIES) configCache.clear();
  configCache.set(path, {
    dev: st.dev,
    ino: st.ino,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs,
    language,
    parsed,
    warnings: localWarnings,
  });
  return parsed;
}

/** Read native Pi global/project MCP configuration without touching credentials or transports. */
export function configuredMcpServers(
  agentDir: string, cwd: string, trusted: boolean,
): { readonly servers: readonly ConfigServer[]; readonly warnings: readonly string[] } {
  const warnings: string[] = [];
  const global = readConfig(join(agentDir, "mcp.json"), warnings, "global");
  const entries = new Map<string, ConfigServer>();
  const configs = new Map<string, Record<string, unknown>>();
  const apply = (parsed: ParsedConfig, scope: "global" | "project") => {
    for (const [name, value] of parsed.servers) {
      const override = scope === "project" &&
        value.command === undefined && value.url === undefined && value.type === undefined;
      const base = configs.get(name);
      if (override && (!base || Object.keys(value).some((key) => !["enabled", "exposure", "toolExposure"].includes(key)))) {
        warnings.push(mcpWarning("mcp.warn.override", scope));
        continue;
      }
      const config = override ? { ...base, ...value } : value;
      const clash = [...entries.keys()].some((other) => other !== name && other.replace(/-/g, "_") === name.replace(/-/g, "_"));
      if (!validNativeMcpServer(config) || (!override && (clash ||
        (scope === "project" && "url" in config && config.auth)))) {
        warnings.push(mcpWarning("mcp.warn.entry", scope));
        continue;
      }
      configs.set(name, config);
      entries.set(name, {
        name,
        source: override ? "project override" : scope,
        enabled: config.enabled !== false,
      });
    }
  };
  apply(global, "global");
  if (trusted) {
    apply(readConfig(join(cwd, ".pi", "mcp.json"), warnings, "project"), "project");
  }
  return { servers: [...entries.values()], warnings };
}

/** Extract extension-registered MCP names. Registration does not prove connection. */
export function registeredMcpServers(value: unknown): readonly RuntimeServer[] {
  if (!Array.isArray(value)) return [];
  const rows = new Map<string, RuntimeServer>();
  for (const item of value) {
    const server = record(item);
    const name = serverName(server?.name);
    const config = record(server?.config);
    if (name && config) rows.set(name, { name, enabled: isEnabled(config), state: "unknown" });
  }
  return [...rows.values()];
}

/** Adapter v1 snapshots are observations, not an authoritative native Pi state API. */
export function adapterMcpServers(snapshot: unknown): readonly RuntimeServer[] | undefined {
  const value = record(snapshot);
  if (value?.version !== 1 || !Array.isArray(value.servers)) return undefined;
  const rows = new Map<string, RuntimeServer>();
  for (const entry of value.servers) {
    const server = record(entry);
    const name = serverName(server?.name);
    if (!name) continue;
    const explicit = server?.state ?? server?.status;
    const state: McpConnectionState =
      explicit === "connected" || explicit === "connecting" ||
      explicit === "disconnected" || explicit === "needs-auth" || explicit === "failed"
        ? explicit
        : server?.connected === true ? "connected"
          : server?.connected === false ? "disconnected" : "unknown";
    rows.set(name, { name, enabled: isEnabled(server!), state });
  }
  return [...rows.values()];
}

export function buildMcpStatusSnapshot(
  agentDir: string,
  cwd: string,
  trusted: boolean,
  registered: unknown,
  adapter: readonly RuntimeServer[] = [],
): McpStatusSnapshot {
  const config = configuredMcpServers(agentDir, cwd, trusted);
  const rows = new Map<string, McpServerStatus>();
  for (const server of config.servers) {
    rows.set(server.name, { ...server, loaded: false, connection: "unknown" });
  }
  for (const server of registeredMcpServers(registered)) {
    if (!rows.has(server.name)) {
      rows.set(server.name, { name: server.name, source: "extension", enabled: server.enabled, loaded: false, connection: "unknown" });
    }
  }
  for (const server of adapter) {
    const configured = rows.get(server.name);
    if (configured) {
      // An explicit project disable must not be overwritten by an adapter's stale snapshot.
      rows.set(server.name, {
        ...configured,
        loaded: server.enabled && configured.enabled,
        connection: server.enabled && configured.enabled ? server.state : "unknown",
      });
    } else {
      rows.set(server.name, {
        name: server.name, source: "adapter", enabled: server.enabled,
        loaded: server.enabled, connection: server.enabled ? server.state : "unknown",
      });
    }
  }
  return { servers: [...rows.values()], warnings: config.warnings };
}

function mcpScope(scope: "global" | "project"): string {
  return t(scope === "global" ? "mcp.scope.global" : "mcp.scope.project");
}

function mcpWarning(key: MessageKey, scope: "global" | "project"): string {
  return t(key, { scope: mcpScope(scope) });
}

export function describeMcpStatus(server: McpServerStatus): string {
  const state = !server.enabled ? t("mcp.state.disabled")
    : server.connection === "connected" ? t("mcp.state.connected")
      : server.connection === "connecting" ? t("mcp.state.connecting")
        : server.connection === "disconnected" ? t("mcp.state.disconnected")
          : server.connection === "needs-auth" ? t("mcp.state.needsAuth")
            : server.connection === "failed" ? t("mcp.state.failed")
              : server.loaded ? t("mcp.state.loaded")
                : server.source === "extension" ? t("mcp.state.registered")
                  : t("mcp.state.configured");
  return `${state} · ${server.source}`;
}

import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { SessionFileSnapshot } from "./safety.ts";

export type SessionSummary = {
  readonly id: string;
  readonly path: string;
  readonly cwd: string;
  readonly name?: string;
  readonly firstMessage: string;
  readonly modified: Date;
  readonly userPromptCount: number;
  /** The file could not be read this refresh; these fields are the last good summary. */
  readonly unavailable?: boolean;
};
type CachedSummary = { readonly snapshot: SessionFileSnapshot; readonly summary: SessionSummary };
const sameFile = (a: SessionFileSnapshot, b: SessionFileSnapshot): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const expandPath = (path: string): string => resolve(path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** Cached session titles are UI previews, never full message bodies. */
export const SESSION_TITLE_PREVIEW_LIMIT = 256;

function limitTitle(value: string): string {
  if (value.length <= SESSION_TITLE_PREVIEW_LIMIT) return value;
  let prefix = value.slice(0, SESSION_TITLE_PREVIEW_LIMIT - 1);
  // Do not leave half a surrogate pair in the cached preview.
  if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
  return `${prefix}…`;
}

function previewUserContent(content: unknown): string {
  if (typeof content === "string") return limitTitle(content);
  if (!Array.isArray(content)) return "";
  let preview = "";
  let hasTextBlock = false;
  for (const block of content) {
    const value = record(block);
    if (value?.type !== "text" || typeof value.text !== "string") continue;
    const separator = hasTextBlock ? " " : "";
    hasTextBlock = true;
    const remaining = SESSION_TITLE_PREVIEW_LIMIT + 1 - preview.length;
    if (remaining <= 0) break;
    preview += separator.slice(0, remaining) + value.text.slice(0, Math.max(0, remaining - separator.length));
    if (preview.length > SESSION_TITLE_PREVIEW_LIMIT) break;
  }
  return limitTitle(preview);
}

const MSG_ENTRY_PREFIX = Buffer.from('{"type":"message",');
const MSG_ROLE_KEY = Buffer.from('"message":{"role":"');
const ROLE_TOOL_RESULT = Buffer.from('toolResult"');
const ROLE_ASSISTANT_CONTENT = Buffer.from('assistant","content":');
const ROLE_USER_CONTENT = Buffer.from('user","content":');
const TRAILING_TIMESTAMP_KEY = Buffer.from(',"timestamp":');

/** Extract trailing `,"timestamp":<digits>}}` without allocating strings; returns NaN on any mismatch. */
function extractTrailingTimestamp(buf: Buffer, start: number, end: number): number {
  if (end - start < TRAILING_TIMESTAMP_KEY.length + 3) return NaN;
  if (buf[end - 1] !== 0x7d || buf[end - 2] !== 0x7d) return NaN;
  let pos = end - 3;
  let digits = 0;
  while (pos >= start && buf[pos]! >= 0x30 && buf[pos]! <= 0x39) {
    digits++;
    pos--;
  }
  if (digits === 0 || digits > 15) return NaN;
  if (digits > 1 && buf[pos + 1] === 0x30) return NaN;
  const keyStart = pos - TRAILING_TIMESTAMP_KEY.length + 1;
  if (keyStart < start) return NaN;
  if (buf.compare(TRAILING_TIMESTAMP_KEY, 0, TRAILING_TIMESTAMP_KEY.length, keyStart, pos + 1) !== 0) return NaN;
  let value = 0;
  for (let i = pos + 1; i <= end - 3; i++) value = value * 10 + (buf[i]! - 0x30);
  return value;
}

function bufferStartsWithAt(buf: Buffer, offset: number, end: number, needle: Buffer): boolean {
  return offset + needle.length <= end && buf.compare(needle, 0, needle.length, offset, offset + needle.length) === 0;
}

/**
 * A sidebar needs summaries, not the SDK list's concatenation of every message body.
 * I/O failures propagate so the caller can keep the last good summary instead of
 * treating a temporarily unreadable file as a deleted session.
 */
async function readSummary(path: string, expected: SessionFileSnapshot): Promise<SessionSummary | undefined> {
  let file: FileHandle | undefined;
  try {
    file = await open(path, "r");
    if (!sameFile(await file.stat(), expected)) return undefined;
    const input = file.createReadStream({
      autoClose: false,
      highWaterMark: Math.min(Math.max(expected.size + 1, 4096), 262144),
    });
    let header: Record<string, unknown> | undefined;
    let name: string | undefined;
    let firstMessage = "";
    let userPromptCount = 0;
    let lastActivity: number | undefined;
    let invalidHeader = false;

    const processLine = (buf: Buffer, rawStart: number, rawEnd: number): void => {
      if (invalidHeader) return;
      let end = rawEnd;
      if (end > rawStart && buf[end - 1] === 0x0d) end--;
      if (end <= rawStart) return;

      if (header && end - rawStart > 40 && buf[end - 1] === 0x7d && bufferStartsWithAt(buf, rawStart, end, MSG_ENTRY_PREFIX)) {
        const head = buf.subarray(rawStart, Math.min(end, rawStart + 240));
        const roleKeyIndex = head.indexOf(MSG_ROLE_KEY);
        if (roleKeyIndex !== -1) {
          const roleStart = roleKeyIndex + MSG_ROLE_KEY.length;
          if (bufferStartsWithAt(head, roleStart, head.length, ROLE_TOOL_RESULT)) {
            return;
          }
          if (bufferStartsWithAt(head, roleStart, head.length, ROLE_ASSISTANT_CONTENT)) {
            const contentStart = roleStart + ROLE_ASSISTANT_CONTENT.length;
            const contentLead = contentStart < head.length ? head[contentStart] : 0;
            if (contentLead === 0x5b || contentLead === 0x22) {
              const timestamp = extractTrailingTimestamp(buf, rawStart, end);
              if (Number.isFinite(timestamp)) {
                lastActivity = Math.max(lastActivity ?? 0, timestamp);
                return;
              }
            }
          } else if (firstMessage && bufferStartsWithAt(head, roleStart, head.length, ROLE_USER_CONTENT)) {
            const contentStart = roleStart + ROLE_USER_CONTENT.length;
            const contentLead = contentStart < head.length ? head[contentStart] : 0;
            if (contentLead === 0x5b || contentLead === 0x22) {
              const timestamp = extractTrailingTimestamp(buf, rawStart, end);
              if (Number.isFinite(timestamp)) {
                userPromptCount++;
                lastActivity = Math.max(lastActivity ?? 0, timestamp);
                return;
              }
            }
          }
        }
      }

      let entry: Record<string, unknown> | undefined;
      try { entry = record(JSON.parse(buf.toString("utf8", rawStart, end))); } catch { return; }
      if (!entry) return;
      if (!header) {
        if (entry.type !== "session" || typeof entry.id !== "string") {
          invalidHeader = true;
          return;
        }
        header = entry;
        return;
      }
      if (entry.type === "session_info") name = typeof entry.name === "string" ? limitTitle(entry.name.trim()) || undefined : undefined;
      if (entry.type !== "message") return;
      const message = record(entry.message);
      if (message?.role === "user") userPromptCount++;
      if (!message || (message.role !== "user" && message.role !== "assistant") || !("content" in message)) return;
      const timestamp = typeof message.timestamp === "number" ? message.timestamp
        : typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : NaN;
      if (Number.isFinite(timestamp)) lastActivity = Math.max(lastActivity ?? 0, timestamp);
      if (!firstMessage && message.role === "user") {
        firstMessage = previewUserContent(message.content);
      }
    };

    try {
      let carry: Buffer | undefined;
      await new Promise<void>((resolveRead, rejectRead) => {
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          input.removeListener("data", onData);
          input.removeListener("end", onEnd);
          input.removeListener("error", onError);
          if (err !== undefined) rejectRead(err);
          else resolveRead();
        };
        const onData = (raw: Buffer | string) => {
          const chunk = typeof raw === "string" ? Buffer.from(raw) : raw;
          let start = 0;
          let nl = chunk.indexOf(0x0a, start);
          if (carry) {
            if (nl === -1) {
              carry = Buffer.concat([carry, chunk]);
              return;
            }
            const joined = Buffer.concat([carry, chunk.subarray(0, nl)]);
            carry = undefined;
            processLine(joined, 0, joined.length);
            if (invalidHeader) { finish(); return; }
            start = nl + 1;
            nl = chunk.indexOf(0x0a, start);
          }
          while (nl !== -1) {
            processLine(chunk, start, nl);
            if (invalidHeader) { finish(); return; }
            start = nl + 1;
            nl = chunk.indexOf(0x0a, start);
          }
          if (start < chunk.length) carry = Buffer.from(chunk.subarray(start));
        };
        const onEnd = () => {
          if (carry && carry.length > 0) processLine(carry, 0, carry.length);
          finish();
        };
        const onError = (err: unknown) => finish(err);
        input.on("data", onData);
        input.on("end", onEnd);
        input.on("error", onError);
      });
      if (invalidHeader) return undefined;
      // Destroying a FileHandle stream also closes its descriptor, even with
      // autoClose:false. Validate both identities before releasing the stream.
      if (!header || !sameFile(await file.stat(), expected) || !sameFile(await stat(path), expected)) return undefined;
      const created = typeof header.timestamp === "string" ? Date.parse(header.timestamp) : NaN;
      return {
        id: header.id as string, path, cwd: typeof header.cwd === "string" ? header.cwd : "",
        ...(name === undefined ? {} : { name }), firstMessage: firstMessage || "(no messages)", userPromptCount,
        modified: new Date(lastActivity !== undefined && lastActivity > 0 ? lastActivity : Number.isFinite(created) ? created : expected.mtimeMs),
      };
    } finally {
      input.destroy();
    }
  } finally {
    await file?.close();
  }
}

/** Re-stat on every refresh; only changed files are read. Shared by both session UIs. */
export function createSessionCatalog() {
  const cache = new Map<string, CachedSummary>();
  let queue = Promise.resolve<readonly SessionSummary[]>([]);
  return (cwd: string, sessionDir: string): Promise<readonly SessionSummary[]> => {
    const load = async (): Promise<readonly SessionSummary[]> => {
      const directory = expandPath(sessionDir);
      let names: string[];
      try { names = await readdir(directory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") { cache.clear(); return []; }
        throw error;
      }
      const paths: string[] = [];
      const currentPaths = new Set<string>();
      for (const name of names) {
        if (!name.endsWith(".jsonl")) continue;
        const full = join(directory, name);
        paths.push(full);
        currentPaths.add(full);
      }
      for (const path of cache.keys()) if (!currentPaths.has(path)) cache.delete(path);
      const summaries: SessionSummary[] = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(8, paths.length) }, async () => {
        while (next < paths.length) {
          const path = paths[next++]!;
          const cached = cache.get(path);
          try {
            const info = await stat(path);
            if (!info.isFile()) { cache.delete(path); continue; }
            const summary = cached && sameFile(cached.snapshot, info) ? cached.summary : await readSummary(path, info);
            if (summary) {
              cache.set(path, { snapshot: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs }, summary });
              summaries.push(summary);
            } else cache.delete(path);
          } catch (error) {
            // A transient read failure must not hide a session: keep the last good
            // summary, marked unavailable, until the file is readable again. A deleted
            // file (ENOENT) and a file that was never read still leave the list.
            if (cached && (error as NodeJS.ErrnoException).code !== "ENOENT") {
              summaries.push({ ...cached.summary, unavailable: true });
            } else cache.delete(path);
          }
        }
      }));
      // Apply project isolation to fresh summaries and unreadable cached fallbacks alike.
      const targetCwd = expandPath(cwd);
      return summaries.filter(summary => summary.cwd && expandPath(summary.cwd) === targetCwd);
    };
    queue = queue.then(load, load);
    return queue;
  };
}

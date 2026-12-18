# Changelog

## 1.30.6

- Optimize session catalog cold scans in `extensions/session/catalog.ts` with chunked newline framing and safe trailing-timestamp fast paths (while keeping `sameFile` race checks and falling back to full `JSON.parse` on any non-standard or malformed lines).
- Add cross-frame render caching to the Sidebar panels (`ContextPanel`, `ToolViewPanel`, `SessionPanel`) and viewport padding helpers, cache frozen `ActivityTracker.getSnapshot()` outputs until state changes, and cache `gradientText` segments.
- Lazily instantiate Thinking Markdown bodies only when expanded, reuse the existing `Markdown` instance across streaming updates (`setText`), and optimize `ThinkingBlockView` line decoration and visibility checks.
- Speed up CTX context estimation and image counting (`extensions/ctx/data.ts`) by avoiding per-node `Object.values` allocations, skipping non-image `usage`/typed-array subtrees, and invoking `convertToLlm` only for wrapper roles.
- Pre-index normalized MCP server prefixes and cache frozen snapshots in `ToolUsageTracker` (`extensions/tool-view/usage.ts`), and avoid redundant full session resets when active MCP server names are unchanged.
- Replace `split("\n")` array allocations in compact tool output line/diff counting (`extensions/tool-view/controller.ts`) with single-pass scans, and cache parsed MCP config files by file metadata and active language in `extensions/mcp/status-center.ts`.

## 1.30.5

- Update development dependencies in `package-lock.json` (`@types/node` `22.20.5` → `22.20.8`, `tsx` `4.23.15` → `4.23.16`).
- Update `actions/setup-node` in `.github/workflows/ci.yml` and `.github/workflows/release.yml` from `7.1.0` to `7.2.0`.

## 1.30.3

- Consolidate synchronous exclusive-temp atomic writes into `extensions/atomic-write.ts` (`writeFileAtomicSync`) across sidebar layout persistence, session pins, and active-session leases, ensuring `EEXIST` never removes a foreign temporary file.
- Consolidate duplicated panel layout hit-testing helpers into `extensions/sidebar/panel.ts` and reuse `errorMessage` from `extensions/i18n.ts`; remove unused `cleanup.tiny` i18n key and empty leftover `extensions/thinking-view/` directory.
- Strengthen release/code gates: expand `scripts/check-docs.mjs` to cover `CHANGELOG.md`, `extensions/**/*.md`, Pi peer minimum, and documented CI matrix versions; add full i18n placeholder/dead-key checks, `scripts/check-package.test.mjs`, and `scripts/check-hygiene.mjs` (wired into `npm run check`).

## 1.30.2

- Verify Pi `1.10.0` compatibility, pin the development SDK (`@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui`) to `1.10.0`, and keep `peerDependencies` at `>= 1.9.0` for backward compatibility.
- Expand the CI compatibility matrix (`scripts/ci.mjs`, `.github/workflows/ci.yml`) to validate Node.js `22.19.0` and `24` against both Pi SDK `1.9.0` and `1.10.0`.

## 1.30.1

- Raise the minimum supported Pi runtime to `>= 1.9.0`, dropping support for Pi `1.5.x–1.8.x`. Users remaining on Pi `1.5.x–1.8.x` can pin `pi-ui-extension@1.20.5` (or the `v1.20.5` tag).
- Adapt sidebar `Component.render()` return types (`ViewportPadding`, `ViewportHeightContent`, `createSidebarRenderCache`, and `SidebarLayoutRoot`) and `extensions/tool-view/renderer.test.ts` to Pi `1.9.0`'s `readonly string[]` signature.
- Sync read-only MCP configuration validation (`validNativeMcpServer` and `validOAuth`) with Pi `1.9.0`'s `protocol` (`"auto"` / `"2026-07-28"`) and `oauth.clientRegistration: "auto"`.
- Narrow the CI compatibility matrix (`scripts/ci.mjs`, `.github/workflows/ci.yml`) to Node.js `22.19.0` and `24` against Pi SDK `1.9.0`.

## 1.20.5

- The CTX panel reuses the host's context-usage scan until the branch leaf or the context-window model changes, instead of rescanning a full session projection on every rendered frame. An in-place message change, a model change, a branch switch and compaction still force a fresh scan.
- CTX reuses the active-branch message estimate across `turn_end` and the `agent_settled` that follows it. The system prompt, the active tool definitions, the provider tool and image measurement, the run delta and the settled baseline are still recomputed or updated on every refresh.

## 1.20.3

- Keep cached session summaries isolated to the current project when reads fail in a shared session directory. Preserve the current project's last good summary until the file is readable again.
- Complete Chinese CTX status, composition, image, and performance labels. Preserve English text, technical abbreviations, and narrow-terminal layouts.

## 1.20.2

- Align the Chinese protection reason counts in the full cleanup confirmation layout by terminal display width, so a CJK label no longer pushes the count column out of line.

## 1.20.1

- Keep every session cleanup protection count visible in Chinese when the confirmation dialog uses its narrow layout.

## 1.20.0

- User-visible session, dialog, notification, and MCP status text is chosen from an English/Chinese string table. Chinese is used when `LC_ALL`, then `LC_MESSAGES`, then `LANG` names a `zh` locale; otherwise the interface is English. `PI_UI_LANG` or `PI_UI_LANGUAGE` overrides that choice.
- Resource and MCP status dialogs report a failure with `notify` when the picker or read-only preview rejects, instead of leaving an unhandled rejection.
- The published package includes `README.zh-CN.md`. The preview image remains the existing v1.7.1 release asset until a current screenshot is added.
- Extension startup is split into resource dialogs, the MCP status dialog, and session commands. `extensions/index.ts` wires those pieces together.

## 1.10.10

- Development and CI `undici` override raised from 8.12.3 to 8.12.4.

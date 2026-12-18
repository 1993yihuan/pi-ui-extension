import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)));

export const MAX_SOURCE_LINES = 800;

function toPosix(path) {
  return path.split(sep).join("/");
}

function collectFilesAndEmptyDirs(root, dir, suffix, files, emptyDirs) {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir, { withFileTypes: true });
  if (entries.length === 0) {
    emptyDirs.push(toPosix(relative(root, dir)));
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesAndEmptyDirs(root, full, suffix, files, emptyDirs);
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      files.push({ full, rel: toPosix(relative(root, full)) });
    }
  }
}

export function checkHygiene(root = defaultRoot, { maxLines = MAX_SOURCE_LINES } = {}) {
  const errors = [];
  const extensionFiles = [];
  const emptyExtensionDirs = [];
  collectFilesAndEmptyDirs(root, join(root, "extensions"), ".ts", extensionFiles, emptyExtensionDirs);
  for (const dir of emptyExtensionDirs) {
    errors.push(`Empty leftover directory under extensions/: ${dir}`);
  }

  const scriptFiles = [];
  const ignoredEmptyScriptDirs = [];
  collectFilesAndEmptyDirs(root, join(root, "scripts"), ".mjs", scriptFiles, ignoredEmptyScriptDirs);

  for (const { full, rel } of [...extensionFiles, ...scriptFiles]) {
    const content = readFileSync(full, "utf8");
    const lines = content.split("\n").length - (content.endsWith("\n") ? 1 : 0);
    if (lines > maxLines) {
      errors.push(`${rel} has ${lines} lines (limit ${maxLines})`);
    }
    if (!rel.startsWith("extensions/") || rel.endsWith(".test.ts")) continue;

    if (rel !== "extensions/atomic-write.ts") {
      if (/\bopenSync\s*\([^)]*["']wx["']/.test(content) || /\bflag\s*:\s*["']wx["']/.test(content)) {
        errors.push(`${rel} duplicates sync "wx" atomic write logic; use extensions/atomic-write.ts`);
      }
    }
    if (rel !== "extensions/sidebar/panel.ts" && /\bfunction\s+findLayoutBox\s*\(/.test(content)) {
      errors.push(`${rel} duplicates findLayoutBox(); import from extensions/sidebar/panel.ts`);
    }
    if (rel !== "extensions/i18n.ts" && /\bfunction\s+errorMessage\s*\(/.test(content)) {
      errors.push(`${rel} duplicates errorMessage(); import from extensions/i18n.ts`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Code hygiene violations:\n- ${errors.join("\n- ")}`);
  }
  return { extensionFiles: extensionFiles.length, scriptFiles: scriptFiles.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const summary = checkHygiene(defaultRoot);
  console.log(
    `Code hygiene OK: ${summary.extensionFiles} extension TS files, ${summary.scriptFiles} script MJS files, 0 empty dirs, all single-source helpers intact`,
  );
}

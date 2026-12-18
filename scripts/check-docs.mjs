import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NODE_VERSIONS, PI_VERSIONS } from "./ci.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const rootReadme = /^README(?:\.[\w-]+)?\.md$/;

/** VIEW modes the sidebar, READMEs and architecture notes must all name. */
export const VIEW_MODES = ["Normal", "Focus", "Compact", "Hidden"];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeDocPath(file) {
  return file.replaceAll("\\", "/");
}

/**
 * README.md, README.zh-CN.md and ARCHITECTURE.md must mention every mode in bold.
 * A document that still stops at Normal/Compact/Hidden fails here.
 */
export function checkViewModes(documents) {
  const required = [
    [/(^|\/)README\.md$/, "README.md"],
    [/(^|\/)README\.zh-CN\.md$/, "README.zh-CN.md"],
    [/(^|\/)ARCHITECTURE\.md$/, "ARCHITECTURE.md"],
  ];
  for (const [pattern, label] of required) {
    const doc = documents.find((item) => pattern.test(normalizeDocPath(item.file)));
    if (!doc) throw new Error(`Missing VIEW mode document: ${label}`);
    const missing = VIEW_MODES.filter((mode) => !doc.content.includes(`**${mode}**`));
    if (missing.length) {
      throw new Error(`${doc.file} must document every VIEW mode in bold; missing ${missing.join(", ")}`);
    }
  }
}

/**
 * Every explicit Node minimum must equal package.json engines.node.
 * Root READMEs must state it; other documents are only checked for drift.
 */
export function checkNodeRequirements(enginesNode, documents) {
  const expected = /^>=(\d+\.\d+\.\d+)$/.exec(enginesNode ?? "")?.[1];
  if (!expected) throw new Error(`package.json engines.node must declare a ">=x.y.z" minimum: ${enginesNode}`);
  for (const { file, content, required } of documents) {
    // Emphasis, code and strikethrough markers are Markdown formatting, not part of the version.
    const plain = content.replace(/[*_~`]+/g, "");
    const declared = [...plain.matchAll(/Node(?:\.js)?\s*>=\s*(\d+(?:\.\d+)*)/g)].map((match) => match[1]);
    if (declared.length === 0) {
      if (required) throw new Error(`Missing Node.js minimum in ${file}: expected Node.js >= ${expected}`);
      continue;
    }
    for (const version of declared) {
      if (version !== expected) {
        throw new Error(`Outdated Node.js minimum in ${file}: ${version} (expected >= ${expected} from engines.node)`);
      }
    }
  }
}

/**
 * Every explicit Pi minimum in live documentation must equal peerDependencies.
 * Root READMEs must state it; CHANGELOG.md is exempt because it records historical minimums.
 */
export function checkPiRequirements(peerRange, documents) {
  const expected = /^>=(\d+\.\d+\.\d+)$/.exec(peerRange ?? "")?.[1];
  if (!expected) {
    throw new Error(`package.json peerDependencies["@earendil-works/pi-coding-agent"] must declare a ">=x.y.z" minimum: ${peerRange}`);
  }
  for (const { file, content, required } of documents) {
    if (/(^|\/)CHANGELOG\.md$/.test(normalizeDocPath(file))) continue;
    const plain = content.replace(/[*_~`]+/g, "");
    const declared = [
      ...plain.matchAll(/Pi(?:\s+Coding Agent|\s+TUI(?:\s+runtime|\s*运行时)?|\s+runtime|\s*运行时)?\s*>=\s*(\d+(?:\.\d+)*)/g),
    ].map((match) => match[1]);
    if (declared.length === 0) {
      if (required) throw new Error(`Missing Pi minimum in ${file}: expected Pi >= ${expected}`);
      continue;
    }
    for (const version of declared) {
      if (version !== expected) {
        throw new Error(`Outdated Pi minimum in ${file}: ${version} (expected >= ${expected} from peerDependencies)`);
      }
    }
  }
}

/** Every release version in package.json must have a matching section heading in CHANGELOG.md. */
export function checkChangelogVersion(version, documents) {
  const changelog = documents.find((item) => /(^|\/)CHANGELOG\.md$/.test(normalizeDocPath(item.file)));
  if (!changelog) throw new Error("Missing CHANGELOG.md");
  const heading = new RegExp(`^##\\s+v?${escapeRegExp(version)}(?:\\s|$)`, "m");
  if (!heading.test(changelog.content)) {
    throw new Error(`${changelog.file} is missing a "## ${version}" section for package.json version ${version}`);
  }
}

/** Both root READMEs and maintainer guides must mention every supported Node.js and Pi SDK matrix version. */
export function checkDocumentedMatrix(nodeVersions, piVersions, documents) {
  const required = [
    [/(^|\/)README\.md$/, "README.md"],
    [/(^|\/)README\.zh-CN\.md$/, "README.zh-CN.md"],
    [/(^|\/)DEVELOPMENT\.md$/, "docs/DEVELOPMENT.md"],
    [/(^|\/)ARCHITECTURE\.md$/, "docs/ARCHITECTURE.md"],
  ];
  for (const [pattern, label] of required) {
    const doc = documents.find((item) => pattern.test(normalizeDocPath(item.file)));
    if (!doc) throw new Error(`Missing CI matrix document: ${label}`);
    const missing = [...nodeVersions, ...piVersions].filter((version) => {
      const token = new RegExp(`(?<![\\d.])${escapeRegExp(version)}(?!\\d|\\.\\d)`);
      return !token.test(doc.content);
    });
    if (missing.length) {
      throw new Error(`${doc.file} must document all supported CI matrix versions; missing ${missing.join(", ")}`);
    }
  }
}

function documents(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? documents(path) : entry.name.endsWith(".md") ? [path] : [];
  });
}

function checkDocs() {
  const { name: packageName, version, engines, peerDependencies } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  const rootDocuments = readdirSync(root).filter((name) => rootReadme.test(name)).map((name) => join(root, name));
  const changelog = existsSync(join(root, "CHANGELOG.md")) ? [join(root, "CHANGELOG.md")] : [];
  const files = [
    ...rootDocuments,
    ...changelog,
    ...documents(join(root, "docs")),
    ...documents(join(root, "extensions")),
  ];
  const mustDeclare = new Set(rootDocuments);
  const loaded = [];
  for (const file of files) {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
    loaded.push({ file, content, required: mustDeclare.has(file) });
    if (!content.endsWith("\n") || /^(<<<<<<< |=======\s*$|>>>>>>> )/m.test(content)) {
      throw new Error(`Invalid Markdown formatting: ${file}`);
    }
    // Keep pinned installation examples aligned with the package being released.
    for (const [pattern, expected] of [
      [/pi install npm:pi-ui-extension@([^\s\x60]+)/g, version],
      [/pi install git:github\.com\/1993yihuan\/pi-ui-extension@([^\s\x60]+)/g, `v${version}`],
    ]) {
      for (const match of content.matchAll(pattern)) {
        if (match[1] !== expected) {
          throw new Error(`Outdated installation version in ${file}: ${match[1]} (expected ${expected} for ${packageName})`);
        }
      }
    }
    // Fenced examples are not document links. External links are not fetched in CI.
    const prose = content.replace(/^(`{3,}|~{3,}).*\n[\s\S]*?^\1\s*$/gm, "");
    for (const match of prose.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\)/g)) {
      const target = match[1] ?? match[2];
      if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith("#")) continue;
      const path = resolve(dirname(file), decodeURIComponent(target.split(/[?#]/)[0]));
      if (!existsSync(path)) throw new Error(`Broken local link in ${file}: ${target}`);
    }
  }
  checkNodeRequirements(engines?.node, loaded);
  checkPiRequirements(peerDependencies?.["@earendil-works/pi-coding-agent"], loaded);
  checkChangelogVersion(version, loaded);
  checkDocumentedMatrix(NODE_VERSIONS, PI_VERSIONS, loaded);
  checkViewModes(loaded);
  console.log(
    `Documentation OK: ${files.length} Markdown files, valid UTF-8, local links, VIEW modes, CHANGELOG, CI matrix and Node.js/Pi minimums`,
  );
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) checkDocs();

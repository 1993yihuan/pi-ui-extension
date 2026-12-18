import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  checkChangelogVersion,
  checkDocumentedMatrix,
  checkNodeRequirements,
  checkPiRequirements,
  checkViewModes,
} from "./check-docs.mjs";
import { NODE_VERSIONS, PI_VERSIONS } from "./ci.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const manifest = JSON.parse(read("../package.json"));
const rootReadme = (name) => ({ file: name, content: read(`../${name}`), required: true });

test("both root READMEs state the package's Node minimum", () => {
  checkNodeRequirements(manifest.engines.node, [rootReadme("README.md"), rootReadme("README.zh-CN.md")]);
});

test("an outdated, missing or undeclared Node minimum fails", () => {
  const engines = ">=22.19.0";
  assert.throws(
    () => checkNodeRequirements(engines, [
      { file: "README.md", content: "Requires **Node.js >= 22.19.0** and **Pi fullscreen mode**.", required: true },
      { file: "README.zh-CN.md", content: "需要 **Node.js >= 22.12.0**。", required: true },
    ]),
    /README\.zh-CN\.md: 22\.12\.0 \(expected >= 22\.19\.0/,
  );
  assert.throws(
    () => checkNodeRequirements(engines, [{ file: "README.zh-CN.md", content: "需要 Node.js 与 npm。", required: true }]),
    /Missing Node\.js minimum in README\.zh-CN\.md: expected Node\.js >= 22\.19\.0/,
  );
  assert.throws(() => checkNodeRequirements(undefined, []), /engines\.node/);
  assert.throws(() => checkNodeRequirements(">=22", []), /engines\.node/);
  // Documents that only mention a matrix version are not a minimum; stating one must match.
  checkNodeRequirements(engines, [{ file: "docs/NOTES.md", content: "CI covers Node.js **22.19.0 / 24**.", required: false }]);
  assert.throws(
    () => checkNodeRequirements(engines, [{ file: "docs/NOTES.md", content: "Needs Node >= 24.", required: false }]),
    /docs\/NOTES\.md: 24 \(expected >= 22\.19\.0/,
  );
});

test("Markdown emphasis and inline code do not hide the Node minimum", () => {
  const engines = ">=22.19.0";
  // Same shapes used by the real documents: whole line bold, only the comparison bold, inline code.
  for (const content of [
    "Requires **Node.js >= 22.19.0** and npm.",
    "Requires **Node.js** **>= 22.19.0** and npm.",
    "Requires `Node.js >= 22.19.0` and npm.",
    "Node.js **>= 22.19.0** and npm.",
    "Node.js >= `22.19.0` and npm.",
  ]) {
    checkNodeRequirements(engines, [{ file: "docs/STYLE.md", content, required: false }]);
  }
  for (const content of [
    "Requires **Node.js >= 24.0.0** and npm.",
    "Node.js **>= 24.0.0** and npm.",
    "Requires `Node.js >= 22.20.0` and npm.",
  ]) {
    assert.throws(
      () => checkNodeRequirements(engines, [{ file: "docs/STYLE.md", content, required: false }]),
      /docs\/STYLE\.md: \d+\.\d+\.\d+ \(expected >= 22\.19\.0/,
    );
  }
  // The real development guide states the minimum in the "only the comparison bold" shape.
  checkNodeRequirements(engines, [{ file: "docs/DEVELOPMENT.md", content: read("../docs/DEVELOPMENT.md"), required: false }]);
});

test("architecture and both READMEs document Normal, Focus, Compact and Hidden", () => {
  const modes = "**Normal** **Focus** **Compact** **Hidden**";
  checkViewModes([
    { file: "README.md", content: modes },
    { file: "README.zh-CN.md", content: modes },
    { file: "docs/ARCHITECTURE.md", content: modes },
  ]);
  checkViewModes([
    { file: "README.md", content: read("../README.md") },
    { file: "README.zh-CN.md", content: read("../README.zh-CN.md") },
    { file: "docs/ARCHITECTURE.md", content: read("../docs/ARCHITECTURE.md") },
  ]);
  assert.throws(
    () => checkViewModes([
      { file: "README.md", content: modes },
      { file: "README.zh-CN.md", content: modes },
      { file: "docs/ARCHITECTURE.md", content: "**Normal** **Compact** **Hidden**" },
    ]),
    /ARCHITECTURE\.md must document every VIEW mode in bold; missing Focus/,
  );
  assert.throws(() => checkViewModes([{ file: "README.md", content: modes }]), /Missing VIEW mode document: README\.zh-CN\.md/);
});

test("one wrong requirement in a document still fails next to a correct one", () => {
  assert.throws(
    () => checkNodeRequirements(">=22.19.0", [{
      file: "docs/NOTES.md",
      content: "Requires **Node.js >= 22.19.0**.\n\nOlder setups need Node.js >= 18.20.0.",
      required: false,
    }]),
    /docs\/NOTES\.md: 18\.20\.0 \(expected >= 22\.19\.0/,
  );
});

test("both root READMEs and live docs match the declared Pi peer minimum", () => {
  const peer = manifest.peerDependencies["@earendil-works/pi-coding-agent"];
  checkPiRequirements(peer, [
    rootReadme("README.md"),
    rootReadme("README.zh-CN.md"),
    { file: "docs/DEVELOPMENT.md", content: read("../docs/DEVELOPMENT.md"), required: false },
    { file: "docs/ARCHITECTURE.md", content: read("../docs/ARCHITECTURE.md"), required: false },
    { file: "CHANGELOG.md", content: "# Changelog\n\n## 1.0.0\n- Requires Pi >= 1.5.0.\n", required: false },
  ]);
  assert.throws(
    () => checkPiRequirements(">=1.9.0", [{ file: "README.md", content: "Requires **Pi Coding Agent >= 1.8.0**.", required: true }]),
    /Outdated Pi minimum in README\.md: 1\.8\.0 \(expected >= 1\.9\.0/,
  );
  assert.throws(
    () => checkPiRequirements(">=1.9.0", [{ file: "README.zh-CN.md", content: "需要 Pi fullscreen 模式。", required: true }]),
    /Missing Pi minimum in README\.zh-CN\.md: expected Pi >= 1\.9\.0/,
  );
});

test("CHANGELOG.md must include a heading for the package.json version", () => {
  checkChangelogVersion(manifest.version, [{ file: "CHANGELOG.md", content: read("../CHANGELOG.md") }]);
  assert.throws(
    () => checkChangelogVersion("9.9.9", [{ file: "CHANGELOG.md", content: "# Changelog\n\n## 1.30.2\n" }]),
    /missing a "## 9\.9\.9" section/,
  );
  assert.throws(() => checkChangelogVersion("1.30.2", []), /Missing CHANGELOG\.md/);
});

test("root READMEs and maintainer guides document every Node.js and Pi SDK matrix version", () => {
  checkDocumentedMatrix(NODE_VERSIONS, PI_VERSIONS, [
    rootReadme("README.md"),
    rootReadme("README.zh-CN.md"),
    { file: "docs/DEVELOPMENT.md", content: read("../docs/DEVELOPMENT.md") },
    { file: "docs/ARCHITECTURE.md", content: read("../docs/ARCHITECTURE.md") },
  ]);
  assert.throws(
    () => checkDocumentedMatrix(["22.19.0", "24"], ["1.9.0", "1.10.0"], [
      { file: "README.md", content: "Node 22.19.0 / 24, Pi 1.9.0 and 1.10.0." },
      { file: "README.zh-CN.md", content: "Node 22.19.0 / 24, Pi 1.9.0" },
      { file: "docs/DEVELOPMENT.md", content: "22.19.0 24 1.9.0 1.10.0" },
      { file: "docs/ARCHITECTURE.md", content: "22.19.0 24 1.9.0 1.10.0." },
    ]),
    /README\.zh-CN\.md must document all supported CI matrix versions; missing 1\.10\.0/,
  );
});

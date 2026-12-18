import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkPackageFiles } from "./check-package.mjs";

function createFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-check-package-"));
  mkdirSync(join(root, "extensions", "sub"), { recursive: true });
  writeFileSync(join(root, "extensions", "index.ts"), "export {};\n");
  writeFileSync(join(root, "extensions", "sub", "helper.ts"), "export {};\n");
  writeFileSync(join(root, "extensions", "sub", "helper.test.ts"), "export {};\n");
  return root;
}

test("checkPackageFiles accepts complete runtime sources and rejects leaked tests or missing files", () => {
  const root = createFixture();
  try {
    const valid = [
      "package.json",
      "README.md",
      "README.zh-CN.md",
      "LICENSE",
      "extensions/index.ts",
      "extensions/sub/helper.ts",
    ];
    assert.doesNotThrow(() => checkPackageFiles(root, valid));
    assert.throws(() => checkPackageFiles(root, []), /no package files/);
    assert.throws(
      () => checkPackageFiles(root, [...valid, "extensions/sub/helper.test.ts"]),
      /Tests found in npm package: extensions\/sub\/helper\.test\.ts/,
    );
    assert.throws(
      () => checkPackageFiles(root, valid.filter((path) => path !== "extensions/sub/helper.ts")),
      /Runtime sources missing from npm package: extensions\/sub\/helper\.ts/,
    );
    assert.throws(
      () => checkPackageFiles(root, valid.filter((path) => path !== "README.zh-CN.md")),
      /Runtime sources missing from npm package: README\.zh-CN\.md/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
